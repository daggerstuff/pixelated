-- Migration 034: Persist journey events and expose practice cohort metrics.
-- Depends on training session, message author, and feedback migrations 031-033.

-- Keep the stored workspace key consistent with the referenced session.
CREATE UNIQUE INDEX IF NOT EXISTS idx_training_journey_sessions_id_workspace
    ON sessions (id, workspace_id);

CREATE TABLE IF NOT EXISTS training_journey_events (
    id UUID PRIMARY KEY,
    session_id UUID NOT NULL,
    workspace_id UUID NOT NULL,
    event_type TEXT NOT NULL,
    actor_user_id UUID NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT training_journey_events_session_workspace_fkey
        FOREIGN KEY (session_id, workspace_id)
        REFERENCES sessions (id, workspace_id) ON DELETE CASCADE,
    CONSTRAINT training_journey_events_metadata_check CHECK (
        jsonb_typeof(metadata) = 'object'
        AND metadata - ARRAY[
            'sessionId', 'parentSessionId', 'rootSessionId',
            'scenarioId', 'scenarioVersion', 'attemptNumber',
            'messageId', 'replyToMessageId', 'authorRole',
            'scenarioTurnIndex', 'replyRuleId', 'feedbackId', 'rubricVersion'
        ] = '{}'::jsonb
        AND NOT jsonb_path_exists(
            metadata,
            'strict $.* ? (@.type() == "object" || @.type() == "array" ||
                (@.type() == "string" && !(@ like_regex "^[A-Za-z0-9_.+-]{1,120}$")))'
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_training_journey_events_workspace_created
    ON training_journey_events (workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_training_journey_events_workspace_type_created
    ON training_journey_events (workspace_id, event_type, created_at);
CREATE INDEX IF NOT EXISTS idx_training_journey_events_session_created
    ON training_journey_events (session_id, created_at);

-- Group sessions by their UTC creation date and count the persisted rows for
-- each session. Aggregate both child tables separately to avoid double counts
-- when a session has multiple messages and multiple feedback rows.
CREATE OR REPLACE VIEW training_cohort_session_facts AS
SELECT
    s.workspace_id,
    s.id AS session_id,
    (TO_TIMESTAMP(EXTRACT(EPOCH FROM s.created_at)) AT TIME ZONE 'UTC')::date AS cohort_day,
    s.attempt_number,
    s.parent_session_id IS NOT NULL AS is_retry,
    s.state IS NOT DISTINCT FROM 'completed' AS is_completed,
    m.message_count,
    m.trainee_message_count,
    m.client_message_count,
    f.feedback_count,
    f.system_feedback_count,
    f.faculty_feedback_count
FROM sessions AS s
CROSS JOIN LATERAL (
    SELECT
        COUNT(*) AS message_count,
        COUNT(*) FILTER (WHERE author_role = 'trainee') AS trainee_message_count,
        COUNT(*) FILTER (WHERE author_role = 'client') AS client_message_count
    FROM training_session_messages
    WHERE session_id = s.id
) AS m
CROSS JOIN LATERAL (
    SELECT
        COUNT(*) AS feedback_count,
        COUNT(*) FILTER (WHERE author_role = 'system') AS system_feedback_count,
        COUNT(*) FILTER (WHERE author_role = 'faculty') AS faculty_feedback_count
    FROM training_session_feedback
    WHERE session_id = s.id
) AS f
WHERE s.session_type = 'training'
  AND (s.context->>'practice' = 'true' OR s.context->>'synthetic' = 'true');

CREATE OR REPLACE VIEW training_cohort_daily AS
SELECT
    workspace_id,
    cohort_day,
    COUNT(*) AS session_count,
    COUNT(*) FILTER (WHERE is_retry) AS retry_count,
    COUNT(*) FILTER (WHERE is_completed) AS completed_session_count,
    SUM(message_count)::bigint AS message_count,
    SUM(trainee_message_count)::bigint AS trainee_message_count,
    SUM(client_message_count)::bigint AS client_message_count,
    SUM(feedback_count)::bigint AS feedback_count,
    SUM(system_feedback_count)::bigint AS system_feedback_count,
    SUM(faculty_feedback_count)::bigint AS faculty_feedback_count
FROM training_cohort_session_facts
GROUP BY workspace_id, cohort_day;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        -- Migration 021 grants write privileges on new tables by default.
        REVOKE UPDATE, DELETE ON training_journey_events FROM pixelated_ehr_app;
        REVOKE INSERT, UPDATE, DELETE
            ON training_cohort_session_facts, training_cohort_daily FROM pixelated_ehr_app;
        GRANT SELECT, INSERT ON training_journey_events TO pixelated_ehr_app;
        GRANT SELECT ON training_cohort_session_facts, training_cohort_daily TO pixelated_ehr_app;
    END IF;
END $$;
