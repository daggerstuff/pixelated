-- Rollback for 007_add_detected_biases_to_analysis.sql
ALTER TABLE bias_analyses DROP COLUMN IF EXISTS detected_biases;
