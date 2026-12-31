-- ============================================================================
-- Rollback for Migration 037: Backup runs
-- Description: Drops the backup_runs table added by migration 037.
-- ============================================================================

DROP TABLE IF EXISTS backup_runs;
