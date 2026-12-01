-- ============================================================================
-- Rollback for Migration 019: EHR Soft-Delete for Remaining Resources
-- Drops the index before its column on each of the six tables, newest last.
-- ============================================================================

DROP INDEX IF EXISTS idx_ehr_service_request_active;
ALTER TABLE ehr_service_request DROP COLUMN IF EXISTS active;

DROP INDEX IF EXISTS idx_ehr_claim_active;
ALTER TABLE ehr_claim DROP COLUMN IF EXISTS active;

DROP INDEX IF EXISTS idx_ehr_observation_active;
ALTER TABLE ehr_observation DROP COLUMN IF EXISTS active;

DROP INDEX IF EXISTS idx_ehr_document_reference_active;
ALTER TABLE ehr_document_reference DROP COLUMN IF EXISTS active;

DROP INDEX IF EXISTS idx_ehr_appointment_active;
ALTER TABLE ehr_appointment DROP COLUMN IF EXISTS active;

DROP INDEX IF EXISTS idx_ehr_encounter_active;
ALTER TABLE ehr_encounter DROP COLUMN IF EXISTS active;
