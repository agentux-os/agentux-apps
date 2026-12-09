// AgentUX Sonar Auto-Fix Playbook: rule-specific hardening snippets and
// CLI verification commands keyed by rule ID, sector, or category.

const HYBRID_PQC_TLS_RECIPE = Object.freeze({
  title: 'Enforce TLS 1.3 + X25519MLKEM768 Hybrid Post-Quantum Key Exchange',
  language: 'nginx',
  snippet: [
    '# Nginx / OpenSSL 3.5+ hybrid PQC transport configuration (NIST FIPS 203 / FIPS 204)',
    'ssl_protocols TLSv1.3;',
    'ssl_ecdh_curve X25519MLKEM768:X25519;',
    'ssl_conf_command Groups X25519MLKEM768:X25519;',
    'ssl_prefer_server_ciphers off;',
    '# For long-lived RSA/ECDSA signing, plan migration to ML-DSA-65 (FIPS 204)'
  ].join('\n'),
  command: 'openssl s_client -connect localhost:443 -tls1_3 -groups X25519MLKEM768 </dev/null'
});

const RULE_RECIPES = Object.freeze({
  'PQC-001': HYBRID_PQC_TLS_RECIPE,
  'PQC-004': HYBRID_PQC_TLS_RECIPE,
  'PQC-002': Object.freeze({
    title: 'Upgrade Legacy Hash Functions (MD5 / SHA-1) to SHA-384',
    language: 'javascript',
    snippet: [
      "import { createHash } from 'node:crypto';",
      '',
      '// Replace MD5 / SHA-1 with SHA-384 (FIPS 180-4) for collision & quantum pre-image resistance',
      "const digest = createHash('sha384').update(payload).digest('hex');"
    ].join('\n'),
    command: 'openssl list -digest-algorithms | grep -i SHA384 && ! grep -rnE "(createHash|hashlib\\.|MessageDigest\\.getInstance).*?(md5|sha-?1)" .'
  }),
  'PQC-003': Object.freeze({
    title: 'Upgrade Weak / 128-Bit Symmetric Ciphers to AES-256-GCM',
    language: 'javascript',
    snippet: [
      "import { createCipheriv, randomBytes } from 'node:crypto';",
      '',
      '// Replace 3DES / RC4 / AES-128 with AES-256-GCM to retain 128-bit post-quantum security',
      'const key = randomBytes(32);',
      'const iv = randomBytes(12);',
      "const cipher = createCipheriv('aes-256-gcm', key, iv);"
    ].join('\n'),
    command: 'openssl list -cipher-algorithms | grep -i aes-256-gcm && ! grep -rnEi "\\b(3des|rc4|aes-128)\\b" .'
  }),
  'INFRA-001': Object.freeze({
    title: 'Pin Base Image by SHA-256 Digest & Run as Non-Root USER',
    language: 'dockerfile',
    snippet: [
      '# Pin an immutable @sha256: digest and drop root privileges in production containers',
      'FROM node:22-alpine@sha256:REPLACE_WITH_VERIFIED_IMAGE_DIGEST',
      'WORKDIR /app',
      'COPY --chown=node:node package*.json ./',
      'RUN npm ci --omit=dev',
      'USER node'
    ].join('\n'),
    command: 'docker inspect --format="user={{.Config.User}} digest={{index .RepoDigests 0}}" <image-or-container> # or podman inspect'
  }),
  'INFRA-002': Object.freeze({
    title: 'Download Remote Artifacts Explicitly & Verify SHA-256 Checksum',
    language: 'bash',
    snippet: [
      '# Download explicitly and verify integrity with sha256sum --check before execution',
      'curl -fsSL https://example.org/install.sh -o /tmp/install.sh',
      'echo "EXPECTED_SHA256  /tmp/install.sh" | sha256sum --check -',
      'bash /tmp/install.sh'
    ].join('\n'),
    command: 'sha256sum --check SHA256SUMS && ! grep -rnE "\\b(curl|wget)\\b[^|\\n]*\\|\\s*(sh|bash|zsh)\\b" .'
  }),
  'INFRA-003': Object.freeze({
    title: 'Drop Privileged Container Mode & Enforce TLS Verification',
    language: 'yaml',
    snippet: [
      '# Container runtime: drop privileged: true and Linux capabilities',
      'securityContext:',
      '  privileged: false',
      '  allowPrivilegeEscalation: false',
      '  capabilities:',
      '    drop: ["ALL"]',
      '',
      '# TLS client: keep certificate validation enabled',
      "const httpsAgent = new https.Agent({ rejectUnauthorized: true, minVersion: 'TLSv1.3' });"
    ].join('\n'),
    command: '! grep -rnE "privileged:\\s*true|rejectUnauthorized:\\s*false|InsecureSkipVerify:\\s*true" .'
  }),
  'INFRA-004': Object.freeze({
    title: 'Restrict 0.0.0.0/0 Network Exposure to Explicit VPC / VPN Allowlist',
    language: 'hcl',
    snippet: [
      '# Replace wildcard 0.0.0.0/0 CIDR with explicit VPC / VPN allowlist',
      'ingress {',
      '  description = "Internal VPC and corporate VPN allowlist"',
      '  from_port   = 443',
      '  to_port     = 443',
      '  protocol    = "tcp"',
      '  cidr_blocks = ["10.20.0.0/16", "198.51.100.0/24"]',
      '}'
    ].join('\n'),
    command: '! grep -rn "0\\.0\\.0\\.0/0" .'
  }),
  'CODE-001': Object.freeze({
    title: 'Rotate Compromised Private Key & Migrate to KMS / Secrets Manager',
    language: 'javascript',
    snippet: [
      "import { KMSClient, SignCommand } from '@aws-sdk/client-kms';",
      '',
      '// Rotate compromised credentials immediately; use KMS / Secrets Manager or OIDC/STS',
      'const kms = new KMSClient({ region: process.env.AWS_REGION });',
      'const { Signature } = await kms.send(new SignCommand({',
      '  KeyId: process.env.SIGNING_KMS_KEY_ID,',
      '  Message: payloadDigest,',
      "  SigningAlgorithm: 'ECDSA_SHA_384'",
      '}));'
    ].join('\n'),
    command: 'aws secretsmanager list-secrets --query "SecretList[].Name" && ! grep -rnE "BEGIN [A-Z0-9 ]*PRIVATE KEY" .'
  }),
  'CODE-002': Object.freeze({
    title: 'Revoke Static IAM Key & Migrate to OIDC / STS Role Assumption',
    language: 'yaml',
    snippet: [
      '# Rotate/revoke exposed AKIA* access key and switch workloads to OIDC/STS (or KMS Secrets Manager)',
      'permissions:',
      '  id-token: write',
      '  contents: read',
      'steps:',
      '  - uses: aws-actions/configure-aws-credentials@v4',
      '    with:',
      '      role-to-assume: arn:aws:iam::123456789012:role/deploy-oidc-role',
      '      aws-region: us-east-1'
    ].join('\n'),
    command: 'aws iam update-access-key --access-key-id <EXPOSED_KEY_ID> --status Inactive && aws sts get-caller-identity'
  }),
  'CODE-003': Object.freeze({
    title: 'Replace eval() / new Function() with Deterministic Parser & Lookup',
    language: 'javascript',
    snippet: [
      '// Eliminate eval() / new Function(); parse JSON and dispatch via an allowlisted map',
      'const payload = JSON.parse(rawInput);',
      'const handlers = Object.freeze({',
      '  add: (a, b) => a + b,',
      '  mul: (a, b) => a * b',
      '});',
      'const op = handlers[payload.action];',
      'if (!op) throw new Error(`Unsupported action: ${payload.action}`);'
    ].join('\n'),
    command: '! grep -rnE "\\beval\\s*\\(|\\bnew\\s+Function\\s*\\(" .'
  }),
  'API-001': Object.freeze({
    title: 'Enforce Explicit CORS Origin Allowlist',
    language: 'javascript',
    snippet: [
      "const ALLOWED_ORIGINS = new Set(['https://app.example.com', 'https://admin.example.com']);",
      '',
      'export const corsOptions = {',
      '  origin(origin, callback) {',
      '    if (!origin || ALLOWED_ORIGINS.has(origin)) return callback(null, true);',
      "    return callback(new Error('Origin not permitted by CORS allowlist'));",
      '  }',
      '};'
    ].join('\n'),
    command: 'curl -fsSI -H "Origin: https://untrusted.example" https://api.example.com/health | grep -i access-control-allow-origin'
  }),
  'API-002': Object.freeze({
    title: 'Pin Asymmetric JWT Verification & Reject alg=none',
    language: 'javascript',
    snippet: [
      "import { jwtVerify } from 'jose';",
      '',
      '// Pin asymmetric verification algorithm and strictly reject alg=none',
      'const { payload } = await jwtVerify(token, publicKey, {',
      "  algorithms: ['ES384'],",
      "  issuer: 'https://auth.example.com',",
      "  audience: 'api.example.com'",
      '});'
    ].join('\n'),
    command: '! grep -rnE "algorithms?\\s*:\\s*(\\[\\s*)?[\'\\"]none[\'\\"]" .'
  })
});

