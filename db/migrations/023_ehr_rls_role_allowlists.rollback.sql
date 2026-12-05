-- ============================================================================
-- Rollback for Migration 023: Widen the 015 role allowlists to the roles the
-- app stamps
-- ============================================================================
-- Restores the original 015/016 role lists for the twenty-six policies 023
-- touched, verbatim from migrations 015 and 016. Tenant scoping, the consent
-- clauses, and the break-glass/complianceOfficer/systemAdmin bypasses are the
-- same in both directions.
--
-- Order: roll back 023 before 022. Doing it in this order just returns the
-- therapist/supervisor/patient/admin callers to the pre-023 denials; rolling
-- back 022 first would instead restore the owner exemption, reopening the
-- bypass for any deployment still connecting as the owner.

-- ============================================================================
-- ehr_practitioner
-- ============================================================================
DROP POLICY IF EXISTS ehr_practitioner_select ON ehr_practitioner;
CREATE POLICY ehr_practitioner_select
    ON ehr_practitioner FOR SELECT
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'socialWorker', 'careCoordinator',
            'frontDesk', 'billingSpecialist', 'complianceOfficer',
            'healthInformationManager', 'systemAdmin'
        )
    );

-- ============================================================================
-- ehr_consent
-- ============================================================================
DROP POLICY IF EXISTS ehr_consent_select ON ehr_consent;
CREATE POLICY ehr_consent_select
    ON ehr_consent FOR SELECT
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'complianceOfficer',
            'healthInformationManager', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_consent_insert ON ehr_consent;
CREATE POLICY ehr_consent_insert
    ON ehr_consent FOR INSERT
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_consent_update ON ehr_consent;
CREATE POLICY ehr_consent_update
    ON ehr_consent FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'complianceOfficer',
            'systemAdmin'
        )
    )
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'complianceOfficer',
            'systemAdmin'
        )
    );

-- ============================================================================
-- ehr_patient
-- ============================================================================
DROP POLICY IF EXISTS ehr_patient_select ON ehr_patient;
CREATE POLICY ehr_patient_select
    ON ehr_patient FOR SELECT
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'socialWorker', 'careCoordinator',
            'frontDesk', 'billingSpecialist', 'complianceOfficer',
            'healthInformationManager', 'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'minimal')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    );

DROP POLICY IF EXISTS ehr_patient_insert ON ehr_patient;
CREATE POLICY ehr_patient_insert
    ON ehr_patient FOR INSERT
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'frontDesk', 'healthInformationManager', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_patient_update ON ehr_patient;
CREATE POLICY ehr_patient_update
    ON ehr_patient FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'healthInformationManager', 'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'minimal')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    )
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'healthInformationManager', 'systemAdmin'
        )
    );

-- ============================================================================
-- ehr_encounter
-- ============================================================================
DROP POLICY IF EXISTS ehr_encounter_select ON ehr_encounter;
CREATE POLICY ehr_encounter_select
    ON ehr_encounter FOR SELECT
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'socialWorker', 'careCoordinator',
            'billingSpecialist', 'complianceOfficer', 'healthInformationManager',
            'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'minimal')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    );

DROP POLICY IF EXISTS ehr_encounter_insert ON ehr_encounter;
CREATE POLICY ehr_encounter_insert
    ON ehr_encounter FOR INSERT
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_encounter_update ON ehr_encounter;
CREATE POLICY ehr_encounter_update
    ON ehr_encounter FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'minimal')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    )
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'systemAdmin'
        )
    );

-- ============================================================================
-- ehr_appointment
-- ============================================================================
DROP POLICY IF EXISTS ehr_appointment_select ON ehr_appointment;
CREATE POLICY ehr_appointment_select
    ON ehr_appointment FOR SELECT
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'frontDesk', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_appointment_insert ON ehr_appointment;
CREATE POLICY ehr_appointment_insert
    ON ehr_appointment FOR INSERT
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'frontDesk', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_appointment_update ON ehr_appointment;
CREATE POLICY ehr_appointment_update
    ON ehr_appointment FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'frontDesk', 'systemAdmin'
        )
    )
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'frontDesk', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_appointment_delete ON ehr_appointment;
CREATE POLICY ehr_appointment_delete
    ON ehr_appointment FOR DELETE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'medicalAssistant', 'careCoordinator', 'frontDesk', 'systemAdmin'
        )
    );

