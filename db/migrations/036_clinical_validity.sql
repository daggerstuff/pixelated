-- ============================================================================
-- Migration 036: Clinical validity runs and run items
-- Description: Real backing storage for the clinical validity scorer job.
--              clinical_validity_runs holds one row per requested workspace
--              scoring run; clinical_validity_run_items holds one scored
--              transcript per session with the scorer's real output.
--
-- Dependencies: 001_create_initial_tables.sql, 010_workspaces.sql,
--               031_training_journey_sessions.sql
-- ============================================================================

CREATE TABLE IF NOT EXISTS clinical_validity_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
    scope VARCHAR(32) NOT NULL DEFAULT 'workspace'
        CHECK (scope IN ('workspace')),
    status VARCHAR(16) NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    session_count INTEGER NOT NULL DEFAULT 0 CHECK (session_count >= 0),
    scored_count INTEGER NOT NULL DEFAULT 0 CHECK (scored_count >= 0),
    failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
    aggregate JSONB,
    error_code TEXT,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_clinical_validity_runs_workspace_created
    ON clinical_validity_runs (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_clinical_validity_runs_status
    ON clinical_validity_runs (status, created_at);

-- At most one queued or running run per workspace; the API maps this
-- constraint to a 409 active-run response.
CREATE UNIQUE INDEX IF NOT EXISTS ux_clinical_validity_runs_active_workspace
    ON clinical_validity_runs (workspace_id)
    WHERE status IN ('queued', 'running');

CREATE TABLE IF NOT EXISTS clinical_validity_run_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id UUID NOT NULL
        REFERENCES clinical_validity_runs(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    transcript_sha256 CHAR(64) NOT NULL
        CHECK (transcript_sha256 ~ '^[0-9a-f]{64}$'),
    message_count INTEGER NOT NULL DEFAULT 0 CHECK (message_count >= 0),
    status VARCHAR(16) NOT NULL DEFAULT 'scored'
        CHECK (status IN ('scored', 'failed')),
    validity_score DOUBLE PRECISION
        CHECK (
            validity_score IS NULL
            OR (validity_score >= 0 AND validity_score <= 1)
        ),
    classification VARCHAR(32)
        CHECK (
            classification IS NULL
            OR classification IN ('excluded', 'annotation_needed', 'accepted')
        ),
    category VARCHAR(32),
    flags JSONB NOT NULL DEFAULT '[]'::jsonb,
    detail JSONB,
    error_code TEXT,
    error_message TEXT,
    scored_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (run_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_clinical_validity_run_items_run
    ON clinical_validity_run_items (run_id, created_at);

CREATE INDEX IF NOT EXISTS idx_clinical_validity_run_items_session
    ON clinical_validity_run_items (session_id);

CREATE INDEX IF NOT EXISTS idx_clinical_validity_run_items_workspace
    ON clinical_validity_run_items (workspace_id, created_at DESC);

COMMENT ON TABLE clinical_validity_runs IS
    'Workspace-scoped clinical validity scoring runs processed by scripts/clinical-validity/run-scorer.mjs';
COMMENT ON TABLE clinical_validity_run_items IS
    'Per-session clinical validity scorer output for a run, including the transcript hash that was scored';

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE
            ON clinical_validity_runs, clinical_validity_run_items
            TO pixelated_ehr_app;
    END IF;
END $$;
