-- Rollback for 002_add_auth_tables.sql
DROP TABLE IF EXISTS auth_accounts;
DROP TABLE IF EXISTS auth_sessions;

DROP INDEX IF EXISTS idx_users_last_login;
DROP INDEX IF EXISTS idx_users_auth_status;

ALTER TABLE users
    DROP COLUMN IF EXISTS authentication_status,
    DROP COLUMN IF EXISTS account_locked_until,
    DROP COLUMN IF EXISTS login_attempts,
    DROP COLUMN IF EXISTS last_login_at;
