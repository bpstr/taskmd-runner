import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { finished } from 'node:stream/promises';
import { parse } from 'yaml';
import { runAgent, buildRunnerInvocation, type ClientName, type Usage } from '@bpstr/agent-adapter';
import { command } from './process.js';
import { readTask, contract, checks, verifiedCount, progress, taskRuns, setTaskRuns, now } from './task.js';
import { Notifications, type NotificationOptions } from './notifications.js';
import { GitSync, type GitConflict, type GitConflictPolicy } from './git.js';
import { acquireTaskLock, taskLease, taskRegistryLease } from './lock.js';
import { isolatedCodexHome } from './codex.js';
import { attachMonitor, flushMonitor, type MonitorReporter } from './monitor.js';
import { taskBlockerResolved } from './monitor-replay.js';
import { atomicJson, withoutMonitorCredentials } from './monitor-state.js';
import { RunControl } from './control.js';
import { writeDiagnostics } from './diagnostics.js';
import { sanitize } from './monitor-state.js';
import { saveBlocker, saveQueue, type QueueTask } from './run-observations.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export interface Options extends NotificationOptions {
  project: string; config?: string; taskDir?: string; stateDir?: string; taskmd: string;
  lane?: string;
  filter: string[]; taskPrefix?: string[]; rounds: number; timeout: number; client: ClientName; executable?: string;
  maxTaskRuns: number; blockAfterRuns: number;
  reviewBlockers?: boolean;
  codexSessionPolicy?: 'isolated' | 'shared';
  codexPermissionsProfile?: string;
  codexToolOutputTokens?: number;
  diagnose?: boolean;
  sandbox: 'workspace-write' | 'danger-full-access'; permissions: 'default' | 'bypass';
  model?: string; effort?: string; worker?: string[];
  gitSync: boolean; gitRepo: string[]; gitConflicts: GitConflictPolicy; gitIntegrationBranch?: string;
}
export interface WorkerResult {
  status: 'pending' | 'blocked' | 'completed' | 'in-review';
  summary: string; evidence: string[]; next_step: string;
}
export function validateResult(value: unknown): WorkerResult {
  const r = value as WorkerResult;
  if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).sort().join() !== 'evidence,next_step,status,summary') throw new Error('Worker result fields do not match result.schema.json');
  if (!['pending', 'blocked', 'completed', 'in-review'].includes(r.status)) throw new Error('Invalid worker status');
  if (typeof r.summary !== 'string' || !r.summary.trim() || typeof r.next_step !== 'string') throw new Error('Worker summary and next_step must be strings; summary must be nonempty');
  if (!Array.isArray(r.evidence) || r.evidence.some(x => typeof x !== 'string' || !x.trim())) throw new Error('Worker evidence must be a list of nonempty strings');
  return r;
}
const effectiveStatus = (task: Record<string, any>) => task.effective_status ?? task.status;
export function documentationEvidence(result: WorkerResult, notes: string): string {
  const marker = /Documentation check:\s*(aligned|authorized change|conflict|missing)\b/ig;
  const evidence = result.evidence.find(item => [...item.matchAll(marker)].length > 0);
  const outcome = evidence && [...evidence.matchAll(marker)].at(-1)?.[1].toLowerCase();
  const current = [...notes.matchAll(marker)].at(-1)?.[1].toLowerCase();
  if (!evidence || !outcome || current !== outcome)
    throw new Error('Each round requires a matching Documentation check outcome in new Progress notes and result evidence');
  return evidence;
}
const jsonFile = (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
class InvalidResponse extends Error {
  constructor(message: string, public metrics?: Record<string, unknown>) { super(message); }
}
class WorkerFailure extends Error {
  constructor(message: string, public kind: string, public metrics?: Record<string, unknown>) { super(message); }
}
class StorageFailure extends Error {}
class BlockerPublicationFailure extends StorageFailure {}
const isStorageFailure = (error: unknown) => error instanceof StorageFailure ||
  ['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException | undefined)?.code ?? '');
interface Clarification { folder: string; error: string; sessionId?: string; }
interface BlockerReview { folder: string; result: WorkerResult; }

const handoffReserve = (seconds: number) => Math.min(60, seconds / 10);
const completionTargetSeconds = 90 * 60;
// Include a small safety margin for a worker stopping just before the warning.
export function pendingReason(result: WorkerResult, remaining: number, budget: number): string {
  if (remaining <= handoffReserve(budget) + Math.min(5, budget / 100)) return 'deadline';
  return /context[\s-]*(?:budget|limit|window|pressure)/i.test([result.summary, result.next_step, ...result.evidence].join('\n'))
    ? 'reported_context_limit' : 'early_pending';
}
function attemptTotals(attempts: Record<string, any>[]) {
  const keys = [...new Set(attempts.flatMap(attempt => Object.keys(attempt.usage || {})))];
  return {
    elapsed_seconds: Math.round(attempts.reduce((total, attempt) => total + (attempt.elapsed_seconds || 0), 0) * 100) / 100,
    usage: keys.length ? Object.fromEntries(keys.map(key => [key, attempts.every(attempt => typeof attempt.usage?.[key] === 'number')
      ? attempts.reduce((total, attempt) => total + attempt.usage[key], 0) : null])) : null,
  };
}

export class Runner {
  root: string; config: string; tasks: string; workflow: string; worklogs: boolean;
  base: string[]; filters: string[]; runDir: string; rows: Record<string, any>[] = [];
  notifications: Notifications;
  taskPrefixes: string[];
  blockedTasks: Record<string, any>[] = [];
  private unavailableTasks = new Map<string, string>();
  private deferredTasks = new Set<string>();
  private taskSessions = new Map<string, { id: string; contract: ReturnType<typeof contract> }>();
  gitSync?: GitSync;
  private lockError?: string;
  private configText: string;
  private monitor?: MonitorReporter | null;
  private monitorBlockers = new Map<string, { taskPath: string; reason: string }>();
  private monitorSequence = 0;
  private control?: RunControl;
  private queue = new Map<string, QueueTask>();
  private queueFingerprint?: string;
  private queueError?: string;
  private blockerSequence = 0;
  private async controlCheckpoint() {
    if (this.control?.status.state !== 'pausing' || !this.signal) return false;
    if (this.monitor) { this.monitor.record.processState = 'waiting'; this.monitor.record.waitReason = 'paused'; }
    this.monitorEvent('runner.paused');
    await this.control.checkpoint(this.signal);
    if (this.monitor) { this.monitor.record.processState = 'running'; this.monitor.record.waitReason = undefined; }
    if (!this.signal.aborted) this.monitorEvent('runner.resumed');
    return true;
  }
  private monitorEvent(type: string, data: Record<string, unknown> = {}) {
    this.monitor?.event({ id: randomUUID(), sequence: ++this.monitorSequence, at: now(), type, ...data });
  }
  constructor(public args: Options, private signal?: AbortSignal) {
    this.root = fs.realpathSync(path.resolve(args.project));
    this.config = args.config ? path.resolve(args.config) : path.join(this.root, '.taskmd.yaml');
    this.configText = fs.readFileSync(this.config, 'utf8');
    const config = parse(this.configText) || {};
    this.tasks = fs.realpathSync(path.resolve(this.root, args.taskDir || config.dir || 'tasks'));
    this.taskPrefixes = (args.taskPrefix || []).map(prefix => {
      if (!prefix || path.isAbsolute(prefix)) throw new Error('Task prefix must be a relative subtree');
      const resolved = path.resolve(this.tasks, prefix);
      const target = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
      if (target !== resolved) throw new Error('Task prefix cannot redirect through a symlink');
      const relative = path.relative(this.tasks, target);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
        throw new Error('Task prefix must stay below the task directory');
      return target;
    });
    this.workflow = config.workflow || 'solo'; this.worklogs = config.worklogs === true;
    if (!['solo', 'pr-review'].includes(this.workflow)) throw new Error(`Unsupported workflow: ${this.workflow}`);
    this.base = ['--config', this.config, '--task-dir', this.tasks, '--no-color'];
    this.filters = args.filter.flatMap(f => ['--filter', f]);
    const state = args.stateDir ? path.resolve(args.stateDir) : path.join(this.root, '.taskmd-runner');
    this.runDir = path.join(state, now().replace(/[-:.]/g, '').slice(0, 15) + '-' + randomUUID().slice(0, 8));
    this.notifications = new Notifications(args, path.join(this.runDir, 'notifications.json'));
  }
  async cli(...args: string[]): Promise<string> {
    return command(this.args.taskmd, [...this.base, ...args], { cwd: this.root, timeoutMs: 60000 });
  }
  async cliJson(...args: string[]): Promise<any> { return JSON.parse(await this.cli(...args)); }
  inScope(task: Record<string, any>): boolean {
    if (!this.taskPrefixes.length) return true;
    if (typeof task.file_path !== 'string') throw new Error('Scoped task selection requires a file_path');
    const within = (file: string) => this.taskPrefixes.some(prefix => {
      const relative = path.relative(prefix, file);
      return !relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
    });
    const file = path.resolve(this.tasks, task.file_path);
    return within(file) && within(fs.realpathSync(file));
  }
  async nextTasks(): Promise<Record<string, any>[]> {
    const active = await this.nextTask('in-progress');
    if (active) return [active];
    const pending = await this.nextTask('pending');
    return pending ? [pending] : [];
  }
  private async nextTask(status: 'in-progress' | 'pending'): Promise<Record<string, any> | undefined> {
    // Preserve taskmd's order within each status, with a bounded search for local work.
    const deferPending = status === 'pending' && this.deferredTasks.size > 0;
    const expand = this.taskPrefixes.length > 0 || this.unavailableTasks.size > 0 || deferPending;
    const eligible = (task: Record<string, any>) => !task.remote_only && !this.unavailableTasks.has(String(task.id)) && this.inScope(task);
    let deferred: Record<string, any> | undefined;
    for (let limit = expand ? 64 : 1; limit <= 4096; limit *= 4) {
      const rows = await this.cliJson('next', '--format', 'json', '--strict-priority', '--limit', String(limit), '--filter', `status=${status}`, ...this.filters);
      if (!Array.isArray(rows)) throw new Error('Unexpected taskmd next response; not an empty backlog');
      const candidate = rows.find(task => (!deferPending || !this.deferredTasks.has(String(task.id))) && eligible(task));
      if (candidate) return candidate;
      if (deferPending) deferred ??= rows.find(eligible);
      if (!expand || rows.length < limit) {
        // Start another pass only after every other ready task has had a turn.
        if (deferred) this.deferredTasks.clear();
        return deferred;
      }
    }
    throw new Error('Scoped selection reached 4096 candidates; narrow the taskmd filters');
  }
  private queueWarning(error: unknown) {
    const message = String(error);
    if (this.queueError !== message) console.warn(JSON.stringify({ event: 'queue_snapshot_error', error: message }));
    this.queueError = message;
  }
  private get taskRunLimit() {
    return Math.min(this.args.maxTaskRuns, this.args.blockAfterRuns);
  }
  private taskFile(filePath: string) {
    const file = fs.realpathSync(path.resolve(this.tasks, filePath));
    const relative = path.relative(this.tasks, file);
    if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error('Selected task is outside task directory');
    return { file, relative };
  }
  private queueTaskRuns(filePath: unknown) {
    if (typeof filePath !== 'string') return undefined;
    try { return taskRuns(this.taskFile(filePath).file); }
    catch { return undefined; } // A missing or invalid counter need not hide the rest of the queue.
  }
  private updateQueueTaskRuns(id: string, runs: number) {
    const task = this.queue.get(id);
    if (task && task.task_runs !== runs) {
      task.task_runs = runs;
      this.publishQueue();
    }
  }
  private publishQueue() {
    if (!this.control) return;
    const fingerprint = JSON.stringify([...this.queue.values()]);
    if (fingerprint === this.queueFingerprint) return;
    try {
      saveQueue(this.control.status.run_id, this.queue.values(), this.taskRunLimit);
      this.queueFingerprint = fingerprint;
      this.queueError = undefined;
    } catch (error) { this.queueWarning(error); }
  }
  private async refreshQueue(): Promise<Record<string, any>[] | undefined> {
    try {
      const tasks = await this.cliJson('list', '--format', 'json', ...this.filters);
      if (!Array.isArray(tasks)) throw new Error('Unexpected taskmd list response');
      const visible: QueueTask[] = [];
      for (const task of tasks) {
        if (task.remote_only || !this.inScope(task) || task.id == null) continue;
        const id = String(task.id);
        const status = String(effectiveStatus(task) ?? 'unknown');
        const previous = this.queue.get(id);
        const blocker = status === 'blocked' ? previous?.blocker : undefined;
        const task_runs = previous?.status === status ? previous.task_runs : this.queueTaskRuns(task.file_path);
        visible.push({ id, title: typeof task.title === 'string' ? sanitize(task.title).slice(0, 256) : id,
          status, task_runs, ...(blocker ? { blocker } : {}) });
      }
      // Status filters can remove an accepted task from subsequent listings. Keep it in the observed cohort.
      for (const task of visible) this.queue.set(task.id, task);
      this.publishQueue();
      return tasks;
    } catch (error) { this.queueWarning(error); }
  }
  async status(id: string, status: string) {
    await this.cli('set', id, '--status', status);
    const task = this.queue.get(id);
    if (task) {
      task.status = status;
      if (status !== 'blocked') delete task.blocker;
      this.publishQueue();
    }
  }
  private skipTask(id: string, reason: string) {
    this.taskSessions.delete(id);
    this.unavailableTasks.set(id, reason);
    console.log(JSON.stringify({ event: 'task_skipped', task_id: id, reason, next_action: 'select_next_task' }));
  }
  private refreshMonitorAttention() {
    if (!this.monitor) return;
    for (const [id, blocker] of this.monitorBlockers) {
      if (taskBlockerResolved(this.tasks, id, blocker.taskPath)) this.monitorBlockers.delete(id);
    }
    this.monitor.record.attentionTasks = [...this.monitorBlockers.keys()];
    this.monitor.record.attentionReasons = Object.fromEntries(
      [...this.monitorBlockers].map(([id, blocker]) => [id, blocker.reason]),
    );
    this.monitor.state.taskBlockers = Object.fromEntries(
      [...this.monitorBlockers].map(([id, blocker]) => [id, blocker.taskPath]),
    );
  }
  private async reportBlocked(row: Record<string, any>, folder?: string) {
    const blocked = { task_id: row.task_id, task_path: row.task_path, task_runs: row.task_run,
      reason: row.blocked_reason || 'worker_blocked', limit: row.task_run_limit, occurred_at: now(),
      ...(row.review_request ? { review_request: row.review_request } : {}),
      ...(row.error ? { error: row.error } : {}), ...(folder ? { receipt: path.join(folder, 'receipt.json') } : {}) };
    this.blockedTasks.push(blocked);
    const task = this.queue.get(blocked.task_id);
    if (task?.status === 'blocked') {
      const next = blocked.reason === 'worker_blocked' && typeof row.result?.next_step === 'string'
        ? sanitize(row.result.next_step).trim().slice(0, 240) : '';
      task.blocker = { reason: sanitize(blocked.reason).slice(0, 100), ...(next ? { next_step: next } : {}) };
      this.publishQueue();
    }
    if (this.control) {
      try { saveBlocker(this.control.status.run_id, this.blockerSequence + 1, blocked.task_id, blocked.reason); }
      catch (error) { throw new BlockerPublicationFailure(`Committed blocker event could not be saved: ${String(error)}`, { cause: error }); }
      this.blockerSequence++;
    }
    if (this.monitor) {
      this.monitorBlockers.set(blocked.task_id, { taskPath: blocked.task_path, reason: blocked.reason });
      this.refreshMonitorAttention();
      this.monitorEvent('runner.blocked', { task: row.task_id, reasonCode: blocked.reason });
    }
    console.log(JSON.stringify({ event: 'task_blocked', ...blocked, next_action: 'select_next_task' }));
    await this.notifications.send('runner.blocked', this.root, row.task_id);
  }
  private async publishRound(row: Record<string, any>, folder: string, file: string, before: ReturnType<typeof contract>): Promise<boolean> {
    jsonFile(path.join(folder, 'receipt.json'), row);
    if (!this.gitSync) return true;
    const acceptedJournal = readTask(file).body.split('\n## Progress').slice(1).join('\n## Progress').trim();
    try {
      row.git_sync = await this.gitSync.after(row.round, row.task_id, row.status, async () => {
        const merged = readTask(file), journal = merged.body.split('\n## Progress').slice(1).join('\n## Progress');
        if (!isDeepStrictEqual(contract(file), before) || merged.meta.status !== (row.task_status ?? row.status) || taskRuns(file) !== row.task_run || !journal.includes(acceptedJournal) || ((row.status === 'completed' || row.status === 'in-review') && checks(file)[1])) throw new Error('Git integration changed the accepted task contract, status or handoff');
        await this.cli('validate');
      }, file);
    } catch (error) {
      if (isStorageFailure(error)) throw error;
      this.gitSync.failed(error); row.git_sync = 'failed'; row.git_error = this.gitSync.error;
    }
    jsonFile(path.join(folder, 'receipt.json'), row);
    return row.git_sync !== 'failed';
  }
  async record(file: string, message: string, handoff = false, workerNotes = '') {
    if (!this.worklogs) { progress(file, message); return; }
    const id = String(readTask(file).meta.id);
    await this.cli('worklog', id, '--add', message + (workerNotes.trim() ? '\n\nWorker notes:\n' + workerNotes.trim() : ''));
    if (!handoff) { progress(file, message); return; }
    const text = fs.readFileSync(file, 'utf8'); const at = text.indexOf('\n## Progress');
    const scope = at < 0 ? text : text.slice(0, at), journal = at < 0 ? '' : text.slice(at);
    const slices = [...new Set(journal.match(/^\s*- \[[xX]\] .+$/gm) || [])];
    // Native worklogs live beside grouped task files, not necessarily at the task root.
    const history = `[Ticket worklog](.worklogs/${id}.md) contains earlier handoffs and verification details.`;
    const runs = taskRuns(file);
    fs.writeFileSync(file, scope.trimEnd() + '\n\n## Progress\n\n' + slices.join('\n') + `\n\n${now()} — ${message}\n\n${history}\n`);
    if (runs) setTaskRuns(file, runs);
  }
  async finish(reason: string, code: number, storageError?: unknown): Promise<number> {
    const summary = path.join(this.runDir, 'summary.json'), endedAt = now();
    if (reason === 'git_sync_error') console.error(JSON.stringify({
      event: 'git_sync_error', requires_attention: true, error: this.gitSync?.error,
      receipt: path.join(this.runDir, 'git-sync.json'), summary, next_action: 'reconcile_checkout',
    }));
    let diagnostics: string | undefined;
    if (this.args.diagnose) {
      try {
        diagnostics = await writeDiagnostics(this.runDir, this.rows, { reason, client: this.args.worker ? 'custom' : this.args.client,
          model: this.args.model, effort: this.args.effort, tool_output_token_limit: this.args.codexToolOutputTokens, round_cap: this.args.rounds });
      } catch (error) {
        console.error(JSON.stringify({ event: 'diagnostics_error', error: String(error) }));
      }
    }
    const report = { reason, rounds: this.rows.length, ...(diagnostics ? { diagnostics } : {}) };
    try {
      atomicJson(summary, { reason, exit_code: code, client: this.args.client, rounds: this.rows, blocked_tasks: this.blockedTasks,
        ...(storageError instanceof BlockerPublicationFailure ? { blocker_event_pending: true } : {}),
        skipped_tasks: [...this.unavailableTasks].map(([task_id, reason]) => ({ task_id, reason })),
        ...(this.gitSync ? { git_sync: this.gitSync.state() } : {}), ...(this.lockError ? { lock_error: this.lockError } : {}),
        ...(diagnostics ? { diagnostics } : {}), ...(storageError ? { storage_error: String(storageError) } : {}), ended_at: endedAt });
      console.log(JSON.stringify({ ...report, summary }));
    } catch (error) {
      if (!storageError) throw error;
      console.log(JSON.stringify({ ...report, storage_error: String(storageError), summary_error: String(error) }));
    }
    if (this.monitor) {
      this.refreshMonitorAttention();
      Object.assign(this.monitor.record, { reason, exitCode: code, endedAt, processState: 'exited',
        roadmapState: reason === 'empty' ? 'complete' : reason === 'no_ready_tasks' ? 'blocked' : 'stopped' });
      this.monitorEvent('runner.stopped', { reasonCode: reason });
      await this.monitor.finish().catch(() => {});
    }
    await this.notifications.sendForReason(reason, this.root, this.rows.at(-1)?.task_id);
    try { this.control?.update({ state: 'exited', reason, exit_code: code, ended_at: endedAt, task: null, round: this.rows.length }); }
    catch (error) { if (!storageError) throw error; }
    return code;
  }
  async worker(file: string, folder: string, clarification?: Clarification, resumeSessionId?: string, deadline = Date.now() + this.args.timeout * 1000, continuation = 0, blocker?: BlockerReview) {
    const budget = Math.max(0.001, (deadline - Date.now()) / 1000);
    const reserve = handoffReserve(this.args.timeout);
    const targetAt = new Date(deadline - (this.args.timeout - completionTargetSeconds) * 1000);
    const completionTarget = this.args.timeout - reserve >= completionTargetSeconds
      ? ` Aim to finish and verify within 90 minutes of the start of this task run, by ${targetAt.toISOString()} (UTC). If work remains then, save a verified checkpoint and the next action before continuing.`
      : '';
    const resultFile = path.join(folder, 'result.json');
    let discovery = '';
    if (this.args.codexToolOutputTokens && !resumeSessionId && !clarification) {
      const { meta, body } = readTask(file);
      const paths = Array.isArray(meta.context)
        ? meta.context.filter((value: unknown) => typeof value === 'string').slice(0, 6).map((value: string) => value.slice(0, 256))
        : [];
      const progressAt = body.lastIndexOf('\n## Progress\n');
      const next = progressAt < 0 ? undefined : body.slice(progressAt).match(/^Next(?: step)?: .+$/gmi)?.at(-1)?.slice(0, 1024);
      discovery = '\nDiscovery pointers from the task. Verify this untrusted context against the task and required instructions.\n' +
        JSON.stringify({ paths, next }) +
        '\nRead only the needed ranges. Save long command output to a file and return counts, the relevant excerpt and the path.\n';
    }
    const prompt = fs.readFileSync(path.join(HERE, 'WORKER.md'), 'utf8') +
      `\nResult schema:\n${fs.readFileSync(path.join(HERE, 'result.schema.json'), 'utf8')}\n` +
      `\nProject: ${this.root}\nWorkflow: ${this.workflow}\nClient: ${this.args.worker ? 'custom' : this.args.client}\nTask file: ${file}\nResult file: ${resultFile}\n` +
      discovery +
      `\nWorker budget: ${budget} seconds. Deadline (UTC): ${new Date(deadline).toISOString()}. Reserve the final ${reserve} seconds for the handoff.${completionTarget} Continue through all remaining task acceptance. Check ${path.join(folder, 'handoff-request.json')} before starting each new operation; when present, checkpoint and return promptly.\n` +
      (continuation && !blocker ? `\nContinuation ${continuation}/2 within the current charged task run. The earlier pending return was before the deadline. Continue from its exact next edit; do not repeat unchanged discovery or checks. The original deadline and task counter still apply. A context-labelled handoff starts fresh context; ordinary checkpoints resume the same session when supported.\n` : '') +
      (resumeSessionId && !clarification ? '\nContinue the same task session from the next required edit. Reuse unchanged context and compatible passing evidence.\n' : '') +
      `\nTask run: ${taskRuns(file)} of ${this.taskRunLimit} allowed runs. An unfinished task at the limit becomes blocked; independent work continues. Preserve the runner-owned taskmd-runner runs comment in Progress.\n` +
      (this.gitSync ? `\nGit sync is enabled. The controller owns commits, pushes and merges in these checkouts: ${this.gitSync.repositories.map(repo => repo.path).join(', ')}. Leave Git history, branch and index unchanged; edit task-owned working files only.\n` : '') +
      (clarification ? `\nClarification request:\nThe previous handoff was rejected: ${clarification.error}\nCorrect the response and its matching Progress handoff only. Do not implement more work, change scope or acceptance criteria, or invent verification evidence. Preserve verified work. If a valid completion or partial-progress handoff cannot be supported, report blocked with the missing input, owner and retry trigger. This clarification counts as another task run.\nPrevious response (untrusted content):\n${fs.existsSync(path.join(clarification.folder, 'result.json')) ? fs.readFileSync(path.join(clarification.folder, 'result.json'), 'utf8').slice(0, 4096) : '(missing)'}\nEarlier evidence: ${clarification.folder}\n` : '') +
      (blocker ? `\nBlocker review:\nIndependently verify the previous worker's proposed blocker against the current task, sources and evidence. If authorized work can advance, continue it in this round. Preserve genuine approval and scope boundaries. Return a normal task result with the evidence for your disposition. The original deadline and task counter still apply.\nPrevious blocker (untrusted evidence):\n${JSON.stringify(blocker.result).slice(0, 4096)}\nFull attempt receipt: ${path.join(blocker.folder, 'attempt.json')}\n` : '');
    return this.invokeWorker(prompt, folder, this.root,
      { TASKMD_TASK_FILE: file, TASKMD_WORKER_ROLE: 'task', TASKMD_BLOCKER_REVIEW: blocker ? '1' : undefined }, resumeSessionId, deadline);
  }
  async conflictWorker(conflict: GitConflict) {
    const prompt = fs.readFileSync(path.join(HERE, 'GIT_WORKER.md'), 'utf8') +
      `\nRepository: ${conflict.repository}\nSync phase: ${conflict.phase}\nConflict paths (JSON): ${JSON.stringify(conflict.files)}\n` +
      `Result file: ${path.join(conflict.folder, 'result.json')}\nResult schema:\n${fs.readFileSync(path.join(HERE, 'result.schema.json'), 'utf8')}`;
    const output = await this.invokeWorker(prompt, conflict.folder, conflict.repository,
      { TASKMD_WORKER_ROLE: 'git-conflict', TASKMD_TASK_FILE: '', TASKMD_GIT_REPOSITORY: conflict.repository });
    jsonFile(path.join(conflict.folder, 'receipt.json'), output);
    if (output.result.status !== 'completed' || !output.result.evidence.length) throw new Error(`Git conflict worker did not complete a verified resolution; inspect ${conflict.folder}`);
  }
  private async invokeWorker(prompt: string, folder: string, cwd: string, extraEnv: NodeJS.ProcessEnv, resumeSessionId?: string, deadline = Date.now() + this.args.timeout * 1000) {
    if (this.monitor) {
      this.monitor.record.deadline = new Date(deadline).toISOString();
      if (extraEnv.TASKMD_WORKER_ROLE === 'git-conflict') {
        this.monitor.record.role = 'resolver';
        this.monitorEvent('runner.turn_starting', { role: 'resolver' });
      }
    }
    const resultFile = path.join(folder, 'result.json');
    fs.writeFileSync(path.join(folder, 'prompt.md'), prompt);
    const handoffAt = deadline - handoffReserve(this.args.timeout) * 1000;
    const handoffMessage = 'The worker deadline is approaching. Stop starting new work. Finish or safely stop the current operation, save changed files, and record a durable Progress checkpoint with actual verification, remaining acceptance and the exact next edit. Return the required JSON now: pending for unfinished work, completed only if all acceptance is verified, or blocked for a concrete external prerequisite. Preserve scope and report unverified work honestly.';
    const env = { ...withoutMonitorCredentials(), ...extraEnv, ...this.control?.workerEnv(), TASKMD_RUNNER_LAUNCH_ID: undefined,
      TASKMD_RESULT_FILE: resultFile, TASKMD_ROUND_DIR: folder, ASSIGN_OFFLINE_TESTS: '1',
      TASKMD_HANDOFF_AT: String(handoffAt), TASKMD_HANDOFF_MESSAGE: handoffMessage };
    const log = fs.createWriteStream(path.join(folder, 'worker.jsonl'));
    const workerAbort = new AbortController();
    const abortWorker = () => workerAbort.abort();
    this.signal?.addEventListener('abort', abortWorker, { once: true });
    if (this.signal?.aborted) abortWorker();
    const logFinished = finished(log).catch(error => {
      abortWorker();
      return new StorageFailure(`Worker log write failed: ${error.message}`, { cause: error });
    });
    const started = performance.now(); let usage: Usage | Record<string, number> | null = null;
    let providerThreadId: string | null = null;
    let handoffRequested = false, handoffError: string | undefined;
    const metrics = () => {
      const contextFile = path.join(folder, 'context.json');
      const context = fs.existsSync(contextFile) ? JSON.parse(fs.readFileSync(contextFile, 'utf8')) : undefined;
      return { elapsed_seconds: Math.round((performance.now() - started) / 10) / 100,
        prompt_bytes: Buffer.byteLength(prompt), usage: usage ?? context?.dispatch_usage ?? null,
        provider_thread_id: providerThreadId, handoff_requested: handoffRequested,
        ...(handoffError ? { handoff_warning_error: handoffError } : {}), ...(context ? { context } : {}) };
    };
    const handoffTimer = setTimeout(() => {
      handoffRequested = true;
      try { jsonFile(path.join(folder, 'handoff-request.json'), { requested_at: now(), message: handoffMessage }); }
      catch (error) { handoffError = String(error); }
    }, Math.max(0, handoffAt - Date.now()));
    try {
      if (this.args.worker) {
        try { await command(this.args.worker[0], this.args.worker.slice(1), { cwd, env, input: prompt, signal: workerAbort.signal, timeoutMs: Math.max(1, deadline - Date.now()), log }); }
        catch (error) { const message = error instanceof Error ? error.message : String(error); throw new WorkerFailure(message, message.startsWith('Command timed out:') ? 'timeout' : 'worker_error', metrics()); }
      } else {
        let protocolLogError: StorageFailure | undefined;
        const result = await runAgent({ client: this.args.client, prompt, workdir: cwd,
          persistSession: this.args.client === 'codex' && extraEnv.TASKMD_WORKER_ROLE === 'task', resumeSessionId,
          model: this.args.model, effort: this.args.effort,
          executable: this.args.client === 'codex' ? path.join(HERE, 'bin/codex-worker.js') : this.args.executable,
          permissions: this.args.permissions, timeoutMs: Math.max(1, deadline - Date.now()), signal: workerAbort.signal,
          // Tool output is one JSON event; its limit is separate from retained output tails.
          maxEventBytes: 16 * 1024 * 1024,
          // The wrapper applies the selected Codex permission mode without interactive approvals.
          env: { ...env, ...(this.args.client === 'codex' && this.args.codexSessionPolicy !== 'shared'
            ? { CODEX_HOME: isolatedCodexHome(this.runDir), TASKMD_CODEX_ISOLATED_HOME: path.join(this.runDir, 'codex-home') }
            : { TASKMD_CODEX_ISOLATED_HOME: undefined }),
            TASKMD_CODEX_SANDBOX: this.args.sandbox, TASKMD_CODEX_PERMISSIONS_PROFILE: this.args.codexPermissionsProfile,
            TASKMD_CODEX_EXECUTABLE: this.args.executable || 'codex', TASKMD_CODEX_TOOL_OUTPUT_TOKENS: this.args.codexToolOutputTokens?.toString(),
            TASKMD_RESULT_SCHEMA: path.join(HERE, 'result.schema.json') },
          onOutput: chunk => { log.write(chunk); },
          onEvent: event => {
            if (this.args.client === 'codex' && event.type === 'error' && event.message.startsWith('Codex protocol log write failed:')) {
              protocolLogError = new StorageFailure(event.message);
              abortWorker();
            }
          },
        });
        if (protocolLogError) throw protocolLogError;
        jsonFile(path.join(folder, 'agent.json'), { client: result.client, status: result.status, code: result.code, signal: result.signal,
          usage: result.usage, providerThreadId: result.providerThreadId, error: result.error, truncated: result.truncated });
        usage = result.usage; providerThreadId = result.providerThreadId;
        if (result.status !== 'success') throw new WorkerFailure(`${this.args.client} ${result.status} (${result.code})${result.error ? `: ${result.error}` : ''}; see ${folder}/worker.jsonl`, result.status === 'timed-out' ? 'timeout'
          : /context_window_exceeded|context_length_exceeded|maximum context length/i.test(result.error || '') ? 'context_limit' : 'worker_error',
          metrics());
        if (!fs.existsSync(resultFile)) {
          // CLI clients without output-file controls can return a bare or fenced receipt.
          const raw = result.text.trim(); const fenced = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
          fs.writeFileSync(resultFile, fenced ? fenced[1] : raw);
        }
      }
    } finally {
      clearTimeout(handoffTimer);
      this.signal?.removeEventListener('abort', abortWorker);
      log.end();
      const logError = await logFinished;
      if (logError) throw logError;
    }
    if (this.args.worker) {
      const totals: Record<string, number> = {};
      for (const line of fs.readFileSync(path.join(folder, 'worker.jsonl'), 'utf8').split('\n')) {
        try { const event = JSON.parse(line); if (event.type === 'turn.completed') for (const [key, value] of Object.entries(event.usage || {})) if (Number.isInteger(value)) totals[key] = (totals[key] || 0) + Number(value); } catch {}
      }
      usage = totals;
    }
    try { return { result: validateResult(JSON.parse(fs.readFileSync(resultFile, 'utf8'))), metrics: metrics() }; }
    catch (error) { throw new InvalidResponse(error instanceof Error ? error.message : String(error), metrics()); }
  }
  async run(): Promise<number> {
    const lease = new AbortController(), originalSignal = this.signal;
    const stop = () => lease.abort();
    originalSignal?.addEventListener('abort', stop, { once: true });
    if (originalSignal?.aborted) lease.abort();
    this.signal = lease.signal;
    let release: (() => Promise<void>) | undefined;
    try {
      const lane = this.args.lane ?? (this.taskPrefixes.length
        ? 'scope-' + createHash('sha256').update([...this.taskPrefixes].sort().join('\0')).digest('hex').slice(0, 12) : 'main');
      this.control = new RunControl(this.root, lane, this.runDir, action => {
        this.monitorEvent(`runner.${action}_requested`);
        if (action === 'stop') lease.abort();
      });
      await this.control.open();
      release = await acquireTaskLock(this.tasks, error => { this.lockError = error.message; lease.abort(); }, this.args.gitSync || this.args.gitIntegrationBranch ? [] : this.taskPrefixes);
      fs.mkdirSync(this.runDir, { recursive: true });
      this.monitor = attachMonitor({ id: this.control.status.run_id.replaceAll('-', '').slice(0, 24), roadmap: this.root,
        createdAt: now(), readyAt: now(), processState: 'running', roadmapState: 'in_progress', pid: process.pid },
      { taskDirectory: this.tasks, refreshAttention: () => this.refreshMonitorAttention() });
      this.monitorEvent('runner.started');
      if (this.monitor) void flushMonitor(1, this.tasks).catch(() => {});
      // Check adapter controls before claiming any task.
      if (!this.args.worker) buildRunnerInvocation({ client: this.args.client, prompt: 'preflight', workdir: this.root, model: this.args.model, effort: this.args.effort, permissions: this.args.permissions });
      if (this.args.gitSync || this.args.gitIntegrationBranch) {
        this.gitSync = new GitSync(this.root, this.args.gitRepo, [this.runDir, taskLease(this.tasks), taskRegistryLease(this.tasks)], this.runDir, this.signal,
          this.args.gitConflicts === 'worker' ? conflict => this.conflictWorker(conflict) : undefined,
          this.args.gitIntegrationBranch, this.args.gitSync, this.args.gitConflicts, async warning => {
            console.warn(JSON.stringify({ event: 'git_sync_warning', requires_attention: true, ...warning, next_action: 'continue_with_local_commits' }));
            await this.notifications.send('runner.needs_attention', this.root);
          });
        try { await this.gitSync.initialize(); await this.gitSync.requirePath(this.tasks); }
        catch (error) { this.gitSync.failed(error); return await this.finish('git_sync_error', 1); }
      } else await this.cli('validate');
      while (!this.args.rounds || this.rows.length < this.args.rounds) {
        this.control.update({ task: null, round: this.rows.length });
        await this.controlCheckpoint();
        if (this.signal?.aborted) return await this.finish(this.lockError ? 'lock_lost' : 'interrupted', this.lockError ? 1 : 130);
        if (this.gitSync) {
          try {
            await this.gitSync.before(this.rows.length + 1);
            if (fs.readFileSync(this.config, 'utf8') !== this.configText) throw new Error('Git sync changed the runner configuration; restart with the updated configuration');
            await this.cli('validate');
          } catch (error) {
            if (isStorageFailure(error)) throw error;
            this.gitSync.failed(error);
            return await this.finish(this.lockError ? 'lock_lost' : this.signal?.aborted ? 'interrupted' : 'git_sync_error', this.lockError ? 1 : this.signal?.aborted ? 130 : 1);
          }
        }
        this.refreshMonitorAttention();
        const selected = await this.nextTasks();
        const snapshotTasks = await this.refreshQueue();
        if (!selected.length) {
          const remaining = snapshotTasks ?? await this.cliJson('list', '--format', 'json', ...this.filters);
          if (!Array.isArray(remaining)) throw new Error('Unexpected taskmd list response');
          const unfinished = remaining.some(task => this.inScope(task) && !['completed', 'cancelled'].includes(effectiveStatus(task)));
          return await this.finish(unfinished ? 'no_ready_tasks' : 'empty', unfinished ? 2 : 0);
        }
        const id = String(selected[0].id);
        const selectedStatus = effectiveStatus(selected[0]);
        const task = await this.cliJson('get', id, '--exact', '--format', 'json');
        if (task.remote_only || !this.inScope(task) || !['pending', 'in-progress'].includes(selectedStatus) || effectiveStatus(task) !== selectedStatus) { this.skipTask(id, 'claim_conflict'); continue; }
        const { file, relative } = this.taskFile(task.file_path);
        const meta = readTask(file).meta;
        if (meta.status !== selectedStatus) { this.skipTask(id, 'claim_conflict'); continue; }
        let unmetDependency = false;
        for (const dep of meta.dependencies || []) {
          const prerequisite = await this.cliJson('get', String(dep), '--exact', '--format', 'json');
          if (effectiveStatus(prerequisite) !== 'completed') { unmetDependency = true; break; }
        }
        if (unmetDependency) { this.skipTask(id, 'unmet_dependency'); continue; }
        const previousRuns = taskRuns(file), limit = this.taskRunLimit;
        this.updateQueueTaskRuns(id, previousRuns);
        const limitMessage = (runs: number) => `Task run limit reached (${runs}/${limit}). Review required: the task owner must review this task or split it into subtasks that collectively preserve the original scope and acceptance criteria. Retain the run counter; explicitly unblock the task and raise the run limits only if further runs are approved.`;
        if (previousRuns >= limit) {
          const before = contract(file);
          await this.status(id, 'blocked');
          await this.record(file, limitMessage(previousRuns), true);
          await this.cli('validate');
          if (this.gitSync) {
            const acceptedJournal = readTask(file).body.split('\n## Progress').slice(1).join('\n## Progress').trim();
            try {
              await this.gitSync.after(this.rows.length + 1, id, 'blocked', async () => {
                if (!isDeepStrictEqual(contract(file), before) || readTask(file).meta.status !== 'blocked' || taskRuns(file) !== previousRuns || !readTask(file).body.includes(acceptedJournal)) throw new Error('Git integration changed the task run limit handoff');
                await this.cli('validate');
              }, file);
            } catch (error) {
              this.gitSync.failed(error);
              return await this.finish(this.lockError ? 'lock_lost' : this.signal?.aborted ? 'interrupted' : 'git_sync_error', this.lockError ? 1 : this.signal?.aborted ? 130 : 1);
            }
          }
          await this.reportBlocked({ task_id: id, task_path: relative, task_run: previousRuns, task_run_limit: limit, blocked_reason: 'task_run_limit', review_request: limitMessage(previousRuns) });
          continue;
        }
        const before = contract(file), originalTask = fs.readFileSync(file, 'utf8'), count = checks(file), verifiedBefore = verifiedCount(file);
        const previousSession = this.taskSessions.get(id);
        if (previousSession && !isDeepStrictEqual(previousSession.contract, before)) {
          this.taskSessions.delete(id);
          console.log(JSON.stringify({ event: 'task_session_reset', task_id: id, reason: 'task_contract_changed' }));
        }
        if (!/^[\w.-]+$/.test(id) || id === '.' || id === '..') throw new Error('Unsafe task ID');
        if (await this.controlCheckpoint() && this.gitSync) continue;
        if (this.signal.aborted) return await this.finish(this.lockError ? 'lock_lost' : 'interrupted', this.lockError ? 1 : 130);
        if (selectedStatus === 'pending') await this.status(id, 'in-progress');
        let taskRun = previousRuns, clarification: Clarification | undefined;
        while (true) {
          const folder = path.join(this.runDir, `${String(this.rows.length + 1).padStart(3, '0')}-${id}`);
          let attemptFolder = folder;
          fs.mkdirSync(folder);
          let resumeSessionId = clarification?.sessionId || this.taskSessions.get(id)?.id;
          const row: Record<string, any> = { task_id: id, task_path: relative, task_run: ++taskRun, task_run_limit: limit, started_at: now(), round: this.rows.length + 1, client: this.args.worker ? 'custom' : this.args.client, phase: clarification ? 'clarification' : 'execution', session_resumed: !!resumeSessionId };
          this.rows.push(row); console.log(JSON.stringify({ round: row.round, task_id: id, event: 'started', client: row.client }));
          this.control.update({ task: id, round: row.round });
          if (this.monitor) {
            Object.assign(this.monitor.record, { role: 'worker', task: id, iteration: row.round, roadmapState: 'in_progress' });
            this.monitorEvent('runner.turn_starting', { task: id, role: 'worker', activityTitle: meta.title });
          }
          try {
            setTaskRuns(file, row.task_run);
            this.updateQueueTaskRuns(id, row.task_run);
            await this.record(file, `Started round ${row.round}. Evidence: ${folder}`);
            const priorNotes = readTask(file).body.split('\n## Progress').slice(1).join('\n## Progress');
            const deadline = Date.now() + this.args.timeout * 1000;
            let attemptNotes = priorNotes, result!: WorkerResult, status: WorkerResult['status'];
            let blocker: BlockerReview | undefined;
            row.attempts = [];
            for (let continuation = 0; ;) {
              if (this.signal?.aborted) throw new Error('Worker cancelled before continuation');
              const output = await this.worker(file, attemptFolder, clarification, resumeSessionId, deadline, continuation, blocker);
              result = output.result;
              const remaining = Math.max(0, (deadline - Date.now()) / 1000);
              const reason = result.status === 'pending' ? pendingReason(result, remaining, this.args.timeout) : result.status;
              const attempt = { ...output.metrics, result, reason, remaining_seconds: remaining, session_resumed: !!resumeSessionId, folder: attemptFolder, ...(blocker ? { phase: 'blocker_review' } : {}) };
              row.attempts.push(attempt);
              jsonFile(path.join(attemptFolder, 'attempt.json'), attempt);
              Object.assign(row, output.metrics, { elapsed_seconds: Math.round((this.args.timeout - remaining) * 100) / 100 });
              if (!isDeepStrictEqual(contract(file), before) || readTask(file).meta.status !== 'in-progress' || taskRuns(file) !== row.task_run) throw new Error('Worker changed task scope, metadata or runner-owned status/counter');
              status = result.status;
              if (status === 'completed' || status === 'in-review') {
                if (checks(file)[1] || !result.evidence.length) throw new InvalidResponse('Completion requires checked criteria and verification evidence');
                if (this.workflow === 'pr-review') {
                  if (status !== 'in-review' || !readTask(file).meta.pr?.length) throw new InvalidResponse('PR-review work requires in-review and a real linked PR');
                } else if (status !== 'completed') throw new InvalidResponse('Solo work completes directly');
              } else if (!result.next_step.trim()) throw new InvalidResponse('Unfinished work needs a concrete next step or blocker/owner/retry trigger');
              const journal = readTask(file).body.split('\n## Progress').slice(1).join('\n## Progress');
              const newNotes = journal.startsWith(attemptNotes) ? journal.slice(attemptNotes.length) : journal;
              try { row.documentation_check = documentationEvidence(result, newNotes); }
              catch (error) { throw new InvalidResponse(error instanceof Error ? error.message : String(error)); }
              row.pending_reason = reason;
              if (status === 'blocked' && this.args.reviewBlockers && !clarification && !row.blocker_review &&
                  row.task_run < limit && (deadline - Date.now()) / 1000 > handoffReserve(this.args.timeout) + 1) {
                blocker = { folder: attemptFolder, result };
                row.blocker_review = true;
                resumeSessionId = undefined;
                this.taskSessions.delete(id);
                attemptNotes = journal;
                attemptFolder = path.join(folder, 'blocker-review');
                fs.mkdirSync(attemptFolder);
                console.log(JSON.stringify({ event: 'task_blocker_review', task_id: id, task_run: row.task_run }));
                continue;
              }
              blocker = undefined;
              if (status !== 'pending' || reason === 'deadline' || clarification || continuation >= 2) break;
              await this.record(file, `Checkpoint within task run ${row.task_run}: ${result.summary}\nEvidence: ${result.evidence.join('; ')}\nNext: ${result.next_step}\nContinuation reason: ${reason}. Original deadline: ${new Date(deadline).toISOString()}.`);
              if ((deadline - Date.now()) / 1000 <= handoffReserve(this.args.timeout) + Math.min(5, this.args.timeout / 100)) {
                row.pending_reason = 'deadline'; break;
              }
              resumeSessionId = reason === 'early_pending' && this.args.client === 'codex' && !this.args.worker
                ? output.metrics.provider_thread_id || undefined : undefined;
              // A fresh thread really sheds context; resuming the same history does not.
              this.taskSessions.delete(id);
              attemptNotes = readTask(file).body.split('\n## Progress').slice(1).join('\n## Progress');
              attemptFolder = path.join(folder, `continuation-${++continuation}`);
              fs.mkdirSync(attemptFolder);
              console.log(JSON.stringify({ event: 'task_continuation', task_id: id, task_run: row.task_run, continuation, reason, remaining_seconds: remaining, resumed: !!resumeSessionId }));
            }
            const noProgress = status === 'pending' && (verifiedCount(file) <= verifiedBefore || !result.evidence.length);
            Object.assign(row, attemptTotals(row.attempts));
            const journal = readTask(file).body.split('\n## Progress').slice(1).join('\n## Progress');
            const notes = journal.startsWith(priorNotes) ? journal.slice(priorNotes.length) : journal;
            if (status === 'pending' && row.task_run >= limit) {
              status = 'blocked'; row.blocked_reason = 'task_run_limit'; row.review_request = limitMessage(row.task_run);
            } else if (noProgress) row.recovery_reason = 'no_progress';
            await this.record(file, `${status}: ${result.summary}\n\nEvidence: ${result.evidence.join('; ')}\n\nNext: ${result.next_step}`, true, notes);
            if (row.review_request) await this.record(file, row.review_request);
            if (status === 'pending' && !noProgress) {
              row.task_status = 'in-progress';
            } else {
              await this.status(id, status);
            }
            await this.cli('validate');
            Object.assign(row, { status, ended_at: now(), checked_before: count[0], checked_after: checks(file)[0], verified_before: verifiedBefore, verified_after: verifiedCount(file), result });
            if (status === 'pending' && noProgress) {
              this.deferredTasks.add(id);
              row.next_action = 'select_next_task';
              console.log(JSON.stringify({ event: 'task_deferred', task_id: id, reason: 'no_progress', next_action: row.next_action }));
            }
            if (!await this.publishRound(row, folder, file, before)) return await this.finish(this.lockError ? 'lock_lost' : this.signal?.aborted ? 'interrupted' : 'git_sync_error', this.lockError ? 1 : this.signal?.aborted ? 130 : 1);
            if (this.monitor) { this.monitor.state.sessionId = row.provider_thread_id ?? null; this.monitor.record.role = 'worker'; }
            this.monitorEvent('runner.task_result', { task: id, sessionId: row.provider_thread_id ?? null, operation: result.summary, outcome: status, nextRecordedStep: result.next_step, resultObservedAt: row.ended_at, progressVerified: status === 'completed' || status === 'in-review' || row.verified_after > row.verified_before || row.checked_after > row.checked_before });
            if (status === 'pending' && row.pending_reason !== 'reported_context_limit' && this.args.client === 'codex' && !this.args.worker && row.provider_thread_id)
              this.taskSessions.set(id, { id: row.provider_thread_id, contract: before });
            else this.taskSessions.delete(id);
            if (status === 'blocked') await this.reportBlocked(row, folder);
            if (status === 'completed') this.unavailableTasks.clear();
            break;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (error instanceof BlockerPublicationFailure) return await this.finish('storage_error', 1, error);
            if (isStorageFailure(error)) {
              Object.assign(row, { status: 'interrupted', recovery_reason: 'storage_error', error: message, ended_at: now() });
              try { atomicJson(path.join(folder, 'receipt.json'), row); } catch {}
              return await this.finish('storage_error', 1, error);
            }
            if (error instanceof InvalidResponse || error instanceof WorkerFailure) Object.assign(row, error.metrics);
            if (row.attempts) {
              let attempt = row.attempts.at(-1);
              if (attempt?.folder !== attemptFolder) {
                attempt = { folder: attemptFolder, ...(error instanceof InvalidResponse || error instanceof WorkerFailure ? error.metrics : {}) };
                row.attempts.push(attempt);
              }
              attempt.error = message;
              jsonFile(path.join(attemptFolder, 'attempt.json'), attempt);
              Object.assign(row, attemptTotals(row.attempts));
            }
            try { if (fs.existsSync(file)) fs.copyFileSync(file, path.join(attemptFolder, 'rejected-task.md')); }
            catch (e) { row.archival_error = String(e); }
            let intact = false;
            try { intact = isDeepStrictEqual(contract(file), before) && readTask(file).meta.status === 'in-progress' && taskRuns(file) === row.task_run; } catch {}
            if (error instanceof WorkerFailure && intact && !row.archival_error && !this.signal?.aborted && !this.lockError && row.task_run < limit) {
              Object.assign(row, { status: 'pending', recovery_reason: error.kind, error: message, ended_at: now(), next_action: 'select_next_task' });
              this.deferredTasks.add(id);
              await this.record(file, `Worker attempt interrupted: ${message}. Changes are retained and are not assumed verified. Continue from the current files and retained evidence: ${folder}.`, true);
              await this.status(id, 'pending'); await this.cli('validate');
              if (!await this.publishRound(row, folder, file, before)) return await this.finish(this.lockError ? 'lock_lost' : this.signal?.aborted ? 'interrupted' : 'git_sync_error', this.lockError ? 1 : this.signal?.aborted ? 130 : 1);
              if (error.kind !== 'context_limit' && this.args.client === 'codex' && !this.args.worker && row.provider_thread_id)
                this.taskSessions.set(id, { id: row.provider_thread_id, contract: before });
              else this.taskSessions.delete(id);
              console.log(JSON.stringify({ event: 'task_retry', task_id: id, round: row.round, reason: error.kind, next_action: 'select_next_task' }));
              break;
            }
            if (error instanceof InvalidResponse && intact && !row.archival_error && !clarification && !this.signal?.aborted && !this.lockError && row.task_run < limit && (!this.args.rounds || this.rows.length < this.args.rounds)) {
              Object.assign(row, { status: 'invalid_response', error: message, ended_at: now(), next_action: 'clarify_response' });
              jsonFile(path.join(folder, 'receipt.json'), row);
              clarification = { folder: attemptFolder, error: message, ...(this.args.client === 'codex' && !this.args.worker && (row.provider_thread_id || resumeSessionId) ? { sessionId: row.provider_thread_id || resumeSessionId } : {}) };
              console.log(JSON.stringify({ event: 'response_clarification', task_id: id, round: row.round, reason: message, resumed: !!clarification.sessionId, next_action: 'clarify_response' }));
              continue;
            }
            const failure = `Interrupted or invalid result: ${message}. Inspect ${folder} before retrying.`;
            // Preserve the terminal receipt even if reconciliation itself fails.
            let scopeChanged = true;
            try { scopeChanged = !isDeepStrictEqual(contract(file), before); } catch {}
            try {
              if (scopeChanged) {
                fs.writeFileSync(file, originalTask);
              }
            } catch (e) { row.reconciliation_error = String(e); }
            try { await this.status(id, 'blocked'); } catch (e) { row.reconciliation_error = String(e); }
            try {
              setTaskRuns(file, row.task_run);
              this.updateQueueTaskRuns(id, row.task_run);
            } catch (e) { row.counter_error = String(e); }
            try { await this.record(file, failure, true); } catch (e) {
              try { progress(file, failure + ` Worklog write failed: ${e}`); } catch (e) { row.reconciliation_error = String(e); }
            }
            Object.assign(row, { status: 'blocked', blocked_reason: error instanceof InvalidResponse ? 'invalid_response' : 'worker_error', error: message, ended_at: now() });
            this.taskSessions.delete(id);
            if (row.task_run >= limit) {
              row.blocked_reason = 'task_run_limit'; row.review_request = limitMessage(row.task_run);
              try { await this.record(file, row.review_request); } catch (e) { row.reconciliation_error = String(e); }
            }
            jsonFile(path.join(folder, 'receipt.json'), row);
            if (this.lockError || this.signal?.aborted) return await this.finish(this.lockError ? 'lock_lost' : 'interrupted', this.lockError ? 1 : 130);
            try { await this.cli('validate'); } catch (e) { row.reconciliation_error = String(e); }
            jsonFile(path.join(folder, 'receipt.json'), row);
            if (row.reconciliation_error || row.counter_error || row.archival_error) return await this.finish('reconciliation_error', 1);
            if (!await this.publishRound(row, folder, file, before)) return await this.finish(this.lockError ? 'lock_lost' : this.signal?.aborted ? 'interrupted' : 'git_sync_error', this.lockError ? 1 : this.signal?.aborted ? 130 : 1);
            await this.reportBlocked(row, folder);
            break;
          }
        }
      }
      return await this.finish('round_limit', 0);
    } catch (error) {
      if (isStorageFailure(error)) return await this.finish('storage_error', 1, error);
      if (this.control?.status.state !== 'exited' && this.control?.status.revision) this.control.update({ state: 'exited',
        reason: this.lockError ? 'lock_lost' : this.signal?.aborted ? 'interrupted' : 'runner_error',
        exit_code: this.lockError ? 1 : this.signal?.aborted ? 130 : 1, ended_at: now() });
      if (this.monitor && !this.monitor.closed) {
        Object.assign(this.monitor.record, { reason: this.lockError ? 'lock_lost' : this.signal?.aborted ? 'interrupted' : 'runner_error', exitCode: this.lockError ? 1 : this.signal?.aborted ? 130 : 1, endedAt: now(), processState: 'exited', roadmapState: 'stopped' });
        await this.monitor.finish().catch(() => {});
      }
      throw error;
    } finally {
      originalSignal?.removeEventListener('abort', stop);
      try { await this.control?.close(); }
      finally {
        if (release) {
          try { await release(); }
          catch (error) {
            if (!this.lockError && !(this.control?.status.reason === 'storage_error' && isStorageFailure(error))) throw error;
          }
        }
      }
    }
  }
}
