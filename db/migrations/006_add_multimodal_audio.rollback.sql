-- Rollback for 006_add_multimodal_audio.sql
DROP TABLE IF EXISTS multimodal_fusion_results;
DROP TABLE IF EXISTS audio_emotions;
DROP TABLE IF EXISTS transcriptions;
DROP TABLE IF EXISTS audio_recordings;
