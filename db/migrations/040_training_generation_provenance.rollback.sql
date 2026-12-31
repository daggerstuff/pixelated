-- Rollback migration 040. Apply before rolling back the feedback, message,
-- or journey-session migrations it references.

DROP TABLE IF EXISTS training_generation_provenance;
