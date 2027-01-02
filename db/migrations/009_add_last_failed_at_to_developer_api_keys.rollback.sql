-- Rollback for 009_add_last_failed_at_to_developer_api_keys.sql
ALTER TABLE developer_api_keys DROP COLUMN IF EXISTS last_failed_at;
