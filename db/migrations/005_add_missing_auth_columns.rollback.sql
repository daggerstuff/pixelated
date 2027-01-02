-- Rollback for 005_add_missing_auth_columns.sql
ALTER TABLE users
    DROP COLUMN IF EXISTS email_verified,
    DROP COLUMN IF EXISTS image;
