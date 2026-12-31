-- ============================================================================
-- Rollback for Migration 036: Clinical validity runs and run items
-- Description: Drops the run items and runs tables added by migration 036.
-- ============================================================================

DROP TABLE IF EXISTS clinical_validity_run_items;
DROP TABLE IF EXISTS clinical_validity_runs;
