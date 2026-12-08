import assert from 'node:assert/strict';
import { catalogRows, catalogSummary, conflictText, rollbackChoices } from './catalog.js';
import { createCommandApi, createFixtureApi } from './api.js';

// What Command's GET /v1/organizations/{org}/catalog answers.
const view = {
  organizationId: 'acme',
  current: { assignment: 3, catalogVersion: 4, sha256: 'ab'.repeat(32), reason: 'rollback', assignedBy: { kind: 'user', id: 'ana' }, assignedAt: '2026-12-08T10:00:00Z' },
  nodes: [
    { nodeId: 'node-c', capability: true, connected: true, status: 'applied', appliedCatalog: { applyRevision: 3, catalogVersion: 4 }, delivery: { applyRevision: 3, catalogVersion: 4, status: 'applied', conflicts: [{ section: 'nodePolicy', key: 'run.start', organization: 'confirm', local: 'deny', effective: 'deny' }] } },
    { nodeId: 'node-a', capability: true, connected: false, status: 'failed', appliedCatalog: null, delivery: { applyRevision: 2, catalogVersion: 4, status: 'failed', conflicts: [], error: { code: 'catalog_invalid', message: 'skills[0].digest is not a sha256' } } },
    { nodeId: 'node-b', capability: true, connected: true, status: 'awaiting_confirmation', appliedCatalog: { applyRevision: 1, catalogVersion: 2 }, delivery: { applyRevision: 2, catalogVersion: 4, status: 'awaiting_confirmation', conflicts: [] } },
    { nodeId: 'gpu-1', capability: false, connected: true, status: 'unsupported', appliedCatalog: null, delivery: null },
    { nodeId: 'node-d', capability: true, connected: true, status: 'something_new', appliedCatalog: null, delivery: null }
  ]
};

// Problems first, then waiting, then nodes out of it, then applied.
const rows = catalogRows(view);
assert.deepEqual(rows.map((r) => r.nodeId), ['node-a', 'node-b', 'gpu-1', 'node-d', 'node-c']);
assert.equal(rows[0].label, 'failed');
assert.equal(rows[0].error, 'catalog_invalid: skills[0].digest is not a sha256');
assert.equal(rows[0].revision, 2, 'the revision sent when the node holds none');
assert.equal(rows[0].connected, false);
assert.equal(rows[1].label, 'waiting for someone at the node');
assert.deepEqual([rows[1].version, rows[1].revision], [2, 1], 'what the node holds, not what was sent');
assert.equal(rows[2].label, 'node does not take catalogs');
assert.equal(rows[3].label, 'something_new', 'an unknown status is shown as it is');
assert.deepEqual(rows[4].conflicts, ["nodePolicy run.start: the node's deny wins over the organization's confirm"]);
assert.deepEqual(catalogRows(null), []);

assert.equal(conflictText({ section: 'permissions', key: 'edit', organization: 'ask', local: 'deny' }), "permissions edit: the node's deny wins over the organization's ask");

assert.equal(catalogSummary(view), '1 of 4 node(s) applied v4 · 1 waiting · 1 with problems · 1 do not take catalogs');
assert.equal(catalogSummary({ current: null, nodes: [] }), 'No catalog assigned yet: publish a definition with a catalog section.');
assert.equal(catalogSummary({ current: { catalogVersion: 2 }, nodes: [{ nodeId: 'n', status: 'applied' }] }), '1 of 1 node(s) applied v2');

// Rollback goes to a published version other than the one in force.
const definitions = [
  { definition_version: 5, status: 'draft' },
  { definition_version: 4, status: 'published' },
  { definition_version: 2, status: 'published' },
  { definition_version: 3, status: 'published' }
];
assert.deepEqual(rollbackChoices(definitions, view.current), [3, 2]);
assert.deepEqual(rollbackChoices(definitions, null), [4, 3, 2]);
assert.deepEqual(rollbackChoices(undefined, null), []);

// The real API: the routes, the session, the body.
const calls = [];
const api = createCommandApi({
  fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/definitions')) return { ok: true, status: 200, json: async () => ({ organizationId: 'a b', definitions }) };
    if (url.endsWith('/catalog/rollback') && JSON.parse(options.body).definitionVersion === 4) {
      return { ok: false, status: 409, json: async () => ({ error: 'that catalog is already in force' }) };
    }
    return { ok: true, status: 200, json: async () => view };
  }
});
assert.equal((await api.catalog('a b')).current.catalogVersion, 4);
assert.equal(calls[0].url, '/v1/organizations/a%20b/catalog');
assert.equal(calls[0].options.credentials, 'same-origin');
assert.deepEqual(await api.definitions('a b'), definitions);
await api.rollbackCatalog('acme', 2);
assert.equal(calls[2].url, '/v1/organizations/acme/catalog/rollback');
assert.equal(calls[2].options.method, 'POST');
assert.deepEqual(JSON.parse(calls[2].options.body), { definitionVersion: 2 });
await assert.rejects(() => api.rollbackCatalog('acme', 4), /already in force/);

// The demo console: a catalog to look at, and a rollback that takes.
const fixture = createFixtureApi();
const demo = await fixture.catalog('acme');
assert.ok(catalogRows(demo).some((r) => r.status === 'unsupported'));
await assert.rejects(() => fixture.rollbackCatalog('acme', demo.current.catalogVersion), /already in force/);
await fixture.rollbackCatalog('acme', 2);
const after = await fixture.catalog('acme');
assert.equal(after.current.catalogVersion, 2);
assert.equal(after.current.reason, 'rollback');
assert.equal(after.current.assignment, demo.current.assignment + 1);

console.log('catalog: ok');
