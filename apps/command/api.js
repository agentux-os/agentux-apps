// The AgentUX Command operator API, as the fleet console uses it: nodes and
// what they report, enrollment, and commands to one node or many.

async function readJSON(response) {
  try { return await response.json(); } catch { return null; }
}

/** The commands an operator may send a node (AUXP command → node). */
export const NODE_COMMANDS = ['run.snapshot', 'run.cancel', 'request.resolve', 'bus.post', 'harness.list', 'harness.test', 'limits.clear', 'preferences.set', 'run.start'];

export function createCommandApi({ fetchImpl = fetch } = {}) {
  const request = async (path, options = {}) => {
    const response = await fetchImpl(path, {
      credentials: 'same-origin',
      ...options,
      headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }
    });
    const body = await readJSON(response);
    if (!response.ok) {
      const error = new Error(body?.error?.message || body?.error || `Command answered ${response.status}`);
      error.status = response.status;
      error.body = body;
      throw error;
    }
    return body;
  };
  const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body ?? {}) });

  return {
    mode: 'command',
    operator: () => request('/v1/auth/me'),
    logout: () => request('/v1/auth/logout', { method: 'POST' }),
    instance: () => request('/v1/instance'),
    nodes: () => request('/v1/nodes'),
    enrollments: async () => (await request('/v1/enrollments')).nodes ?? [],
    issueTokens: (input) => post('/v1/enrollment-tokens', input),
    approveNode: (nodeId) => post(`/v1/nodes/${encodeURIComponent(nodeId)}/approve`),
    /** The organization's catalog in force and each node's status with it. */
    catalog: (org) => request(`/v1/organizations/${encodeURIComponent(org)}/catalog`),
    /** The organization's definition versions, newest first. */
    definitions: async (org) => (await request(`/v1/organizations/${encodeURIComponent(org)}/definitions`)).definitions ?? [],
    /** Puts an earlier published version's catalog back, as a new revision. */
    /** One definition version, with its document. */
    definition: (org, version) => request(`/v1/organizations/${encodeURIComponent(org)}/definitions/${encodeURIComponent(version)}`),
    /** Starts a mission run: `{ missionId, repository, prompt, title?, nodeId? }`. */
    startRun: (org, input) => post(`/v1/organizations/${encodeURIComponent(org)}/runs`, input),
    /** Asks a designated node's agent to draft a mission intake proposal. */
    draftIntake: (org, goal) => post(`/v1/organizations/${encodeURIComponent(org)}/intake/draft`, { goal }),
    rollbackCatalog: (org, definitionVersion) => post(`/v1/organizations/${encodeURIComponent(org)}/catalog/rollback`, { definitionVersion }),
    revokeNode: (nodeId) => post(`/v1/nodes/${encodeURIComponent(nodeId)}/revoke`),
    /** Reads the Sonar security & PQC report for a run; returns `{ status, report }` for 200, 402, and 404. */
    async sonarReport(org, run, mode = 'full') {
      const response = await fetchImpl(
        `/v1/organizations/${encodeURIComponent(org)}/runs/${encodeURIComponent(run)}/sonar-report?mode=${encodeURIComponent(mode)}`,
        { credentials: 'same-origin', headers: { Accept: 'application/json' } }
      );
      if (response.status === 404) return { status: 404, report: null };
      const body = await readJSON(response);
      if (response.status === 200 || response.status === 402) {
        return { status: response.status, report: body };
      }
      throw new Error(body?.error?.message || body?.error || `Command answered ${response.status}`);
    },
    /** Submits an Ed25519 unlock token to reveal the full Sonar report. */
    unlockSonarReport: (org, run, unlockToken) => post(
      `/v1/organizations/${encodeURIComponent(org)}/runs/${encodeURIComponent(run)}/sonar-report/unlock`,
      { unlockToken }
    ),
    /** One command to one node; resolves to `{ ok, result }` or `{ ok: false, held, error }`. */
    async command(nodeId, method, params = {}, commandId) {
      if (!NODE_COMMANDS.includes(method)) throw new Error(`not a node command: ${method}`);
      try {
        const body = await post(`/v1/nodes/${encodeURIComponent(nodeId)}/commands`, { method, params, ...(commandId ? { commandId } : {}) });
        return { ok: true, nodeId, commandId: body.commandId, result: body.result };
      } catch (error) {
        const code = error.body?.error?.code;
        return { ok: false, nodeId, commandId: error.body?.commandId, held: code === -32010, denied: code === -32011, error: error.message };
      }
    }
  };
}

/** The same command to several nodes, one at a time; one outcome each. */
export async function commandMany(api, nodeIds, method, params) {
  const outcomes = [];
  for (const nodeId of nodeIds) outcomes.push(await api.command(nodeId, method, params));
  return outcomes;
}

