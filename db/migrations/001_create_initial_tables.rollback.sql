-- Rollback for 001_create_initial_tables.sql
DROP TABLE IF EXISTS bias_analyses;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS user_profiles;
DROP TABLE IF EXISTS users;

-- CASCADE removes the updated_at triggers that later migrations attach to this
-- function; those triggers belong to tables whose own rollbacks may not exist
-- (the allowlisted unpaired migrations).
DROP FUNCTION IF EXISTS update_updated_at_column() CASCADE;
