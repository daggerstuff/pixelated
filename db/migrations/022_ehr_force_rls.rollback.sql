-- ============================================================================
-- Rollback for Migration 022: FORCE ROW LEVEL SECURITY on the EHR tables
-- ============================================================================
-- Restores the owner exemption. Only do this after the deployment stops
-- connecting as the non-owner application role, because the owner connection
-- does not set the `app.tenant_id` / `request.jwt.claims` session variables
-- these policies read.

ALTER TABLE ehr_practitioner       NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_patient            NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_consent            NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_encounter          NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_appointment        NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_document_reference NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_observation        NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_claim              NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_service_request    NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_audit_history      NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_state_consent_rules       NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_state_consent_rules_audit NO FORCE ROW LEVEL SECURITY;
