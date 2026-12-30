-- ============================================================================
-- Rollback for Migration 029: audit_logs workspace scoping and severity
-- ============================================================================

-- Restore the UPDATE/DELETE privileges 021_ehr_app_role.sql granted the
-- application role, guarded for databases without the role.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        GRANT UPDATE, DELETE ON audit_logs TO pixelated_ehr_app;
    END IF;
END $$;

DROP INDEX IF EXISTS idx_audit_logs_resource;
DROP INDEX IF EXISTS idx_audit_logs_action;
DROP INDEX IF EXISTS idx_audit_logs_workspace_created_at;

ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_severity_check;
ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_workspace_id_fkey;
ALTER TABLE audit_logs DROP COLUMN IF EXISTS severity;
ALTER TABLE audit_logs DROP COLUMN IF EXISTS workspace_id;
