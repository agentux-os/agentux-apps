// AgentUX Sonar Report Generator: Posture & PQC Readiness scoring, 30/60/90-day
// roadmap, Executive HTML/PDF (teaser vs. full), and SARIF 2.1.0 export.

import { createHash } from 'node:crypto';
import { buildRemediationRecipe, parseRuleId } from './remediation.mjs';

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

const SEVERITY_WEIGHT = { critical: 18, high: 10, medium: 4, low: 1, info: 0 };
const PQC_WEIGHT = { p0: 15, p1: 7, p2: 3 };
const SARIF_LEVEL = { critical: 'error', high: 'error', medium: 'warning', low: 'note', info: 'note' };

/** Compute Posture Score, PQC Readiness Score, and breakdowns. */
export function computeScores(findings = []) {
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const bySector = {};
  const hndlCounts = { p0: 0, p1: 0, p2: 0 };

  let posturePenalty = 0;
  let pqcPenalty = 0;

  for (const f of findings) {
    const sev = f.severity || 'info';
    bySeverity[sev] = (bySeverity[sev] || 0) + 1;
    const sec = f.sector || 'general';
    bySector[sec] = (bySector[sec] || 0) + 1;
    posturePenalty += SEVERITY_WEIGHT[sev] || 0;

    if (f.pqc?.hndlRisk) {
      const risk = f.pqc.hndlRisk;
      hndlCounts[risk] = (hndlCounts[risk] || 0) + 1;
      pqcPenalty += PQC_WEIGHT[risk] || 0;
    }
  }

  return {
    postureScore: Math.max(0, Math.min(100, 100 - posturePenalty)),
    pqcReadinessScore: Math.max(0, Math.min(100, 100 - pqcPenalty)),
    bySeverity,
    bySector,
    hndlCounts
  };
}

