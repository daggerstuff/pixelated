-- ============================================================================
-- Rollback for Migration 019: Row version for FHIR R4 optimistic concurrency
-- ============================================================================

ALTER TABLE ehr_appointment DROP COLUMN IF EXISTS version_id;
ALTER TABLE ehr_observation DROP COLUMN IF EXISTS version_id;
ALTER TABLE ehr_encounter DROP COLUMN IF EXISTS version_id;
ALTER TABLE ehr_patient DROP COLUMN IF EXISTS version_id;
