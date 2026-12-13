import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Taskmd Runner Queue', version: '1.0.5' });
const el = id => document.getElementById(id);
const text = (id, value) => { if (el(id).textContent !== value) el(id).textContent = value; };
const readable = value => String(value).replaceAll(/[-_]/g, ' ');
const pageSize = 20;
let runId, page, timer, requestVersion = 0, stopped = false, retry = 2000, lastRows;
let followBatches = true;
const canFollowBatches = () => followBatches && page?.batch_follow !== undefined;

const attentionLabels = { blocked: 'Blocked', 'in-review': 'Awaiting review' };
const blockerDetails = {
  task_run_limit: 'The task reached its run limit. Review the checkpoint before retrying or splitting the task.',
  invalid_response: 'The worker response failed validation. Review the saved task and worker receipt.',
  worker_error: 'The worker failed. Review the saved receipt to decide whether to retry.',
};
const runDetails = {
  empty: 'Batch complete.',
  round_limit: 'Batch reached its round limit.',
  no_ready_tasks: 'Run ended. Remaining tasks may need review, unblocking, or completed dependencies.',
  storage_error: 'Run stopped after a storage error. Check the saved receipts before restarting.',
  git_sync_error: 'Run stopped during Git synchronization. Review the saved handoff before restarting.',
  reconciliation_error: 'Run stopped while reconciling task state. Check the task and saved receipt before restarting.',
  controller_lost: 'The runner controller exited unexpectedly. Check the saved queue and receipts.',
  lock_lost: 'Run stopped after losing its lock. Check the current lane owner before restarting.',
};

async function draftReview(task, button) {
  button.disabled = true;
  text('draft-status', 'Preparing review draft…');
  try {
    const result = await app.sendMessage({ role: 'user', content: [{ type: 'text',
      text: `Review the Taskmd Runner attention item for task ${JSON.stringify(task.id)} in run ${runId}. ` +
        'Use the saved task and runner evidence to explain what needs a decision and what can proceed. Ask before changing the task or run.' }],
    _meta: { 'openai/message': { target: 'active', send: false } } });
    if (result.isError) throw new Error('Review draft declined');
    text('draft-status', 'Review draft added to the chat composer.');
  } catch { text('draft-status', 'Could not open a review draft. Try again or ask Codex to review the task ID.'); }
  finally { button.disabled = false; }
}

function renderTask(task, taskRunLimit) {
  const item = document.createElement('li');
  const row = document.createElement('div');
  row.className = 'task-row';
  const title = document.createElement('span');
  title.textContent = task.title;
  const metadata = [];
  if (task.title !== task.id) metadata.push(task.id);
  if (Number.isSafeInteger(task.task_runs) && Number.isSafeInteger(taskRunLimit)) {
    metadata.push(`${task.task_runs}/${taskRunLimit} runs`);
  }
  if (metadata.length) {
    const details = document.createElement('small');
    details.textContent = metadata.join(' · ');
    title.append(details);
  }
  const status = document.createElement('span');
  status.className = 'task-state';
  const attention = Object.hasOwn(attentionLabels, task.status);
  status.textContent = attention ? attentionLabels[task.status] : task.active ? 'Running' : readable(task.status);
  item.toggleAttribute('data-active', task.active);
  row.append(title, status);
  item.append(row);
  if (attention) {
    item.dataset.attention = task.status;
    const detail = document.createElement('p');
    detail.className = 'task-detail';
    const reason = task.blocker?.reason;
    let blockerDetail = 'Review the task and its last worker handoff to identify what needs unblocking.';
    if (task.blocker?.next_step) blockerDetail = `Worker handoff · ${task.blocker.next_step}`;
    else if (Object.hasOwn(blockerDetails, reason)) blockerDetail = blockerDetails[reason];
    detail.textContent = task.status === 'blocked' ? blockerDetail : 'Review the task handoff and any linked pull request.';
    item.append(detail);
    if (app.getHostCapabilities()?.experimental?.['openai/message']) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Draft review';
      button.setAttribute('aria-label', `Draft review for task ${task.id}`);
      button.dataset.reviewTask = task.id;
      button.addEventListener('click', () => void draftReview(task, button));
      item.append(button);
    }
  }
  return item;
}

