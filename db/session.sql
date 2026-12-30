-- ===========================================
-- PIXELATED DATABASE SCHEMA
-- ===========================================
-- Schema notes: db/migrations/ is the authoritative migration-managed schema.
-- This bootstrap file mirrors the session-related tables for disposable local
-- setups; reconcile any change here with the matching migration. In particular
-- migration 027 renames sessions.context.synthetic to practice (both accepted);
-- migration 031 adds sessions.workspace_id (NOT NULL), scenario_id,
-- scenario_version, attempt_number, and parent_session_id plus the
-- attempt-number check, unique parent index, and both session triggers below.
-- Migration 017 adds training_session_messages and migration 032 adds message
-- authors. Migration 033 adds training_session_feedback; migration 034 adds
-- training_journey_events plus the cohort views; migration 035 adds the
-- sessions progress columns and the legacy session-progress tables below;
-- migration 040 adds training_generation_provenance for model-backed output.

-- Workspaces table (multi-tenant scoping; mirrors migration 010)
CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(255) UNIQUE NOT NULL,
  status VARCHAR(50) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'archived')),
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Users table (for therapists and administrators)
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255),
  first_name VARCHAR(100),
  last_name VARCHAR(100),
  role VARCHAR(50) DEFAULT 'therapist', -- therapist, admin, researcher
  institution VARCHAR(255),
  license_number VARCHAR(100),
  is_active BOOLEAN DEFAULT true,
  email_verified BOOLEAN DEFAULT false,
  last_login_at TIMESTAMP,
  workspace_id UUID REFERENCES workspaces(id) ON DELETE RESTRICT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- User profiles (extended information)
CREATE TABLE IF NOT EXISTS user_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  bio TEXT,
  specializations TEXT[],
  years_experience INTEGER,
  certifications TEXT[],
  languages TEXT[] DEFAULT ARRAY['en'],
  timezone VARCHAR(50) DEFAULT 'UTC',
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Session table (therapy sessions)
CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  therapist_id UUID REFERENCES users(id) ON DELETE CASCADE,
  client_id UUID, -- Anonymous client identifier
  workspace_id UUID NOT NULL REFERENCES workspaces(id), -- Added by migration 031
  scenario_id TEXT, -- Added by migration 031
  scenario_version TEXT, -- Added by migration 031
  attempt_number INTEGER NOT NULL DEFAULT 1, -- Added by migration 031
  parent_session_id UUID REFERENCES sessions(id), -- Added by migration 031
  CONSTRAINT sessions_attempt_number_check CHECK (attempt_number >= 1), -- Added by migration 031
  started_at TIMESTAMP NOT NULL,
  ended_at TIMESTAMP,
  duration_minutes INTEGER,
  state VARCHAR(16) NOT NULL DEFAULT 'active', -- active, completed, paused
  session_type VARCHAR(50) DEFAULT 'individual', -- individual, group, family
  context JSONB, -- Session context and metadata
  transcript TEXT, -- Full session transcript
  summary TEXT, -- AI-generated session summary
  progress_metrics JSONB, -- Added by migration 035
  progress_snapshots JSONB, -- Added by migration 035
  skill_scores JSONB, -- Added by migration 035
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Training session messages (mirrors migrations 017 and 032)
CREATE TABLE IF NOT EXISTS training_session_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  therapist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 1000),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  author_role VARCHAR NOT NULL DEFAULT 'trainee'
    CONSTRAINT training_session_messages_author_role_check
    CHECK (author_role IN ('trainee', 'client')), -- Added by migration 032
  scenario_turn_index INTEGER, -- Added by migration 032
  reply_rule_id TEXT -- Added by migration 032
);

-- Training session feedback (mirrors migration 033)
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

-- Training journey events (mirrors migration 034). The unique session key must
-- exist before the composite foreign key that references it.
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

-- Model generation provenance (mirrors migration 040)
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

