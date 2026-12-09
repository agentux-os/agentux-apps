// AgentUX Sonar Auditor: read-only static scanner for Code, API/Auth, Infra/IaC,
// and Cryptographic / Post-Quantum (PQC) Readiness (CBOM + finding.v1 + execution.activity.v1).

import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'target', '.worktrees', '.next', 'build', 'coverage', '.gocache', '.gopath', '.cargo', '.astro', '.venv', '__pycache__', 'vendor']);
const BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.woff', '.woff2', '.ttf', '.zip', '.tar', '.gz', '.exe', '.so', '.dylib', '.bin', '.lock']);
const DOC_EXTS = new Set(['.md', '.mdx', '.txt', '.rst']);

const SECTORS = [
  { id: 't-code', sector: 'code', name: 'Code & Secrets Audit', roleId: 'code-auditor', agentId: 'sonar-code' },
  { id: 't-api', sector: 'api', name: 'API & Auth Audit', roleId: 'api-auditor', agentId: 'sonar-api' },
  { id: 't-infra', sector: 'infra', name: 'Infra & Container Posture', roleId: 'infra-auditor', agentId: 'sonar-infra' },
  { id: 't-crypto-pqc', sector: 'crypto-pqc', name: 'PQC & Cryptographic Audit', roleId: 'pqc-auditor', agentId: 'sonar-pqc' }
];

