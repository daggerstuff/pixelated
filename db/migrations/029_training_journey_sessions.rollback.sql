-- ============================================================================
-- Rollback for Migration 029: Training journey session scoping and attempt chains
-- ============================================================================

DROP TRIGGER IF EXISTS enforce_sessions_attempt_chain ON sessions;
DROP FUNCTION IF EXISTS enforce_sessions_attempt_chain();

DROP TRIGGER IF EXISTS normalize_sessions_synthetic ON sessions;
DROP FUNCTION IF EXISTS normalize_sessions_synthetic();

DROP INDEX IF EXISTS idx_sessions_parent_session_id;
DROP INDEX IF EXISTS idx_sessions_scenario_id;
DROP INDEX IF EXISTS idx_sessions_therapist_id;
DROP INDEX IF EXISTS idx_sessions_workspace_id;

ALTER TABLE sessions
    DROP CONSTRAINT IF EXISTS sessions_attempt_number_check;
ALTER TABLE sessions
    DROP CONSTRAINT IF EXISTS sessions_parent_session_id_fkey;
ALTER TABLE sessions
    DROP CONSTRAINT IF EXISTS sessions_workspace_id_fkey;

ALTER TABLE sessions
    DROP COLUMN IF EXISTS parent_session_id,
    DROP COLUMN IF EXISTS attempt_number,
    DROP COLUMN IF EXISTS scenario_version,
    DROP COLUMN IF EXISTS scenario_id,
    DROP COLUMN IF EXISTS workspace_id;
