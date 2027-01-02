-- Rollback for 008_add_developer_api_keys.sql
DROP TABLE IF EXISTS api_key_rate_limits;
DROP TABLE IF EXISTS developer_api_keys;
