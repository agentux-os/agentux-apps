// The organization catalog (command#57): which version of the organization's
// tools and policies is in force, where each node stands with it, and a
// rollback to an earlier published version.

/** What a node's catalog status means to an operator, and how it reads. */
export const CATALOG_STATUS = {
  applied: { label: 'applied', tone: 'ok' },
  pending: { label: 'not sent yet', tone: 'wait' },
  sending: { label: 'sending', tone: 'wait' },
  awaiting_confirmation: { label: 'waiting for someone at the node', tone: 'wait' },
  denied: { label: 'refused at the node', tone: 'bad' },
  failed: { label: 'failed', tone: 'bad' },
  unreachable: { label: 'node unreachable', tone: 'bad' },
  unsupported: { label: 'node does not take catalogs', tone: 'off' },
  none: { label: 'no catalog assigned', tone: 'off' }
};

/** "nodePolicy run.start: the node's deny wins over the organization's confirm". */
export function conflictText(conflict) {
  const where = [conflict.section, conflict.key].filter(Boolean).join(' ');
  return `${where}: the node's ${conflict.local} wins over the organization's ${conflict.organization}`;
}

/** One row per node of the organization, nodes with problems first. */
export function catalogRows(view) {
  const order = { bad: 0, wait: 1, off: 2, ok: 3 };
  return (view?.nodes || [])
    .map((node) => {
      const known = CATALOG_STATUS[node.status] || { label: node.status, tone: 'off' };
      const delivery = node.delivery || null;
      const error = delivery?.error;
      return {
        nodeId: node.nodeId,
        status: node.status,
        label: known.label,
        tone: known.tone,
        connected: Boolean(node.connected),
        version: node.appliedCatalog?.catalogVersion ?? null,
        revision: node.appliedCatalog?.applyRevision ?? delivery?.applyRevision ?? null,
        conflicts: Array.isArray(delivery?.conflicts) ? delivery.conflicts.map(conflictText) : [],
        error: error ? [error.code, error.message].filter(Boolean).join(': ') : null
      };
    })
    .sort((a, b) => order[a.tone] - order[b.tone] || a.nodeId.localeCompare(b.nodeId));
}

/** "2 of 3 node(s) applied v4 · 1 waiting · 1 do not take catalogs". */
export function catalogSummary(view) {
  if (!view?.current) return 'No catalog assigned yet: publish a definition with a catalog section.';
  const rows = catalogRows(view);
  const capable = rows.filter((r) => r.status !== 'unsupported');
  const count = (tone) => capable.filter((r) => r.tone === tone).length;
  const unsupported = rows.length - capable.length;
  return [
    `${count('ok')} of ${capable.length} node(s) applied v${view.current.catalogVersion}`,
    count('wait') && `${count('wait')} waiting`,
    count('bad') && `${count('bad')} with problems`,
    unsupported && `${unsupported} do not take catalogs`
  ].filter(Boolean).join(' · ');
}

/** Published versions a rollback may go to: all but the one in force, newest first. */
export function rollbackChoices(definitions, current) {
  return (definitions || [])
    .filter((d) => d.status === 'published' && d.definition_version !== current?.catalogVersion)
    .map((d) => d.definition_version)
    .sort((a, b) => b - a);
}

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Attach the catalog workspace to the console. */
export function mountCatalog({ api, config = {}, getNodes, getGrants, log = () => {} }) {
  const $ = (id) => document.getElementById(id);
  // The demo console has no operator: it shows its fixture catalog to anyone.
  const can = (org, capability) => api.mode === 'fixture' || (getGrants()[org] || getGrants()['*'] || []).includes(capability);
  let view = null;

  function organizations() {
    const fromConfig = [config.organizationId, ...(config.organizationIds || [])].filter(Boolean);
    const fromGrants = Object.keys(getGrants()).filter((id) => id !== '*');
    const fromNodes = getNodes().map((n) => n.organizationId).filter(Boolean);
    return [...new Set([...fromConfig, ...fromGrants, ...fromNodes])]
      .filter((id) => can(id, 'organization.read'))
      .sort((a, b) => a.localeCompare(b));
  }

  function updateAccess() {
    const list = organizations();
    const previous = $('catalog-org').value;
    $('catalog-org').innerHTML = list.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
    if (list.includes(previous)) $('catalog-org').value = previous;
    $('catalog-org').disabled = list.length < 2;
    if (!list.length) $('catalog-summary').textContent = 'No organization this operator may read. Ask an administrator for organization.read.';
  }

  function render(definitions = []) {
    const org = $('catalog-org').value;
    const current = view?.current;
    $('catalog-summary').textContent = catalogSummary(view);
    $('catalog-current').innerHTML = current
      ? `<dl class="catalog-facts">
          <div><dt>Version</dt><dd>v${esc(current.catalogVersion)}${current.reason === 'rollback' ? ' <small>(rollback)</small>' : ''}</dd></div>
          <div><dt>Assigned</dt><dd>${esc(new Date(current.assignedAt).toLocaleString())} by ${esc(current.assignedBy?.id)}</dd></div>
          <div><dt>Digest</dt><dd><code title="${esc(current.sha256)}">${esc(String(current.sha256).slice(0, 12))}…</code></dd></div>
        </dl>`
      : '';
    const rows = catalogRows(view);
    $('catalog-empty').hidden = rows.length > 0;
    $('catalog-rows').innerHTML = rows.map((r) => `<tr class="catalog-${r.tone}">
      <td><strong>${esc(r.nodeId)}</strong><small>${r.connected ? 'connected' : 'not connected'}</small></td>
      <td><span class="catalog-status">${esc(r.label)}</span>${r.error ? `<small>${esc(r.error)}</small>` : ''}</td>
      <td>${r.version === null ? '—' : `v${esc(r.version)}`}${r.revision === null ? '' : ` <small>revision ${esc(r.revision)}</small>`}</td>
      <td>${r.conflicts.length ? `<ul class="catalog-conflicts">${r.conflicts.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : '<small>none</small>'}</td>
    </tr>`).join('');
    const choices = rollbackChoices(definitions, current);
    const allowed = Boolean(org) && can(org, 'organization.publish');
    $('catalog-rollback').hidden = !allowed || !current || !choices.length;
    $('catalog-rollback-version').innerHTML = choices.map((v) => `<option value="${esc(v)}">v${esc(v)}</option>`).join('');
  }

  async function refresh() {
    updateAccess();
    const org = $('catalog-org').value;
    if (!org) { view = null; render(); return; }
    try {
      const [catalog, definitions] = await Promise.all([api.catalog(org), api.definitions(org).catch(() => [])]);
      view = catalog;
      render(definitions);
    } catch (error) {
      view = null;
      render();
      $('catalog-summary').textContent = `Catalog unavailable: ${error.message}`;
    }
  }

  $('catalog-org').addEventListener('change', () => void refresh());
  $('catalog-refresh').addEventListener('click', () => void refresh());
  $('catalog-rollback').addEventListener('submit', async (event) => {
    event.preventDefault();
    const org = $('catalog-org').value;
    const version = Number($('catalog-rollback-version').value);
    try {
      await api.rollbackCatalog(org, version);
      log(`${org}: catalog rolled back to v${version}; nodes get it as a new revision`);
    } catch (error) {
      log(`${org}: rollback to v${version} refused: ${error.message}`);
    }
    await refresh();
  });

  return { refresh, updateAccess };
}
