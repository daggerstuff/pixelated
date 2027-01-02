# Pixelated Empathy Security Policy

Pixelated Empathy handles sensitive clinical data and therapeutic training
workflows. We take security seriously and welcome responsible disclosure.

---

## Reporting a Vulnerability

If you discover a security issue:

1. **Do NOT open a public issue.**
2. **Email
   [security@pixelatedempathy.com](mailto:security@pixelatedempathy.com)**
   - Subject: `Security Flaw Discovered by [Your Name]`
   - Include:
     - Detailed description of the vulnerability
     - Steps to reproduce (screenshots, logs welcome)
     - Potential impact assessment
     - Your contact info (anonymous reports accepted)
3. **PGP key available on request** for encrypted communication.

We aim to respond within **48 hours**.

---

## Supported Versions

| Version         | Supported |
| --------------- | --------- |
| `main`          | Yes       |
| `develop`       | Yes       |
| Everything else | No        |

---

## Security Principles

- **Zero Trust**: No implicit trust between services or users.
- **Least Privilege**: Minimal permissions at every layer.
- **Encryption Everywhere**: Data at rest and in transit.
- **Dependency Vigilance**: Regular audits and prompt updates.
- **OWASP Top 10**: Actively monitored and mitigated.

---

## Responsible Disclosure

When you report a vulnerability, we will:

- Acknowledge receipt within 48 hours
- Patch the issue ASAP
- Credit you in our Hall of Fame (unless you prefer anonymity)

---

## Known Security Risks & Mitigations

We transparently track risks that cannot be addressed by simple upgrades.

- **EHR/FHIR at-rest encryption (PIX-5286)**
  - **Control**: `apps/web/src/lib/security/field-encryption.ts` seals
    `fhir_resource` JSONB with AES-256-GCM (key: `ENCRYPTION_KEY`, 32 bytes,
    utf8 or base64) before every write in the EHR repositories and services,
    and opens it on read. Legacy plaintext rows pass through untouched on
    read; `scripts/compliance/encrypt-ehr-at-rest.mjs` re-encrypts them in
    place (dry-run by default, `--apply` to write). Ciphertext is stored as a
    `{"__enc_v1": ...}` JSON object, so sealed rows are self-describing.
    With no `ENCRYPTION_KEY` the writers fail closed in production and pass
    through (with a warning) elsewhere.
  - **Residual risk**: the denormalized search columns (`mrn`, `family_name`,
    `given_name`, `birth_date`, `active`) remain plaintext because patient
    search and ordering depend on them; closing that needs an HMAC blind
    index. Direct SQL access to those columns reveals patient names. Rows
    written before the migration runs stay plaintext until
    `encrypt-ehr-at-rest.mjs --apply` is executed.
  - **Provider layer**: Postgres volume/snapshot encryption and backup
    encryption remain part of the at-rest story and are verifiable only in
    the provider console — not from this repository.
  - **Verification checklist** (attach evidence to PIX-5286): provider-console
    screenshot of storage/volume encryption enabled; backup/snapshot
    encryption confirmed with retention period; production `DATABASE_URL`
    uses `sslmode=require` or stricter; no plaintext `ehr_*` dumps in object
    storage, CI artifacts, or backup buckets; a post-migration row sample
    shows `{"__enc_v1": ...}` envelopes.
  - The `baa-compliance-gate` now fails closed on PHI-control regressions
    (Sentry `sendDefaultPii`, tracing query/URL attributes, missing
    `field-encryption.ts`) and warns that provider-side at-rest verification
    cannot be checked from CI.

- **DiskCache (CVE-2025-69872)**
  - **Issue**: Uses `pickle` for serialization, unsafe for untrusted data.
  - **Status**: No official patch as of February 2026.
  - **Mitigation**: Cache directories are strictly isolated with OS-level
    permissions. No untrusted user input reaches DiskCache storage paths.

---

## Security Tools & Practices

- **Two-lane scanning**: every push runs the fast lane (`security.yml`) — the
  Security Regression Gate (required by branch protection, fails on reintroduced
  CVEs) plus npm and Python dependency audits. Heavyweight scanners (CodeQL,
  Trivy filesystem, SBOM, Dockerfile config) run nightly and on infra-path
  pushes in `security-deep.yml`. Trivy scans the built app and agent images in
  `build-images.yml` before they are pushed to Docker Hub.
- **DAST**: OWASP ZAP baseline scans the served production build (weekly and on
  app/docker changes).
- **Local scans**: `pnpm security:scan` and `pnpm security:check` run the same
  tooling locally.
- **Secrets management**: `.env` files are gitignored; a secret scanner runs on
  every commit; cluster secrets applied from GitHub Actions secrets only.
- **Alerting**: production health probes (`scripts/ci/health-alerts.mjs`)
  classify failures CRITICAL/HIGH/WARN and route to Slack — CRITICAL pages
  `@here` and fails the run. Failed core workflows on staging automatically open
  triageable issues (Error Insight workflow).
- **Code reviews**: Every PR reviewed with security in mind.
- **HIPAA compliance**: Audit logging, encryption, and access controls enforced;
  compliance gate in CI.

---

## Contact

- **Email**:
  [security@pixelatedempathy.com](mailto:security@pixelatedempathy.com)
- **Twitter**: [@PixelEmpathy](https://twitter.com/PixelEmpathy) (DMs open for
  general inquiries, not vulnerability reports)
