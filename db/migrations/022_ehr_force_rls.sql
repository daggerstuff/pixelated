-- ============================================================================
-- Migration 022: FORCE ROW LEVEL SECURITY on the EHR tables
-- Description: Makes the RLS policies from migration 015 apply to the table
--              owner as well, closing the gap where the application's owner
--              connection bypassed them entirely.
--
--              `ENABLE ROW LEVEL SECURITY` exempts the table owner. `FORCE ROW
--              LEVEL SECURITY` removes that exemption, so the policies execute
--              for every connection, including the owner and any future role
--              change. It pairs with migration 021, which creates the
--              non-owner application role; neither half is sufficient alone:
--
--                - FORCE alone leaves an owner connection subject to policies
--                  whose `app.tenant_id` it never set, so its reads return
--                  nothing and its writes fail.
--                - The role split alone leaves the owner path exempt, so a
--                  deployment still connecting as owner, or a later ownership
--                  change, silently reintroduces the bypass.
--
--              Policies are not modified here. They are proven; this migration
--              only makes them execute.
--
--              After this migration, every connection that touches these
--              tables must set `app.tenant_id` and `request.jwt.claims` for the
--              transaction. The application does this transaction-locally
--              (`set_config(name, value, true)` in BaseRepository.setRLSContext),
--              so a pooled connection cannot carry one request's tenant into the
--              next.
--
-- Ordering: apply after 021. Roll back this migration before 021.
-- Dependencies: 015_ehr_native_tables.sql, 021_ehr_app_role.sql
-- ============================================================================

ALTER TABLE ehr_practitioner       FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_patient            FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_consent            FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_encounter          FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_appointment        FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_document_reference FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_observation        FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_claim              FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_service_request    FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_audit_history      FORCE ROW LEVEL SECURITY;

-- Migration 016 carries the other two tables with policies. They are global
-- configuration rather than tenant-scoped PHI, but their policies are subject
-- to the same owner exemption, so FORCE belongs on them for the same reason.
ALTER TABLE ehr_state_consent_rules       FORCE ROW LEVEL SECURITY;
ALTER TABLE ehr_state_consent_rules_audit FORCE ROW LEVEL SECURITY;

-- ============================================================================
-- Rollback
-- ============================================================================
-- 022_ehr_force_rls.rollback.sql restores the owner exemption. Roll it back
-- only after the deployment stops connecting as the app role, because the
-- owner connection does not set the `app.tenant_id` / `request.jwt.claims`
-- session variables these policies read.
