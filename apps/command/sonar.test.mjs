import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSonarModel, renderSonarView, sliceEntriesAtCursor } from './sonar.js';

const base = { schemaVersion: 'v1', missionId: 'audit', runId: 'run-sonar-1', agentId: 'orch', roleId: 'orchestrator', summary: '' };
let seq = 0;
const entry = (activity, { nodeId = 'node-a', cursor } = {}) => {
  seq += 1;
  return {
    cursor: cursor ?? seq,
    eventId: `ev-${seq}`,
    sequence: seq,
    nodeId,
    occurredAt: `2026-12-08T15:00:${String(seq).padStart(2, '0')}Z`,
    activity: { ...base, activityId: `act-${seq}`, ...activity }
  };
};

seq = 0;
const fixture = [
  entry({ type: 'task_created', taskId: 't-root', taskName: 'Orchestrate Infra & PQC Audit', status: 'running' }),
  entry({ type: 'task_created', taskId: 't-code', parentTaskId: 't-root', taskName: 'Code Audit', status: 'completed', agentId: 'auditor-1', roleId: 'code-audit' }),
  entry({ type: 'task_created', taskId: 't-api', parentTaskId: 't-root', taskName: 'API Auth Check', status: 'running', agentId: 'auditor-2', roleId: 'api-auth' }),
  entry({ type: 'task_created', taskId: 't-infra', parentTaskId: 't-root', taskName: 'Host & K8s Posture', status: 'failed', agentId: 'auditor-3', roleId: 'infra-host', summary: 'Exposed kubelet port' }),
  entry({ type: 'task_failed', taskId: 't-infra', agentId: 'auditor-3', roleId: 'infra-host', summary: 'Exposed kubelet port 10250' }),
  entry({ type: 'task_created', taskId: 't-pqc', parentTaskId: 't-root', taskName: 'PQC & CBOM Scan', status: 'running', agentId: 'pqc-1', roleId: 'crypto-pqc' }),
  entry({
    type: 'task_created',
    taskId: 't-pqc-tls',
    parentTaskId: 't-pqc',
    taskName: 'Verify TLS 1.3 ML-KEM',
    status: 'completed',
    agentId: 'pqc-2',
    roleId: 'crypto-pqc'
  }),
  entry({
    type: 'artifact_available',
    taskId: 't-pqc-tls',
    agentId: 'pqc-2',
    roleId: 'crypto-pqc',
    artifacts: [{
      artifactId: 'finding-pqc-rsa2048',
      mediaType: 'application/vnd.agentux.finding+json;version=1',
      byteLength: 1536,
      sha256: 'b'.repeat(64),
      uri: 'https://example.org/findings/pqc-rsa2048.json'
    }]
  })
];

test('sliceEntriesAtCursor slices deterministically by cursor', () => {
  const early = sliceEntriesAtCursor(fixture, 3);
  assert.equal(early.length, 3);
  assert.equal(early[early.length - 1].cursor, 3);

  const full = sliceEntriesAtCursor(fixture, Infinity);
  assert.equal(full.length, fixture.length);
});

test('buildSonarModel builds radial rings, 4 sectors, lattice cells, markers, and highlights', () => {
  const model = buildSonarModel(fixture, { playheadCursor: Infinity, selectedTaskId: 't-pqc-tls' });
  assert.equal(model.hasCenterTask, true);
  assert.equal(model.sectors.length, 4);
  assert.equal(model.rings.length, 2);
  assert.equal(model.markers.length, 2);
  assert.equal(model.counts.highlights, 2);
  assert.equal(model.counts.failed, 1);
  assert.equal(model.counts.running, 3);
  assert.ok(model.roles.some((r) => r.role === 'crypto-pqc' && r.count === 2));

  const selectedEdges = model.edges.filter((e) => e.selected);
  assert.deepEqual(selectedEdges.map((e) => e.toId).sort(), ['t-pqc', 't-pqc-tls']);

  const filtered = buildSonarModel(fixture, { playheadCursor: Infinity, selectedSector: 't-pqc' });
  assert.equal(filtered.highlights.length, 1);
  assert.equal(filtered.highlights[0].id, 'finding-pqc-rsa2048');
});

test('buildSonarModel handles single-sector 360deg lattice, cycles, and unknown activity types', () => {
  let c = 0;
  const edgeCases = [
    { cursor: ++c, eventId: 'x1', sequence: 1, nodeId: 'n1', occurredAt: '', activity: { ...base, activityId: 'a1', type: 'task_created', taskId: 'solo', taskName: 'Solo Sector', status: 'running' } },
    { cursor: ++c, eventId: 'x2', sequence: 2, nodeId: 'n1', occurredAt: '', activity: { ...base, activityId: 'a2', type: 'future_event', summary: 'Ignored safely' } },
    { cursor: ++c, eventId: 'x3', sequence: 3, nodeId: 'n1', occurredAt: '', activity: { ...base, activityId: 'a3', type: 'task_created', taskId: 'loop-a', parentTaskId: 'loop-b', taskName: 'Loop A', status: 'running' } },
    { cursor: ++c, eventId: 'x4', sequence: 4, nodeId: 'n1', occurredAt: '', activity: { ...base, activityId: 'a4', type: 'task_created', taskId: 'loop-b', parentTaskId: 'loop-a', taskName: 'Loop B', status: 'running' } }
  ];
  const model = buildSonarModel(edgeCases);
  assert.equal(model.unknownCount, 1);
  assert.equal(model.sectors.length, 3);
  const html = renderSonarView(model, { playing: false, speed: 10, followLive: true });
  assert.match(html, /AgentUX Sonar execution radar/);
});

test('renderSonarView escapes XSS payloads and blocks non-https artifact links', () => {
  const xssEntries = [
    {
      cursor: 1,
      eventId: 'xss1',
      sequence: 1,
      nodeId: 'n1',
      occurredAt: '2026-12-08T15:10:00Z',
      activity: {
        ...base,
        activityId: 'xa1',
        type: 'task_created',
        taskId: 't-xss',
        taskName: '<script>alert(1)</script>',
        roleId: '<img src=x onerror=alert(1)>',
        status: 'completed'
      }
    },
    {
      cursor: 2,
      eventId: 'xss2',
      sequence: 2,
      nodeId: 'n1',
      occurredAt: '2026-12-08T15:10:01Z',
      activity: {
        ...base,
        activityId: 'xa2',
        type: 'artifact_available',
        taskId: 't-xss',
        artifacts: [{
          artifactId: '<svg onload=alert(1)>',
          mediaType: 'text/plain',
          byteLength: 42,
          sha256: 'c'.repeat(64),
          uri: 'javascript:alert(1)'
        }]
      }
    }
  ];
  const model = buildSonarModel(xssEntries);
  const html = renderSonarView(model, { tab: 'highlights' });
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<img /);
  assert.doesNotMatch(html, /<svg onload/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /href="javascript:/);
});