function show(queue) {
  page = queue;
  text('state', `${queue.lane} · ${readable(queue.state)}`);
  el('batch-controls').hidden = queue.batch_follow === undefined;
  el('follow-batches').checked = followBatches;
  let batchStatus = '';
  if (canFollowBatches() && queue.state === 'exited') {
    batchStatus = queue.batch_follow === 'ambiguous' ? 'Multiple later batches overlap. Open the batch you want to follow.' :
      'Waiting for the next batch in this checkout…';
  }
  text('batch-status', batchStatus);
  if (!queue.updated_at) {
    text('status', queue.state === 'exited' ? 'No queue snapshot was saved for this run.' : 'Waiting for the first queue snapshot…');
    return;
  }
  el('queue').hidden = false;
  const endReason = Object.hasOwn(runDetails, queue.reason) ? runDetails[queue.reason] : `Run ended · ${readable(queue.reason)}`;
  text('status', queue.state === 'unreachable' ? 'Runner unavailable. Showing the saved queue.' :
    queue.state === 'exited' && queue.reason ? endReason : '');
  const { completed, total } = queue.progress;
  text('progress-label', `${completed} of ${total} tasks completed`);
  text('percentage', total ? `${Math.floor(completed / total * 100)}%` : '');
  el('progress').max = total || 1;
  el('progress').value = completed;
  text('active', queue.active_task ? `Current task ${queue.active_task} · round ${queue.round}` : '');
  const { blocked, in_review: review } = queue.attention ?? { blocked: 0, in_review: 0 };
  const attentionOnly = queue.view === 'attention';
  el('attention').hidden = !blocked && !review && !attentionOnly;
  el('attention-toggle').setAttribute('aria-pressed', String(attentionOnly));
  text('attention-status', [blocked && `${blocked} blocked`, review && `${review} awaiting review`].filter(Boolean).join(' · ') || 'No tasks need attention.');
  const rows = JSON.stringify([queue.task_run_limit, queue.tasks]);
  if (rows !== lastRows) {
    const focusedTask = document.activeElement?.dataset?.reviewTask;
    el('tasks').replaceChildren(...queue.tasks.map(task => renderTask(task, queue.task_run_limit)));
    if (focusedTask) {
      const button = [...el('tasks').querySelectorAll('button')].find(item => item.dataset.reviewTask === focusedTask);
      (button ?? el('attention-toggle')).focus();
    }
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

function schedule(offset, view) {
  clearTimeout(timer);
  if (stopped || document.hidden || !runId) return;
  if (page?.state === 'exited' && !canFollowBatches()) return;
  const interval = page?.state === 'exited' ? Math.max(4000, retry) : retry;
  timer = setTimeout(() => refresh(offset, view), interval);
}

async function refresh(offset = page?.offset ?? 0, view = page?.view ?? 'all') {
  clearTimeout(timer);
  if (stopped || !runId) return;
  const request = ++requestVersion;
  try {
    const follow = page?.state === 'exited' && canFollowBatches();
    const queue = unpack(await app.callServerTool({ name: 'runner_queue', arguments: {
      run_id: runId, offset, limit: pageSize, view, ...(follow ? { follow_batches: true } : {}),
    } }));
    if (!isQueue(queue)) throw new Error('Queue snapshot unavailable');
    if (stopped || request !== requestVersion) return;
    retry = 2000;
    if (runId !== queue.run_id) {
      runId = queue.run_id;
      text('draft-status', '');
    }
    if (view === 'attention' && queue.offset && !queue.tasks.length) {
      const count = (queue.attention?.blocked ?? 0) + (queue.attention?.in_review ?? 0);
      return refresh(Math.max(0, Math.floor((count - 1) / pageSize) * pageSize), view);
    }
    show(queue);
    schedule(queue.offset, queue.view);
    return;
  } catch {
    if (stopped || request !== requestVersion) return;
    retry = Math.min(15000, retry * 2);
    text('status', page?.state !== 'exited' || canFollowBatches() ? 'Queue refresh failed. Retrying…' : 'Page unavailable. Try again.');
  }
  schedule(offset, view);
}

el('attention-toggle').addEventListener('click', () => refresh(0, page.view === 'attention' ? 'all' : 'attention'));
el('follow-batches').addEventListener('change', event => {
  followBatches = event.target.checked;
  show(page);
  void refresh();
});
el('previous').addEventListener('click', () => refresh(Math.max(0, page.offset - pageSize)));
el('next').addEventListener('click', () => { if (page.next_offset !== null) void refresh(page.next_offset); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(timer);
  else schedule(page?.offset ?? 0, page?.view ?? 'all');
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
      followBatches = value.follow_batches ?? (value.state !== 'exited');
      show(value);
      schedule(value.offset, value.view);
    } else {
      followBatches = true;
      page = undefined;
      el('batch-controls').hidden = true;
      el('queue').hidden = true;
      text('state', `${value.lane} · ${readable(value.state)}`);
      text('status', 'Loading queue…');
      void refresh(0);
    }
  } catch { text('status', 'Queue unavailable. Reopen the runner queue to retry.'); }
};
app.onteardown = async () => { stopped = true; clearTimeout(timer); return {}; };
app.connect().then(() => theme(app.getHostContext()), () => text('status', 'Unable to connect to the MCP host.'));
