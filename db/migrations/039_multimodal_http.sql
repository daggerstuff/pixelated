-- ============================================================================
-- Migration 039: Multimodal HTTP flow
-- Description: Extends the multimodal tables created by
--              006_add_multimodal_audio.sql with workspace scoping, processing
--              status, content hashes, and error tracking for the HTTP
--              upload -> transcribe -> fuse flow.
--
-- Dependencies: 006_add_multimodal_audio.sql, 010_workspaces.sql
-- ============================================================================

ALTER TABLE audio_recordings
    ADD COLUMN IF NOT EXISTS workspace_id UUID
        REFERENCES workspaces(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS uploaded_by UUID
        REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'uploaded'
        CHECK (status IN ('uploaded', 'processing', 'completed', 'failed')),
    ADD COLUMN IF NOT EXISTS sha256 CHAR(64)
        CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
    ADD COLUMN IF NOT EXISTS error_code TEXT;

ALTER TABLE transcriptions
    ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'completed'
        CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
    ADD COLUMN IF NOT EXISTS error_code TEXT,
    ADD COLUMN IF NOT EXISTS error_message TEXT,
    ADD COLUMN IF NOT EXISTS request_id TEXT;

ALTER TABLE multimodal_fusion_results
    ADD COLUMN IF NOT EXISTS workspace_id UUID
        REFERENCES workspaces(id) ON DELETE CASCADE;

-- Backfill workspace ownership for legacy rows where it can be derived.
UPDATE audio_recordings ar
SET workspace_id = s.workspace_id
FROM sessions s
WHERE ar.workspace_id IS NULL
  AND ar.session_id = s.id
  AND s.workspace_id IS NOT NULL;

UPDATE audio_recordings ar
SET workspace_id = u.workspace_id
FROM users u
WHERE ar.workspace_id IS NULL
  AND ar.user_id = u.id
  AND u.workspace_id IS NOT NULL;

UPDATE multimodal_fusion_results mfr
SET workspace_id = ar.workspace_id
FROM audio_recordings ar
WHERE mfr.workspace_id IS NULL
  AND mfr.audio_recording_id = ar.id
  AND ar.workspace_id IS NOT NULL;

UPDATE multimodal_fusion_results mfr
SET workspace_id = s.workspace_id
FROM sessions s
WHERE mfr.workspace_id IS NULL
  AND mfr.session_id = s.id
  AND s.workspace_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audio_recordings_workspace_created
    ON audio_recordings (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audio_recordings_workspace_session
    ON audio_recordings (workspace_id, session_id);

CREATE INDEX IF NOT EXISTS idx_audio_recordings_sha256
    ON audio_recordings (sha256);

CREATE INDEX IF NOT EXISTS idx_transcriptions_recording_created
    ON transcriptions (audio_recording_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_transcriptions_status
    ON transcriptions (status, created_at);

CREATE INDEX IF NOT EXISTS idx_fusion_workspace_created
    ON multimodal_fusion_results (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_fusion_recording_created
    ON multimodal_fusion_results (audio_recording_id, created_at DESC);

COMMENT ON COLUMN audio_recordings.workspace_id IS
    'Workspace that owns the recording; every API read filters on this column';
COMMENT ON COLUMN audio_recordings.status IS
    'Upload/processing state: uploaded, processing, completed, failed';
COMMENT ON COLUMN audio_recordings.sha256 IS
    'SHA-256 of the uploaded audio bytes used to verify the stored object';
COMMENT ON COLUMN transcriptions.status IS
    'Transcription state: pending, processing, completed, failed';
COMMENT ON COLUMN multimodal_fusion_results.workspace_id IS
    'Workspace that owns the fusion result; mirrors audio_recordings.workspace_id';

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE
            ON audio_recordings, transcriptions, multimodal_fusion_results
            TO pixelated_ehr_app;
    END IF;
END $$;
