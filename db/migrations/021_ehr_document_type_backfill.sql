-- ============================================================================
-- Migration 021: Backfill ehr_document_reference.type from the FHIR category
-- ============================================================================
-- The `type` column exists since 015 (index: idx_ehr_document_ref_type) but
-- was never populated by the app, so document reads could not be filtered
-- in SQL. Portal document listing/counting filters by this column.
--
-- Rows already sealed by scripts/compliance/encrypt-ehr-at-rest.mjs are
-- handled there at seal time (the plaintext is available during the seal).
-- Sealed rows that predate that script are unreadable here; run the seal
-- migration, not this one, to backfill them.

UPDATE ehr_document_reference
   SET type = fhir_resource->'category'->0->'coding'->0->>'code'
 WHERE type IS NULL
   AND fhir_resource IS NOT NULL
   AND NOT (fhir_resource ? '__enc_v1')
   AND fhir_resource->'category'->0->'coding'->0->>'code' IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ehr_document_ref_patient_type
    ON ehr_document_reference (tenant_id, patient_id, type);