-- Bias analysis results
CREATE TABLE IF NOT EXISTS bias_analyses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID REFERENCES sessions(id) ON DELETE CASCADE,
  therapist_id UUID REFERENCES users(id) ON DELETE CASCADE,
  overall_bias_score DECIMAL(3,2) NOT NULL, -- 0.00 to 1.00
  alert_level VARCHAR(20) NOT NULL, -- low, medium, high, critical
  confidence DECIMAL(3,2), -- 0.00 to 1.00
  layer_results JSONB, -- Detailed results by analysis layer
  recommendations TEXT[], -- Array of actionable recommendations
  demographics JSONB, -- Client demographics used in analysis
  content_hash VARCHAR(64), -- Hash of analyzed content for caching
  processing_time_ms INTEGER,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Bias analysis history (for trending and longitudinal analysis)
CREATE TABLE IF NOT EXISTS bias_analysis_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  therapist_id UUID REFERENCES users(id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  total_analyses INTEGER DEFAULT 0,
  average_bias_score DECIMAL(3,2),
  alert_counts JSONB DEFAULT '{}', -- {low: 0, medium: 0, high: 0, critical: 0}
  trend_direction VARCHAR(20), -- improving, stable, worsening
  percentile_rank INTEGER, -- Therapist's performance percentile
  created_at TIMESTAMP DEFAULT NOW()
);

-- Evaluation feedback table (pre-existing bootstrap table; mirrors migration 035).
-- Migration 035 only marks evaluations as migration-owned when it creates the
-- table itself, so rolling back 035 preserves a bootstrap-created evaluations
-- table and its rows.
CREATE TABLE IF NOT EXISTS evaluations (
  id SERIAL PRIMARY KEY,
  session_id UUID REFERENCES sessions(id) ON DELETE CASCADE,
  therapist_id UUID REFERENCES users(id) ON DELETE CASCADE,
  feedback TEXT NOT NULL,
  rating INTEGER CHECK (rating >= 1 AND rating <= 5),
  feedback_type VARCHAR(50) DEFAULT 'general', -- general, technical, clinical
  is_anonymous BOOLEAN DEFAULT false,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Legacy session progress schema (mirrors migration 035 and db/session-progress.sql)
CREATE TABLE IF NOT EXISTS session_analytics (
  id SERIAL PRIMARY KEY,
  session_id UUID REFERENCES sessions(id) ON DELETE CASCADE,
  metric_name VARCHAR(100) NOT NULL,
  metric_value NUMERIC,
  metric_category VARCHAR(50),
  recorded_at TIMESTAMP DEFAULT NOW(),
  metadata JSONB
);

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
  updated_at TIMESTAMP DEFAULT NOW(),
  CONSTRAINT ux_skill_development_therapist_skill
    UNIQUE (therapist_id, skill_name)
);

CREATE TABLE IF NOT EXISTS session_milestones (
  id SERIAL PRIMARY KEY,
  session_id UUID REFERENCES sessions(id) ON DELETE CASCADE,
  milestone_name VARCHAR(100) NOT NULL,
  milestone_value NUMERIC,
  achieved_at TIMESTAMP DEFAULT NOW(),
  metadata JSONB
);

CREATE TABLE IF NOT EXISTS session_comparisons (
  id SERIAL PRIMARY KEY,
  therapist_id UUID NOT NULL,
  current_session_id UUID REFERENCES sessions(id),
  previous_session_id UUID REFERENCES sessions(id),
  improvement_score NUMERIC,
  comparison_metrics JSONB,
  analyzed_at TIMESTAMP DEFAULT NOW()
);

-- Institutions/Organizations
CREATE TABLE IF NOT EXISTS institutions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(255) NOT NULL,
  type VARCHAR(50) DEFAULT 'university', -- university, hospital, clinic, private
  address JSONB,
  contact_email VARCHAR(255),
  contact_phone VARCHAR(50),
  website VARCHAR(255),
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Institution memberships
CREATE TABLE IF NOT EXISTS institution_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  institution_id UUID REFERENCES institutions(id) ON DELETE CASCADE,
  role VARCHAR(50) DEFAULT 'member', -- member, admin, faculty
  joined_at TIMESTAMP DEFAULT NOW(),
  left_at TIMESTAMP,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW()
);

