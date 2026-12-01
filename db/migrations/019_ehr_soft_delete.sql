-- ============================================================================
-- Migration 019: EHR Soft-Delete for Remaining Resources
-- Description: Adds the `active` soft-delete column to the six EHR tables that
--              lacked it, following the ehr_practitioner / ehr_patient
--              precedent in 015 (BOOLEAN NOT NULL DEFAULT true, indexed on
--              (tenant_id, active)).
--
--              ehr_consent is intentionally excluded: its `status` column
--              already carries deactivation semantics ('active' / 'inactive'),
--              ConsentRepository.revoke() writes status = 'inactive', and the
--              ehr_patient_has_consent() SQL function gates every consent
--              check on status = 'active'. A parallel boolean would create a
--              second source of truth that could disagree with the consent
--              gate.
--
--              The FHIR lifecycle `status` columns on these tables (cancelled,
--              entered-in-error, superseded, revoked, ...) describe the
--              clinical/business state of a record, not whether the record has
--              been retracted, so they are not substitutes for `active`.
-- Dependencies: 015_ehr_native_tables.sql
-- ============================================================================

-- ============================================================================
-- 1. ehr_encounter
-- ============================================================================
ALTER TABLE ehr_encounter
    ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_ehr_encounter_active
    ON ehr_encounter (tenant_id, active);

-- ============================================================================
-- 2. ehr_appointment
-- ============================================================================
ALTER TABLE ehr_appointment
    ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_ehr_appointment_active
    ON ehr_appointment (tenant_id, active);

-- ============================================================================
-- 3. ehr_document_reference
-- ============================================================================
ALTER TABLE ehr_document_reference
    ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_ehr_document_reference_active
    ON ehr_document_reference (tenant_id, active);

-- ============================================================================
-- 4. ehr_observation
-- ============================================================================
ALTER TABLE ehr_observation
    ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_ehr_observation_active
    ON ehr_observation (tenant_id, active);

-- ============================================================================
-- 5. ehr_claim
-- ============================================================================
ALTER TABLE ehr_claim
    ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_ehr_claim_active
    ON ehr_claim (tenant_id, active);

-- ============================================================================
-- 6. ehr_service_request
-- ============================================================================
ALTER TABLE ehr_service_request
    ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_ehr_service_request_active
    ON ehr_service_request (tenant_id, active);
