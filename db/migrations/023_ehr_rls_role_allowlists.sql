-- ============================================================================
-- Migration 023: Widen the 015 role allowlists to the roles the app stamps
-- Description: Migration 022 made the 015 role allowlists the binding gate,
--              but they were never reconciled with the roles the application
--              stamps. RBAC (role-permissions.ts) and the client portal
--              (portal-guard.ts) authorize clinical roles like therapist and
--              supervisor and portal roles patient and admin that no 015
--              allowlist admitted, so enforcement denied authorized callers
--              with 404/403 instead of the intended results.
--
--              This migration widens the allowlists so the database enforces
--              tenancy and admits every role the application authorizes; RBAC
--              and the portal remain the authority for what a role may do.
--
--              SELECT policies admit every application role because route
--              handlers pre-read rows before the permission check, so the
--              database must let an authenticated tenant member see a row the
--              permission layer will then refuse — that split is what lets
--              routes answer 403 for a present-but-unauthorized record instead
--              of 404.
--
--              Write policies admit the roles RBAC grants the matching
--              permission. Tenant scoping, the consent clauses, and the
--              break-glass/complianceOfficer/systemAdmin bypasses are
--              unchanged.
--
-- Ordering: after 022.
-- Dependencies: 015_ehr_native_tables.sql, 016_state_consent_rules.sql, 022_ehr_force_rls.sql
-- ============================================================================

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
            'technician', 'therapist', 'supervisor', 'socialWorker',
            'careCoordinator', 'frontDesk', 'billingSpecialist',
            'complianceOfficer', 'healthInformationManager', 'systemAdmin',
            'patient', 'admin'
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
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'supervisor', 'socialWorker',
            'careCoordinator', 'frontDesk', 'billingSpecialist',
            'complianceOfficer', 'healthInformationManager', 'systemAdmin',
            'patient', 'admin'
        )
    );

DROP POLICY IF EXISTS ehr_consent_insert ON ehr_consent;
CREATE POLICY ehr_consent_insert
    ON ehr_consent FOR INSERT
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'therapist',
            'supervisor', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_consent_update ON ehr_consent;
CREATE POLICY ehr_consent_update
    ON ehr_consent FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'complianceOfficer',
            'therapist', 'supervisor', 'systemAdmin'
        )
    )
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'complianceOfficer',
            'therapist', 'supervisor', 'systemAdmin'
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
            'technician', 'therapist', 'supervisor', 'socialWorker',
            'careCoordinator', 'frontDesk', 'billingSpecialist',
            'complianceOfficer', 'healthInformationManager', 'systemAdmin',
            'patient', 'admin'
        )
        AND (
            ehr_patient_has_consent(patient_id, tenant_id, 'minimal')
-- break_glass leg: inert as of this change (023 + the 021/022 app-role
-- enforcement). No data route stamps break_glass=true: requireEHRPermission
-- hardcodes createEHRRLSContext(..., false), and the only break-glass-aware
-- wrapper, requireEHRPermissionWithBreakGlass, serves the note-sign route,
-- which performs no SQL. Before 021/022 the owner bypass meant policies never
-- executed; now that they do, this leg is binding rather than theoretical,
-- and it goes live once break-glass is wired through requireEHRPermission
-- into data-route RLS contexts. The leg is correct as written; keep it.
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
            'frontDesk', 'technician', 'therapist', 'supervisor',
            'socialWorker', 'healthInformationManager', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_patient_update ON ehr_patient;
CREATE POLICY ehr_patient_update
    ON ehr_patient FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'frontDesk', 'technician', 'therapist', 'supervisor',
            'socialWorker', 'healthInformationManager', 'systemAdmin'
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
            'frontDesk', 'technician', 'therapist', 'supervisor',
            'socialWorker', 'healthInformationManager', 'systemAdmin'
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
            'technician', 'therapist', 'supervisor', 'socialWorker',
            'careCoordinator', 'frontDesk', 'billingSpecialist',
            'complianceOfficer', 'healthInformationManager', 'systemAdmin',
            'patient', 'admin'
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
            'therapist', 'supervisor', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_encounter_update ON ehr_encounter;
CREATE POLICY ehr_encounter_update
    ON ehr_encounter FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'therapist', 'supervisor', 'systemAdmin'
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
            'therapist', 'supervisor', 'systemAdmin'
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
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'supervisor', 'socialWorker',
            'careCoordinator', 'frontDesk', 'billingSpecialist',
            'complianceOfficer', 'healthInformationManager', 'systemAdmin',
            'patient', 'admin'
        )
    );

