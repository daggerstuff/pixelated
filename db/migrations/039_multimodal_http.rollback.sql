-- ============================================================================
-- Rollback for Migration 039: Multimodal HTTP flow
-- Description: Drops the multimodal HTTP columns and indexes added by
--              migration 039. Base tables from 006 remain intact.
-- ============================================================================

DROP INDEX IF EXISTS idx_fusion_recording_created;
DROP INDEX IF EXISTS idx_fusion_workspace_created;
DROP INDEX IF EXISTS idx_transcriptions_status;
DROP INDEX IF EXISTS idx_transcriptions_recording_created;
DROP INDEX IF EXISTS idx_audio_recordings_sha256;
DROP INDEX IF EXISTS idx_audio_recordings_workspace_session;
DROP INDEX IF EXISTS idx_audio_recordings_workspace_created;

ALTER TABLE multimodal_fusion_results
    DROP COLUMN IF EXISTS workspace_id;

ALTER TABLE transcriptions
    DROP COLUMN IF EXISTS request_id,
    DROP COLUMN IF EXISTS error_message,
    DROP COLUMN IF EXISTS error_code,
    DROP COLUMN IF EXISTS status;

ALTER TABLE audio_recordings
    DROP COLUMN IF EXISTS error_code,
    DROP COLUMN IF EXISTS sha256,
    DROP COLUMN IF EXISTS status,
    DROP COLUMN IF EXISTS uploaded_by,
    DROP COLUMN IF EXISTS workspace_id;
