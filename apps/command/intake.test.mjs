import assert from 'node:assert/strict';
import { applyDraft, draftError, missionChoices, newestPublished, placementPreview, proposal, runInput, startError, stepText } from './intake.js';
import { createCommandApi, createFixtureApi } from './api.js';

const document = {
  areas: [{ id: 'support', name: 'Customer support' }, { id: 'engineering', name: 'Engineering' }],
  roles: [{ id: 'developer', name: 'Developer' }],
  missions: [
    { id: 'ship-release', area_id: 'engineering', name: 'Ship a release', success_criteria: ['approval_recorded'], node_requirements: { harnesses: ['codex'] } },
    { id: 'fix-login', area_id: 'support', name: 'Fix a login problem', success_criteria: ['tests_green'] },
    { id: 'no-flow', name: 'Something undefined' }
  ],
  workflows: [
    { id: 'w1', mission_id: 'ship-release', steps: [{ id: 'build', kind: 'agent', role_id: 'developer' }, { id: 'approve', kind: 'gate', gate_id: 'g' }, { id: 'tag', kind: 'action' }] },
    { id: 'w2', mission_id: 'fix-login', steps: [{ id: 'fix', kind: 'agent', role_id: 'developer' }] }
  ],
  gates: [{ id: 'g', policy: 'human-required', required_permissions: ['approval.decide'] }]
};

// The newest published version, drafts aside.
assert.equal(newestPublished([{ definition_version: 5, status: 'draft' }, { definition_version: 3, status: 'published' }, { definition_version: 4, status: 'published' }]), 4);
assert.equal(newestPublished([{ definition_version: 1, status: 'draft' }]), null);

// Words from the goal bring missions forward; one without a workflow cannot be started.
const choices = missionChoices(document, 'Customers can’t LOGIN since yesterday');
assert.deepEqual(choices.map((c) => c.id), ['fix-login', 'ship-release', 'no-flow']);
assert.equal(choices[0].matches, 1);
assert.equal(choices[0].area, 'Customer support');
assert.deepEqual(choices[0].criteria, ['tests green']);
assert.equal(choices[2].startable, false);
assert.equal(missionChoices(document, 'publicação da release')[0].id, 'ship-release', 'accents and case do not matter');
assert.deepEqual(missionChoices(null, 'x'), []);

// Placement, previewed with Command's rules.
const now = Date.parse('2026-12-08T12:00:00Z');
const ago = (s) => new Date(now - s * 1000).toISOString();
const nodes = [
  { nodeId: 'busy', organizationId: 'acme', connected: true, lastSeenAt: ago(5), status: 'online', capacity: { activeRuns: 3 }, harnesses: [{ id: 'codex', installed: true, signedIn: true }] },
  { nodeId: 'idle', organizationId: 'acme', connected: true, lastSeenAt: ago(5), status: 'online', capacity: { activeRuns: 0 }, harnesses: [{ id: 'codex', installed: true }] },
  { nodeId: 'gone', organizationId: 'acme', connected: true, lastSeenAt: ago(600), status: 'online', harnesses: [{ id: 'codex', installed: true }] },
  { nodeId: 'closed', organizationId: 'acme', connected: false, lastSeenAt: ago(5), status: 'online' },
  { nodeId: 'drain', organizationId: 'acme', connected: true, lastSeenAt: ago(5), status: 'draining', harnesses: [{ id: 'codex', installed: true }] },
  { nodeId: 'out', organizationId: 'acme', connected: true, lastSeenAt: ago(5), status: 'online', harnesses: [{ id: 'codex', installed: true, signedIn: false }] },
  { nodeId: 'bare', organizationId: 'acme', connected: true, lastSeenAt: ago(5), status: 'online', harnesses: [{ id: 'codex', installed: false }] },
  { nodeId: 'other-org', organizationId: 'beta', connected: true, lastSeenAt: ago(5), status: 'online' }
];
const preview = placementPreview(nodes, 'acme', ['codex'], { now });
assert.equal(preview.target, 'idle', 'the least busy eligible node');
assert.deepEqual(preview.rows.filter((r) => r.eligible).map((r) => r.nodeId), ['idle', 'busy']);
const why = Object.fromEntries(preview.rows.map((r) => [r.nodeId, r.reasons.join('; ')]));
assert.equal(why.gone, 'offline');
assert.equal(why.closed, 'online but its command connection is closed; does not report codex');
assert.equal(why.drain, 'draining: it takes no new work');
assert.equal(why.out, 'is signed out of codex');
assert.equal(why.bare, 'does not have codex installed');
assert.ok(!('other-org' in why), "another organization's nodes are not candidates");
assert.equal(placementPreview(nodes, 'acme', ['codex'], { now, nodeId: 'busy' }).target, 'busy', "the operator's node");
assert.equal(placementPreview(nodes, 'acme', ['codex'], { now, nodeId: 'drain' }).target, null, 'never another node instead');
assert.equal(placementPreview(nodes, 'acme', [], { now }).rows.find((r) => r.nodeId === 'closed').eligible, false);

