-- ============================================================================
-- Migration 028: Patient-rights data export requests
-- Description: Creates data_exports to store export request metadata, the
--              generated payload, its integrity hash, and the hashed one-time
--              download token used by the Postgres-only export service.
--
-- Dependencies: none required. The application-role grant is guarded because
--               migration 021 may not have created pixelated_ehr_app.
-- ============================================================================

CREATE TABLE IF NOT EXISTS data_exports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    requested_by UUID NOT NULL,
    subject_user_id UUID NOT NULL,
    workspace_id UUID NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CONSTRAINT data_exports_status_check
        CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'cancelled', 'expired')),
    format VARCHAR(10) NOT NULL DEFAULT 'json'
        CONSTRAINT data_exports_format_check
        CHECK (format IN ('json', 'csv')),
    data_types TEXT[],
    reason TEXT,
    priority VARCHAR(20),
    content TEXT,
    content_type TEXT,
    file_name TEXT,
    file_sha256 CHAR(64),
    file_size_bytes BIGINT,
    error_code TEXT,
    download_token_hash CHAR(64),
    download_token_expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_data_exports_requested_by
    ON data_exports (requested_by);

CREATE INDEX IF NOT EXISTS idx_data_exports_subject_user_id
    ON data_exports (subject_user_id);

CREATE INDEX IF NOT EXISTS idx_data_exports_workspace_created_at
    ON data_exports (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_data_exports_download_token_expires_at
    ON data_exports (download_token_expires_at);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON data_exports TO pixelated_ehr_app;
    END IF;
END $$;
