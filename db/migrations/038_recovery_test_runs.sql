-- ============================================================================
-- Migration 038: Recovery test runs
-- Description: Real backing storage for backup recovery tests executed by
--              scripts/backup/recovery-test.mjs (database restore checks and
--              folded Auth0 configuration probes).
--
-- Dependencies: 001_create_initial_tables.sql, 010_workspaces.sql,
--               037_backup_runs.sql
-- ============================================================================

CREATE TABLE IF NOT EXISTS recovery_test_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
    kind VARCHAR(32) NOT NULL DEFAULT 'database'
        CHECK (kind IN ('database', 'auth0_config')),
    backup_run_id UUID REFERENCES backup_runs(id) ON DELETE SET NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'running', 'passed', 'failed')),
    checks JSONB,
    error_code TEXT,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_recovery_test_runs_workspace_created
    ON recovery_test_runs (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_recovery_test_runs_status_created
    ON recovery_test_runs (status, created_at);

CREATE INDEX IF NOT EXISTS idx_recovery_test_runs_backup_run
    ON recovery_test_runs (backup_run_id);

COMMENT ON TABLE recovery_test_runs IS
    'Backup recovery test runs executed by scripts/backup/recovery-test.mjs against a scratch restore database or Auth0 recovery configuration';

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON recovery_test_runs TO pixelated_ehr_app;
    END IF;
END $$;
