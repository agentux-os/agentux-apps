// Typed AUXP execution activity (execution.activity.v1) as an inspectable
// tree: the run's tasks and their sub-tasks, with each one's tool calls,
// delegations and handoffs, and the artifacts it published. Built only from
// what nodes reported: nothing is inferred from run status, narration or
// tool names, and raw tool input/output never reaches this view (the
// contract does not carry it).

const KNOWN_TYPES = new Set([
  'plan_created', 'task_created', 'task_status_changed', 'tool_started', 'tool_progress', 'tool_completed', 'tool_failed',
  'task_assigned', 'delegated', 'handoff', 'result_returned', 'task_completed', 'task_failed', 'artifact_available', 'artifact_removed'
]);

const TYPE_LABEL = {
  plan_created: 'Plan created', task_created: 'Task created', task_status_changed: 'Task status changed',
  tool_started: 'Tool started', tool_progress: 'Tool progress', tool_completed: 'Tool completed', tool_failed: 'Tool failed',
  task_assigned: 'Task assigned', delegated: 'Delegated', handoff: 'Handed off', result_returned: 'Result returned',
  task_completed: 'Task completed', task_failed: 'Task failed', artifact_available: 'Artifact available', artifact_removed: 'Artifact removed'
};

const TYPE_TONE = {
  tool_failed: 'error', task_failed: 'error', task_completed: 'success', tool_completed: 'success', result_returned: 'success',
  artifact_removed: 'muted'
};

/** A human label for one activity type; unknown types are named, not guessed. */
export function activityTypeLabel(type) {
  return TYPE_LABEL[type] || 'Unrecognized activity';
}

export function activityTypeTone(type) {
  return TYPE_TONE[type] || (KNOWN_TYPES.has(type) ? 'info' : 'muted');
}

/** A live `execution.activity` event as the activity endpoint shapes it; null for any other event. */
export function activityEntryFromEvent(cursor, event = {}) {
  const activity = event.data?.activity;
  if (event.eventType !== 'execution.activity' || !activity || typeof activity !== 'object') return null;
  return { cursor: Number(cursor) || 0, eventId: event.eventId, sequence: Number(event.sequence) || 0, nodeId: event.nodeId || '', occurredAt: event.occurredAt || '', activity };
}

/** At-least-once delivery: one entry per eventId, in Command's durable log order. */
export function orderedActivityEntries(entries = []) {
  const unique = new Map();
  for (const entry of entries) {
    if (!entry?.activity) continue;
    const key = entry.eventId || `${entry.nodeId}:${entry.sequence}:${entry.activity.activityId}`;
    if (!unique.has(key)) unique.set(key, entry);
  }
  return [...unique.values()].sort((a, b) => (Number(a.cursor) || 0) - (Number(b.cursor) || 0) ||
    String(a.nodeId).localeCompare(String(b.nodeId)) || (Number(a.sequence) || 0) - (Number(b.sequence) || 0));
}

const owner = () => ({ plans: [], tools: new Map(), delegations: new Map(), artifacts: new Map(), children: [] });

/**
 * The run's activity as a tree. `root` holds what no task owns; `unknown`
 * lists entries this console cannot read (another schema version or a type
 * added after it), which are counted but never shaped into tasks.
 */
