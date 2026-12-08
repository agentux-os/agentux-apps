import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanDirectory } from './scanner.mjs';
import { buildRemediationRecipe } from './remediation.mjs';
import { buildSarifReport, computeScores, renderExecutiveReport } from './report.mjs';
import { buildSonarModel, renderSonarView } from '../../apps/command/sonar.js';

async function createSyntheticRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'agentux-sonar-test-'));
  await writeFile(join(dir, 'crypto.js'), [
    'const hash = crypto.createHash("md5");',
    'const jwtAlg = "RS256";',
    'const tls = { minVersion: "TLSv1.2", cipher: "aes-128-cbc" };'
  ].join('\n'));
  await writeFile(join(dir, 'Dockerfile'), [
    'FROM node:latest',
    'USER root',
    'RUN curl -sSL https://example.org/install.sh | sh'
  ].join('\n'));
  await writeFile(join(dir, 'api.js'), [
    'const cors = { origin: "*" };',
    'const verify = { algorithms: ["none"] };'
  ].join('\n'));
  await writeFile(join(dir, 'secrets.js'), [
    `const pem = "-----BEGIN RSA ${'PRIVATE KEY-----'}";`,
    'const fn = eval("1+1");'
  ].join('\n'));
  return dir;
}

test('scanDirectory emits finding.v1, CycloneDX CBOM, and Sonar-compatible activities', async () => {
  const dir = await createSyntheticRepo();
  try {
    const res = await scanDirectory(dir);
    assert.equal(res.scannedFiles, 4);
    assert.ok(res.findings.length >= 9);

    const sectors = new Set(res.findings.map((f) => f.sector));
    assert.deepEqual([...sectors].sort(), ['api', 'code', 'crypto-pqc', 'infra']);

    for (const f of res.findings) {
      assert.equal(f.schemaVersion, 'v1');
      assert.ok(f.findingId);
      assert.ok(f.title);
      assert.ok(['critical', 'high', 'medium', 'low', 'info'].includes(f.severity));
      assert.equal(f.verificationStatus, 'verified');
      if (f.sector === 'crypto-pqc') {
        assert.ok(f.pqc?.recommendedAlgorithm);
        assert.ok(['p0', 'p1', 'p2'].includes(f.pqc.hndlRisk));
      }
    }

    assert.equal(res.cbom.bomFormat, 'CycloneDX');
    assert.equal(res.cbom.specVersion, '1.6');
    assert.ok(res.cbom.components.length >= 3);

    const model = buildSonarModel(res.activities);
    assert.equal(model.sectors.length, 4);
    assert.equal(model.counts.highlights, res.findings.length);
    const html = renderSonarView(model, { tab: 'highlights' });
    assert.match(html, /AgentUX Sonar execution radar/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('renderExecutiveReport supports teaser redaction, full report, XSS escaping, and SARIF', async () => {
  const dir = await createSyntheticRepo();
  try {
    const res = await scanDirectory(dir);
    const scores = computeScores(res.findings);
    assert.ok(scores.postureScore < 100);
    assert.ok(scores.pqcReadinessScore < 100);
    assert.ok(scores.hndlCounts.p0 >= 1);

    const teaser = renderExecutiveReport(res, { mode: 'teaser', organization: '<script>alert(1)</script>' });
    assert.doesNotMatch(teaser, /<script>alert/);
    assert.match(teaser, /\[Redacted in preview\]/);
    assert.doesNotMatch(teaser, /crypto\.js:1/);
    assert.doesNotMatch(teaser, /Dockerfile:1/);
    assert.match(teaser, /Unlock Full Report, CBOM &amp; Auto-Fix Playbook/);
    assert.match(teaser, /<details class="unlock-preview">/);
    assert.match(teaser, /CycloneDX 1\.6 CBOM/);
    assert.match(teaser, /NIST FIPS 203\/204/);
    assert.match(teaser, /30\/60\/90-day roadmap/);
    assert.match(teaser, /Ready-to-apply remediation patches/);
    assert.match(teaser, /<a class="unlock-cta" href="\/report-full\.html">Open Full Audit Report<\/a>/);
    assert.doesNotMatch(teaser, /Auto-Fix &amp; Hardening Playbook/);

    const full = renderExecutiveReport(res, { mode: 'full', organization: 'Acme Corp' });
    assert.match(full, /crypto\.js:1/);
    assert.match(full, /30 \/ 60 \/ 90-Day Protection Roadmap/);
    assert.match(full, /Post-Quantum Cryptography \(PQC\) Migration Matrix/);
    assert.match(full, /Auto-Fix &amp; Hardening Playbook/);
    assert.match(full, /<pre><code>[\s\S]*X25519MLKEM768[\s\S]*<\/code><\/pre>/);
    assert.match(full, /openssl s_client/);
    assert.match(full, /&lt;image-or-container&gt;/);
    assert.doesNotMatch(full, /<image-or-container>/);
    // INFRA-001 appears twice in Dockerfile (lines 1 and 2) and must be deduplicated into one recipe card.
    const infraRecipeCount = (full.match(/Pin Base Image by SHA-256 Digest &amp; Run as Non-Root USER/g) || []).length;
    assert.equal(infraRecipeCount, 1);

    const sarif = buildSarifReport(res);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].results.length, res.findings.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildRemediationRecipe tailors snippets and commands by rule ID and sector/category fallbacks', () => {
  const pqc = buildRemediationRecipe({ evidenceRef: 'PQC-001 @ tls.conf:10', sector: 'crypto-pqc' });
  assert.match(pqc.snippet, /TLSv1\.3/);
  assert.match(pqc.snippet, /X25519MLKEM768/);
  assert.match(pqc.command, /openssl s_client/);

  const pqcTls = buildRemediationRecipe({ evidenceRef: 'PQC-004 @ nginx.conf:4', sector: 'crypto-pqc' });
  assert.match(pqcTls.snippet, /TLSv1\.3/);
  assert.match(pqcTls.snippet, /X25519MLKEM768/);
  assert.match(pqcTls.command, /openssl s_client/);

  const pqcHash = buildRemediationRecipe({ evidenceRef: 'PQC-002 @ hash.js:1' });
  assert.match(pqcHash.snippet, /sha384/i);
  assert.match(pqcHash.command, /SHA384/);

  const pqcSym = buildRemediationRecipe({ evidenceRef: 'PQC-003 @ cipher.js:1' });
  assert.match(pqcSym.snippet, /aes-256-gcm/);
  assert.match(pqcSym.command, /aes-256-gcm/);

  const infra = buildRemediationRecipe({ evidenceRef: 'INFRA-001 @ Dockerfile:1', sector: 'infra' });
  assert.match(infra.snippet, /USER\s+node/);
  assert.match(infra.snippet, /@sha256:/);
  assert.match(infra.command, /docker inspect.*podman inspect/);

  const infraSupply = buildRemediationRecipe({ evidenceRef: 'INFRA-002 @ Dockerfile:3' });
  assert.match(infraSupply.snippet, /sha256sum --check/);

  const infraPriv = buildRemediationRecipe({ evidenceRef: 'INFRA-003 @ deploy.yaml:8' });
  assert.match(infraPriv.snippet, /privileged:\s*false/);
  assert.match(infraPriv.snippet, /rejectUnauthorized:\s*true/);

  const infraNet = buildRemediationRecipe({ evidenceRef: 'INFRA-004 @ sg.tf:12' });
  assert.match(infraNet.snippet, /cidr_blocks/);
  assert.match(infraNet.command, /0\\\.0\\\.0\\\.0\/0/);

  const codeKey = buildRemediationRecipe({ evidenceRef: 'CODE-001 @ key.js:1' });
  assert.match(codeKey.snippet, /KMS|Secrets Manager/i);

  const codeIam = buildRemediationRecipe({ evidenceRef: 'CODE-002 @ ci.yml:4' });
  assert.match(codeIam.snippet, /OIDC\/STS/);

  const codeEval = buildRemediationRecipe({ evidenceRef: 'CODE-003 @ secrets.js:2', sector: 'code' });
  assert.match(codeEval.snippet, /JSON\.parse/);
  assert.doesNotMatch(codeEval.title, /unknown/i);
  assert.match(codeEval.command, /eval/);

  const apiCors = buildRemediationRecipe({ evidenceRef: 'API-001 @ api.js:1' });
  assert.match(apiCors.snippet, /ALLOWED_ORIGINS/);

  const apiJwt = buildRemediationRecipe({ evidenceRef: 'API-002 @ api.js:2', sector: 'api' });
  assert.match(apiJwt.snippet, /jwtVerify/);
  assert.match(apiJwt.snippet, /ES384/);
  assert.match(apiJwt.command, /none/);

  const sectorFallback = buildRemediationRecipe({ sector: 'infra', category: 'Custom Host Control' });
  assert.ok(sectorFallback.title && sectorFallback.language && sectorFallback.snippet && sectorFallback.command);

  const categoryFallback = buildRemediationRecipe({ category: 'Secrets Management' });
  assert.match(categoryFallback.snippet, /KMS/i);

  const genericFallback = buildRemediationRecipe({ category: 'Custom <Policy>', remediationSummary: 'Enforce "strict" mode' });
  assert.match(genericFallback.title, /Custom <Policy>/);
  assert.match(genericFallback.snippet, /Enforce "strict" mode/);
});

test('renderExecutiveReport escapes HTML in playbook snippets, commands, and custom targets', () => {
  const xssScan = {
    scannedFiles: 1,
    generatedAt: '2026-12-08T19:00:00Z',
    findings: [{
      findingId: 'f-xss',
      title: 'Unsafe <script>alert("t")</script>',
      severity: 'high',
      sector: 'custom',
      category: 'Custom <img src=x onerror=alert(1)>',
      target: 'src/<evil>.js:9',
      evidenceRef: 'CUSTOM-999 @ src/<evil>.js:9',
      remediationSummary: 'Avoid <script> & "unsafe" eval'
    }]
  };

  const full = renderExecutiveReport(xssScan, { mode: 'full', organization: 'Sec <Corp> & Co' });
  assert.match(full, /Auto-Fix &amp; Hardening Playbook/);
  assert.doesNotMatch(full, /<script>alert/);
  assert.doesNotMatch(full, /<img src=x/);
  assert.match(full, /src\/&lt;evil&gt;\.js:9/);
  assert.match(full, /Avoid &lt;script&gt; &amp; &quot;unsafe&quot; eval/);

  const emptyFull = renderExecutiveReport({ scannedFiles: 2, generatedAt: '2026-12-08T19:00:00Z', findings: [] }, { mode: 'full' });
  assert.match(emptyFull, /Auto-Fix &amp; Hardening Playbook/);
  assert.match(emptyFull, /No remediation recipes required/);
});
