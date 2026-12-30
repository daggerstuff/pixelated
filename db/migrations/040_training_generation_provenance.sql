-- Migration 040: Persist model provenance for generated training artifacts.
-- Depends on sessions workspace key (034), message authors (032), and feedback (033).

CREATE TABLE IF NOT EXISTS training_generation_provenance (
    id UUID PRIMARY KEY,
    session_id UUID NOT NULL,
    workspace_id UUID NOT NULL,
    kind TEXT NOT NULL
        CONSTRAINT training_generation_provenance_kind_check
        CHECK (kind IN ('client_reply', 'rubric')),
    message_id UUID,
    feedback_id UUID,
    model TEXT NOT NULL
        CONSTRAINT training_generation_provenance_model_check
        CHECK (char_length(model) BETWEEN 1 AND 200),
    attempts INTEGER NOT NULL DEFAULT 1
        CONSTRAINT training_generation_provenance_attempts_check
        CHECK (attempts >= 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT training_generation_provenance_session_workspace_fkey
        FOREIGN KEY (session_id, workspace_id)
        REFERENCES sessions (id, workspace_id) ON DELETE CASCADE,
    CONSTRAINT training_generation_provenance_message_fkey
        FOREIGN KEY (message_id)
        REFERENCES training_session_messages (id) ON DELETE CASCADE,
    CONSTRAINT training_generation_provenance_feedback_fkey
        FOREIGN KEY (feedback_id)
        REFERENCES training_session_feedback (id) ON DELETE CASCADE,
    CONSTRAINT training_generation_provenance_target_check CHECK (
        (kind = 'client_reply' AND message_id IS NOT NULL AND feedback_id IS NULL)
        OR (kind = 'rubric' AND feedback_id IS NOT NULL AND message_id IS NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_training_generation_provenance_message
    ON training_generation_provenance (message_id)
    WHERE message_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_training_generation_provenance_feedback
    ON training_generation_provenance (feedback_id)
    WHERE feedback_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_training_generation_provenance_session_created
    ON training_generation_provenance (session_id, created_at);

CREATE INDEX IF NOT EXISTS idx_training_generation_provenance_workspace_kind_created
    ON training_generation_provenance (workspace_id, kind, created_at);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        REVOKE UPDATE, DELETE ON training_generation_provenance FROM pixelated_ehr_app;
        GRANT SELECT, INSERT ON training_generation_provenance TO pixelated_ehr_app;
    END IF;
END $$;
