import assert from 'node:assert/strict';
import { activityEntryFromEvent, buildActivityTree, orderedActivityEntries, renderActivityTree, safeArtifactHref } from './activity.js';
import { activityForEvent, createMissionApi, loadRunActivity } from './mission.js';

const base = { schemaVersion: 'v1', missionId: 'ship', runId: 'run-1', agentId: 'planner', roleId: 'lead', summary: '' };
let n = 0;
const entry = (activity, { nodeId = 'node-a', cursor, eventId } = {}) => {
  n += 1;
  return { cursor: cursor ?? n, eventId: eventId ?? `e${n}`, sequence: n, nodeId, occurredAt: '2026-11-04T10:00:00Z', activity: { ...base, activityId: `a${n}`, ...activity } };
};

// A multi-agent tree: a lead task delegates to a coder, whose sub-task runs
// tools, publishes an artifact and returns its result.
n = 0;
const multi = [
  entry({ type: 'plan_created', summary: 'Plan: implement and review' }),
  entry({ type: 'task_created', taskId: 't-lead', taskName: 'Ship the change', status: 'running' }),
  entry({ type: 'delegated', taskId: 't-lead', delegationId: 'd1', toAgentId: 'coder', toRoleId: 'implementer', summary: 'Implement the endpoint' }),
  entry({ type: 'task_created', taskId: 't-code', parentTaskId: 't-lead', taskName: 'Implement', status: 'pending', agentId: 'coder', roleId: 'implementer' }, { nodeId: 'node-b' }),
  entry({ type: 'tool_started', taskId: 't-code', toolCallId: 'c1', toolName: 'shell', agentId: 'coder', roleId: 'implementer' }, { nodeId: 'node-b' }),
  entry({ type: 'tool_progress', taskId: 't-code', toolCallId: 'c1', toolName: 'shell', progress: 40, agentId: 'coder', roleId: 'implementer' }, { nodeId: 'node-b' }),
  entry({ type: 'tool_completed', taskId: 't-code', toolCallId: 'c1', toolName: 'shell', agentId: 'coder', roleId: 'implementer' }, { nodeId: 'node-b' }),
  entry({ type: 'artifact_available', taskId: 't-code', artifacts: [{ artifactId: 'notes', mediaType: 'text/markdown', byteLength: 2048, sha256: 'a'.repeat(64), uri: 'https://example.org/notes.md' }] }, { nodeId: 'node-b' }),
  entry({ type: 'task_completed', taskId: 't-code', agentId: 'coder', roleId: 'implementer' }, { nodeId: 'node-b' }),
  entry({ type: 'result_returned', taskId: 't-lead', delegationId: 'd1', fromAgentId: 'coder', summary: 'Endpoint added' })
];
const tree = buildActivityTree(multi);
assert.equal(tree.count, 10);
assert.deepEqual(tree.nodes, ['node-a', 'node-b']);
assert.equal(tree.root.plans.length, 1, 'a plan without a task belongs to the run');
assert.deepEqual(tree.root.children.map((t) => t.taskId), ['t-lead']);
const lead = tree.tasks.get('t-lead');
assert.deepEqual(lead.children.map((t) => t.taskId), ['t-code'], 'the sub-task hangs under its parent');
assert.equal(lead.delegations.get('d1').returned, true);
assert.equal(lead.delegations.get('d1').returnedBy, 'coder');
const code = tree.tasks.get('t-code');
assert.equal(code.status, 'completed');
assert.equal(code.tools.get('c1').state, 'completed');
assert.equal(code.artifacts.get('notes').removed, false);
const html = renderActivityTree(tree);
assert.match(html, /Ship the change/);
assert.match(html, /Delegated<\/span> to <strong>coder as implementer<\/strong>/);
assert.match(html, /result returned by coder/);
assert.match(html, /href="https:\/\/example.org\/notes.md" target="_blank" rel="noopener noreferrer"/);
assert.match(html, /2\.0 KiB/);
assert.doesNotMatch(html, /pause|resume/i, 'no controls the contract does not support');

