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
-- Only a superuser may set the SUPERUSER and BYPASSRLS attributes, so a
-- CREATEROLE migration role cannot clear them: assert the invariant instead
-- of altering it, and fail closed if an existing role violates it.
DO $$
DECLARE
    existing record;
BEGIN
    SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
      INTO existing
      FROM pg_roles
     WHERE rolname = 'pixelated_ehr_app';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'pixelated_ehr_app was not created above';
    END IF;
    IF existing.rolsuper OR existing.rolbypassrls THEN
        RAISE EXCEPTION
            'pixelated_ehr_app must not be a superuser or hold BYPASSRLS';
    END IF;
    IF existing.rolcreatedb OR existing.rolcreaterole THEN
        ALTER ROLE pixelated_ehr_app NOCREATEDB NOCREATEROLE;
    END IF;
END $$;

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

-- The shared application DSN also serves the non-EHR tables the app reads
-- and writes on serving paths (migration 001 core tables, the consent and
-- audit surfaces of 011/013/014/017, and the developer-API keys of 008).
-- These grants let one role serve the whole application, so the deployment
-- can point the shared DSN at pixelated_ehr_app instead of the table owner.
GRANT SELECT, INSERT, UPDATE, DELETE
    ON users,
       user_profiles,
       sessions,
       bias_analyses,
       auth_accounts,
       workspaces,
       audit_logs,
       consent_records,
       consent_audit_trail,
       defense_readings,
       training_session_messages,
       developer_api_keys,
       api_key_rate_limits
    TO pixelated_ehr_app;

-- The remaining serving tables exist at 021 time only in some deployments:
-- the migration ledger is created by the runner before its first apply, and
-- the evaluations/workspace/file, session-progress, and outcome-measures
-- tables come from the non-numbered bootstrap and schema files (db/session.sql,
-- db/session-progress.sql, create_*.sql,
-- apps/web/src/lib/db/schema/outcome-measures.sql) that the migration runner
-- never applies and CI applies after the numbered migrations; the
-- verification_tokens table is created outside the tracked schema files.
-- Grant each where it already exists; the default-privilege grant below
-- covers the same tables wherever this role creates them later.
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'schema_migrations',
        'evaluations',
        'calendar_events',
        'contacts',
        'documents',
        'document_changes',
        'inbox_messages',
        'files',
        'file_versions',
        'folders',
        'file_permissions',
        'session_analytics',
        'skill_development',
        'session_milestones',
        'session_comparisons',
        'audit_log',
        'verification_tokens',
        'ehr_questionnaire',
        'ehr_questionnaire_response',
        'ehr_measure_config',
        'ehr_measure_config_audit'
    ]
    LOOP
        IF EXISTS (
            SELECT 1 FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name = t
        ) THEN
            EXECUTE format(
                'GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO pixelated_ehr_app',
                t
            );
        END IF;
    END LOOP;
END $$;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO pixelated_ehr_app;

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
--   2. Point the application's shared DSN at the role. docker-compose
--      production binds the app service's DB_USER to APP_DB_USER (default
--      pixelated_ehr_app) with its own secret, separate from POSTGRES_USER,
--      which stays the migration owner, so the serving pool connects as
--      pixelated_ehr_app while `pnpm db:migrate` still runs as the owner
--      through its allowOwnerRole exemption.
--
-- Both steps are environment configuration, not schema, and are out of scope
-- for a SQL migration. In production the application refuses to serve when
-- the connection is still the table owner: `assertEhrApplicationRole` in
-- lib/db fails closed if the connected role is a superuser, holds BYPASSRLS,
-- or owns any forced EHR table, naming the role it found. The role's grants
-- cover everything the shared application DSN serves (the EHR surface above,
-- the non-EHR serving tables, the schema_migrations ledger, sequences, and
-- the consent helper), so the rollover needs no coordinated downtime: apply
-- the migrations as the owner, then repoint the app DSN and restart.
--
-- Rollback: 021_ehr_app_role.rollback.sql drops the role. Roll it back only
-- after rolling back 022, because 022's FORCE policies depend on a non-owner
-- connection for the app to keep working.