DROP POLICY IF EXISTS ehr_appointment_insert ON ehr_appointment;
CREATE POLICY ehr_appointment_insert
    ON ehr_appointment FOR INSERT
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'frontDesk', 'technician', 'therapist', 'supervisor',
            'socialWorker', 'patient', 'admin', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_appointment_update ON ehr_appointment;
CREATE POLICY ehr_appointment_update
    ON ehr_appointment FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'frontDesk', 'technician', 'therapist', 'supervisor',
            'socialWorker', 'patient', 'admin', 'systemAdmin'
        )
    )
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'frontDesk', 'technician', 'therapist', 'supervisor',
            'socialWorker', 'patient', 'admin', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_appointment_delete ON ehr_appointment;
CREATE POLICY ehr_appointment_delete
    ON ehr_appointment FOR DELETE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'medicalAssistant', 'careCoordinator',
            'frontDesk', 'technician', 'therapist', 'supervisor',
            'socialWorker', 'systemAdmin'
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
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'supervisor', 'socialWorker',
            'careCoordinator', 'frontDesk', 'billingSpecialist',
            'complianceOfficer', 'healthInformationManager', 'systemAdmin',
            'patient', 'admin'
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
            'physician', 'nurse', 'therapist', 'supervisor',
            'healthInformationManager', 'patient', 'admin', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_document_reference_update ON ehr_document_reference;
CREATE POLICY ehr_document_reference_update
    ON ehr_document_reference FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'therapist', 'supervisor',
            'healthInformationManager', 'systemAdmin', 'patient', 'admin'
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
            'physician', 'nurse', 'therapist', 'supervisor',
            'healthInformationManager', 'systemAdmin', 'patient', 'admin'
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
            'technician', 'therapist', 'supervisor', 'socialWorker',
            'careCoordinator', 'frontDesk', 'billingSpecialist',
            'complianceOfficer', 'healthInformationManager', 'systemAdmin',
            'patient', 'admin'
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
            'technician', 'therapist', 'supervisor', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_observation_update ON ehr_observation;
CREATE POLICY ehr_observation_update
    ON ehr_observation FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'supervisor', 'systemAdmin'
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
            'technician', 'therapist', 'supervisor', 'systemAdmin'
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
            'physician', 'nurse', 'pharmacist', 'medicalAssistant',
            'technician', 'therapist', 'supervisor', 'socialWorker',
            'careCoordinator', 'frontDesk', 'billingSpecialist',
            'complianceOfficer', 'healthInformationManager', 'systemAdmin',
            'patient', 'admin'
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
            'technician', 'therapist', 'supervisor', 'socialWorker',
            'careCoordinator', 'frontDesk', 'billingSpecialist',
            'complianceOfficer', 'healthInformationManager', 'systemAdmin',
            'patient', 'admin'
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
            'physician', 'nurse', 'careCoordinator', 'medicalAssistant',
            'therapist', 'supervisor', 'systemAdmin'
        )
    );

DROP POLICY IF EXISTS ehr_service_request_update ON ehr_service_request;
CREATE POLICY ehr_service_request_update
    ON ehr_service_request FOR UPDATE
    USING (
        tenant_id = current_setting('app.tenant_id')::uuid
        AND current_setting('request.jwt.claims', true)::jsonb->>'role' IN (
            'physician', 'nurse', 'careCoordinator', 'medicalAssistant',
            'therapist', 'supervisor', 'systemAdmin'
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
            'physician', 'nurse', 'careCoordinator', 'medicalAssistant',
            'therapist', 'supervisor', 'systemAdmin'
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
            'supervisor', 'complianceOfficer', 'healthInformationManager',
            'systemAdmin'
        )
    );

-- ============================================================================
-- ehr_state_consent_rules (migration 016)
-- ============================================================================
-- The admin route's verifyAdmin gate authorizes every AdminRole, whose mapped
-- EHR roles are systemAdmin, complianceOfficer, and healthInformationManager.
-- Admit all three on DELETE so the database matches the route's authorization.
DROP POLICY IF EXISTS ehr_state_consent_rules_delete ON ehr_state_consent_rules;
CREATE POLICY ehr_state_consent_rules_delete ON ehr_state_consent_rules FOR DELETE
    USING (
        current_setting('request.jwt.claims', true)::jsonb->>'role'
            IN ('complianceOfficer', 'healthInformationManager', 'systemAdmin')
    );