// Retries: a later attempt keeps the task's identity and counts the earlier one.
n = 0;
const retried = buildActivityTree([
  entry({ type: 'task_created', taskId: 't1', taskName: 'Build', status: 'running', attempt: 1 }),
  entry({ type: 'task_failed', taskId: 't1', attempt: 1 }),
  entry({ type: 'task_status_changed', taskId: 't1', status: 'running', attempt: 2 }),
  entry({ type: 'task_completed', taskId: 't1', attempt: 2 })
]);
assert.equal(retried.tasks.size, 1);
assert.equal(retried.tasks.get('t1').attempt, 2);
assert.deepEqual(retried.tasks.get('t1').attempts, [{ attempt: 1, status: 'failed' }]);
assert.equal(retried.tasks.get('t1').status, 'completed');
assert.match(renderActivityTree(retried), /attempt 2 · 1 earlier attempt/);

// Duplicate and replayed delivery: one entry per eventId, in log order.
n = 0;
const first = entry({ type: 'task_created', taskId: 't1', taskName: 'Build', status: 'running' }, { cursor: 5, eventId: 'dup' });
const second = entry({ type: 'task_completed', taskId: 't1' }, { cursor: 6, eventId: 'later' });
const replayedTwice = [second, first, { ...first }, { ...second }];
assert.deepEqual(orderedActivityEntries(replayedTwice).map((e) => e.eventId), ['dup', 'later']);
assert.equal(buildActivityTree(replayedTwice).count, 2);
assert.equal(buildActivityTree(replayedTwice).tasks.get('t1').status, 'completed');

// Unknown variants: another schema version or a newer type is counted, never shaped.
n = 0;
const unknown = buildActivityTree([
  entry({ type: 'task_created', taskId: 't1', taskName: 'Build', status: 'running' }),
  entry({ type: 'task_paused', taskId: 't1' }),
  entry({ type: 'task_created', taskId: 't2', taskName: 'Ghost', status: 'running', schemaVersion: 'v2' })
]);
assert.equal(unknown.tasks.size, 1);
assert.equal(unknown.tasks.get('t1').status, 'running');
assert.equal(unknown.unknown.length, 2);
assert.match(renderActivityTree(unknown), /2 entries this console cannot read are not shown: task_paused, task_created \(v2\)/);

// A task reported only through its tools still appears, labelled as such; a
// missing or cyclic parent leaves tasks at the top instead of losing them.
n = 0;
const partial = buildActivityTree([
  entry({ type: 'tool_started', taskId: 'orphan', toolCallId: 'c', toolName: 'grep' }),
  entry({ type: 'task_created', taskId: 'x', parentTaskId: 'y', taskName: 'X', status: 'running' }),
  entry({ type: 'task_created', taskId: 'y', parentTaskId: 'x', taskName: 'Y', status: 'running' }),
  entry({ type: 'task_created', taskId: 'z', parentTaskId: 'missing', taskName: 'Z', status: 'running' })
]);
assert.deepEqual(partial.root.children.map((t) => t.taskId).sort(), ['orphan', 'x', 'y', 'z']);
assert.match(renderActivityTree(partial), /Task orphan.*creation not reported/s);

// Artifact removal marks the artifact removed and drops its link.
n = 0;
const removed = buildActivityTree([
  entry({ type: 'artifact_available', artifacts: [{ artifactId: 'r', mediaType: 'text/plain', byteLength: 3, sha256: 'b'.repeat(64), uri: 'https://example.org/r' }] }),
  entry({ type: 'artifact_removed', artifactId: 'r' })
]);
assert.equal(removed.root.artifacts.get('r').removed, true);
assert.doesNotMatch(renderActivityTree(removed), /href=/);

