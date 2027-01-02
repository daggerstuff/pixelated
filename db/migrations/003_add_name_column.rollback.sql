-- Rollback for 003_add_name_column.sql
ALTER TABLE users DROP COLUMN IF EXISTS name;
