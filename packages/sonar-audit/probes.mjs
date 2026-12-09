import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Parse `openssl s_client` output for TLS protocol version and post-quantum key exchange (ML-KEM).
 * Emits `finding.v1` records for TLS < 1.3 or TLS 1.3 without ML-KEM; returns `[]` when TLS 1.3 + ML-KEM is negotiated.
 */
export function parseTlsProbeOutput(output, target, discoveredAt = new Date().toISOString()) {
  const text = String(output || '');
  const protoMatch =
    text.match(/Protocol\s*:\s*(TLSv1(?:\.\d+)?|SSLv3)/i) ||
    text.match(/New,\s*(TLSv1(?:\.\d+)?|SSLv3)\b/i);
  if (!protoMatch) return [];

  const protocol = protoMatch[1];
  const isLegacyTls = /^(?:SSLv3|TLSv1(?:\.[012])?)$/i.test(protocol);

  if (isLegacyTls) {
    const dedupeKey = `PROBE-TLS-001:${target}`;
    return [{
      schemaVersion: 'v1',
      findingId: `f-${sha256(dedupeKey).slice(0, 12)}`,
      title: `Legacy TLS protocol negotiated (${protocol}) without TLS 1.3 hybrid PQC`,
      severity: 'high',
      category: 'Transport Security',
      verificationStatus: 'verified',
      sector: 'crypto-pqc',
      target,
      taskId: 't-crypto-pqc',
      agentId: 'sonar-pqc',
      roleId: 'pqc-auditor',
      discoveredAt,
      evidenceRef: `PROBE-TLS-001 @ ${target}`,
      remediationSummary: 'Upgrade endpoint to TLS 1.3 with hybrid X25519MLKEM768 key exchange.',
      pqc: {
        currentAlgorithm: protocol,
        recommendedAlgorithm: 'TLS 1.3 + X25519MLKEM768',
        nistStandard: 'FIPS 203',
        hndlRisk: 'p0'
      }
    }];
  }

  if (!/MLKEM/i.test(text)) {
    const dedupeKey = `PROBE-PQC-001:${target}`;
    return [{
      schemaVersion: 'v1',
      findingId: `f-${sha256(dedupeKey).slice(0, 12)}`,
      title: 'TLS 1.3 endpoint lacks hybrid post-quantum key exchange (X25519MLKEM768)',
      severity: 'medium',
      category: 'Post-Quantum Cryptography',
      verificationStatus: 'verified',
      sector: 'crypto-pqc',
      target,
      taskId: 't-crypto-pqc',
      agentId: 'sonar-pqc',
      roleId: 'pqc-auditor',
      discoveredAt,
      evidenceRef: `PROBE-PQC-001 @ ${target}`,
      remediationSummary: 'Enable hybrid post-quantum key exchange (X25519MLKEM768) alongside X25519 on the TLS 1.3 listener.',
      pqc: {
        currentAlgorithm: 'TLS 1.3 (classical ECDHE/X25519)',
        recommendedAlgorithm: 'TLS 1.3 + X25519MLKEM768',
        nistStandard: 'FIPS 203',
        hndlRisk: 'p0'
      }
    }];
  }

  return [];
}

/**
 * Probe a live TLS endpoint using `openssl s_client` with X25519MLKEM768:X25519 groups
 * and return parsed `finding.v1` records.
 */
export async function probeTlsEndpoint(target, { timeoutMs = 5000 } = {}) {
  const hasPort = /:\d+$/.test(target);
  const hostPort = hasPort ? target : `${target}:443`;
  const host = target.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1').replace(/:\d+$/, '');

  const combined = await new Promise((resolve) => {
    const child = execFile(
      'openssl',
      ['s_client', '-connect', hostPort, '-servername', host, '-groups', 'X25519MLKEM768:X25519'],
      { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (_err, stdout, stderr) => {
        resolve(`${stdout || ''}\n${stderr || ''}`);
      }
    );
    if (child.stdin) child.stdin.end();
  });

  return parseTlsProbeOutput(combined, target);
}

function mapTrivySeverity(severity) {
  const s = String(severity || '').toLowerCase();
  if (s === 'critical' || s === 'high' || s === 'medium' || s === 'low' || s === 'info') return s;
  return 'info';
}

/**
 * Convert a Trivy JSON report into deduplicated `finding.v1` records.
 */
export function ingestTrivyJson(trivyReport, discoveredAt = new Date().toISOString()) {
  const results = trivyReport?.Results || [];
  const findings = [];
  const seen = new Set();

  for (const result of results) {
    const targetName = result.Target || 'image';
    const vulns = result.Vulnerabilities || [];
    for (const v of vulns) {
      const vulnId = v.VulnerabilityID || 'UNKNOWN-CVE';
      const pkgName = v.PkgName || 'unknown-pkg';
      const installed = v.InstalledVersion || 'unknown';
      const dedupeKey = `${vulnId}:${pkgName}:${targetName}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const remediationSummary = v.FixedVersion
        ? `Upgrade ${pkgName} from ${installed} to ${v.FixedVersion} (${vulnId}).`
        : `Review ${vulnId} affecting ${pkgName}@${installed}; no fixed version reported.`;

      findings.push({
        schemaVersion: 'v1',
        findingId: `f-${sha256(dedupeKey).slice(0, 12)}`,
        title: v.Title ? `${vulnId}: ${v.Title}` : `${vulnId} in ${pkgName}`,
        severity: mapTrivySeverity(v.Severity),
        category: 'Supply Chain CVE',
        verificationStatus: 'verified',
        sector: 'infra',
        target: `${targetName} (${pkgName}@${installed})`,
        taskId: 't-infra',
        agentId: 'sonar-infra',
        roleId: 'infra-auditor',
        discoveredAt,
        evidenceRef: `${vulnId} @ ${targetName}`,
        remediationSummary
      });
    }
  }

  return findings;
}
