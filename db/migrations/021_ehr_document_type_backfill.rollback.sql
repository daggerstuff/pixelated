-- Rollback for 021_ehr_document_type_backfill.sql
-- Drops the lookup index added by the migration. The UPDATE backfill is
-- intentionally not reversed: type may have been written by the application
-- after the backfill, so clearing it would destroy real data.
DROP INDEX IF EXISTS idx_ehr_document_ref_patient_type;
