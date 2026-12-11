import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Taskmd Runner Queue', version: '1.0.2' });
const el = id => document.getElementById(id);
const text = (id, value) => { if (el(id).textContent !== value) el(id).textContent = value; };
const readable = value => String(value).replaceAll(/[-_]/g, ' ');
const pageSize = 20;
let runId, page, timer, requestVersion = 0, stopped = false, retry = 2000, lastRows;

function show(queue) {
  page = queue;
  text('state', `${queue.lane} · ${readable(queue.state)}`);
  if (!queue.updated_at) {
    text('status', queue.state === 'exited' ? 'No queue snapshot was saved for this run.' : 'Waiting for the first queue snapshot…');
    return;
  }
  el('queue').hidden = false;
  text('status', queue.state === 'unreachable' ? 'Runner unavailable. Showing the saved queue.' :
    queue.state === 'exited' && queue.reason ? `Run ended · ${readable(queue.reason)}` : '');
  const { completed, total } = queue.progress;
  text('progress-label', `${completed} of ${total} tasks completed`);
  text('percentage', total ? `${Math.floor(completed / total * 100)}%` : '');
  el('progress').max = total || 1;
  el('progress').value = completed;
  text('active', queue.active_task ? `Current task ${queue.active_task} · round ${queue.round}` : '');
  const rows = JSON.stringify(queue.tasks);
  if (rows !== lastRows) {
    const items = queue.tasks.map(task => {
      const item = document.createElement('li');
      const title = document.createElement('span');
      title.textContent = task.title;
      if (task.title !== task.id) {
        const id = document.createElement('small');
        id.textContent = task.id;
        title.append(id);
      }
      const status = document.createElement('span');
      status.textContent = task.active ? 'Running' : readable(task.status);
      item.toggleAttribute('data-active', task.active);
      item.append(title, status);
      return item;
    });
    el('tasks').replaceChildren(...items);
    lastRows = rows;
  }
  el('navigation').hidden = queue.offset === 0 && queue.next_offset === null;
  el('previous').disabled = queue.offset === 0;
  el('next').disabled = queue.next_offset === null;
  text('pages', queue.tasks.length ? `Tasks ${queue.offset + 1}–${queue.offset + queue.tasks.length}` : 'No tasks on this page');
}

function unpack(result) {
  const value = result.structuredContent ?? JSON.parse(result.content?.find(block => block.type === 'text')?.text ?? '{}');
  if (result.isError || typeof value?.run_id !== 'string') throw new Error('Queue data unavailable');
  return value;
}
const isQueue = value => Boolean(value.progress) && Array.isArray(value.tasks);

function schedule(offset) {
  clearTimeout(timer);
  if (!stopped && !document.hidden && page?.state !== 'exited' && runId) timer = setTimeout(() => refresh(offset), retry);
}

async function refresh(offset = page?.offset ?? 0) {
  clearTimeout(timer);
  if (stopped || !runId) return;
  const request = ++requestVersion;
  try {
    const queue = unpack(await app.callServerTool({ name: 'runner_queue', arguments: { run_id: runId, offset, limit: pageSize } }));
    if (!isQueue(queue)) throw new Error('Queue snapshot unavailable');
    if (stopped || request !== requestVersion) return;
    retry = 2000;
    show(queue);
  } catch {
    if (stopped || request !== requestVersion) return;
    retry = Math.min(15000, retry * 2);
    text('status', page?.state === 'exited' ? 'Page unavailable. Try again.' : 'Queue refresh failed. Retrying…');
  }
  schedule(offset);
}

el('previous').addEventListener('click', () => refresh(Math.max(0, page.offset - pageSize)));
el('next').addEventListener('click', () => { if (page.next_offset !== null) void refresh(page.next_offset); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(timer);
  else if (page?.state !== 'exited') schedule(page?.offset ?? 0);
});

function theme(context) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}
app.onhostcontextchanged = theme;
app.ontoolresult = result => {
  try {
    const value = unpack(result);
    runId = value.run_id;
    if (isQueue(value)) {
      show(value);
      schedule(value.offset);
    } else {
      text('state', `${value.lane} · ${readable(value.state)}`);
      void refresh(0);
    }
  } catch { text('status', 'Queue unavailable. Reopen the runner queue to retry.'); }
};
app.onteardown = async () => { stopped = true; clearTimeout(timer); return {}; };
app.connect().then(() => theme(app.getHostContext()), () => text('status', 'Unable to connect to the MCP host.'));
