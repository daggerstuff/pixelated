-- ============================================================================
-- Migration 035: Legacy session progress schema
-- Description: Creates the session progress/analytics tables and sessions
--              progress columns required by the /api/session/* routes. Mirrors
--              db/session-progress.sql and the evaluations table in
--              db/session.sql so migration-only databases and bootstrap
--              databases converge.
--
-- Dependencies: 001_create_initial_tables.sql, 021_ehr_app_role.sql
-- ============================================================================

ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS progress_metrics JSONB,
    ADD COLUMN IF NOT EXISTS progress_snapshots JSONB,
    ADD COLUMN IF NOT EXISTS skill_scores JSONB;

CREATE INDEX IF NOT EXISTS idx_sessions_therapist_progress
    ON sessions (therapist_id, started_at)
    WHERE progress_metrics IS NOT NULL;

-- evaluations predates this migration in bootstrap databases (db/session.sql).
-- Only claim ownership when 035 creates the table so rollback leaves a
-- bootstrap-owned evaluations table and its rows intact.
DO $$
BEGIN
    IF to_regclass('evaluations') IS NULL THEN
        CREATE TABLE IF NOT EXISTS evaluations (
            id SERIAL PRIMARY KEY,
            session_id UUID REFERENCES sessions(id) ON DELETE CASCADE,
            therapist_id UUID REFERENCES users(id) ON DELETE CASCADE,
            feedback TEXT NOT NULL,
            rating INTEGER CHECK (rating >= 1 AND rating <= 5),
            feedback_type VARCHAR(50) DEFAULT 'general',
            is_anonymous BOOLEAN DEFAULT false,
            created_at TIMESTAMP DEFAULT NOW()
        );
        COMMENT ON TABLE evaluations IS 'pixelated:migration-035:legacy_session_progress';
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS session_analytics (
    id SERIAL PRIMARY KEY,
    session_id UUID REFERENCES sessions(id) ON DELETE CASCADE,
    metric_name VARCHAR(100) NOT NULL,
    metric_value NUMERIC,
    metric_category VARCHAR(50),
    recorded_at TIMESTAMP DEFAULT NOW(),
    metadata JSONB
);

CREATE INDEX IF NOT EXISTS idx_session_analytics_session
    ON session_analytics (session_id, recorded_at);

CREATE INDEX IF NOT EXISTS idx_session_analytics_metric
    ON session_analytics (metric_name, recorded_at);

CREATE TABLE IF NOT EXISTS skill_development (
    id SERIAL PRIMARY KEY,
    therapist_id UUID NOT NULL,
    skill_name TEXT NOT NULL,
    skill_category VARCHAR(50),
    current_score NUMERIC,
    target_score NUMERIC,
    practice_sessions INTEGER DEFAULT 0,
    last_practiced TIMESTAMP,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

-- Widen a pre-existing shorter skill_name column before adding the unique key.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'skill_development'
           AND column_name = 'skill_name'
           AND data_type != 'text'
    ) THEN
        ALTER TABLE skill_development
            ALTER COLUMN skill_name TYPE TEXT;
    END IF;
EXCEPTION WHEN undefined_table THEN
    NULL;
END $$;

-- Deduplicate a pre-existing table before the unique constraint is added.
WITH duplicates AS (
    SELECT
        ctid,
        ROW_NUMBER() OVER (
            PARTITION BY therapist_id, skill_name
            ORDER BY updated_at DESC, created_at DESC, ctid
        ) AS rn
    FROM skill_development
)
DELETE FROM skill_development
WHERE ctid IN (
    SELECT ctid FROM duplicates WHERE rn > 1
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM information_schema.table_constraints
         WHERE table_schema = current_schema()
           AND table_name = 'skill_development'
           AND constraint_type = 'UNIQUE'
           AND constraint_name = 'ux_skill_development_therapist_skill'
    ) THEN
        ALTER TABLE skill_development
            ADD CONSTRAINT ux_skill_development_therapist_skill
            UNIQUE (therapist_id, skill_name);
    END IF;
EXCEPTION WHEN duplicate_object THEN
    NULL;
END $$;

CREATE TABLE IF NOT EXISTS session_milestones (
    id SERIAL PRIMARY KEY,
    session_id UUID REFERENCES sessions(id) ON DELETE CASCADE,
    milestone_name VARCHAR(100) NOT NULL,
    milestone_value NUMERIC,
    achieved_at TIMESTAMP DEFAULT NOW(),
    metadata JSONB
);

CREATE INDEX IF NOT EXISTS idx_session_milestones_session
    ON session_milestones (session_id, achieved_at);

CREATE TABLE IF NOT EXISTS session_comparisons (
    id SERIAL PRIMARY KEY,
    therapist_id UUID NOT NULL,
    current_session_id UUID REFERENCES sessions(id),
    previous_session_id UUID REFERENCES sessions(id),
    improvement_score NUMERIC,
    comparison_metrics JSONB,
    analyzed_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_session_comparisons_therapist
    ON session_comparisons (therapist_id, analyzed_at);

COMMENT ON TABLE session_analytics IS 'Detailed analytics data for therapist training sessions';
COMMENT ON TABLE skill_development IS 'Skill development tracking for therapists';
COMMENT ON TABLE session_milestones IS 'Milestone tracking for individual sessions';
COMMENT ON TABLE session_comparisons IS 'Comparative analysis between sessions';

DO $$
DECLARE
    seq text;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE
            ON evaluations,
               session_analytics,
               skill_development,
               session_milestones,
               session_comparisons
            TO pixelated_ehr_app;

        FOREACH seq IN ARRAY ARRAY[
            'evaluations_id_seq',
            'session_analytics_id_seq',
            'skill_development_id_seq',
            'session_milestones_id_seq',
            'session_comparisons_id_seq'
        ] LOOP
            IF to_regclass(seq) IS NOT NULL THEN
                EXECUTE format(
                    'GRANT USAGE, SELECT ON SEQUENCE %I TO pixelated_ehr_app',
                    seq
                );
            END IF;
        END LOOP;
    END IF;
END $$;
