const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

function kpiStrip(report) {
  return `<div class="sonar-report-kpis">
    <div class="sonar-kpi"><span>Posture</span><strong>${esc(report.postureScore ?? '—')}/100</strong></div>
    <div class="sonar-kpi"><span>PQC Readiness</span><strong>${esc(report.pqcReadinessScore ?? '—')}/100</strong></div>
    <div class="sonar-kpi"><span>HNDL P0</span><strong>${esc(report.hndlP0 ?? 0)}</strong></div>
    <div class="sonar-kpi"><span>Findings</span><strong>${esc(report.findingsCount ?? (report.findings?.length ?? 0))}</strong></div>
  </div>`;
}

function renderFindingRow(finding, unlocked) {
  const sev = String(finding.severity || 'info').toLowerCase();
  const hndl = finding.pqc?.hndlRisk ? String(finding.pqc.hndlRisk).toUpperCase() : '';
  const target = unlocked ? (finding.target || finding.evidenceRef || '—') : 'Redacted until unlocked';
  const remediation = unlocked ? (finding.remediationSummary || finding.remediation || '') : '';
  return `<tr>
    <td><span class="sonar-sev sonar-sev-${esc(sev)}">${esc(sev)}</span></td>
    <td>${esc(finding.sector || '—')}</td>
    <td><strong>${esc(finding.title || finding.findingId || 'Finding')}</strong>${finding.category ? `<small class="subtle"> · ${esc(finding.category)}</small>` : ''}${remediation ? `<div class="subtle">${esc(remediation)}</div>` : ''}</td>
    <td><code>${esc(target)}</code></td>
    ${unlocked ? `<td>${hndl ? `<code>${esc(hndl)}</code>` : '—'}</td>` : ''}
  </tr>`;
}

/**
 * Renders the Sonar security & PQC report panel (none, loading, locked teaser, unlocked full, or error).
 */
export function renderSonarReportPanel(state = { status: 'none' }) {
  if (!state || state.status === 'none') {
    return '<p class="subtle">No Sonar security report published for this run.</p>';
  }
  if (state.status === 'loading') {
    return '<p class="subtle">Loading Sonar security report…</p>';
  }
  if (state.status === 'error') {
    return `<p class="inline-warning" role="status">${esc(state.error || 'Could not load Sonar security report.')}</p>`;
  }

  const report = state.report || {};
  const findings = Array.isArray(report.findings) ? report.findings : [];

  if (state.status === 'locked') {
    const checkoutButton = state.billingUrl
      ? `<button type="button" data-sonar-checkout-btn ${state.checkingOut || state.unlocking ? 'disabled' : ''}>${state.checkingOut ? 'Redirecting to Stripe…' : 'Pay &amp; unlock via Stripe'}</button>`
      : '';
    return `<div class="sonar-report-banner sonar-report-locked">
        <div>
          <strong>Executive Snapshot (Locked · HTTP 402)</strong>
          <p class="subtle">Exact targets, remediation playbooks, and the CycloneDX CBOM require an unlock token for digest <code>${esc(report.digestSha256 || '—')}</code>.</p>
        </div>
        ${checkoutButton}
      </div>
      ${kpiStrip(report)}
      ${findings.length ? `<div class="sonar-report-table-wrap"><table class="sonar-report-table"><thead><tr><th>Severity</th><th>Sector</th><th>Finding</th><th>Target</th></tr></thead><tbody>${findings.map((f) => renderFindingRow(f, false)).join('')}</tbody></table></div>` : '<p class="subtle">Zero findings in this snapshot.</p>'}
      <form class="sonar-unlock-form" data-sonar-unlock-form>
        <label>Unlock token (Ed25519 JWT)<input type="text" name="unlockToken" required placeholder="eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9..." ${state.unlocking ? 'disabled' : ''} /></label>
        <button type="submit" ${state.unlocking ? 'disabled' : ''}>${state.unlocking ? 'Unlocking…' : 'Unlock full report'}</button>
      </form>
      ${state.error ? `<p class="inline-warning" role="status">${esc(state.error)}</p>` : ''}`;
  }

  const cbomCount = Array.isArray(report.cbom?.components) ? report.cbom.components.length : 0;
  return `<div class="sonar-report-banner sonar-report-unlocked">
      <div>
        <strong>Full Security &amp; PQC Report (Unlocked)</strong>
        <p class="subtle">Ref <code>${esc(report.unlockRef || '—')}</code> · CBOM components: <strong>${esc(cbomCount)}</strong> · Digest <code>${esc(report.digestSha256 || '—')}</code></p>
      </div>
      ${report.cbom ? '<button type="button" class="secondary-button" data-sonar-download-cbom>Download CBOM JSON</button>' : ''}
    </div>
    ${kpiStrip(report)}
    ${findings.length ? `<div class="sonar-report-table-wrap"><table class="sonar-report-table"><thead><tr><th>Severity</th><th>Sector</th><th>Finding &amp; Remediation</th><th>Target</th><th>HNDL</th></tr></thead><tbody>${findings.map((f) => renderFindingRow(f, true)).join('')}</tbody></table></div>` : '<p class="subtle">Zero findings reported.</p>'}`;
}