export function buildActivityTree(entries = []) {
  const ordered = orderedActivityEntries(entries);
  const root = owner();
  const tasks = new Map();
  const unknown = [];
  const nodes = new Set();

  const taskOf = (taskId, nodeId) => {
    let task = tasks.get(taskId);
    if (!task) {
      task = { ...owner(), taskId, name: '', status: '', attempt: 1, attempts: [], parentTaskId: '', agentId: '', roleId: '', nodeId, reportedCreation: false };
      tasks.set(taskId, task);
    }
    return task;
  };

  for (const entry of ordered) {
    const { activity, nodeId } = entry;
    if (nodeId) nodes.add(nodeId);
    if (activity.schemaVersion !== 'v1' || !KNOWN_TYPES.has(activity.type)) {
      unknown.push({ cursor: entry.cursor, type: String(activity.type || 'unknown'), schemaVersion: String(activity.schemaVersion || ''), nodeId });
      continue;
    }
    const target = activity.taskId ? taskOf(activity.taskId, nodeId) : root;
    if (activity.taskId) {
      if (activity.agentId && !target.agentId) target.agentId = activity.agentId;
      if (activity.roleId && !target.roleId) target.roleId = activity.roleId;
      const attempt = Number(activity.attempt) || 0;
      if (attempt > target.attempt) {
        target.attempts.push({ attempt: target.attempt, status: target.status || 'not reported' });
        target.attempt = attempt;
      }
    }
    switch (activity.type) {
      case 'plan_created':
        target.plans.push({ summary: activity.summary, agentId: activity.agentId, at: entry.occurredAt });
        break;
      case 'task_created':
        target.reportedCreation = true;
        target.name = activity.taskName;
        target.status = activity.status;
        if (activity.parentTaskId) target.parentTaskId = activity.parentTaskId;
        target.agentId = activity.agentId;
        target.roleId = activity.roleId;
        break;
      case 'task_status_changed':
        target.status = activity.status;
        break;
      case 'task_completed':
        target.status = 'completed';
        break;
      case 'task_failed':
        target.status = 'failed';
        break;
      case 'tool_started':
      case 'tool_progress':
      case 'tool_completed':
      case 'tool_failed': {
        const tool = target.tools.get(activity.toolCallId) || { toolCallId: activity.toolCallId, name: activity.toolName, state: 'running', progress: null, summary: '' };
        tool.name = activity.toolName || tool.name;
        tool.state = { tool_started: 'running', tool_progress: 'running', tool_completed: 'completed', tool_failed: 'failed' }[activity.type];
        if (activity.type === 'tool_progress') tool.progress = activity.progress;
        if (activity.summary) tool.summary = activity.summary;
        target.tools.set(activity.toolCallId, tool);
        break;
      }
      case 'task_assigned':
      case 'delegated':
      case 'handoff': {
        const delegation = target.delegations.get(activity.delegationId) || { delegationId: activity.delegationId, returned: false };
        Object.assign(delegation, { kind: activity.type, fromAgentId: activity.agentId, toAgentId: activity.toAgentId, toRoleId: activity.toRoleId, summary: activity.summary });
        target.delegations.set(activity.delegationId, delegation);
        break;
      }
      case 'result_returned': {
        const delegation = target.delegations.get(activity.delegationId) || { delegationId: activity.delegationId, kind: 'delegated' };
        Object.assign(delegation, { returned: true, returnedBy: activity.fromAgentId, result: activity.summary });
        target.delegations.set(activity.delegationId, delegation);
        break;
      }
      case 'artifact_available':
        for (const artifact of activity.artifacts || []) target.artifacts.set(artifact.artifactId, { ...artifact, removed: false });
        break;
      case 'artifact_removed':
        for (const holder of [root, ...tasks.values()]) {
          const artifact = holder.artifacts.get(activity.artifactId);
          if (artifact) artifact.removed = true;
        }
        break;
    }
  }

  // Parent links. A parent that was never reported, or one that would close
  // a cycle, leaves the task at the top of the tree.
  const top = [];
  for (const task of tasks.values()) {
    let parent = task.parentTaskId ? tasks.get(task.parentTaskId) : null;
    const seen = new Set([task.taskId]);
    for (let walk = parent; walk; walk = walk.parentTaskId ? tasks.get(walk.parentTaskId) : null) {
      if (seen.has(walk.taskId)) { parent = null; break; }
      seen.add(walk.taskId);
    }
    if (parent) parent.children.push(task); else top.push(task);
  }
  root.children = top;
  return { root, tasks, unknown, count: ordered.length, nodes: [...nodes].sort() };
}

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const words = (value) => String(value || '').replace(/[_-]+/g, ' ');

