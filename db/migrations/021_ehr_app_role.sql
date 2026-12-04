-- ============================================================================
-- Migration 021: Non-owner application role for the EHR tables
-- Description: Creates the role the application connects as, so PostgreSQL
--              enforces the EHR row-level security policies on its queries.
--
--              Migration 015 ENABLEs RLS on the ten EHR tables, but the app has
--              always connected as the database/table owner. PostgreSQL exempts
--              a table's owner from its RLS policies unless FORCE ROW LEVEL
--              SECURITY is set (migration 022), so every policy written in 015
--              has been dead code at runtime: tenant isolation and
--              ehr_patient_has_consent never executed for the app's own
--              connection.
--
--              This migration creates a dedicated application role with no superuser,
--              no BYPASSRLS, and no table ownership, then grants it exactly the
--              privileges its queries need on the EHR surface. Migration 022
--              sets FORCE RLS on the same tables; the two must land together.
--
--              Ordering: apply 021 before 022. A role with grants but no FORCE
--              leaves the owner path exempt; FORCE with no non-owner role leaves
--              the deployment's existing connection still exempt.
--
-- Dependencies: 015_ehr_native_tables.sql, 019_ehr_soft_delete.sql,
--               020_add_version_id_to_ehr_resources.sql
-- ============================================================================

-- ============================================================================
-- 1. Application role
-- ============================================================================
-- NOLOGIN here; the deployment turns it into a LOGIN role with a secret
-- managed by the platform (see "Deployment" below). Idempotent so a database
-- that already carries the role keeps its password and other attributes.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        CREATE ROLE pixelated_ehr_app NOLOGIN;
    END IF;
END $$;

-- Belt and braces: an existing role must never be a superuser or hold
-- BYPASSRLS, because either would silently defeat the FORCE policies.
ALTER ROLE pixelated_ehr_app NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

-- ============================================================================
-- 2. Schema and sequence usage
-- ============================================================================
GRANT USAGE ON SCHEMA public TO pixelated_ehr_app;

-- ============================================================================
-- 3. Table privileges
-- ============================================================================
-- The app reads and writes every EHR table through the RLS policies. The
-- policies themselves decide which rows and columns are visible; these grants
-- only decide whether the statement may touch the table at all.
GRANT SELECT, INSERT, UPDATE, DELETE
    ON ehr_practitioner,
       ehr_patient,
       ehr_consent,
       ehr_encounter,
       ehr_appointment,
       ehr_document_reference,
       ehr_observation,
       ehr_claim,
       ehr_service_request,
       ehr_audit_history
    TO pixelated_ehr_app;

-- State consent rules and their audit log (migration 016). The policies on
-- these tables gate by JWT role, not tenant, but the app still owns the reads
-- and writes and must reach them through the same forced boundary.
GRANT SELECT, INSERT, UPDATE, DELETE
    ON ehr_state_consent_rules,
       ehr_state_consent_rules_audit
    TO pixelated_ehr_app;

-- ============================================================================
-- 4. Sequences
-- ============================================================================
-- The EHR resource tables use gen_random_uuid() and have no serial columns, but
-- the migration ledger and any future serial-backed EHR table do. USAGE and
-- SELECT on all current sequences, plus the default privileges below so a
-- sequence created by a later migration is usable without another grant.
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO pixelated_ehr_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO pixelated_ehr_app;

-- ============================================================================
-- 5. Consent helper execution
-- ============================================================================
-- ehr_patient_has_consent() is SECURITY DEFINER and owned by the migration
-- role; the app role still needs EXECUTE to call it from its policies.
GRANT EXECUTE ON FUNCTION ehr_patient_has_consent(uuid, uuid, text)
    TO pixelated_ehr_app;

-- ============================================================================
-- Deployment
-- ============================================================================
-- The role is created NOLOGIN so a migration run by the owner never needs a
-- password in SQL. The deployment must:
--
--   1. Set a password out of band:
--        ALTER ROLE pixelated_ehr_app LOGIN PASSWORD '<from secret manager>';
--   2. Use the role for an EHR-scoped connection pool, exporting it as
--      EHR_APP_DATABASE_URL (commented template in .env.example and
--      infra/docker/docker-compose.production.yml):
--        postgresql://pixelated_ehr_app:<secret>@<host>:5432/<database>
--
-- Step 2 is narrower than it looks: this role is scoped to the EHR surface.
-- Its grants cover the twelve EHR tables, schema USAGE, sequences, and the
-- consent helper, nothing else. The shared application DATABASE_URL also
-- serves users, sessions, and the migration runner's schema_migrations
-- ledger, none of which this role can touch, so pointing the shared DSN at
-- pixelated_ehr_app breaks every non-EHR query and `pnpm db:migrate` itself.
-- Do not replace the shared application DSN with this role until its grants
-- are widened or a dedicated EHR-scoped pool exists. The app service does
-- not read EHR_APP_DATABASE_URL today; wiring that pool is a follow-up, so
-- for now the variable only documents the DSN shape this role will serve
-- once it is wired.
--
-- Both steps are environment configuration, not schema, and are out of scope
-- for a SQL migration. In production the application refuses to serve when
-- the connection is still the table owner: `assertEhrApplicationRole` in
-- lib/db fails closed if the connected role is a superuser, holds BYPASSRLS,
-- or owns any forced EHR table, naming the role it found. The role's grants
-- must therefore cover everything the shared application DSN serves before
-- the rollover: widen them beyond the EHR surface (users, sessions, and the
-- migration runner's schema_migrations ledger) or point the application at
-- a dedicated EHR-scoped pool and keep the shared DSN on a widened
-- non-owner role. Either way, production must not serve as the owner.
--
-- Rollback: 021_ehr_app_role.rollback.sql drops the role. Roll it back only
-- after rolling back 022, because 022's FORCE policies depend on a non-owner
-- connection for the app to keep working.
