-- ============================================================================
-- Migration 027: Workspace scoping, severity, and append-only enforcement for
-- audit_logs.
-- Description: Adds workspace_id (FK to workspaces) and severity to audit_logs,
--              backfills workspace_id for legacy rows whose user_id is a user
--              UUID, adds lookup indexes for workspace-scoped audit reads, and
--              revokes UPDATE/DELETE from the application role so audit rows
--              are append-only at the database boundary.
--
-- Dependencies: 010_create_workspaces_table.sql,
--               011_add_workspace_id_to_users.sql,
--               011_create_audit_logs_table.sql, 021_ehr_app_role.sql
-- ============================================================================

ALTER TABLE audit_logs
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id);

-- Keep the foreign key present if the column already existed without it.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'audit_logs'::regclass
           AND conname = 'audit_logs_workspace_id_fkey'
    ) THEN
        ALTER TABLE audit_logs
            ADD CONSTRAINT audit_logs_workspace_id_fkey
            FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
    END IF;
END $$;

ALTER TABLE audit_logs
    ADD COLUMN IF NOT EXISTS severity VARCHAR(16) NOT NULL DEFAULT 'LOW';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'audit_logs'::regclass
           AND conname = 'audit_logs_severity_check'
    ) THEN
        ALTER TABLE audit_logs
            ADD CONSTRAINT audit_logs_severity_check
            CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH'));
    END IF;
END $$;

-- Backfill workspace_id for legacy rows whose user_id is a UUID. Non-UUID
-- user_id values (and UUIDs with no matching users row) remain NULL.
UPDATE audit_logs AS a
   SET workspace_id = u.workspace_id
  FROM users AS u
 WHERE a.workspace_id IS NULL
   AND a.user_id IS NOT NULL
   AND a.user_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   AND u.id = a.user_id::uuid;

CREATE INDEX IF NOT EXISTS idx_audit_logs_workspace_created_at
    ON audit_logs (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_action
    ON audit_logs (action);

-- Pre-existing from 011_create_audit_logs_table.sql; restated so a database
-- that predates that index converges here.
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id
    ON audit_logs (user_id);

CREATE INDEX IF NOT EXISTS idx_audit_logs_resource
    ON audit_logs (resource_type, resource_id);

-- Audit rows are append-only for the application role. Guarded because some
-- databases apply this migration without migration 021's role.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        REVOKE UPDATE, DELETE ON audit_logs FROM pixelated_ehr_app;
    END IF;
END $$;