/** Group findings into a 30 / 60 / 90-day protection roadmap. */
export function buildRoadmap(findings = []) {
  const day30 = [];
  const day60 = [];
  const day90 = [];
  const seen = new Set();

  for (const f of findings) {
    const key = `${f.title}:${f.sector || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const item = {
      title: f.title,
      severity: f.severity,
      sector: f.sector || 'general',
      remediation: f.remediationSummary || 'Review and remediate finding.'
    };
    if (f.severity === 'critical' || f.severity === 'high' || f.pqc?.hndlRisk === 'p0') {
      day30.push(item);
    } else if (f.severity === 'medium') {
      day60.push(item);
    } else {
      day90.push(item);
    }
  }

  if (!day90.length && findings.some((f) => f.sector === 'crypto-pqc')) {
    day90.push({
      title: 'Establish Crypto-Agility & Automated Key Rotation',
      severity: 'info',
      sector: 'crypto-pqc',
      remediation: 'Abstract cryptographic providers and automate hybrid ML-KEM / ML-DSA certificate rotation.'
    });
  }

  return { day30, day60, day90 };
}

function scoreTone(score) {
  if (score >= 80) return 'ok';
  if (score >= 50) return 'warn';
  return 'bad';
}

function collectPlaybookRecipes(findings = []) {
  const byKey = new Map();
  for (const f of findings) {
    const recipe = buildRemediationRecipe(f);
    const key = `${recipe.title}\0${recipe.language}\0${recipe.snippet}\0${recipe.command}`;
    const ruleLabel = parseRuleId(f) || String(f?.sector || f?.category || f?.findingId || 'GENERAL').toUpperCase();
    let entry = byKey.get(key);
    if (!entry) {
      entry = { ...recipe, ruleIds: new Set(), targets: new Set() };
      byKey.set(key, entry);
    }
    if (ruleLabel) entry.ruleIds.add(ruleLabel);
    if (f?.target) entry.targets.add(String(f.target));
  }
  return [...byKey.values()].map((entry) => ({
    title: entry.title,
    language: entry.language,
    snippet: entry.snippet,
    command: entry.command,
    ruleIds: [...entry.ruleIds],
    targets: [...entry.targets]
  }));
}

function sanitizeHttpUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(String(rawUrl));
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString().replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
}

function renderTeaserUnlock({ pqcFindings, findings, scores, roadmap, recipeCount, contentDigest, billingUrl, orgId, runId }) {
  const safeBilling = sanitizeHttpUrl(billingUrl);
  const cleanOrg = String(orgId || 'target-org').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 128) || 'target-org';
  const cleanRun = String(runId || 'latest').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 128) || 'latest';
  const ctaBlock = safeBilling
    ? `<form class="unlock-pay-form" action="${esc(safeBilling)}/v1/pay" method="GET" target="_blank">
        <input type="hidden" name="org" value="${esc(cleanOrg)}">
        <input type="hidden" name="run" value="${esc(cleanRun)}">
        <input type="hidden" name="digest" value="${esc(contentDigest)}">
        <input type="email" name="email" placeholder="Email to receive unlock key" aria-label="Email to receive unlock key">
        <button type="submit" class="unlock-cta">Pay &amp; Unlock Full Report</button>
      </form>`
    : '<a class="unlock-cta" href="/report-full.html">Open Full Audit Report</a>';
  return `<section class="card upsell unlock-banner">
        <div class="unlock-head">
          <div>
            <p class="eyebrow">Post-Quantum Readiness &amp; CBOM Matrix (Locked)</p>
            <h2>Unlock Full Report, CBOM &amp; Auto-Fix Playbook</h2>
            <p class="muted">${pqcFindings.length} cryptographic assets require review (${scores.hndlCounts.p0} immediate Harvest-Now-Decrypt-Later P0 risks) across ${findings.length} verified findings.</p>
            <p class="muted">Document SHA-256: <code>${esc(contentDigest)}</code></p>
          </div>
          ${ctaBlock}
        </div>
        <details class="unlock-preview">
          <summary>Preview Deliverable Checklist (${recipeCount} Auto-Fix Recipes Included)</summary>
          <ul class="unlock-checklist">
            <li><strong>CycloneDX 1.6 CBOM</strong> — Complete cryptographic bill of materials (${pqcFindings.length} assets) with exact file locations.</li>
            <li><strong>NIST FIPS 203/204 PQC migration table</strong> — HNDL risk classification (${scores.hndlCounts.p0} P0, ${scores.hndlCounts.p1} P1) and ML-KEM / ML-DSA replacement targets.</li>
            <li><strong>30/60/90-day roadmap</strong> — Prioritized execution schedule (${roadmap.day30.length} immediate, ${roadmap.day60.length} structural, ${roadmap.day90.length} agility actions).</li>
            <li><strong>Ready-to-apply remediation patches</strong> — ${recipeCount} copy-paste hardening snippets and verification commands.</li>
          </ul>
        </details>
      </section>`;
}

function renderPlaybookSection(recipes) {
  return `<section class="card">
        <h2>Auto-Fix &amp; Hardening Playbook</h2>
        ${recipes.length ? `<div class="playbook-list">
          ${recipes.map((r) => `<article class="playbook-item">
            <div class="playbook-meta">
              <div>
                <strong>${esc(r.title)}</strong>
                <div class="playbook-tags muted">
                  ${r.ruleIds.map((id) => `<span class="pill">${esc(id)}</span>`).join('')}
                  ${r.targets.length ? `<span>Targets: ${r.targets.map((t) => `<code>${esc(t)}</code>`).join(', ')}</span>` : ''}
                </div>
              </div>
              <span class="pill">${esc(r.language)}</span>
            </div>
            <pre><code>${esc(r.snippet)}</code></pre>
            <div class="playbook-cmd"><span class="muted">Verify:</span> <code>${esc(r.command)}</code></div>
          </article>`).join('')}
        </div>` : '<p class="muted">No remediation recipes required — zero verified findings detected.</p>'}
      </section>`;
}

/** Render a standalone dark-mode Executive HTML report (teaser or full). */
export function renderExecutiveReport(scanResult, { mode = 'full', organization = 'Target Environment', billingUrl = '', orgId = '', runId = '' } = {}) {
  const findings = scanResult?.findings || [];
  const scores = computeScores(findings);
  const roadmap = buildRoadmap(findings);
  const recipes = collectPlaybookRecipes(findings);
  const isTeaser = mode === 'teaser';
  const digest = createHash('sha256').update(JSON.stringify(findings)).digest('hex');
  const contentDigest = createHash('sha256').update(JSON.stringify({ findings, cbom: scanResult?.cbom ?? null })).digest('hex');

  const pqcFindings = findings.filter((f) => f.pqc);
  const sectorsHtml = Object.entries(scores.bySector)
    .map(([sec, count]) => `<span class="pill"><strong>${esc(sec)}</strong> ${count}</span>`)
    .join('') || '<span class="muted">No issues detected</span>';

  const findingsRows = findings.map((f) => {
    const targetCell = isTeaser ? '<span class="redacted">[Redacted in preview]</span>' : `<code>${esc(f.target || '')}</code>`;
    const remCell = isTeaser ? '<span class="redacted">[Unlock Full Report for remediation]</span>' : esc(f.remediationSummary || '');
    return `<tr>
      <td><span class="sev sev-${esc(f.severity)}">${esc(f.severity)}</span></td>
      <td>${esc(f.sector || 'general')}</td>
      <td><strong>${esc(f.title)}</strong><div class="muted">${esc(f.category)}</div></td>
      <td>${targetCell}</td>
      <td>${remCell}</td>
    </tr>`;
  }).join('');

  const pqcSection = isTeaser
    ? renderTeaserUnlock({ pqcFindings, findings, scores, roadmap, recipeCount: recipes.length, contentDigest, billingUrl, orgId: orgId || organization, runId })
    : `<section class="card">
        <h2>Post-Quantum Cryptography (PQC) Migration Matrix</h2>
        ${pqcFindings.length ? `<table>
          <thead><tr><th>HNDL Risk</th><th>Current Algorithm</th><th>Target Location</th><th>NIST Standard</th><th>Recommended Migration</th></tr></thead>
          <tbody>${pqcFindings.map((f) => `<tr>
            <td><span class="sev sev-${f.pqc.hndlRisk === 'p0' ? 'critical' : 'medium'}">${esc(String(f.pqc.hndlRisk).toUpperCase())}</span></td>
            <td>${esc(f.pqc.currentAlgorithm)}</td>
            <td><code>${esc(f.target)}</code></td>
            <td>${esc(f.pqc.nistStandard)}</td>
            <td>${esc(f.pqc.recommendedAlgorithm)}</td>
          </tr>`).join('')}</tbody>
        </table>` : '<p class="muted">No quantum-vulnerable cryptographic patterns detected in scanned files.</p>'}
      </section>
      <section class="card">
        <h2>30 / 60 / 90-Day Protection Roadmap</h2>
        <div class="roadmap-grid">
          <div><h3>0–30 Days (Immediate)</h3><ul>${roadmap.day30.map((r) => `<li><strong>${esc(r.title)}</strong><br><span class="muted">${esc(r.remediation)}</span></li>`).join('') || '<li class="muted">None</li>'}</ul></div>
          <div><h3>31–60 Days (Structural)</h3><ul>${roadmap.day60.map((r) => `<li><strong>${esc(r.title)}</strong><br><span class="muted">${esc(r.remediation)}</span></li>`).join('') || '<li class="muted">None</li>'}</ul></div>
          <div><h3>61–90 Days (PQC &amp; Agility)</h3><ul>${roadmap.day90.map((r) => `<li><strong>${esc(r.title)}</strong><br><span class="muted">${esc(r.remediation)}</span></li>`).join('') || '<li class="muted">None</li>'}</ul></div>
        </div>
      </section>`;

  const playbookSection = isTeaser ? '' : renderPlaybookSection(recipes);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>AgentUX Sonar — ${esc(organization)} (${isTeaser ? 'Executive Snapshot' : 'Full Audit Report'})</title>
  <style>
    :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; background: #101316; color: #f2f5ef; }
    body { margin: 0; padding: 32px; background: #101316; color: #f2f5ef; }
    .wrap { max-width: 1120px; margin: auto; display: grid; gap: 18px; }
    .eyebrow { color: #c6f36b; font-size: 11px; font-weight: 800; letter-spacing: .16em; text-transform: uppercase; margin: 0 0 6px; }
    h1 { margin: 0 0 6px; font-size: 28px; } h2 { margin: 0 0 12px; font-size: 17px; } h3 { margin: 0 0 8px; font-size: 13px; color: #c6f36b; }
    .muted { color: #8e9894; font-size: 12px; }
    .card { background: #151a1c; border: 1px solid #29322f; border-radius: 12px; padding: 18px 20px; }
    .upsell { border-color: #c6f36b; background: #162017; }
    .scores { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
    .score-val { font-size: 32px; font-weight: 700; margin: 6px 0 2px; }
    .tone-ok { color: #c6f36b; } .tone-warn { color: #ffc857; } .tone-bad { color: #ff876b; }
    .pills { display: flex; flex-wrap: wrap; gap: 8px; }
    .pill { border: 1px solid #29322f; border-radius: 99px; padding: 4px 10px; font-size: 12px; background: #101316; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid #29322f; vertical-align: top; }
    th { color: #8e9894; font-size: 11px; text-transform: uppercase; }
    code { font-family: ui-monospace, monospace; font-size: 11px; color: #c6f36b; word-break: break-all; }
    pre { margin: 0; padding: 12px; border-radius: 8px; background: #0b0e10; border: 1px solid #222926; overflow-x: auto; }
    pre code { display: block; word-break: normal; white-space: pre; font-size: 12px; line-height: 1.45; }
    .sev { font-size: 10px; font-weight: 700; text-transform: uppercase; padding: 2px 7px; border-radius: 99px; border: 1px solid #29322f; }
    .sev-critical, .sev-high { color: #ff876b; border-color: #71433a; }
    .sev-medium { color: #ffc857; border-color: #71603c; }
    .sev-low, .sev-info { color: #c6f36b; border-color: #4d652f; }
    .redacted { color: #ffc857; font-style: italic; }
    .unlock-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; }
    .unlock-pay-form { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .unlock-pay-form input[type="email"] { background: #0b0e10; color: #f2f5ef; border: 1px solid #2e4228; border-radius: 8px; padding: 10px 12px; font-size: 13px; min-width: 220px; }
    .unlock-cta { display: inline-block; background: #c6f36b; color: #101316; font-weight: 700; font-size: 13px; text-decoration: none; padding: 10px 16px; border-radius: 8px; white-space: nowrap; border: 0; cursor: pointer; }
    .unlock-cta:hover { filter: brightness(1.06); }
    .unlock-preview { margin-top: 14px; border: 1px solid #2e4228; border-radius: 8px; background: #101612; padding: 10px 14px; }
    .unlock-preview summary { cursor: pointer; font-weight: 600; font-size: 13px; color: #c6f36b; }
    .unlock-checklist { margin: 10px 0 2px; padding-left: 18px; display: grid; gap: 6px; font-size: 12px; }
    .playbook-list { display: grid; gap: 14px; }
    .playbook-item { border: 1px solid #29322f; border-radius: 10px; padding: 14px; background: #101316; display: grid; gap: 10px; }
    .playbook-meta { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 8px; }
    .playbook-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; }
    .playbook-cmd { font-size: 12px; display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
    .roadmap-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
    .roadmap-grid ul { margin: 0; padding-left: 16px; display: grid; gap: 8px; font-size: 12px; }
    @media (max-width: 800px) { .scores, .roadmap-grid { grid-template-columns: 1fr; } }
    @media print { body { background: #fff; color: #111; } .card { border-color: #ccc; background: #fff; } }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="card">
      <p class="eyebrow">AGENTUX SONAR · ${isTeaser ? 'EXECUTIVE SNAPSHOT' : 'FULL AUDIT & PQC REPORT'}</p>
      <h1>${esc(organization)}</h1>
      <p class="muted">Scanned ${esc(scanResult?.scannedFiles || 0)} files · Generated ${esc(scanResult?.generatedAt || '')} · Findings ${findings.length}</p>
    </header>
    <section class="scores">
      <div class="card"><span class="muted">Posture Score</span><div class="score-val tone-${scoreTone(scores.postureScore)}">${scores.postureScore}/100</div><span class="muted">${scores.bySeverity.critical} critical · ${scores.bySeverity.high} high</span></div>
      <div class="card"><span class="muted">PQC Readiness</span><div class="score-val tone-${scoreTone(scores.pqcReadinessScore)}">${scores.pqcReadinessScore}/100</div><span class="muted">${scores.hndlCounts.p0} HNDL P0 · ${scores.hndlCounts.p1} P1</span></div>
      <div class="card"><span class="muted">Verified Findings</span><div class="score-val">${findings.length}</div><span class="muted">${scores.bySeverity.medium} medium · ${scores.bySeverity.low} low</span></div>
      <div class="card"><span class="muted">Sectors</span><div class="pills" style="margin-top:8px">${sectorsHtml}</div></div>
    </section>
    ${pqcSection}
    <section class="card">
      <h2>Verified Findings (${findings.length})</h2>
      ${findings.length ? `<table>
        <thead><tr><th>Severity</th><th>Sector</th><th>Finding</th><th>Target</th><th>Remediation</th></tr></thead>
        <tbody>${findingsRows}</tbody>
      </table>` : '<p class="muted">No verified findings detected.</p>'}
    </section>
    ${playbookSection}
    <footer class="muted">Report SHA-256: <code>${esc(digest)}</code> · Generated by AgentUX Sonar</footer>
  </main>
</body>
</html>`;
}

/** Export findings as a SARIF 2.1.0 JSON object. */
export function buildSarifReport(scanResult) {
  const findings = scanResult?.findings || [];
  const rulesMap = new Map();
  const results = findings.map((f) => {
    const [uri, lineStr] = String(f.target || 'unknown:1').split(':');
    const ruleId = String(f.evidenceRef || f.findingId).split(' ')[0];
    if (!rulesMap.has(ruleId)) {
      rulesMap.set(ruleId, {
        id: ruleId,
        name: f.category,
        shortDescription: { text: f.title },
        help: { text: f.remediationSummary || f.title }
      });
    }
    return {
      ruleId,
      level: SARIF_LEVEL[f.severity] || 'warning',
      message: { text: `${f.title}${f.pqc ? ` (Migrate to ${f.pqc.recommendedAlgorithm})` : ''}` },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri },
          region: { startLine: Number(lineStr) || 1 }
        }
      }]
    };
  });

  return {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'AgentUX Sonar',
          version: '0.1.0',
          rules: [...rulesMap.values()]
        }
      },
      results
    }]
  };
}