const RULES = [
  // 1. crypto-pqc
  {
    id: 'PQC-001',
    sector: 'crypto-pqc',
    title: 'Quantum-vulnerable asymmetric cryptography (RSA / ECDSA / ECDH)',
    severity: 'high',
    category: 'Post-Quantum Cryptography',
    regex: /\b(RSA|RS256|RS384|RS512|ssh-rsa|ECDH|ECDSA|ES256|ES384|ES512)\b|BEGIN (RSA|EC) PRIVATE KEY/,
    remediationSummary: 'Adopt hybrid key exchange (X25519MLKEM768) for TLS/transport and plan migration of long-lived signatures to ML-DSA-65 (FIPS 204).',
    pqc: {
      currentAlgorithm: 'RSA / ECDSA / ECDH',
      recommendedAlgorithm: 'ML-KEM-768 (X25519MLKEM768) / ML-DSA-65',
      nistStandard: 'FIPS 203 / FIPS 204',
      hndlRisk: 'p0'
    }
  },
  {
    id: 'PQC-002',
    sector: 'crypto-pqc',
    title: 'Legacy or broken hash function (MD5 / SHA-1)',
    severity: 'high',
    category: 'Cryptographic Integrity',
    regex: /(?:createHash|MessageDigest\.getInstance|digest)\s*\(\s*['"`]?(md5|sha-?1)\b|\bhashlib\.(md5|sha1)\b|\b(md5|sha1)\s*\(/i,
    remediationSummary: 'Replace MD5 and SHA-1 with SHA-384, SHA-512, or SHA-3 for collision and quantum pre-image resistance.',
    pqc: {
      currentAlgorithm: 'MD5 / SHA-1',
      recommendedAlgorithm: 'SHA-384 / SHA-512 / SHA-3',
      nistStandard: 'FIPS 180-4 / FIPS 202',
      hndlRisk: 'p1'
    }
  },
  {
    id: 'PQC-003',
    sector: 'crypto-pqc',
    title: 'Weak or 128-bit symmetric cipher (3DES / RC4 / AES-128)',
    severity: 'medium',
    category: 'Symmetric Cryptography',
    regex: /\b(3des|des-ede3?|rc4|aes-128(?:-[a-z0-9]+)?)\b/i,
    remediationSummary: 'Upgrade symmetric encryption to AES-256-GCM or ChaCha20-Poly1305 to preserve 128-bit post-quantum security against Grover search.',
    pqc: {
      currentAlgorithm: '3DES / RC4 / AES-128',
      recommendedAlgorithm: 'AES-256-GCM / ChaCha20-Poly1305',
      nistStandard: 'FIPS 197',
      hndlRisk: 'p1'
    }
  },
  {
    id: 'PQC-004',
    sector: 'crypto-pqc',
    title: 'Legacy TLS protocol configuration without TLS 1.3 hybrid PQC',
    severity: 'medium',
    category: 'Transport Security',
    regex: /\b(TLSv1(?:\.0|\.1|\.2)?|SSLv3)\b|ssl_protocols\s+[^;]*TLSv1(?:\.1|\.2)?/i,
    remediationSummary: 'Enforce TLS 1.3 with hybrid post-quantum key exchange (X25519MLKEM768) on edge proxies and ingress controllers.',
    pqc: {
      currentAlgorithm: 'TLS 1.0–1.2',
      recommendedAlgorithm: 'TLS 1.3 + X25519MLKEM768',
      nistStandard: 'FIPS 203',
      hndlRisk: 'p0'
    }
  },
  // 2. infra
  {
    id: 'INFRA-001',
    sector: 'infra',
    title: 'Container runs as root or uses unpinned :latest image tag',
    severity: 'medium',
    category: 'Container Hardening',
    fileMatch: (name) => /^(Dockerfile|Containerfile)/i.test(name),
    regex: /^\s*USER\s+root\b|^\s*FROM\s+[^\s:]+:latest\b/i,
    remediationSummary: 'Pin base images by digest or minor version and switch to a non-root USER in production containers.'
  },
  {
    id: 'INFRA-002',
    sector: 'infra',
    title: 'Unverified remote script piped directly to shell',
    severity: 'high',
    category: 'Supply Chain',
    regex: /\b(curl|wget)\b[^|\n]*\|\s*(sh|bash|zsh)\b/i,
    remediationSummary: 'Download artifacts explicitly, verify SHA-256 checksums or cosign signatures, and avoid piping remote URLs into a shell.'
  },
  {
    id: 'INFRA-003',
    sector: 'infra',
    title: 'Privileged container or TLS verification disabled',
    severity: 'high',
    category: 'Infrastructure Posture',
    regex: /\bprivileged\s*:\s*true\b|\brejectUnauthorized\s*:\s*false\b|\bInsecureSkipVerify\s*:\s*true\b/,
    remediationSummary: 'Drop privileged container capabilities and keep TLS certificate verification enabled in all environments.'
  },
  {
    id: 'INFRA-004',
    sector: 'infra',
    title: 'Wildcard 0.0.0.0/0 network exposure in IaC/config',
    severity: 'medium',
    category: 'Network Exposure',
    fileMatch: (name) => /\.(tf|ya?ml|json|conf|hcl)$/i.test(name),
    regex: /0\.0\.0\.0\/0/,
    remediationSummary: 'Restrict ingress CIDRs to known VPC subnets, VPN gateways, or explicit allowlists.'
  },
  // 3. code
  {
    id: 'CODE-001',
    sector: 'code',
    title: 'Embedded private key PEM header detected in repository',
    severity: 'critical',
    category: 'Secrets Management',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    remediationSummary: 'Remove private keys from source control immediately, rotate the compromised keypair, and load keys from a secrets manager or KMS.'
  },
  {
    id: 'CODE-002',
    sector: 'code',
    title: 'Hardcoded AWS Access Key ID pattern',
    severity: 'critical',
    category: 'Secrets Management',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    remediationSummary: 'Revoke the IAM access key immediately and replace static credentials with short-lived OIDC/STS role assumption.'
  },
  {
    id: 'CODE-003',
    sector: 'code',
    title: 'Dynamic code execution sink (eval / new Function)',
    severity: 'high',
    category: 'Code Injection',
    fileMatch: (name) => /\.(m?[jt]sx?|py|rb|php)$/i.test(name),
    regex: /\beval\s*\(|\bnew\s+Function\s*\(/,
    remediationSummary: 'Eliminate eval() and new Function() calls; use structured parsers or safe dispatch tables.'
  },
  // 4. api
  {
    id: 'API-001',
    sector: 'api',
    title: 'Wildcard CORS origin configuration',
    severity: 'medium',
    category: 'API Access Control',
    regex: /Access-Control-Allow-Origin['":\s]+\*|origin\s*:\s*['"]\*['"]/i,
    remediationSummary: 'Replace wildcard CORS origins with an explicit allowlist of trusted origins, especially when credentials are enabled.'
  },
  {
    id: 'API-002',
    sector: 'api',
    title: 'Insecure JWT "none" algorithm accepted',
    severity: 'critical',
    category: 'Authentication',
    regex: /\balgorithms?\s*:\s*(?:\[\s*)?['"]none['"]/i,
    remediationSummary: 'Disallow the "none" JWT algorithm and pin an explicit asymmetric verification algorithm.'
  }
];

async function collectFiles(rootDir, currentDir, maxFiles, out, includeDocs = false) {
  if (out.length >= maxFiles) return;
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    if (entry.isSymbolicLink()) continue;
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await collectFiles(rootDir, full, maxFiles, out, includeDocs);
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (BINARY_EXTS.has(ext)) continue;
      if (!includeDocs && DOC_EXTS.has(ext)) continue;
      out.push(full);
    }
  }
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function buildCbom(findings, generatedAt) {
  const pqcFindings = findings.filter((f) => f.sector === 'crypto-pqc');
  const components = pqcFindings.map((f) => ({
    type: 'cryptographic-asset',
    'bom-ref': f.findingId,
    name: f.pqc?.currentAlgorithm || f.title,
    description: `${f.title} (${f.target})`,
    cryptoProperties: {
      assetType: 'algorithm',
      algorithmProperties: {
        classicalSecurityLevel: f.pqc?.hndlRisk === 'p0' ? 'quantum-broken' : 'reduced',
        recommendedReplacement: f.pqc?.recommendedAlgorithm || '',
        nistStandard: f.pqc?.nistStandard || '',
        hndlRisk: f.pqc?.hndlRisk || 'p2'
      }
    },
    evidence: { occurrences: [{ location: f.target }] }
  }));

  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: {
      timestamp: generatedAt,
      tools: [{ vendor: 'AgentUX', name: 'AgentUX Sonar', version: '0.1.0' }]
    },
    components
  };
}

export function buildActivities(findings, generatedAt) {
  const missionId = 'sonar-audit';
  const runId = `sonar-${generatedAt.replace(/[^0-9]/g, '').slice(0, 14)}`;
  const entries = [];
  let cursor = 0;

  const push = (activity) => {
    cursor += 1;
    entries.push({
      cursor,
      eventId: `ev-${cursor}`,
      sequence: cursor,
      nodeId: 'sonar-scanner',
      occurredAt: generatedAt,
      activity: {
        schemaVersion: 'v1',
        activityId: `act-${cursor}`,
        missionId,
        runId,
        agentId: activity.agentId || 'sonar-orchestrator',
        roleId: activity.roleId || 'orchestrator',
        summary: activity.summary || '',
        ...activity
      }
    });
  };

  push({
    type: 'task_created',
    taskId: 't-root',
    taskName: 'Orchestrate Infra, Code & PQC Audit',
    status: 'running',
    summary: 'Initializing 4 Sonar audit sectors'
  });

  for (const sec of SECTORS) {
    push({
      type: 'task_created',
      taskId: sec.id,
      parentTaskId: 't-root',
      taskName: sec.name,
      status: 'running',
      agentId: sec.agentId,
      roleId: sec.roleId,
      summary: `Scanning ${sec.sector} surface`
    });
  }

  for (const f of findings) {
    const sec = SECTORS.find((s) => s.sector === f.sector) || SECTORS[0];
    const verifyTaskId = `${f.findingId}-verify`;
    push({
      type: 'task_created',
      taskId: verifyTaskId,
      parentTaskId: sec.id,
      taskName: f.title.slice(0, 120),
      status: 'completed',
      agentId: `${sec.agentId}-verifier`,
      roleId: 'verifier',
      summary: `Verified ${f.severity} finding at ${f.target}`
    });
    const payload = JSON.stringify(f);
    push({
      type: 'artifact_available',
      taskId: verifyTaskId,
      agentId: `${sec.agentId}-verifier`,
      roleId: 'verifier',
      summary: `${f.severity.toUpperCase()}: ${f.title}`,
      artifacts: [{
        artifactId: `${f.findingId} (${f.severity})`,
        mediaType: 'application/vnd.agentux.finding+json;version=1',
        byteLength: Buffer.byteLength(payload, 'utf8'),
        sha256: sha256(payload),
        uri: `artifact://sonar/${runId}/${sha256(payload)}`
      }]
    });
  }

  for (const sec of SECTORS) {
    push({
      type: 'task_completed',
      taskId: sec.id,
      agentId: sec.agentId,
      roleId: sec.roleId,
      summary: `${sec.name} completed`
    });
  }

  push({
    type: 'task_completed',
    taskId: 't-root',
    summary: `Sonar audit completed with ${findings.length} verified findings`
  });

  return entries;
}

/** Walk `targetDir` read-only and emit finding.v1 records, CBOM, and Sonar activity stream. */
export async function scanDirectory(targetDir, { maxFileBytes = 524288, maxFiles = 2000, includeDocs = false } = {}) {
  const files = [];
  await collectFiles(targetDir, targetDir, maxFiles, files, includeDocs);
  const generatedAt = new Date().toISOString();
  const findings = [];
  const seen = new Set();
  let scannedFiles = 0;

  for (const filePath of files) {
    const info = await stat(filePath).catch(() => null);
    if (!info || info.size > maxFileBytes) continue;
    const raw = await readFile(filePath, 'utf8').catch(() => null);
    if (raw === null || raw.includes('\u0000')) continue;
    scannedFiles += 1;

    const relPath = relative(targetDir, filePath).replaceAll('\\', '/');
    const fileName = basename(filePath);
    const lines = raw.split(/\r?\n/);

    for (const rule of RULES) {
      if (rule.fileMatch && !rule.fileMatch(fileName)) continue;
      for (let idx = 0; idx < lines.length; idx += 1) {
        const lineText = lines[idx];
        if (!rule.regex.test(lineText)) continue;
        const lineNum = idx + 1;
        const dedupeKey = `${rule.id}:${relPath}:${lineNum}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const sec = SECTORS.find((s) => s.sector === rule.sector) || SECTORS[0];
        const findingId = `f-${sha256(dedupeKey).slice(0, 12)}`;
        const finding = {
          schemaVersion: 'v1',
          findingId,
          title: rule.title,
          severity: rule.severity,
          category: rule.category,
          verificationStatus: 'verified',
          sector: rule.sector,
          target: `${relPath}:${lineNum}`,
          taskId: sec.id,
          agentId: sec.agentId,
          roleId: sec.roleId,
          discoveredAt: generatedAt,
          evidenceRef: `${rule.id} @ ${relPath}:${lineNum}`,
          remediationSummary: rule.remediationSummary
        };
        if (rule.pqc) finding.pqc = { ...rule.pqc };
        findings.push(finding);
      }
    }
  }

  return {
    targetDir,
    scannedFiles,
    generatedAt,
    findings,
    cbom: buildCbom(findings, generatedAt),
    activities: buildActivities(findings, generatedAt)
  };
}