-- API usage tracking
CREATE TABLE IF NOT EXISTS api_usage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  endpoint VARCHAR(255) NOT NULL,
  method VARCHAR(10) NOT NULL,
  status_code INTEGER,
  response_time_ms INTEGER,
  request_size_bytes INTEGER,
  response_size_bytes INTEGER,
  ip_address INET,
  user_agent TEXT,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Audit log (HIPAA compliant)
CREATE TABLE IF NOT EXISTS audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  session_id UUID REFERENCES sessions(id) ON DELETE SET NULL,
  action VARCHAR(100) NOT NULL,
  resource_type VARCHAR(50),
  resource_id UUID,
  details JSONB,
  ip_address INET,
  user_agent TEXT,
  created_at TIMESTAMP DEFAULT NOW()
);

-- HIPAA Compliance: Enable Row Level Security (RLS) on audit_log
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;

-- HIPAA Compliance: Allow inserts from authenticated backend services
CREATE POLICY audit_log_insert_policy ON audit_log
  FOR INSERT
  WITH CHECK (true);

-- HIPAA Compliance: Deny ALL updates to ensure append-only immutability
CREATE POLICY audit_log_update_policy ON audit_log
  FOR UPDATE
  USING (false)
  WITH CHECK (false);

-- HIPAA Compliance: Deny ALL deletes to ensure tamper-evidence
CREATE POLICY audit_log_delete_policy ON audit_log
  FOR DELETE
  USING (false);

-- HIPAA Compliance: Allow selects ONLY for admin/auditor roles
CREATE POLICY audit_log_select_policy ON audit_log
  FOR SELECT
  USING (
    current_setting('request.jwt.claims', true)::jsonb ->> 'role' IN ('admin', 'auditor')
  );

