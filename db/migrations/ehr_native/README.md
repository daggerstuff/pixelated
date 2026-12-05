# EHR Native Database Migrations

The EHR tables and their RLS policies live in the numbered migrations directly
under `db/migrations/`, not in this directory. This directory contains only
this README.

## Migrations

- `015_ehr_native_tables.sql` — 10 EHR native tables with FHIR JSONB storage,
  indexed search columns, GIN indexes, and RLS policies with tenant isolation,
  role-based access control, and consent-aware gating
- `016_state_consent_rules.sql` — versioned, configurable state-by-state
  consent rules with legal review workflow (`ehr_state_consent_rules` plus an
  immutable audit log)
- `019_ehr_soft_delete.sql` — adds the `active` soft-delete column to the six
  EHR tables that lacked it, following the ehr_practitioner / ehr_patient
  precedent in 015
- `020_add_version_id_to_ehr_resources.sql` — adds a monotonic `version_id` to
  the EHR resource tables with a conditional-update path, backing the FHIR
  `meta.versionId` / ETag validator and If-Match guard
- `021_ehr_app_role.sql` — creates the non-owner application role
  `pixelated_ehr_app` so PostgreSQL enforces the EHR row-level security
  policies on the application's queries; its grants cover the whole serving
  surface (EHR tables, the non-EHR application tables, and the migration
  ledger), so the production app DSN points at this role
- `022_ehr_force_rls.sql` — sets FORCE ROW LEVEL SECURITY on the EHR tables so
  the 015 policies also apply to the table owner
- `023_ehr_rls_role_allowlists.sql` — widens the 015 role allowlists to the
  roles the application stamps, so enforcement admits every role RBAC and the
  portal authorize

See the header comments of `021_ehr_app_role.sql` and `022_ehr_force_rls.sql`
for the enforced-role and deployment details.
