-- ============================================================================
-- Rollback for Migration 021: Non-owner application role for the EHR tables
-- ============================================================================
-- Order: roll back 022 (FORCE) first. Dropping the app role while FORCE is
-- still set would leave the owner connection subject to the policies with no
-- role split, which is the safe direction; dropping it is otherwise inert.

-- Reassign and drop any objects the role happens to own (it owns none by
-- design, but a manual grant could have changed that).
DO $$
DECLARE
    obj RECORD;
BEGIN
    FOR obj IN
        SELECT n.nspname, c.relname, c.relkind
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_roles r ON r.oid = c.relowner
        WHERE r.rolname = 'pixelated_ehr_app'
          AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    LOOP
        IF obj.relkind = 'S' THEN
            EXECUTE format('ALTER SEQUENCE %I.%I OWNER TO CURRENT_USER', obj.nspname, obj.relname);
        ELSE
            EXECUTE format('ALTER %s %I.%I OWNER TO CURRENT_USER',
                CASE obj.relkind
                    WHEN 'r' THEN 'TABLE'
                    WHEN 'p' THEN 'TABLE'
                    WHEN 'v' THEN 'VIEW'
                    WHEN 'm' THEN 'MATERIALIZED VIEW'
                    WHEN 'f' THEN 'FOREIGN TABLE'
                END,
                obj.nspname, obj.relname);
        END IF;
    END LOOP;
END $$;

-- Revoke the grants before dropping, so a role recreated later starts clean.
REVOKE ALL ON SCHEMA public FROM pixelated_ehr_app;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM pixelated_ehr_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM pixelated_ehr_app;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM pixelated_ehr_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
    REVOKE USAGE, SELECT ON SEQUENCES FROM pixelated_ehr_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
    REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM pixelated_ehr_app;

DROP ROLE IF EXISTS pixelated_ehr_app;
