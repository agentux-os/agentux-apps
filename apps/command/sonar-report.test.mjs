import assert from 'node:assert/strict';
import { renderSonarReportPanel } from './sonar-report.js';

assert.match(renderSonarReportPanel({ status: 'none' }), /No Sonar security report/);

const lockedHtml = renderSonarReportPanel({
  status: 'locked',
  report: {
    postureScore: 72,
    pqcReadinessScore: 55,
    hndlP0: 2,
    findingsCount: 1,
    digestSha256: 'deadbeef',
    findings: [{ findingId: 'f-1', severity: 'critical', sector: 'crypto', title: 'RSA-2048 Key <script>alert(1)</script>', category: 'PQC' }]
  }
});
assert.match(lockedHtml, /Executive Snapshot \(Locked/);
assert.match(lockedHtml, /72\/100/);
assert.match(lockedHtml, /data-sonar-unlock-form/);
assert.match(lockedHtml, /Redacted until unlocked/);
assert.doesNotMatch(lockedHtml, /data-sonar-checkout-btn/);
assert.doesNotMatch(lockedHtml, /<script>/);

const checkoutHtml = renderSonarReportPanel({
  status: 'locked',
  billingUrl: 'https://billing.example.invalid',
  report: {
    postureScore: 72,
    pqcReadinessScore: 55,
    hndlP0: 2,
    findingsCount: 1,
    digestSha256: 'deadbeef',
    findings: []
  }
});
assert.match(checkoutHtml, /data-sonar-checkout-btn/);
assert.match(checkoutHtml, /Pay &amp; unlock via Stripe/);

const unlockedHtml = renderSonarReportPanel({
  status: 'unlocked',
  report: {
    postureScore: 72,
    pqcReadinessScore: 55,
    hndlP0: 2,
    findingsCount: 1,
    unlockRef: 'pi_123',
    digestSha256: 'deadbeef',
    cbom: { bomFormat: 'CycloneDX', components: [{ name: 'tls-cert' }, { name: 'rsa-key' }] },
    findings: [{ findingId: 'f-1', severity: 'critical', sector: 'crypto', title: 'RSA-2048 Key', target: 'src/tls.rs:42', remediationSummary: 'Migrate to ML-KEM-768', pqc: { hndlRisk: 'p0' } }]
  }
});
assert.match(unlockedHtml, /Full Security &amp; PQC Report \(Unlocked\)/);
assert.match(unlockedHtml, /pi_123/);
assert.match(unlockedHtml, /CBOM components: <strong>2<\/strong>/);
assert.match(unlockedHtml, /src\/tls\.rs:42/);
assert.match(unlockedHtml, /Migrate to ML-KEM-768/);
assert.match(unlockedHtml, /data-sonar-download-cbom/);

console.log('validated the Command console Sonar report panel');