assert.match(stepText({ kind: 'agent', role_id: 'developer' }, document), /working as Developer/);
assert.match(stepText({ kind: 'gate', gate_id: 'g' }, document), /until a person \(someone allowed to decide approvals\) approves/);
assert.match(stepText({ kind: 'action' }, document), /does not carry this out/);

// The proposal: what happens, where, the access it takes, and what is missing.
const input = { prompt: 'Cut 2.0', repository: 'https://git.example.org/acme/app.git' };
const ready = proposal({ document, missionId: 'ship-release', input, nodes, organizationId: 'acme', grants: ['node.command', 'organization.read'], now });
assert.equal(ready.ready, true);
assert.deepEqual(ready.problems, []);
assert.deepEqual(ready.steps.map((s) => s.kind), ['agent', 'gate', 'action']);
assert.equal(ready.approvals, 1);
assert.deepEqual(ready.harnesses, ['codex']);
assert.equal(ready.placement.target, 'idle');
assert.deepEqual(ready.access, [
  { capability: 'node.command', has: true, why: 'to start the mission' },
  { capability: 'approval.decide', has: false, why: 'for whoever approves at its gates (not necessarily you)' }
]);

const readOnly = proposal({ document, missionId: 'ship-release', input: {}, nodes, organizationId: 'acme', grants: ['organization.read'], now });
assert.equal(readOnly.ready, false, 'nothing may be submitted');
assert.deepEqual(readOnly.problems, [
  'Say what should be done.',
  'Say which repository the work is in.',
  'You may look but not start missions here: that takes node.command in this organization.'
]);
assert.equal(proposal({ document, missionId: 'no-flow', input, nodes, organizationId: 'acme', grants: ['node.command'], now }).ready, false);
assert.match(proposal({ document: null, missionId: 'x', input, nodes, organizationId: 'acme', grants: ['node.command'], now }).problems[0], /no published definition/);

// No node can take it now: the run would wait, and it still may start.
const waits = proposal({ document, missionId: 'ship-release', input: { ...input, nodeId: 'drain' }, nodes, organizationId: 'acme', grants: ['node.command'], now });
assert.equal(waits.ready, true);
assert.deepEqual(waits.warnings, ['The chosen node drain cannot take it now; the run will wait for it.']);

assert.deepEqual(runInput({ missionId: 'm', repository: ' r ', prompt: ' p ', title: '  ', nodeId: '' }), { missionId: 'm', repository: 'r', prompt: 'p' });
assert.deepEqual(runInput({ missionId: 'm', repository: 'r', prompt: 'p', title: 'T', nodeId: 'n' }), { missionId: 'm', repository: 'r', prompt: 'p', title: 'T', nodeId: 'n' });

