import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { acquirePublisher } from "./monitor-lock.js";
import { flushStored, rememberTerminalAttention, resolvedTerminalAttention } from "./monitor-replay.js";
import { fileURLToPath } from "node:url";
import {
  atomicJson,
  privateDir,
  sanitize,
  type MonitorRun,
} from "./monitor-state.js";
import {
  monitorConfig,
  monitorRoot,
  probe,
  saveMonitorConfig,
  type MonitorConfig,
} from "./monitor-config.js";
const version = JSON.parse(
  fs.readFileSync(
    fileURLToPath(new URL("../package.json", import.meta.url)),
    "utf8",
  ),
).version;
const MAX_BYTES = 1024 * 1024;
const meaningful = new Set([
  "runner.started", "runner.turn_starting", "runner.task_result", "runner.blocked", "runner.stopped", "runner.progress_updated", "runner.paused", "runner.resumed",
]);
export const monitorText = (value: unknown) =>
  sanitize(String(value ?? ""))
    .replace(/rm_[a-f0-9]{16}_[a-f0-9]{64}/g, "[REDACTED]")
    .replace(
      /(?:[A-Za-z]:[\\/]|\/(?:Users|home|private|tmp|var|etc|Volumes|workspace|opt)\/)[^\s,;]*/g,
      "[private path]",
    )
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 256);
const reference = (value: any) =>
  typeof value === "string" ? monitorText(value).slice(0, 128) : null;
const reason = (value: any, fallback = "runner_status") =>
  typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value)
    ? value
    : fallback;