/** "3 done, 1 waiting for the node, 1 failed". */
export function summarize(outcomes) {
  const done = outcomes.filter((o) => o.ok).length;
  const held = outcomes.filter((o) => o.held).length;
  const failed = outcomes.length - done - held;
  return [done && `${done} done`, held && `${held} waiting for someone at the node`, failed && `${failed} failed`].filter(Boolean).join(', ') || 'nothing sent';
}

/** A node's agents, as its last harness.status said. */
export function agentsOf(node) {
  return Array.isArray(node.harnesses) ? node.harnesses : [];
}

/** Usage limits in force on a node, from its last harness.limits_changed (or its agents). */
export function limitsOf(node) {
  if (Array.isArray(node.limits)) return node.limits;
  return agentsOf(node).flatMap((h) => h.limits || []);
}

/** online, waiting, offline, pending_approval or revoked. */
export function nodeState(node, now = Date.now()) {
  if (node.status === 'pending_approval') return 'pending_approval';
  const seen = node.lastSeenAt ? Date.parse(node.lastSeenAt) : 0;
  if (!seen || now - seen > 2 * 60_000) return 'offline';
  return node.capacity?.waitingForHuman ? 'waiting' : 'online';
}

/** The demo organization's published definition: its missions and workflows. */
const FIXTURE_DEFINITION = {
  schema_version: '1.0',
  organization: { id: 'acme', name: 'Acme Robotics' },
  areas: [{ id: 'engineering', name: 'Engineering' }, { id: 'support', name: 'Customer support' }],
  roles: [{ id: 'developer', name: 'Developer', principal_kind: 'agent' }, { id: 'lead', name: 'Team lead', principal_kind: 'human' }],
  missions: [
    { id: 'fix-bug', area_id: 'engineering', name: 'Fix a reported bug', success_criteria: ['tests_green', 'pull_request_opened'] },
    { id: 'update-docs', area_id: 'support', name: 'Update the help pages', success_criteria: ['pull_request_opened'] },
    { id: 'ship-release', area_id: 'engineering', name: 'Ship a release', success_criteria: ['approval_recorded'], node_requirements: { harnesses: ['codex'] } },
    { id: 'audit-licenses', area_id: 'engineering', name: 'Audit third-party licenses' }
  ],
  workflows: [
    { id: 'fix-bug-v1', mission_id: 'fix-bug', steps: [{ id: 'implement', kind: 'agent', role_id: 'developer', next: ['review'] }, { id: 'review', kind: 'gate', gate_id: 'lead-review', next: ['merge'] }, { id: 'merge', kind: 'action', next: [] }] },
    { id: 'update-docs-v1', mission_id: 'update-docs', steps: [{ id: 'write', kind: 'agent', role_id: 'developer', next: [] }] },
    { id: 'ship-release-v1', mission_id: 'ship-release', steps: [{ id: 'build', kind: 'agent', role_id: 'developer', next: ['approve'] }, { id: 'approve', kind: 'gate', gate_id: 'lead-review', next: [] }] }
  ],
  gates: [{ id: 'lead-review', kind: 'approval', required_permissions: ['approval.decide'], policy: 'human-required' }],
  agents: [],
  nodes: []
};