-- System configuration
CREATE TABLE IF NOT EXISTS system_config (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key VARCHAR(255) UNIQUE NOT NULL,
  value JSONB,
  description TEXT,
  is_sensitive BOOLEAN DEFAULT false,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- ===========================================
-- INDEXES FOR PERFORMANCE
-- ===========================================

-- Users table indexes
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_institution ON users(institution);

-- Sessions table indexes
CREATE INDEX IF NOT EXISTS idx_sessions_therapist_id ON sessions(therapist_id);
CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions(workspace_id);
CREATE INDEX IF NOT EXISTS idx_sessions_scenario_id ON sessions(scenario_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_parent_session_id
  ON sessions (parent_session_id)
  WHERE parent_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_state ON sessions(state);
CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_created_at ON sessions(created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_therapist_progress
  ON sessions (therapist_id, started_at)
  WHERE progress_metrics IS NOT NULL;

-- Legacy session progress indexes (migration 035)
CREATE INDEX IF NOT EXISTS idx_session_analytics_session
  ON session_analytics (session_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_session_analytics_metric
  ON session_analytics (metric_name, recorded_at);
CREATE INDEX IF NOT EXISTS idx_session_milestones_session
  ON session_milestones (session_id, achieved_at);
CREATE INDEX IF NOT EXISTS idx_session_comparisons_therapist
  ON session_comparisons (therapist_id, analyzed_at);

-- Training session messages indexes
CREATE INDEX IF NOT EXISTS idx_training_session_messages_session_created
  ON training_session_messages (session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_training_session_messages_session_author_created
  ON training_session_messages (session_id, author_role, created_at, id);
CREATE INDEX IF NOT EXISTS idx_training_session_messages_session_turn
  ON training_session_messages (session_id, scenario_turn_index)
  WHERE scenario_turn_index IS NOT NULL;

-- Training session feedback indexes (migration 033)
CREATE UNIQUE INDEX IF NOT EXISTS idx_training_session_feedback_system_revision
  ON training_session_feedback (session_id, transcript_revision_hash)
  WHERE author_role = 'system';
CREATE INDEX IF NOT EXISTS idx_training_session_feedback_session_created
  ON training_session_feedback (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_training_session_feedback_author
  ON training_session_feedback (author_user_id);

-- Training journey event indexes (migration 034)
CREATE INDEX IF NOT EXISTS idx_training_journey_events_workspace_created
  ON training_journey_events (workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_training_journey_events_workspace_type_created
  ON training_journey_events (workspace_id, event_type, created_at);
CREATE INDEX IF NOT EXISTS idx_training_journey_events_session_created
  ON training_journey_events (session_id, created_at);

-- Model generation provenance indexes (migration 040)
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

-- Bias analyses indexes
CREATE INDEX IF NOT EXISTS idx_bias_analyses_session_id ON bias_analyses(session_id);
CREATE INDEX IF NOT EXISTS idx_bias_analyses_therapist_id ON bias_analyses(therapist_id);
CREATE INDEX IF NOT EXISTS idx_bias_analyses_alert_level ON bias_analyses(alert_level);
CREATE INDEX IF NOT EXISTS idx_bias_analyses_created_at ON bias_analyses(created_at);
CREATE INDEX IF NOT EXISTS idx_bias_analyses_content_hash ON bias_analyses(content_hash);

-- API usage indexes
CREATE INDEX IF NOT EXISTS idx_api_usage_user_id ON api_usage(user_id);
CREATE INDEX IF NOT EXISTS idx_api_usage_created_at ON api_usage(created_at);
CREATE INDEX IF NOT EXISTS idx_api_usage_endpoint ON api_usage(endpoint);

-- Audit log indexes
CREATE INDEX IF NOT EXISTS idx_audit_log_user_id ON audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log(action);
CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON audit_log(created_at);

-- ===========================================
-- VIEWS FOR COMMON QUERIES
-- ===========================================

-- Recent bias analysis summary
CREATE OR REPLACE VIEW recent_bias_summary AS
SELECT
  ba.therapist_id,
  u.first_name,
  u.last_name,
  COUNT(*) as total_analyses,
  ROUND(AVG(ba.overall_bias_score)::numeric, 3) as avg_bias_score,
  COUNT(CASE WHEN ba.alert_level IN ('high', 'critical') THEN 1 END) as high_alerts,
  MAX(ba.created_at) as last_analysis
FROM bias_analyses ba
JOIN users u ON ba.therapist_id = u.id
WHERE ba.created_at >= NOW() - INTERVAL '30 days'
GROUP BY ba.therapist_id, u.first_name, u.last_name
ORDER BY avg_bias_score DESC;

-- Session activity summary
CREATE OR REPLACE VIEW session_activity_summary AS
SELECT
  s.therapist_id,
  u.first_name,
  u.last_name,
  COUNT(*) as total_sessions,
  COUNT(CASE WHEN s.state = 'completed' THEN 1 END) as completed_sessions,
  ROUND(AVG(EXTRACT(EPOCH FROM (s.ended_at - s.started_at))/60)::numeric, 1) as avg_session_minutes,
  MAX(s.started_at) as last_session_date
FROM sessions s
JOIN users u ON s.therapist_id = u.id
WHERE s.created_at >= NOW() - INTERVAL '30 days'
GROUP BY s.therapist_id, u.first_name, u.last_name
ORDER BY total_sessions DESC;

-- Synthetic training cohort session facts (mirrors migration 034)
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

-- Synthetic training cohort daily rollup (mirrors migration 034)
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

-- ===========================================
-- INITIAL DATA SEEDING
-- ===========================================

-- Insert default system configuration
INSERT INTO system_config (key, value, description) VALUES
('bias_thresholds', '{"low": 0.3, "medium": 0.5, "high": 0.7, "critical": 0.8}', 'Bias score thresholds for alert levels'),
('api_rate_limits', '{"per_minute": 60, "per_hour": 1000, "per_day": 5000}', 'API rate limiting configuration'),
('retention_periods', '{"sessions": 2555, "analyses": 2555, "audit_logs": 2555}', 'Data retention periods in days'),
('feature_flags', '{"real_time_analysis": true, "batch_processing": true, "advanced_analytics": false}', 'Feature availability flags')
ON CONFLICT (key) DO NOTHING;

-- ===========================================
-- FUNCTIONS AND TRIGGERS
-- ===========================================

-- Function to update updated_at timestamp
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ language 'plpgsql';

-- Add updated_at triggers to relevant tables
CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_user_profiles_updated_at BEFORE UPDATE ON user_profiles FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_sessions_updated_at BEFORE UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_institutions_updated_at BEFORE UPDATE ON institutions FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Function to automatically calculate session duration
CREATE OR REPLACE FUNCTION calculate_session_duration()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.ended_at IS NOT NULL AND OLD.ended_at IS NULL THEN
        NEW.duration_minutes = EXTRACT(EPOCH FROM (NEW.ended_at - NEW.started_at))/60;
    END IF;
    RETURN NEW;
END;
$$ language 'plpgsql';

CREATE TRIGGER calculate_session_duration_trigger
    BEFORE UPDATE ON sessions
    FOR EACH ROW
    EXECUTE FUNCTION calculate_session_duration();

-- Function for audit logging
CREATE OR REPLACE FUNCTION audit_session_changes()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO audit_log (user_id, session_id, action, resource_type, resource_id, details)
        VALUES (NEW.therapist_id, NEW.id, 'session_created', 'session', NEW.id, row_to_json(NEW));
    ELSIF TG_OP = 'UPDATE' THEN
        INSERT INTO audit_log (user_id, session_id, action, resource_type, resource_id, details)
        VALUES (NEW.therapist_id, NEW.id, 'session_updated', 'session', NEW.id,
                json_build_object('old', row_to_json(OLD), 'new', row_to_json(NEW)));
    ELSIF TG_OP = 'DELETE' THEN
        INSERT INTO audit_log (user_id, session_id, action, resource_type, resource_id, details)
        VALUES (OLD.therapist_id, OLD.id, 'session_deleted', 'session', OLD.id, row_to_json(OLD));
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$$ language 'plpgsql';

CREATE TRIGGER audit_sessions_trigger
    AFTER INSERT OR UPDATE OR DELETE ON sessions
    FOR EACH ROW
    EXECUTE FUNCTION audit_session_changes();

-- Migration 031: normalize practice/synthetic flag strings to JSON booleans.
CREATE OR REPLACE FUNCTION normalize_sessions_synthetic()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    flag_key TEXT;
BEGIN
    IF NEW.context IS NOT NULL
       AND jsonb_typeof(NEW.context) = 'object'
    THEN
        FOREACH flag_key IN ARRAY ARRAY['practice', 'synthetic'] LOOP
            IF NEW.context ? flag_key
               AND jsonb_typeof(NEW.context->flag_key) = 'string'
               AND lower(btrim(NEW.context->>flag_key)) IN ('true', 'false')
            THEN
                NEW.context := jsonb_set(
                    NEW.context,
                    ARRAY[flag_key],
                    to_jsonb(lower(btrim(NEW.context->>flag_key)) = 'true'),
                    false
                );
            END IF;
        END LOOP;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS normalize_sessions_synthetic ON sessions;
CREATE TRIGGER normalize_sessions_synthetic
    BEFORE INSERT OR UPDATE ON sessions
    FOR EACH ROW
    EXECUTE FUNCTION normalize_sessions_synthetic();

-- Migration 031: keep attempt chains consistent across parent and root.
CREATE OR REPLACE FUNCTION enforce_sessions_attempt_chain()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    parent_session sessions%ROWTYPE;
    root_session sessions%ROWTYPE;
BEGIN
    IF TG_OP = 'UPDATE'
       AND EXISTS (SELECT 1 FROM sessions WHERE parent_session_id = NEW.id)
       AND (
           OLD.therapist_id IS DISTINCT FROM NEW.therapist_id
           OR OLD.workspace_id IS DISTINCT FROM NEW.workspace_id
           OR OLD.scenario_id IS DISTINCT FROM NEW.scenario_id
           OR OLD.scenario_version IS DISTINCT FROM NEW.scenario_version
           OR OLD.attempt_number IS DISTINCT FROM NEW.attempt_number
           OR OLD.parent_session_id IS DISTINCT FROM NEW.parent_session_id
       )
    THEN
        RAISE EXCEPTION
            'cannot change attempt chain fields for session % with child attempts',
            NEW.id
            USING ERRCODE = '23514';
    END IF;

    IF NEW.attempt_number IS NULL OR NEW.attempt_number < 1 THEN
        RAISE EXCEPTION 'attempt_number must be at least 1'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.parent_session_id IS NULL THEN
        IF NEW.attempt_number <> 1 THEN
            RAISE EXCEPTION 'root session % must have attempt_number 1', NEW.id
                USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.parent_session_id = NEW.id THEN
        RAISE EXCEPTION 'session % cannot be its own parent', NEW.id
            USING ERRCODE = '23514';
    END IF;

    SELECT * INTO parent_session
      FROM sessions
     WHERE id = NEW.parent_session_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'parent session % does not exist', NEW.parent_session_id
            USING ERRCODE = '23503';
    END IF;

    IF NEW.attempt_number <> parent_session.attempt_number + 1 THEN
        RAISE EXCEPTION
            'attempt_number % must equal parent attempt_number % + 1',
            NEW.attempt_number, parent_session.attempt_number
            USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
        WITH RECURSIVE ancestors AS (
            SELECT s.id, s.parent_session_id, 0 AS depth
              FROM sessions s
             WHERE s.id = NEW.parent_session_id
            UNION ALL
            SELECT s.id, s.parent_session_id, a.depth + 1
              FROM sessions s
              JOIN ancestors a ON s.id = a.parent_session_id
             WHERE a.depth < 1000
        )
        SELECT 1 FROM ancestors WHERE id = NEW.id
    ) THEN
        RAISE EXCEPTION 'attempt chain for session % contains a cycle', NEW.id
            USING ERRCODE = '23514';
    END IF;

    WITH RECURSIVE ancestors AS (
        SELECT p.id, p.parent_session_id, 0 AS depth
          FROM sessions p
         WHERE p.id = NEW.parent_session_id
        UNION ALL
        SELECT p.id, p.parent_session_id, a.depth + 1
          FROM sessions p
          JOIN ancestors a ON p.id = a.parent_session_id
         WHERE a.depth < 1000
    )
    SELECT s.* INTO root_session
      FROM sessions s
      JOIN ancestors a ON a.id = s.id
     ORDER BY a.depth DESC
     LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'root session for % could not be resolved', NEW.id
            USING ERRCODE = '23514';
    END IF;

    IF root_session.therapist_id IS DISTINCT FROM NEW.therapist_id THEN
        RAISE EXCEPTION 'attempt % must keep root trainee %', NEW.id,
            root_session.therapist_id
            USING ERRCODE = '23514';
    END IF;

    IF root_session.workspace_id IS DISTINCT FROM NEW.workspace_id THEN
        RAISE EXCEPTION 'attempt % must keep root workspace %', NEW.id,
            root_session.workspace_id
            USING ERRCODE = '23514';
    END IF;

    IF root_session.scenario_id IS DISTINCT FROM NEW.scenario_id THEN
        RAISE EXCEPTION 'attempt % must keep root scenario %', NEW.id,
            root_session.scenario_id
            USING ERRCODE = '23514';
    END IF;

    IF root_session.scenario_version IS DISTINCT FROM NEW.scenario_version THEN
        RAISE EXCEPTION 'attempt % must keep root scenario version %', NEW.id,
            root_session.scenario_version
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_sessions_attempt_chain ON sessions;
CREATE TRIGGER enforce_sessions_attempt_chain
    BEFORE INSERT OR UPDATE ON sessions
    FOR EACH ROW
    EXECUTE FUNCTION enforce_sessions_attempt_chain();