// Safe rendering: node-supplied text is escaped and only https links open.
n = 0;
const hostile = renderActivityTree(buildActivityTree([
  entry({ type: 'task_created', taskId: 't<1>', taskName: '<img src=x onerror=alert(1)>', status: 'running', agentId: '"><script>x</script>' }),
  entry({ type: 'artifact_available', taskId: 't<1>', artifacts: [{ artifactId: 'a"b', mediaType: 'text/html', byteLength: 1, sha256: 'c'.repeat(64), uri: 'artifact://node-a/a/1' }] }),
  entry({ type: 'tool_started', taskId: 't<1>', toolCallId: 'c', toolName: '</strong><b>', summary: "it's & <done>" })
]));
assert.doesNotMatch(hostile, /<img|<script|<\/strong><b>/);
assert.match(hostile, /&lt;img src=x onerror=alert\(1\)&gt;/);
assert.match(hostile, /it&#39;s &amp; &lt;done&gt;/);
assert.doesNotMatch(hostile, /href=/, 'artifact:// is not a link');
assert.equal(safeArtifactHref('javascript:alert(1)'), '');
assert.equal(safeArtifactHref('http://example.org/x'), '');
assert.equal(safeArtifactHref('https://example.org/x'), 'https://example.org/x');

// Live events become the same entries as the activity endpoint returns.
const live = activityEntryFromEvent(42, { eventType: 'execution.activity', eventId: 'e42', sequence: 9, nodeId: 'node-a', occurredAt: 't', data: { activity: { ...base, activityId: 'x', type: 'task_created', taskId: 't', taskName: 'T', status: 'running' } } });
assert.deepEqual({ cursor: live.cursor, eventId: live.eventId, sequence: live.sequence, nodeId: live.nodeId }, { cursor: 42, eventId: 'e42', sequence: 9, nodeId: 'node-a' });
assert.equal(activityEntryFromEvent(1, { eventType: 'mission.run.completed', data: {} }), null);
assert.equal(activityEntryFromEvent(1, { eventType: 'execution.activity', data: {} }), null);

// The run timeline names typed activity by its type.
assert.equal(activityForEvent({ eventType: 'execution.activity', data: { activity: { type: 'delegated', summary: 'to coder' } } }).title, 'Delegated');
assert.equal(activityForEvent({ eventType: 'execution.activity', data: { activity: { type: 'tool_failed', toolName: 'shell' } } }).tone, 'error');
assert.equal(activityForEvent({ eventType: 'execution.activity', data: { activity: { type: 'brand_new' } } }).title, 'Unrecognized activity');

// Loading: pages follow `next`; an older Command (404) means no capability;
// a refusal is thrown for the workspace to explain.
const pages = [
  { activities: Array.from({ length: 2 }, (_, i) => ({ cursor: i + 1 })), next: 2, freshness: 'fresh' },
  { activities: [{ cursor: 3 }], next: 3, freshness: 'degraded', historyGap: { kind: 'unverified_legacy_prefix', throughSequence: 7 } }
];
const afters = [];
const loaded = await loadRunActivity({ activity: async (_org, _run, after) => { afters.push(after); return pages[afters.length - 1]; } }, 'acme', 'run-1', { limit: 2 });
assert.deepEqual(afters, [0, 2]);
assert.equal(loaded.available, true);
assert.equal(loaded.activities.length, 3);
assert.equal(loaded.freshness, 'degraded');
assert.equal(loaded.historyGap.throughSequence, 7);
assert.equal(loaded.truncated, false);
const httpError = (status) => Object.assign(new Error(`status ${status}`), { status });
assert.deepEqual(await loadRunActivity({ activity: async () => { throw httpError(404); } }, 'acme', 'run-1'), { available: false, activities: [], next: 0, truncated: false });
await assert.rejects(loadRunActivity({ activity: async () => { throw httpError(403); } }, 'acme', 'run-1'), { status: 403 });
const capped = await loadRunActivity({ activity: async (_o, _r, after) => ({ activities: [{ cursor: after + 1 }], next: after + 1 }) }, 'acme', 'run-1', { limit: 1, maxPages: 3 });
assert.equal(capped.truncated, true);
assert.equal(capped.activities.length, 3);

// The endpoint is organization-scoped and sent with the operator's session.
const calls = [];
const api = createMissionApi({ fetchImpl: async (url, options) => { calls.push({ url, options }); return { ok: true, status: 200, json: async () => ({ activities: [], next: 0 }) }; } });
await api.activity('ac me', 'run/1', 5);
assert.equal(calls[0].url, '/v1/organizations/ac%20me/runs/run%2F1/activity?after=5&limit=1000');
assert.equal(calls[0].options.credentials, 'same-origin');

console.log('validated typed agent activity: trees, retries, replay, unknown variants, capability, access and safe rendering');
