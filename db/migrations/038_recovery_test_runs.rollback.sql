-- ============================================================================
-- Rollback for Migration 038: Recovery test runs
-- Description: Drops the recovery_test_runs table added by migration 038.
-- ============================================================================

DROP TABLE IF EXISTS recovery_test_runs;