const label = (value: string) => monitorText(path.basename(value));
export function terminalOutcome(record: MonitorRun) {
  if (record.reason === "empty" && record.roadmapState === "complete") return "completed";
  if (record.reason === "round_limit") return record.attentionTasks?.length ? "needs_attention" : "completed";
  if (record.reason === "interrupted") return "cancelled";
  if (["no_ready_tasks", "unmet_dependency", "no_progress"].includes(record.reason ?? "")) return "needs_attention";
  return "failed";
}
export function projectMonitor(
  record: MonitorRun,
  state: any,
  terminal = false,
  now = new Date().toISOString(),
) {
  const role = record.role ?? null;
  const worker = role === "worker";
  const task = reference(record.task);
  const run = {
    kind: "run",
    roadmap_label: monitorText(`Taskmd · ${label(record.roadmap)}`),
    roadmap_state: record.roadmapState,
    wait_reason: reference(record.waitReason),
    reset_at: record.resetAt ?? null,
    deadline: record.deadline ?? null,
    role,
    iteration: record.iteration ?? null,
    task_id: task,
    batch_id: worker ? null : null,
    session_id: reference(state.sessionId),
    source_revision: reference(record.sourceRevision),
    heartbeat_expected: !terminal,
    terminal,
    terminal_outcome: terminal ? terminalOutcome(record) : null,
    exit_code: record.exitCode ?? null,
    reason_code: terminal
      ? reason(record.reason === "stopped" && record.exitCode === 75
        ? state.blockReason ?? record.reason
        : record.reason, "worker_error")
      : null,
    ready_at: record.readyAt ?? null,
    ended_at: record.endedAt ?? (terminal ? now : null),
    last_progress_at: state.lastProgressAt ?? null,
  };
  let text: string;
  let source = "lifecycle";
  if (record.waitReason === "paused") {
    text = "Paused";
  } else if (record.waitReason === "quota") {
    text = "Waiting for quota reset";
    source = "quota_wait";
  } else if (role === "resolver") {
    text = `Resolving a blocker${record.iteration != null ? ` · Iteration ${record.iteration}` : ""}`;
    source = "role";
  } else if (role === "compactor") {
    text = "Compacting the handoff";
    source = "role";
  } else if (worker && state.taskId === task && task && state.title) {
    text = `${state.phase === "verification" ? "Verifying" : "Working on"} ${task} · ${state.title}`;
    source = "selected_task";
  } else if (task) {
    text = `Working on ${task}${record.iteration != null ? ` · Iteration ${record.iteration}` : ""}`;
    source = "task_id";
  } else {
    text = `${terminal ? "Ended" : "Running"}${record.iteration != null ? ` iteration ${record.iteration}` : ""} · ${label(record.roadmap)}`;
  }
  const activity = {
    text: monitorText(text),
    source,
    observed_at: state.activityAt ?? record.createdAt,
    session_id: run.session_id,
    task_id: task,
    batch_id: run.batch_id,
    source_revision: run.source_revision,
  };
  const settled = terminal && ["completed", "cancelled"].includes(run.terminal_outcome ?? "");
  const attention: any[] = (settled ? [] : record.attentionTasks ?? [])
    .slice(0, 100)
    .map((id) => ({
      task_id: reference(id),
      source_identity: reference(id) ?? "run",
      category: "blocker",
      reason_code: reason(record.attentionReasons?.[id], "blocked"),
      requires_attention: true,
      recovering: false,
    }));
  if (!settled && record.roadmapState === "blocked" && attention.length === 0)
    attention.push({
      task_id: null,
      source_identity: reference(state.blockIdentity) ?? "run",
      category: terminal ? "recovery_failed" : "blocker",
      reason_code: reason(state.blockReason, "blocked"),
      requires_attention: true,
      recovering: !terminal && role === "resolver",
    });
  if (terminal && run.reason_code === "git_sync_error")
    attention.push({
      task_id: null,
      source_identity: "terminal",
      category: "review",
      reason_code: run.reason_code,
      requires_attention: true,
      recovering: false,
    });
  else if (
    terminal &&
    ["deferred", "needs_attention"].includes(run.terminal_outcome ?? "") &&
    attention.length === 0
  )
    attention.push({
      task_id: task,
      source_identity: "terminal",
      category: run.terminal_outcome === "deferred" ? "deferred" : "review",
      reason_code: run.reason_code,
      requires_attention: true,
      recovering: false,
    });
  const last = state.lastUpdate;
  const update =
    last &&
    (terminal || (last.task_id === task &&
    last.session_id === run.session_id &&
    last.source_revision === run.source_revision))
      ? {
          text: last.text,
          source: "validated_task_result",
          observed_at: last.observed_at,
          session_id: last.session_id,
          task_id: last.task_id,
          source_revision: last.source_revision,
          outcome: last.outcome,
          ...(last.next_step ? { next_step: last.next_step } : {}),
        }
      : null;
  return {
    protocol_version: 1,
    kind: terminal ? "replay" : "snapshot",
    report_id: randomUUID(),
    source_run_id: record.id,
    report_sequence: ++state.sequence,
    observed_at: now,
    runner_version: version,
    process: {
      pid: record.pid ?? null,
      started_at: record.createdAt,
      state: record.processState,
      platform: process.platform,
      incarnation_id: state.incarnationId ?? null,
    },
    run,
    queue: null,
    activity: terminal ? null : activity,
    last_update: update,
    attention,
    events: [],
    history_gap: Boolean(state.historyGap),
  };
}
type State = {
  version: 1;
  connectionId: string;
  installationId?: string;
  sequence: number;
  events: any[];
  terminal?: any;
  attentionReceipt?: any;
  taskDirectory?: string;
  taskBlockers?: Record<string, string>;
  initial?: any;
  historyGap?: boolean;
  [key: string]: any;
};
function outboxFile(config: MonitorConfig, id: string) {
  if (!/^[a-f0-9]{24}$/.test(id))
    throw new Error("Invalid monitoring run identity");
  return path.join(
    privateDir(path.join(monitorRoot(), "outbox", config.connectionId)),
    `${id}.json`,
  );
}
function load(file: string, config: MonitorConfig): State {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (state.connectionId !== config.connectionId)
      throw new Error("Connection mismatch");
    return state;
  } catch {
    return {
      version: 1,
      connectionId: config.connectionId,
      installationId: config.installationId,
      sequence: 0,
      events: [],
      incarnationId: randomUUID(),
    };
  }
}
function persist(file: string, state: State) {
  while (
    Buffer.byteLength(JSON.stringify(state)) > MAX_BYTES &&
    state.events.length
  ) {
    state.events.shift();
    state.historyGap = true;
  }
  atomicJson(file, state);
}
function saveMonitorConnection(config: MonitorConfig) {
  privateDir(path.join(monitorRoot(), "connections"));
  atomicJson(
    path.join(monitorRoot(), "connections", `${config.connectionId}.json`),
    config,
  );
}
export class MonitorReporter {
  config: MonitorConfig;
  state: State;
  file: string;
  timer: any;
  pending: Promise<void> | null = null;
  closed = false;
  nextAttempt = 0;
  failures = 0;
  lastActivitySend = 0;
  transport: typeof fetch;
  diagnosed = false;
  release: (() => void) | null = null;
  private refreshAttention?: () => void;
  constructor(
    public record: MonitorRun,
    options: {
      config?: MonitorConfig;
      transport?: typeof fetch;
      timers?: boolean;
      taskDirectory?: string;
      refreshAttention?: () => void;
    } = {},
  ) {
    const config = options.config ?? monitorConfig();
    if (!config) throw new Error("Monitoring disabled");
    this.config = config;
    this.transport = options.transport ?? fetch;
    saveMonitorConnection(this.config);
    this.file = outboxFile(this.config, record.id);
    this.release = acquirePublisher(this.file);
    if (!this.release) throw new Error("Publisher already active");
    this.state = load(this.file, this.config);
    this.state.taskDirectory = options.taskDirectory;
    this.refreshAttention = options.refreshAttention;
    this.state.incarnationId = randomUUID();
    this.state.activityAt = new Date().toISOString();
    if (options.timers !== false) {
      this.schedule();
      void this.send();
    }
  }
  schedule() {
    if (this.closed) return;
    this.timer = setTimeout(
      () => {
        void this.send();
        if (this.state.taskDirectory)
          void flushMonitor(1, this.state.taskDirectory).catch(() => {});
        this.schedule();
      },
      60000 * (0.9 + Math.random() * 0.2),
    );
    this.timer.unref?.();
  }
  event(event: any) {
    try {
      const binding = `${event.role ?? this.record.role}|${event.sessionId ?? this.state.sessionId}|${event.task ?? this.record.task}|${event.sourceRevision ?? this.record.sourceRevision}`;
      if (
        event.type === "runner.turn_starting" ||
        (this.state.binding && this.state.binding !== binding)
      ) {
        this.state.title = null;
        this.state.lastUpdate = null;
      }
      if (event.type === "runner.turn_starting") {
        this.state.sessionId = reference(event.sessionId);
        this.state.taskId = reference(event.task);
        this.state.title =
          event.role === "worker" && event.activityTitle
            ? monitorText(event.activityTitle)
            : null;
        this.state.phase = event.activityPhase;
        this.state.activityAt = event.at;
      }
      this.state.binding = binding;
      const activityBinding = JSON.stringify([
        this.record.role,
        this.state.sessionId,
        this.record.task,
        this.record.waitReason,
        this.state.title,
      ]);
      if (this.state.activityBinding !== activityBinding) {
        this.state.activityAt = event.at;
        this.state.activityBinding = activityBinding;
      }
      if (event.type === "runner.blocked") {
        this.state.blockIdentity =
          reference(event.sourceRevision) ?? reference(event.id);
        this.state.blockReason = reason(event.reasonCode, "blocked");
      }
      if (event.type === "runner.task_result" && event.operation) {
        this.state.lastUpdate = {
          text: monitorText(event.operation),
          observed_at: event.resultObservedAt ?? event.at,
          session_id: reference(event.sessionId),
          task_id: reference(event.task),
          source_revision: reference(event.sourceRevision),
          
          outcome: reference(event.outcome) ?? "unknown",
          ...(event.nextRecordedStep
            ? { next_step: monitorText(event.nextRecordedStep) }
            : {}),
        };
      }
      if (event.type === "runner.task_result" && event.progressVerified)
        this.state.lastProgressAt = event.at;
      if (event.type === "runner.progress_updated")
        this.state.lastProgressAt = event.at;
      if (meaningful.has(event.type)) {
        const safe = {
          id: reference(event.id),
          sequence: event.sequence,
          type: event.type,
          observed_at: event.at,
          session_id: reference(event.sessionId),
          task_id: reference(event.task),
          batch_id: reference(event.batch),
          source_revision: reference(event.sourceRevision),
          reason_code: reason(event.reasonCode),
          ...(event.type === "runner.task_result" && event.operation
            ? {
                text: monitorText(event.operation),
                outcome: reference(event.outcome) ?? "unknown",
              }
            : {}),
        };
        this.state.events.push(safe);
        this.state.initial ??= projectMonitor(this.record, this.state);
        persist(this.file, this.state);
        const routine =
          event.type === "runner.task_result" ||
          event.type === "runner.progress_updated";
        if (!routine || Date.now() - this.lastActivitySend >= 16000) {
          this.lastActivitySend = Date.now();
          void this.send();
        }
      }
    } catch {
      /* No event can break roadmap work. */
    }
  }
  changed() {
    this.state.title = null;
    this.state.lastUpdate = null;
    this.state.sessionId = null;
    this.state.taskId = null;
    this.state.activityAt = new Date().toISOString();
    void this.send();
  }
  async send() {
    if (this.pending || Date.now() < this.nextAttempt) return this.pending;
    this.pending = this.deliver()
      .catch(() => {})
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }
  async request(report: any) {
    const body = JSON.stringify(report);
    if (Buffer.byteLength(body) > 65536)
      throw Object.assign(new Error("payload_limit"), { status: 400 });
    const response = await this.transport(this.config.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
      },
      body,
      signal: AbortSignal.timeout(4000),
      redirect: "error",
    });
    if (!response.ok)
      throw Object.assign(new Error("delivery_failed"), {
        status: response.status,
        retryAfter: response.headers.get("retry-after"),
      });
    const accepted = await response.json();
    if (
      this.config.installationId &&
      accepted.installation_id !== this.config.installationId
    )
      throw Object.assign(new Error("installation_mismatch"), { status: 401 });
    return accepted;
  }
  async verify() {
    if (this.config.verified) return;
    const result = await probe(this.config, this.transport);
    if (
      this.state.installationId &&
      this.state.installationId !== result.installation_id
    )
      throw Object.assign(new Error("installation_mismatch"), { status: 401 });
    this.config = {
      ...this.config,
      verified: true,
      installationId: result.installation_id,
    };
    this.state.installationId = result.installation_id;
    saveMonitorConnection(this.config);
    const active = monitorConfig();
    if (active?.connectionId === this.config.connectionId)
      saveMonitorConfig(this.config);
  }
  private persistReport(terminal: boolean) {
    try {
      persist(this.file, this.state);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      // An existing Monitor stream can still receive its terminal snapshot
      // when the outbox cannot allocate space for a write.
      if (!terminal || (code !== "ENOSPC" && code !== "EDQUOT")) throw error;
    }
  }
  async deliver() {
    let terminal = false;
    try {
      await this.verify();
      // Generate a current observation immediately before sending. No live heartbeat backlog.
      if (!this.closed) this.refreshAttention?.();
      const report = this.closed
        ? this.state.terminal
        : projectMonitor(this.record, this.state);
      if (!report) return;
      terminal = report.run.terminal;
      this.state.replayBase = report;
      this.persistReport(terminal);
      await this.request(report);
      delete this.state.initial;
      if (this.state.events.length) {
        const replay: any = {
          ...report,
          kind: "replay",
          report_id: randomUUID(),
          events: [],
        };
        for (const event of this.state.events.slice(0, 32)) {
          const candidate = [...replay.events, event];
          if (
            Buffer.byteLength(
              JSON.stringify({ ...replay, events: candidate }),
            ) > 65536
          )
            break;
          replay.events = candidate;
        }
        if (replay.events.length) {
          await this.request(replay);
          const delivered = new Set(replay.events.map((e: any) => e.id));
          this.state.events = this.state.events.filter(
            (e) => !delivered.has(e.id),
          );
        }
      }
      if (
        report.run.terminal &&
        this.state.terminal?.report_sequence === report.report_sequence &&
        this.state.events.length === 0
      ) {
        rememberTerminalAttention(this.state, report);
        delete this.state.terminal;
        delete this.state.replayBase;
      }
      this.failures = 0;
      this.nextAttempt = 0;
      this.persistReport(terminal);
      this.diagnostic("accepted");
    } catch (error: any) {
      this.failures++;
      let retry =
        error.status === 401 || error.status === 403 || error.status === 400
          ? 900000
          : Math.min(300000, 5000 * 2 ** Math.min(this.failures, 6)) *
            (0.8 + Math.random() * 0.4);
      if (error.retryAfter) {
        const seconds = Number(error.retryAfter);
        const requested = Number.isFinite(seconds)
          ? seconds * 1000
          : Date.parse(error.retryAfter) - Date.now();
        if (Number.isFinite(requested))
          retry = Math.max(retry, Math.min(requested, 3600000));
      }
      this.nextAttempt = Date.now() + retry;
      this.diagnostic(
        error.status === 401 || error.status === 403
          ? "credential_rejected"
          : error.status === 400
            ? "protocol_rejected"
            : "unreachable",
      );
      this.persistReport(terminal);
    }
  }
  diagnostic(result: string) {
    try {
      atomicJson(path.join(monitorRoot(), "delivery.json"), {
        at: new Date().toISOString(),
        result,
      });
    } catch {}
    if (result !== "accepted" && !this.diagnosed) {
      this.diagnosed = true;
      console.error(
        `Taskmd monitoring: ${result}; execution continues. Use monitor status for diagnostics.`,
      );
    }
  }
  async finish() {
    this.closed = true;
    clearTimeout(this.timer);
    this.state.terminal = projectMonitor(this.record, this.state, true);
    try {
      this.persistReport(true);
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          (async () => { await this.pending; this.nextAttempt = 0; await this.send(); })(),
          new Promise(resolve => { timer = setTimeout(resolve, 4500); timer.unref(); }),
        ]);
      } finally { clearTimeout(timer); }
    } finally {
      const release = () => { this.release?.(); this.release = null; };
      if (this.pending) void this.pending.finally(release);
      else release();
    }
  }
}
export function attachMonitor(record: MonitorRun, options?: ConstructorParameters<typeof MonitorReporter>[1]) {
  try {
    if (!monitorConfig()) return null;
    return new MonitorReporter(record, options);
  } catch {
    return null;
  }
}
export function queueRecoveredMonitor(record: MonitorRun) {
  try {
    const config = monitorConfig();
    if (!config) return;
    const file = outboxFile(config, record.id);
    if (!fs.existsSync(file)) return;
    const release = acquirePublisher(file);
    if (!release) return;
    try {
      const state = load(file, config);
      const previous = state.replayBase ?? state.initial;
      if (state.terminal || previous?.source_run_id !== record.id || previous.run.terminal) return;
      state.terminal = projectMonitor({ ...record,
        createdAt: previous.process.started_at, readyAt: previous.run.ready_at,
        role: previous.run.role, task: previous.run.task_id, iteration: previous.run.iteration,
      }, state, true);
      persist(file, state);
    } finally { release(); }
  } catch {
    // The saved run remains available for reconciliation after storage recovers.
  }
}
export async function flushMonitor(maxStreams = 32, taskDirectory?: string) {
  const config = monitorConfig();
  if (!config) return { enabled: false, attempted: 0 };
  if (maxStreams === 1 && !config.verified)
    return { enabled: true, attempted: 0 };
  const dir = path.join(monitorRoot(), "outbox", config.connectionId);
  let attempted = 0;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { enabled: true, attempted };
  }
  for (const name of names.filter((n) => /^[a-f0-9]{24}\.json$/.test(n))) {
    if (attempted >= maxStreams) break;
    let state: State;
    try { state = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); } catch { continue; }
    if (!Array.isArray(state.events)) continue;
    const shouldReconcile = (!taskDirectory || state.taskDirectory === taskDirectory) &&
      resolvedTerminalAttention(state) !== null;
    if (!shouldReconcile && !state.terminal && !state.events.length) continue;
    const report = state.terminal ?? state.replayBase ?? state.initial ?? state.attentionReceipt;
    if (!report) continue;
    // Historical flush uses the stored envelope only. It never claims exited publishers are live.
    await flushStored(config, path.join(dir, name), taskDirectory);
    attempted++;
  }
  return { enabled: true, attempted };
}
