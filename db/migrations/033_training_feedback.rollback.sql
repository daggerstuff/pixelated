-- Rollback for migration 033: Remove stored training feedback.

DROP TABLE IF EXISTS training_session_feedback;