const SECTOR_FALLBACK_RULE = Object.freeze({
  'crypto-pqc': 'PQC-001',
  infra: 'INFRA-001',
  code: 'CODE-003',
  api: 'API-001'
});

const CATEGORY_PATTERNS = [
  { regex: /hash|digest|integrity/i, ruleId: 'PQC-002' },
  { regex: /symmetric|cipher/i, ruleId: 'PQC-003' },
  { regex: /transport|tls/i, ruleId: 'PQC-004' },
  { regex: /post-quantum|crypto/i, ruleId: 'PQC-001' },
  { regex: /container/i, ruleId: 'INFRA-001' },
  { regex: /supply/i, ruleId: 'INFRA-002' },
  { regex: /network|exposure|cidr/i, ruleId: 'INFRA-004' },
  { regex: /infra|posture/i, ruleId: 'INFRA-003' },
  { regex: /secret|key|credential/i, ruleId: 'CODE-001' },
  { regex: /injection|code/i, ruleId: 'CODE-003' },
  { regex: /cors|access control/i, ruleId: 'API-001' },
  { regex: /auth|jwt/i, ruleId: 'API-002' }
];

/** Extract normalized rule ID (e.g. `PQC-001`) from `finding.evidenceRef` or `finding.ruleId`. */
export function parseRuleId(finding) {
  const raw = String(finding?.evidenceRef || finding?.ruleId || '').trim();
  const match = raw.match(/^([A-Za-z]+-\d+)\b/);
  return match ? match[1].toUpperCase() : '';
}

