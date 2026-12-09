# AgentUX Security Toolbox (`agentux-sec-toolbox`)

`ghcr.io/agentux-os/agentux-sec-toolbox` is an **opt-in** Fedora 44 container image providing defensive security assessment and Post-Quantum Cryptography (PQC) verification utilities for AgentUX Sonar (`sonar-pqc-audit`).

It is intentionally separated from the base AgentUX OS desktop image so host installations stay minimal and all assessment binaries run isolated inside rootless Podman.

## Included Tools

- **`openssl`**: TLS handshake, certificate chain, cipher suite, and PQC key-exchange/KEM inspection (such as `X25519MLKEM768`)
- **`nmap`**: Unprivileged TCP port and TLS cipher enumeration (`-sT --unprivileged --script ssl-enum-ciphers`)
- **`bind-utils`**: DNS, DNSSEC, and record inspection (`dig`, `host`, `nslookup`)
- **`jq`**: JSON query/transformation for CycloneDX CBOM and `finding.v1` artifacts
- **`git`**: Read-only repository inspection
- **`ca-certificates`**: System CA trust bundle for TLS verification

## Security Posture

- Base image: `registry.fedoraproject.org/fedora:44`
- Non-root execution: runs as user `sonar` (`USER 10001`, UID/GID `10001`)
- Designed for rootless Podman with `--read-only`, `--cap-drop=ALL`, and `--security-opt=no-new-privileges`

## Build Locally

From the `agentux-apps` repository root:

```sh
podman build -t agentux-sec-toolbox -f containers/sec-toolbox/Containerfile .
```

## Safe Opt-In Podman Usage

### 1. Offline Repository & Certificate Inspection

Keep `--network=none` and mount the target workspace read-only (`:ro,Z`) whenever inspecting local files, certificates, or CBOM outputs:

```sh
podman run --rm \
  --network=none \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -v "$PWD:/workspace:ro,Z" \
  ghcr.io/agentux-os/agentux-sec-toolbox:latest \
  openssl version
```

### 2. Authorized Staging TLS / PQC Verification

Active network probes should run **only** against authorized staging/owned targets and **only** after the `human-pqc-probe` (`human-required`) gate in the `sonar-audit-v1` workflow is approved.

Check TLS handshake and hybrid PQC key exchange negotiation with `openssl s_client`:

```sh
podman run --rm \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  ghcr.io/agentux-os/agentux-sec-toolbox:latest \
  sh -c 'printf "" | openssl s_client -connect staging.example.internal:443 -servername staging.example.internal -groups X25519MLKEM768:X25519 -brief'
```

Run an unprivileged TCP + TLS cipher check with `nmap` (does not require `CAP_NET_RAW`):

```sh
podman run --rm \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  ghcr.io/agentux-os/agentux-sec-toolbox:latest \
  nmap -sT --unprivileged -Pn -p 443 --script ssl-enum-ciphers staging.example.internal
```

Inspect DNS / DNSSEC records with `dig`:

```sh
podman run --rm \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  ghcr.io/agentux-os/agentux-sec-toolbox:latest \
  dig +dnssec staging.example.internal AAAA
```

## Guardrails

- Never run this container with `--privileged`, `--net=host`, or writable host filesystem mounts.
- Keep `--network=none` by default for static code, config, and CBOM inspection.
- Limit active `openssl s_client`, `nmap`, and `dig` checks to explicitly authorized targets approved via the `human-pqc-probe` gate.