-- ============================================================================
-- ehr_document_reference
-- ============================================================================
DROP POLICY IF EXISTS ehr_document_reference_select ON ehr_document_reference;
CREATE POLICY ehr_document_reference_select
    ON ehr_document_reference FOR SELECT
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'therapist', 'socialWorker',
            'careCoordinator', 'complianceOfficer', 'healthInformationManager',
            'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'limited')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    );

DROP POLICY IF EXISTS ehr_document_reference_insert ON ehr_document_reference;
CREATE POLICY ehr_document_reference_insert
    ON ehr_document_reference FOR INSERT
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'therapist', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_document_reference_update ON ehr_document_reference;
CREATE POLICY ehr_document_reference_update
    ON ehr_document_reference FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'therapist', 'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'limited')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    )
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'therapist', 'systemAdmin'
        )
    );

-- ============================================================================
-- ehr_observation
-- ============================================================================
DROP POLICY IF EXISTS ehr_observation_select ON ehr_observation;
CREATE POLICY ehr_observation_select
    ON ehr_observation FOR SELECT
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'careCoordinator', 'billingSpecialist',
            'complianceOfficer', 'healthInformationManager', 'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'minimal')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    );

DROP POLICY IF EXISTS ehr_observation_insert ON ehr_observation;
CREATE POLICY ehr_observation_insert
    ON ehr_observation FOR INSERT
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_observation_update ON ehr_observation;
CREATE POLICY ehr_observation_update
    ON ehr_observation FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'minimal')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    )
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'systemAdmin'
        )
    );

-- ============================================================================
-- ehr_claim
-- ============================================================================
DROP POLICY IF EXISTS ehr_claim_select ON ehr_claim;
CREATE POLICY ehr_claim_select
    ON ehr_claim FOR SELECT
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'billingSpecialist', 'careCoordinator', 'complianceOfficer',
            'healthInformationManager', 'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'minimal')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    );

-- ============================================================================
-- ehr_service_request
-- ============================================================================
DROP POLICY IF EXISTS ehr_service_request_select ON ehr_service_request;
CREATE POLICY ehr_service_request_select
    ON ehr_service_request FOR SELECT
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'careCoordinator', 'complianceOfficer',
            'healthInformationManager', 'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'minimal')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    );

DROP POLICY IF EXISTS ehr_service_request_insert ON ehr_service_request;
CREATE POLICY ehr_service_request_insert
    ON ehr_service_request FOR INSERT
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_service_request_update ON ehr_service_request;
CREATE POLICY ehr_service_request_update
    ON ehr_service_request FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'systemAdmin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'minimal')
            OR current_setting('request.jwt.claims', true)::jsonb->>'break_glass' = 'true'
            OR current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
                'complianceOfficer', 'systemAdmin'
            )
        )
    )
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'systemAdmin'
        )
    );

-- ============================================================================
-- ehr_audit_history
-- ============================================================================
DROP POLICY IF EXISTS ehr_audit_history_select ON ehr_audit_history;
CREATE POLICY ehr_audit_history_select
    ON ehr_audit_history FOR SELECT
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'complianceOfficer', 'healthInformationManager', 'systemAdmin'
        )
    );

-- ============================================================================
-- ehr_state_consent_rules (migration 016)
-- ============================================================================
DROP POLICY IF EXISTS ehr_state_consent_rules_delete ON ehr_state_consent_rules;
CREATE POLICY ehr_state_consent_rules_delete ON ehr_state_consent_rules FOR DELETE
    USING (
        current_setting('request.jwt.claims', true)::jsonb->>'role' = 'systemAdmin'
    );
