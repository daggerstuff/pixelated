-- Rollback for 004_add_email_verified_column.sql
ALTER TABLE users DROP COLUMN IF EXISTS email_verified;
