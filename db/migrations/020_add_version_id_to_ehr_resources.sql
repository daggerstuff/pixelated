-- ============================================================================
-- Migration 020: Row version for FHIR R4 optimistic concurrency
-- Description: Adds a monotonic `version_id` to the EHR resource tables that
--              have a conditional-update path. The column backs the FHIR
--              `meta.versionId` / ETag validator and the atomic If-Match guard
--              on update, so a stale write fails with 412 instead of
--              overwriting a concurrent change.
-- Dependencies: migration 015 (EHR native tables).
-- Note: independent of the `active` soft-delete column; this migration does
--       not add or alter `active` on any table.
-- ============================================================================

ALTER TABLE ehr_patient
    ADD COLUMN IF NOT EXISTS version_id INTEGER NOT NULL DEFAULT 1;

ALTER TABLE ehr_encounter
    ADD COLUMN IF NOT EXISTS version_id INTEGER NOT NULL DEFAULT 1;

ALTER TABLE ehr_observation
    ADD COLUMN IF NOT EXISTS version_id INTEGER NOT NULL DEFAULT 1;

ALTER TABLE ehr_appointment
    ADD COLUMN IF NOT EXISTS version_id INTEGER NOT NULL DEFAULT 1;

-- Existing rows keep the version they were last written at; the column starts
-- every row at 1 and increments on each successful update, conditional or not.