assert.match(startError({ status: 403, message: 'x' }), /not allowed.*node\.command/);
assert.match(startError({ status: 422, message: 'mission "x" has no workflow' }), /has no workflow.*Nothing was started/);
assert.match(startError({ status: 503, message: 'down' }), /not answering \(down\)\. Nothing was started/);

// The real API: the definition and the run start, on Command's routes.
const calls = [];
const api = createCommandApi({
  fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/runs')) return { ok: true, status: 201, json: async () => ({ runId: 'run-1' }) };
    return { ok: true, status: 200, json: async () => ({ definition_version: 4, document }) };
  }
});
assert.equal((await api.definition('acme', 4)).document, document);
assert.equal(calls[0].url, '/v1/organizations/acme/definitions/4');
assert.equal((await api.startRun('acme', runInput({ missionId: 'fix-login', ...input }))).runId, 'run-1');
assert.equal(calls[1].url, '/v1/organizations/acme/runs');
assert.equal(calls[1].options.method, 'POST');
assert.deepEqual(JSON.parse(calls[1].options.body), { missionId: 'fix-login', repository: input.repository, prompt: input.prompt });

// The demo console: a definition with missions, and a start it records.
const fixture = createFixtureApi();
const demo = (await fixture.definition('acme', newestPublished(await fixture.definitions('acme')))).document;
assert.ok(missionChoices(demo, 'bug').find((c) => c.id === 'fix-bug').matches > 0);

// Agent-assisted intake drafting (ADR 0028 option 1).
const drafted = applyDraft({
  nodeId: 'node-1',
  status: 'drafted',
  draft: { missionId: 'fix-login', prompt: 'Fix sign-in failure', repository: 'https://git.example.org/acme/app.git', title: 'Fix login', nodeId: 'node-1' }
}, document);
assert.equal(drafted.applied, true);
assert.equal(drafted.missionId, 'fix-login');
assert.deepEqual(drafted.fields, ['missionId', 'prompt', 'repository', 'title', 'nodeId']);
assert.equal(applyDraft({ nodeId: 'node-1', status: 'drafted', draft: { missionId: 'unknown', prompt: 'X' } }, document).applied, false);
assert.equal(applyDraft({ nodeId: 'node-1', status: 'drafted', draft: { missionId: 'no-flow', prompt: 'X' } }, document).applied, false);
assert.equal(applyDraft({ nodeId: 'node-1', status: 'no_mission_fits', reason: 'Nothing fits' }, document).applied, false);
assert.match(draftError({ status: 403 }), /not allowed/i);
assert.match(draftError({ status: 429 }), /too many/i);
assert.match(draftError({ status: 503, message: 'No designated node' }), /No designated node/);
assert.match(draftError({ status: 504 }), /timed out/i);

const draftCalls = [];
const draftApi = createCommandApi({
  fetchImpl: async (url, options) => {
    draftCalls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ nodeId: 'node-1', status: 'drafted', draft: { missionId: 'fix-login', prompt: 'Fix login' } }) };
  }
});
const apiDraft = await draftApi.draftIntake('acme', 'login broken');
assert.equal(apiDraft.status, 'drafted');
assert.equal(draftCalls[0].url, '/v1/organizations/acme/intake/draft');
assert.equal(draftCalls[0].options.method, 'POST');
assert.deepEqual(JSON.parse(draftCalls[0].options.body), { goal: 'login broken' });

assert.equal((await fixture.draftIntake('acme', 'Fix a reported bug')).status, 'drafted');
assert.equal((await fixture.draftIntake('acme', 'Order office coffee')).status, 'no_mission_fits');
assert.ok(missionChoices(demo).some((c) => !c.startable));
await assert.rejects(() => fixture.startRun('acme', { missionId: 'fix-bug' }), /required/);
assert.match((await fixture.startRun('acme', runInput({ missionId: 'fix-bug', ...input }))).runId, /^run-demo-/);

console.log('intake: ok');
