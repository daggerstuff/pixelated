-- Migration 031: Persist system and faculty feedback for training sessions.
-- Depends on the sessions table.

CREATE TABLE IF NOT EXISTS training_session_feedback (
    id UUID PRIMARY KEY,
    session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    author_role TEXT NOT NULL
        CONSTRAINT training_session_feedback_author_role_check
        CHECK (author_role IN ('system', 'faculty')),
    author_user_id UUID,
    transcript_revision_hash CHAR(64) NOT NULL,
    rubric_version TEXT NOT NULL,
    dimensions JSONB NOT NULL,
    cited_turn_ids UUID[] NOT NULL,
    comments TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_training_session_feedback_system_revision
    ON training_session_feedback (session_id, transcript_revision_hash)
    WHERE author_role = 'system';

CREATE INDEX IF NOT EXISTS idx_training_session_feedback_session_created
    ON training_session_feedback (session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_training_session_feedback_author
    ON training_session_feedback (author_user_id);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        GRANT SELECT, INSERT ON training_session_feedback TO pixelated_ehr_app;
    END IF;
END $$;
