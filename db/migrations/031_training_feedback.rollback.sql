-- Rollback for migration 031: Remove stored training feedback.

DROP TABLE IF EXISTS training_session_feedback;
