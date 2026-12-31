-- ============================================================================
-- Migration 037: Backup runs
-- Description: Real backing storage for encrypted database backups produced by
--              scripts/backup/db-backup.mjs and verified by
--              scripts/backup/verify-backup.mjs.
--
-- Dependencies: 001_create_initial_tables.sql, 010_workspaces.sql
-- ============================================================================

CREATE TABLE IF NOT EXISTS backup_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
    kind VARCHAR(32) NOT NULL DEFAULT 'database'
        CHECK (kind IN ('database')),
    status VARCHAR(16) NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'verified')),
    storage_provider VARCHAR(16)
        CHECK (
            storage_provider IS NULL
            OR storage_provider IN ('local', 's3', 'gcs', 'azure')
        ),
    storage_key TEXT,
    encryption_key_id TEXT,
    encryption_algorithm VARCHAR(32) NOT NULL DEFAULT 'aes-256-gcm',
    encryption_iv TEXT,
    size_bytes BIGINT CHECK (size_bytes IS NULL OR size_bytes >= 0),
    plaintext_size_bytes BIGINT
        CHECK (plaintext_size_bytes IS NULL OR plaintext_size_bytes >= 0),
    sha256 CHAR(64) CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
    verification VARCHAR(16) NOT NULL DEFAULT 'pending'
        CHECK (verification IN ('pending', 'passed', 'failed')),
    verification_detail JSONB,
    verified_at TIMESTAMPTZ,
    error_code TEXT,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_backup_runs_workspace_created
    ON backup_runs (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_backup_runs_status_created
    ON backup_runs (status, created_at);

CREATE INDEX IF NOT EXISTS idx_backup_runs_created
    ON backup_runs (created_at DESC);

COMMENT ON TABLE backup_runs IS
    'Encrypted database backup runs produced by scripts/backup/db-backup.mjs and verified by scripts/backup/verify-backup.mjs';

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON backup_runs TO pixelated_ehr_app;
    END IF;
END $$;
