import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildActivities, buildCbom, scanDirectory } from './scanner.mjs';
import { ingestTrivyJson, probeTlsEndpoint } from './probes.mjs';
import { buildSarifReport, computeScores, renderExecutiveReport } from './report.mjs';
import { publishSonarReport } from './publish.mjs';
import { AGENTUX_BILLING_KEYS, computeReportDigest, verifyLocalUnlockToken } from './unlock.mjs';

function parseArgs(argv) {
  const opts = {
    targetDir: '',
    outDir: './sonar-report',
    mode: 'both',
    org: 'Target Environment',
    tlsTargets: [],
    trivyFiles: [],
    publishUrl: '',
    orgId: '',
    runId: '',
    token: process.env.AGENTUX_COMMAND_TOKEN || '',
    billingUrl: process.env.AGENTUX_BILLING_URL || '',
    unlockToken: process.env.AGENTUX_SONAR_UNLOCK_TOKEN || '',
    unlockKeys: process.env.AGENTUX_SONAR_UNLOCK_KEYS || AGENTUX_BILLING_KEYS,
    requireUnlock: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) { opts.outDir = argv[++i]; continue; }
    if (arg === '--mode' && argv[i + 1]) { opts.mode = argv[++i]; continue; }
    if (arg === '--org' && argv[i + 1]) { opts.org = argv[++i]; continue; }
    if (arg === '--tls-target' && argv[i + 1]) { opts.tlsTargets.push(argv[++i]); continue; }
    if (arg === '--trivy' && argv[i + 1]) { opts.trivyFiles.push(argv[++i]); continue; }
    if (arg === '--publish-url' && argv[i + 1]) { opts.publishUrl = argv[++i]; continue; }
    if (arg === '--org-id' && argv[i + 1]) { opts.orgId = argv[++i]; continue; }
    if (arg === '--run-id' && argv[i + 1]) { opts.runId = argv[++i]; continue; }
    if (arg === '--token' && argv[i + 1]) { opts.token = argv[++i]; continue; }
    if (arg === '--billing-url' && argv[i + 1]) { opts.billingUrl = argv[++i]; continue; }
    if (arg === '--unlock-token' && argv[i + 1]) { opts.unlockToken = argv[++i]; continue; }
    if (arg === '--unlock-keys' && argv[i + 1]) { opts.unlockKeys = argv[++i]; continue; }
    if (arg === '--require-unlock') { opts.requireUnlock = true; continue; }
    if (arg === '-h' || arg === '--help') {
      console.log('Usage: node packages/sonar-audit/cli.mjs <targetDir> [--out dir] [--mode teaser|full|both] [--org name] [--tls-target host:port]... [--trivy path.json]... [--publish-url url --org-id org --run-id run --token tok] [--billing-url url] [--unlock-token jwt] [--require-unlock]');
      process.exit(0);
    }
    if (!arg.startsWith('-') && !opts.targetDir) opts.targetDir = arg;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.targetDir) {
  console.error('Error: <targetDir> is required.');
  process.exit(2);
}

const targetPath = resolve(opts.targetDir);
const outPath = resolve(opts.outDir);

const baseScan = await scanDirectory(targetPath);
const extraFindings = [];

for (const target of opts.tlsTargets) {
  const tlsFindings = await probeTlsEndpoint(target);
  extraFindings.push(...tlsFindings);
}

for (const trivyPath of opts.trivyFiles) {
  const raw = await readFile(resolve(trivyPath), 'utf8');
  const trivyReport = JSON.parse(raw);
  extraFindings.push(...ingestTrivyJson(trivyReport, baseScan.generatedAt));
}

const allFindings = [...baseScan.findings, ...extraFindings];
const scan = {
  ...baseScan,
  findings: allFindings,
  cbom: buildCbom(allFindings, baseScan.generatedAt),
  activities: buildActivities(allFindings, baseScan.generatedAt)
};
const scores = computeScores(scan.findings);
const contentDigest = computeReportDigest(scan.findings, scan.cbom);
const effectiveOrg = opts.orgId || opts.org;
const effectiveRun = opts.runId || 'latest';

let verifiedUnlock = null;
if (opts.unlockToken) {
  try {
    verifiedUnlock = verifyLocalUnlockToken({
      token: opts.unlockToken,
      org: effectiveOrg,
      run: effectiveRun,
      digest: contentDigest,
      publicKeys: opts.unlockKeys
    });
  } catch (err) {
    console.error(`Error: invalid --unlock-token: ${err.message}`);
    process.exit(3);
  }
}

await mkdir(outPath, { recursive: true });
await writeFile(join(outPath, 'findings.v1.json'), JSON.stringify(scan.findings, null, 2));
await writeFile(join(outPath, 'activity.v1.json'), JSON.stringify(scan.activities, null, 2));
await writeFile(join(outPath, 'report.sarif.json'), JSON.stringify(buildSarifReport(scan), null, 2));

const allowFull = !opts.requireUnlock || Boolean(verifiedUnlock);
if (allowFull) {
  await writeFile(join(outPath, 'cbom.json'), JSON.stringify(scan.cbom, null, 2));
}

if (opts.mode === 'teaser' || opts.mode === 'both' || !allowFull) {
  await writeFile(join(outPath, 'report-teaser.html'), renderExecutiveReport(scan, {
    mode: 'teaser',
    organization: opts.org,
    billingUrl: opts.billingUrl,
    orgId: effectiveOrg,
    runId: effectiveRun
  }));
}
if ((opts.mode === 'full' || opts.mode === 'both') && allowFull) {
  await writeFile(join(outPath, 'report-full.html'), renderExecutiveReport(scan, { mode: 'full', organization: opts.org }));
}

console.log(`AgentUX Sonar scanned ${scan.scannedFiles} files -> ${scan.findings.length} findings`);
console.log(`Posture Score: ${scores.postureScore}/100 | PQC Readiness: ${scores.pqcReadinessScore}/100 | HNDL P0: ${scores.hndlCounts.p0}`);
if (verifiedUnlock) {
  console.log(`Report unlocked locally (ref: ${verifiedUnlock.ref})`);
} else if (!allowFull) {
  console.log(`Report locked (Document SHA-256: ${contentDigest}). Pass --unlock-token <jwt> to generate report-full.html and cbom.json.`);
}
console.log(`Artifacts written to ${outPath}`);

if (opts.publishUrl) {
  if (!opts.orgId || !opts.runId) {
    console.error('Error: --org-id and --run-id are required when --publish-url is set.');
    process.exit(2);
  }
  const teaser = await publishSonarReport({
    baseUrl: opts.publishUrl,
    orgId: opts.orgId,
    runId: opts.runId,
    token: opts.token,
    scan
  });
  console.log(`Published Sonar report to ${opts.publishUrl} (digest ${teaser.digestSha256 || 'n/a'})`);
}
