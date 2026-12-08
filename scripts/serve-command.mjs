import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderExecutiveReport } from '../packages/sonar-audit/report.mjs';

// Development-only fixture server for the Command console. Production uses
// Command's same-origin /console/ route and per-operator OIDC sessions.
const root = fileURLToPath(new URL('../apps/command/', import.meta.url));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function buildFixtureData() {
  const org = 'acme';
  const runId = 'run-sonar-pqc-01';
  const missionId = 'sonar-pqc-audit';
  const baseTime = Date.parse('2026-12-08T15:00:00Z');
  const iso = (offsetSec) => new Date(baseTime + offsetSec * 1000).toISOString();

  const findings = [
    {
      schemaVersion: 'v1', findingId: 'f-pqc-01', sector: 'crypto-pqc', severity: 'high',
      category: 'Post-Quantum Cryptography', verificationStatus: 'verified',
      title: 'Quantum-vulnerable RSA-2048 & ECDHE key exchange on edge gateway',
      target: 'infra/nginx/edge-tls.conf:14', taskId: 't-crypto-pqc', agentId: 'pqc-tls-1', roleId: 'pqc-auditor',
      discoveredAt: iso(42), evidenceRef: 'PQC-001 @ infra/nginx/edge-tls.conf:14',
      remediationSummary: 'Enable TLS 1.3 hybrid key exchange (X25519MLKEM768) and plan ML-DSA-65 migration.',
      pqc: { currentAlgorithm: 'RSA-2048 / ECDHE', recommendedAlgorithm: 'ML-KEM-768 (X25519MLKEM768)', nistStandard: 'FIPS 203', hndlRisk: 'p0' }
    },
    {
      schemaVersion: 'v1', findingId: 'f-pqc-02', sector: 'crypto-pqc', severity: 'medium',
      category: 'Transport Security', verificationStatus: 'verified',
      title: 'Legacy TLS 1.2 allowed without hybrid PQC negotiation',
      target: 'infra/k8s/ingress.yaml:31', taskId: 't-crypto-pqc', agentId: 'pqc-tls-1', roleId: 'pqc-auditor',
      discoveredAt: iso(64), evidenceRef: 'PQC-004 @ infra/k8s/ingress.yaml:31',
      remediationSummary: 'Enforce TLS 1.3 minimum and hybrid ML-KEM groups on ingress controllers.',
      pqc: { currentAlgorithm: 'TLS 1.2', recommendedAlgorithm: 'TLS 1.3 + X25519MLKEM768', nistStandard: 'FIPS 203', hndlRisk: 'p0' }
    },
    {
      schemaVersion: 'v1', findingId: 'f-pqc-03', sector: 'crypto-pqc', severity: 'high',
      category: 'Cryptographic Integrity', verificationStatus: 'verified',
      title: 'Legacy MD5 checksum verification in artifact signer',
      target: 'src/signing/digest.ts:19', taskId: 't-crypto-pqc', agentId: 'pqc-hash-2', roleId: 'pqc-auditor',
      discoveredAt: iso(88), evidenceRef: 'PQC-002 @ src/signing/digest.ts:19',
      remediationSummary: 'Replace MD5 with SHA-384 / SHA-3 and prepare ML-DSA-65 signatures.',
      pqc: { currentAlgorithm: 'MD5', recommendedAlgorithm: 'SHA-384 / ML-DSA-65', nistStandard: 'FIPS 180-4 / FIPS 204', hndlRisk: 'p1' }
    },
    {
      schemaVersion: 'v1', findingId: 'f-pqc-04', sector: 'crypto-pqc', severity: 'medium',
      category: 'Symmetric Cryptography', verificationStatus: 'verified',
      title: 'AES-128-CBC used for long-term backup encryption',
      target: 'src/backup/encrypt.go:47', taskId: 't-crypto-pqc', agentId: 'pqc-hash-2', roleId: 'pqc-auditor',
      discoveredAt: iso(110), evidenceRef: 'PQC-003 @ src/backup/encrypt.go:47',
      remediationSummary: 'Upgrade backup cipher to AES-256-GCM to resist Grover key-search reduction.',
      pqc: { currentAlgorithm: 'AES-128-CBC', recommendedAlgorithm: 'AES-256-GCM', nistStandard: 'FIPS 197', hndlRisk: 'p1' }
    },
    {
      schemaVersion: 'v1', findingId: 'f-infra-01', sector: 'infra', severity: 'medium',
      category: 'Container Hardening', verificationStatus: 'verified',
      title: 'Worker container runs as USER root with unpinned :latest image',
      target: 'deploy/worker/Dockerfile:2', taskId: 't-infra', agentId: 'infra-host-1', roleId: 'infra-auditor',
      discoveredAt: iso(125), evidenceRef: 'INFRA-001 @ deploy/worker/Dockerfile:2',
      remediationSummary: 'Pin base image by immutable SHA-256 digest and switch to an unprivileged USER.'
    },
    {
      schemaVersion: 'v1', findingId: 'f-api-01', sector: 'api', severity: 'medium',
      category: 'API Access Control', verificationStatus: 'verified',
      title: 'Wildcard CORS origin permitted on authenticated gateway',
      target: 'src/api/gateway.ts:52', taskId: 't-api', agentId: 'api-auth-1', roleId: 'api-auditor',
      discoveredAt: iso(140), evidenceRef: 'API-001 @ src/api/gateway.ts:52',
      remediationSummary: 'Restrict Access-Control-Allow-Origin to explicit trusted tenant domains.'
    },
    {
      schemaVersion: 'v1', findingId: 'f-api-02', sector: 'api', severity: 'critical',
      category: 'Authentication', verificationStatus: 'verified',
      title: 'JWT verifier accepts insecure "none" algorithm fallback',
      target: 'src/auth/jwt.ts:28', taskId: 't-api', agentId: 'api-auth-1', roleId: 'api-auditor',
      discoveredAt: iso(155), evidenceRef: 'API-002 @ src/auth/jwt.ts:28',
      remediationSummary: 'Reject alg=none tokens and enforce pinned asymmetric verification keys.'
    },
    {
      schemaVersion: 'v1', findingId: 'f-code-01', sector: 'code', severity: 'high',
      category: 'Code Injection', verificationStatus: 'verified',
      title: 'Dynamic eval() sink reachable from webhook rule parser',
      target: 'src/rules/evaluate.js:73', taskId: 't-code', agentId: 'code-sast-1', roleId: 'code-auditor',
      discoveredAt: iso(170), evidenceRef: 'CODE-003 @ src/rules/evaluate.js:73',
      remediationSummary: 'Replace eval() with a deterministic AST expression evaluator.'
    }
  ];

  const scanResult = { targetDir: 'acme/production-fleet', scannedFiles: 148, generatedAt: iso(180), findings };

  let cur = 0;
  const activities = [];
  const addAct = (offsetSec, activity, nodeId = 'node-build-01') => {
    cur += 1;
    activities.push({
      cursor: cur,
      eventId: `act-ev-${cur}`,
      sequence: cur,
      nodeId,
      occurredAt: iso(offsetSec),
      activity: { schemaVersion: 'v1', activityId: `a-${cur}`, missionId, runId, agentId: 'sonar-orch', roleId: 'orchestrator', summary: '', ...activity }
    });
  };

  addAct(0, { type: 'task_created', taskId: 't-root', taskName: 'Infra, Code & Post-Quantum (PQC) Audit', status: 'running', summary: 'Dispatching 4 sector audit streams' });
  addAct(5, { type: 'task_created', taskId: 't-code', parentTaskId: 't-root', taskName: 'Code & Secrets Audit', status: 'running', agentId: 'code-sast-1', roleId: 'code-auditor', summary: 'Scanning source sinks' });
  addAct(8, { type: 'task_created', taskId: 't-api', parentTaskId: 't-root', taskName: 'API & Auth Audit', status: 'running', agentId: 'api-auth-1', roleId: 'api-auditor', summary: 'Checking JWT & CORS rules' });
  addAct(11, { type: 'task_created', taskId: 't-infra', parentTaskId: 't-root', taskName: 'Infra & Container Posture', status: 'running', agentId: 'infra-host-1', roleId: 'infra-auditor', summary: 'Auditing containers and ingress' });
  addAct(14, { type: 'task_created', taskId: 't-crypto-pqc', parentTaskId: 't-root', taskName: 'PQC & Cryptographic Audit', status: 'running', agentId: 'pqc-tls-1', roleId: 'pqc-auditor', summary: 'Building CycloneDX CBOM' });
  addAct(20, { type: 'delegated', taskId: 't-crypto-pqc', delegationId: 'del-pqc-1', agentId: 'pqc-tls-1', roleId: 'pqc-auditor', toAgentId: 'pqc-hash-2', toRoleId: 'pqc-verifier', summary: 'Verify symmetric & hash primitives' });
  addAct(26, { type: 'tool_started', taskId: 't-crypto-pqc', toolCallId: 'tc-cbom', toolName: 'cbom-scanner', agentId: 'pqc-tls-1', roleId: 'pqc-auditor', summary: 'Inspecting TLS and key manifests' });
  addAct(32, { type: 'tool_progress', taskId: 't-crypto-pqc', toolCallId: 'tc-cbom', toolName: 'cbom-scanner', progress: 65, agentId: 'pqc-tls-1', roleId: 'pqc-auditor', summary: 'Cataloged 14 cryptographic assets' });

  const verifyDefs = [
    { id: 't-v-pqc-1', parent: 't-crypto-pqc', finding: findings[0], sec: 42, status: 'completed', agent: 'pqc-tls-1', role: 'pqc-verifier' },
    { id: 't-v-pqc-2', parent: 't-crypto-pqc', finding: findings[2], sec: 88, status: 'completed', agent: 'pqc-hash-2', role: 'pqc-verifier' },
    { id: 't-v-infra-1', parent: 't-infra', finding: findings[4], sec: 125, status: 'completed', agent: 'infra-host-1', role: 'infra-auditor' },
    { id: 't-v-api-1', parent: 't-api', finding: findings[5], sec: 140, status: 'completed', agent: 'api-auth-1', role: 'api-auditor' },
    { id: 't-v-api-2', parent: 't-api', finding: findings[6], sec: 155, status: 'failed', agent: 'api-auth-1', role: 'api-auditor' },
    { id: 't-v-code-1', parent: 't-code', finding: findings[7], sec: 170, status: 'completed', agent: 'code-sast-1', role: 'code-auditor' }
  ];

  for (const v of verifyDefs) {
    addAct(v.sec - 2, { type: 'task_created', taskId: v.id, parentTaskId: v.parent, taskName: v.finding.title, status: v.status === 'failed' ? 'running' : 'completed', agentId: v.agent, roleId: v.role, summary: `Checking ${v.finding.target}` });
    const raw = JSON.stringify(v.finding);
    const uri = `artifact://sonar/${runId}/${sha256(raw)}`;
    addAct(v.sec, {
      type: 'artifact_available', taskId: v.id, agentId: v.agent, roleId: v.role, summary: `${v.finding.severity.toUpperCase()}: ${v.finding.title}`,
      artifacts: [{ artifactId: `${v.finding.findingId} · ${v.finding.title.slice(0, 48)}`, mediaType: 'application/vnd.agentux.finding+json;version=1', byteLength: Buffer.byteLength(raw, 'utf8'), sha256: sha256(raw), uri }]
    });
    if (v.status === 'failed') {
      addAct(v.sec + 1, { type: 'task_failed', taskId: v.id, agentId: v.agent, roleId: v.role, summary: 'Critical auth bypass confirmed: JWT alg=none accepted' });
    }
  }

  addAct(174, { type: 'task_completed', taskId: 't-code', agentId: 'code-sast-1', roleId: 'code-auditor', summary: 'Code sector scan finished' });
  addAct(176, { type: 'task_completed', taskId: 't-infra', agentId: 'infra-host-1', roleId: 'infra-auditor', summary: 'Infra sector scan finished' });
  addAct(178, { type: 'task_completed', taskId: 't-api', agentId: 'api-auth-1', roleId: 'api-auditor', summary: 'API sector scan finished' });
  addAct(180, { type: 'task_created', taskId: 't-v-pqc-live', parentTaskId: 't-crypto-pqc', taskName: 'Live PQC Hybrid Handshake Probe (X25519MLKEM768)', status: 'running', agentId: 'pqc-tls-1', roleId: 'pqc-verifier', summary: 'Awaiting staging TLS probe approval' });

  const fixtureRun = {
    runId,
    organizationId: org,
    missionId,
    workflowId: 'sonar-audit.v1',
    status: 'running',
    step: 'pqc_verify',
    revision: 4,
    createdAt: iso(0),
    updatedAt: iso(180),
    input: { title: 'Infra, Code & Post-Quantum (PQC) Audit' },
    steps: {
      discover: { status: 'completed', attempt: 1, nodeId: 'node-build-01' },
      hypothesize: { status: 'completed', attempt: 1, nodeId: 'node-build-01' },
      pqc_verify: { status: 'running', attempt: 1, nodeId: 'node-build-01', approvalId: 'apr-pqc-probe' }
    }
  };

  const timelineEvents = [
    { cursor: 1, event: { eventId: 'tl-1', eventType: 'mission.run.started', runId, occurredAt: iso(0), nodeId: 'node-build-01', data: { step: 'discover' } } },
    { cursor: 2, event: { eventId: 'tl-2', eventType: 'mission.run.step_completed', runId, occurredAt: iso(35), nodeId: 'node-build-01', data: { step: 'discover' } } },
    { cursor: 3, event: { eventId: 'tl-3', eventType: 'mission.run.step_started', runId, occurredAt: iso(40), nodeId: 'node-build-01', data: { step: 'pqc_verify' } } },
    { cursor: 4, event: { eventId: 'tl-4', eventType: 'approval.requested', runId, occurredAt: iso(180), nodeId: 'node-build-01', data: { step: 'pqc_verify', action: 'Run dynamic TLS 1.3 ML-KEM probe against staging' } } }
  ];

  const projection = {
    organizationId: org,
    freshness: 'fresh',
    nodes: [{ id: 'node-build-01', connected: true, presence: 'online', lastHeartbeatAt: new Date().toISOString() }],
    approvals: [{
      id: 'apr-pqc-probe', runId, missionId, gateId: 'staging-probe', nodeId: 'node-build-01', status: 'pending',
      title: 'Authorize live staging TLS 1.3 PQC probe', action: 'tls.probe', policy: 'read-only-handshake'
    }],
    artifacts: [
      { id: 'art-teaser', runId, name: 'Executive Snapshot (Free Teaser HTML)', kind: 'report-teaser', nodeId: 'node-build-01', uri: '/report-teaser.html' },
      { id: 'art-full', runId, name: 'Full PQC & Infra Audit Report (Unlocked HTML)', kind: 'report-full', nodeId: 'node-build-01', uri: '/report-full.html' }
    ]
  };

  return { scanResult, fixtureRun, activities, timelineEvents, projection };
}