function resolveFallbackRuleId(finding) {
  const category = String(finding?.category || '').trim();
  for (const entry of CATEGORY_PATTERNS) {
    if (entry.regex.test(category)) return entry.ruleId;
  }

  const sector = String(finding?.sector || '').trim().toLowerCase();
  return SECTOR_FALLBACK_RULE[sector] || '';
}

/**
 * Build a concrete remediation recipe `{ title, language, snippet, command }`
 * for a verified Sonar finding, matched by rule ID or sector/category fallback.
 */
export function buildRemediationRecipe(finding) {
  const ruleId = parseRuleId(finding);
  const direct = RULE_RECIPES[ruleId];
  if (direct) return { ...direct };

  const fallbackRule = resolveFallbackRuleId(finding);
  if (fallbackRule && RULE_RECIPES[fallbackRule]) {
    return { ...RULE_RECIPES[fallbackRule] };
  }

  const label = String(finding?.category || finding?.sector || 'Security Posture').trim();
  const guidance = String(
    finding?.remediationSummary || 'Apply least-privilege controls and verify configuration.'
  ).trim();
  return {
    title: `Harden ${label}`,
    language: 'bash',
    snippet: `# Remediation guidance for ${label}\n# ${guidance}`,
    command: 'npm run audit:sonar -- . --mode full'
  };
}
