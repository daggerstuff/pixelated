-- ============================================================================
-- Rollback for Migration 035: Legacy session progress schema
-- Description: Drops the tables, index, and sessions progress columns added
--              by migration 035.
-- ============================================================================

DROP TABLE IF EXISTS session_comparisons;
DROP TABLE IF EXISTS session_milestones;
DROP TABLE IF EXISTS skill_development;
DROP TABLE IF EXISTS session_analytics;
DROP TABLE IF EXISTS evaluations;

DROP INDEX IF EXISTS idx_sessions_therapist_progress;

ALTER TABLE sessions
    DROP COLUMN IF EXISTS progress_metrics,
    DROP COLUMN IF EXISTS progress_snapshots,
    DROP COLUMN IF EXISTS skill_scores;