function size(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

/** Only https links open; artifact:// and anything else stay text. */
export function safeArtifactHref(uri) {
  try {
    const parsed = new URL(String(uri));
    return parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

const who = (agentId, roleId) => [agentId, roleId && `as ${roleId}`].filter(Boolean).join(' ');
const chip = (state) => String(state || 'unknown').replace(/[^a-z0-9-]+/gi, '-').toLowerCase();

function renderOwner(item) {
  const parts = [];
  if (item.plans.length) {
    parts.push(`<ul class="activity-items">${item.plans.map((plan) => `<li><span class="activity-kind">Plan</span> ${esc(plan.summary || 'No summary reported')}${plan.agentId ? ` <small>${esc(plan.agentId)}</small>` : ''}</li>`).join('')}</ul>`);
  }
  if (item.tools.size) {
    parts.push(`<ul class="activity-items">${[...item.tools.values()].map((tool) => {
      const progress = tool.state === 'running' && tool.progress !== null ? ` ${esc(tool.progress)}%` : '';
      return `<li><span class="activity-kind">Tool</span> <strong>${esc(tool.name)}</strong> <span class="activity-chip chip-${chip(tool.state)}">${esc(words(tool.state))}${progress}</span>${tool.summary ? ` <small>${esc(tool.summary)}</small>` : ''}</li>`;
    }).join('')}</ul>`);
  }
  if (item.delegations.size) {
    parts.push(`<ul class="activity-items">${[...item.delegations.values()].map((d) => {
      const kind = { task_assigned: 'Assigned', delegated: 'Delegated', handoff: 'Handed off' }[d.kind] || 'Delegated';
      const to = who(d.toAgentId, d.toRoleId) || 'an agent not reported';
      const state = d.returned
        ? `<span class="activity-chip chip-completed">result returned${d.returnedBy ? ` by ${esc(d.returnedBy)}` : ''}</span>`
        : '<span class="activity-chip chip-running">waiting for result</span>';
      return `<li><span class="activity-kind">${esc(kind)}</span> to <strong>${esc(to)}</strong> ${state}${d.summary ? ` <small>${esc(d.summary)}</small>` : ''}${d.result ? ` <small>${esc(d.result)}</small>` : ''}</li>`;
    }).join('')}</ul>`);
  }
  if (item.artifacts.size) {
    parts.push(`<ul class="activity-items">${[...item.artifacts.values()].map((a) => {
      const href = a.removed ? '' : safeArtifactHref(a.uri);
      const name = href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(a.artifactId)}</a>` : `<strong>${esc(a.artifactId)}</strong>`;
      return `<li><span class="activity-kind">Artifact</span> ${name} <small>${esc(a.mediaType)} · ${esc(size(a.byteLength))} · sha256 ${esc(String(a.sha256 || '').slice(0, 12))}${a.removed ? ' · removed' : ''}</small></li>`;
    }).join('')}</ul>`);
  }
  if (item.children.length) parts.push(`<ul class="activity-tree" role="list">${item.children.map(renderTask).join('')}</ul>`);
  return parts.join('');
}

function renderTask(task) {
  const name = task.name || `Task ${task.taskId}`;
  const status = task.status || 'not reported';
  const retries = task.attempts.length ? ` · ${task.attempts.length} earlier ${task.attempts.length === 1 ? 'attempt' : 'attempts'}` : '';
  const meta = [who(task.agentId, task.roleId), `attempt ${task.attempt}${retries}`, task.nodeId, !task.reportedCreation && 'creation not reported'].filter(Boolean).join(' · ');
  return `<li class="activity-task"><details open data-task="${esc(task.taskId)}"><summary><strong>${esc(name)}</strong> <span class="activity-chip chip-${chip(status)}">${esc(words(status))}</span> <small>${esc(meta)}</small></summary>${renderOwner(task) || '<p class="subtle">No tool calls, delegations or artifacts reported for this task.</p>'}</details></li>`;
}

/** The tree as HTML; every value that came from a node goes through esc(). */
export function renderActivityTree(tree) {
  const runLevel = renderOwner({ ...tree.root, children: [] });
  const tasks = tree.root.children.length ? `<ul class="activity-tree" role="list">${tree.root.children.map(renderTask).join('')}</ul>` : '';
  const kinds = [...new Set(tree.unknown.map((u) => `${u.type}${u.schemaVersion && u.schemaVersion !== 'v1' ? ` (${u.schemaVersion})` : ''}`))].join(', ');
  const unknown = tree.unknown.length
    ? `<p class="subtle">${tree.unknown.length} ${tree.unknown.length === 1 ? 'entry this console cannot read is' : 'entries this console cannot read are'} not shown: ${esc(kinds)}.</p>`
    : '';
  return `${runLevel ? `<div class="activity-run"><h3>Run level</h3>${runLevel}</div>` : ''}${tasks}${unknown}`;
}
