import fs from 'node:fs';
import path from 'node:path';
import { atomicJson, privateDir, registryRoot, sanitize } from './monitor-state.js';

export const controlRoot = () => process.env.TASKMD_RUNNER_CONTROL_DIR || path.join(registryRoot(), 'control');
export const validRunId = (id: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
export const eventsRoot = () => path.join(controlRoot(), 'events');
const queueFile = (id: string) => path.join(controlRoot(), 'queues', `${id}.json`);
const eventFile = (id: string, sequence: number) => path.join(eventsRoot(), `${id}.${sequence}.json`);
export const eventUri = (id: string) => `taskmd-runner://runs/${id}/events`;
export function eventRunId(uri: string) {
  const match = /^taskmd-runner:\/\/runs\/([^/]+)\/events$/.exec(uri);
  return match && validRunId(match[1]) ? match[1] : undefined;
}

export interface QueueTask { id: string; title: string; status: string; task_runs?: number; blocker?: { reason: string; next_step?: string } }
export interface QueueSnapshot { updated_at: string; tasks: QueueTask[]; task_run_limit?: number }
export interface BlockerEvent {
  type: 'task.blocked'; run_id: string; sequence: number; occurred_at: string; task_id: string; reason: string;
}

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export const readQueue = (id: string) => readJson<QueueSnapshot>(queueFile(id));

export function saveQueue(id: string, tasks: Iterable<QueueTask>, task_run_limit?: number) {
  const file = queueFile(id);
  if (!fs.existsSync(path.dirname(file))) privateDir(path.dirname(file));
  atomicJson(file, { updated_at: new Date().toISOString(), tasks: [...tasks], task_run_limit } satisfies QueueSnapshot);
}

export function saveBlocker(id: string, sequence: number, task: string, reason: string) {
  if (!fs.existsSync(eventsRoot())) privateDir(eventsRoot());
  atomicJson(eventFile(id, sequence), { type: 'task.blocked', run_id: id, sequence, occurred_at: new Date().toISOString(),
    task_id: sanitize(task).slice(0, 256), reason: sanitize(reason).slice(0, 100) } satisfies BlockerEvent);
}

export function readEvents(id: string, after: number, limit: number) {
  const events: BlockerEvent[] = [];
  for (let sequence = after + 1; events.length < limit; sequence++) {
    const event = readJson<BlockerEvent>(eventFile(id, sequence));
    if (!event) break;
    events.push(event);
  }
  const next_after = events.at(-1)?.sequence ?? after;
  return { events, next_after, has_more: fs.existsSync(eventFile(id, next_after + 1)) };
}

export function latestEventSequence(id: string) {
  // The journal is contiguous. Find its head without scanning unrelated runs or reading receipts.
  let low = 0, high = 1;
  while (fs.existsSync(eventFile(id, high))) { low = high; high *= 2; }
  while (high - low > 1) {
    const middle = Math.floor((high + low) / 2);
    if (fs.existsSync(eventFile(id, middle))) low = middle;
    else high = middle;
  }
  return low;
}