export function createCommandFixtureServer() {
  const { scanResult, fixtureRun, activities, timelineEvents, projection } = buildFixtureData();
  const json = (response, status, body) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  };
  const html = (response, body) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(body);
  };

  return createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    const pathName = url.pathname;

    if (pathName === '/config.js') {
      response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
      response.end('globalThis.AGENTUX_COMMAND_CONFIG = {};');
      return;
    }
    if (pathName === '/v1/organizations/acme/runs') return json(response, 200, { runs: [fixtureRun] });
    if (pathName === '/v1/office/projection') return json(response, 200, projection);
    if (pathName === '/v1/organizations/acme/runs/run-sonar-pqc-01') return json(response, 200, fixtureRun);
    if (pathName === '/v1/organizations/acme/runs/run-sonar-pqc-01/activity') {
      const after = Number(url.searchParams.get('after')) || 0;
      const slice = after > 0 ? [] : activities;
      return json(response, 200, { freshness: 'fresh', activities: slice, next: activities.length });
    }
    if (pathName === '/v1/organizations/acme/events') {
      const after = Number(url.searchParams.get('after')) || 0;
      const events = timelineEvents.filter((e) => e.cursor > after);
      return json(response, 200, { events, next: timelineEvents.length });
    }
    if (pathName === '/v1/organizations/acme/events/stream') {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive'
      });
      response.write(': connected\n\n');
      const timer = setInterval(() => response.write(': ping\n\n'), 15_000);
      request.on('close', () => clearInterval(timer));
      return;
    }
    if (pathName === '/report-teaser.html') {
      return html(response, renderExecutiveReport(scanResult, { mode: 'teaser', organization: 'Acme Corp — Production Fleet' }));
    }
    if (pathName === '/report-full.html') {
      return html(response, renderExecutiveReport(scanResult, { mode: 'full', organization: 'Acme Corp — Production Fleet' }));
    }

    const requested = pathName === '/' ? '/index.html' : pathName;
    const filePath = normalize(join(root, requested));
    if (!filePath.startsWith(root)) {
      response.writeHead(403).end('forbidden');
      return;
    }
    try {
      const body = await readFile(filePath);
      response.writeHead(200, { 'content-type': types[extname(filePath)] ?? 'text/plain' });
      response.end(body);
    } catch {
      response.writeHead(404).end('not found');
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT ?? 4174);
  const server = createCommandFixtureServer();
  server.listen(port, '127.0.0.1', () => console.log(`Command console listening on http://127.0.0.1:${port}`));
}