/** Fixture data for a console with no Command server configured. */
export function createFixtureApi() {
  const now = new Date().toISOString();
  const nodes = [
    {
      nodeId: 'node-build-01', organizationId: 'acme', status: 'online', connected: true, agentuxVersion: '0.4.9', lastSeenAt: now, capacity: { activeRuns: 2, waitingForHuman: 1 },
      harnesses: [
        { id: 'claude-code', installed: true, signedIn: true, version: '2.1.30', usage: { todayUsd: 3.2, weekUsd: 21.4, weekSessions: 12 }, quota: [], limits: [] },
        { id: 'codex', installed: true, signedIn: true, version: '0.153.0', usage: { todayUsd: 0.4, weekUsd: 6.1, weekSessions: 4 }, quota: [{ label: 'weekly', usedPercent: 92 }], limits: [] },
        { id: 'opencode', installed: true, signedIn: true, version: '1.18.2', usage: { todayUsd: 0, weekUsd: 0, weekSessions: 0 }, quota: [], limits: [] }
      ],
      limits: [], runs: { r1: { runId: 'r1', title: 'Add rate limiting', state: 'running', step: 'implement' } }, pendingApprovals: { q1: { requestId: 'q1', runId: 'r2', title: 'Approve the plan for "Fix login"' } }
    },
    {
      nodeId: 'node-build-02', organizationId: 'acme', status: 'online', connected: true, agentuxVersion: '0.4.9', lastSeenAt: now, capacity: { activeRuns: 0, waitingForHuman: 0 },
      harnesses: [{ id: 'claude-code', installed: true, signedIn: true, version: '2.1.30', usage: { todayUsd: 9.8, weekUsd: 40, weekSessions: 20 }, quota: [], limits: [] }],
      limits: [{ harness: 'claude-code', kind: 'weekly', until: new Date(Date.now() + 3 * 86_400_000).toISOString(), untilKnown: true, message: 'Weekly limit reached' }],
      runs: {}, pendingApprovals: {}
    }
  ];
  const enrollments = [
    { nodeId: 'node-build-01', organizationId: 'acme', approved: true, enrolledAt: now },
    { nodeId: 'gpu-1', organizationId: 'acme', approved: false, enrolledAt: now }
  ];
  const sent = [];
  let catalog = {
    organizationId: 'acme',
    current: { organizationId: 'acme', assignment: 2, catalogVersion: 4, sha256: 'b3f1c0a9d2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a2b4c6d8e0f2a4b6c8d0e2f4a6', reason: 'published', assignedBy: { kind: 'user', id: 'ana' }, assignedAt: now },
    nodes: [
      { nodeId: 'node-build-01', capability: true, connected: true, status: 'applied', appliedCatalog: { organizationId: 'acme', applyRevision: 2, catalogVersion: 4 }, delivery: { applyRevision: 2, catalogVersion: 4, status: 'applied', conflicts: [{ section: 'nodePolicy', key: 'run.start', organization: 'confirm', local: 'deny', effective: 'deny' }] } },
      { nodeId: 'node-build-02', capability: true, connected: true, status: 'awaiting_confirmation', appliedCatalog: { organizationId: 'acme', applyRevision: 1, catalogVersion: 2 }, delivery: { applyRevision: 2, catalogVersion: 4, status: 'awaiting_confirmation', conflicts: [] } },
      { nodeId: 'gpu-1', capability: false, connected: false, status: 'unsupported', appliedCatalog: null, delivery: null }
    ]
  };
  return {
    mode: 'fixture',
    sent,
    catalog: async () => structuredClone(catalog),
    definitions: async () => [4, 3, 2].map((v) => ({ definition_version: v, status: 'published' })),
    definition: async (org, version) => ({ organization_id: org, definition_version: version, status: 'published', document: structuredClone(FIXTURE_DEFINITION) }),
    async startRun(org, input) {
      if (!input.missionId || !input.repository || !input.prompt) throw Object.assign(new Error('repository and prompt are required'), { status: 422 });
      const run = { runId: `run-demo-${sent.length + 1}`, organizationId: org, missionId: input.missionId, status: 'running', input };
      sent.push({ method: 'runs.start', params: input });
      return run;
    },
    async draftIntake(_org, goal) {
      const text = String(goal || '').trim();
      const lower = text.toLowerCase();
      const matched = FIXTURE_DEFINITION.missions.find((m) =>
        FIXTURE_DEFINITION.workflows.some((w) => w.mission_id === m.id) &&
        (m.name.toLowerCase().split(/\s+/).some((w) => w.length >= 4 && lower.includes(w)) ||
          m.id.toLowerCase().split('-').some((w) => w.length >= 3 && lower.includes(w)))
      );
      if (!matched) {
        return { nodeId: 'node-build-01', status: 'no_mission_fits', harness: 'codex', reason: 'No defined mission matches this goal.' };
      }
      return {
        nodeId: 'node-build-01',
        status: 'drafted',
        harness: 'codex',
        draft: {
          missionId: matched.id,
          prompt: text,
          repository: 'https://git.example.org/acme/app.git',
          title: text.slice(0, 60),
          nodeId: 'node-build-01'
        }
      };
    },
    async rollbackCatalog(org, definitionVersion) {
      if (definitionVersion === catalog.current.catalogVersion) throw new Error('that catalog is already in force');
      catalog = { ...catalog, current: { ...catalog.current, assignment: catalog.current.assignment + 1, catalogVersion: definitionVersion, reason: 'rollback', assignedAt: new Date().toISOString() } };
      return { organizationId: org, current: catalog.current };
    },
    instance: async () => ({ instanceId: 'cmd-fixture000000000', product: 'agentux-command' }),
    nodes: async () => structuredClone(nodes),
    enrollments: async () => structuredClone(enrollments),
    issueTokens: async (input) => ({
      instanceId: 'cmd-fixture000000000',
      nodeUrl: 'https://command.example.org',
      tokens: Array.from({ length: input.count || 1 }, (_, i) => {
        const token = `auxe1_cmd-fixture000000000_${String(i).padStart(64, '0')}`;
        return { token, expiresAt: now, ...(input.provision ? { provision: { version: 1, ...input.provision, command: { url: 'https://command.example.org', enrollmentToken: token } } } : {}) };
      })
    }),
    approveNode: async (nodeId) => { enrollments.find((e) => e.nodeId === nodeId).approved = true; return { nodeId, status: 'approved' }; },
    revokeNode: async (nodeId) => { const e = enrollments.find((x) => x.nodeId === nodeId); e.revokedAt = now; return { nodeId, status: 'revoked' }; },
    async command(nodeId, method, params = {}) {
      sent.push({ nodeId, method, params });
      if (method === 'preferences.set' || method === 'run.start') return { ok: false, nodeId, held: true, error: 'awaiting_local_confirmation' };
      return { ok: true, nodeId, result: { fixture: true } };
    }
  };
}
