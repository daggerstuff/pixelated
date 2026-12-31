import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import type { Session } from '@/lib/auth/session'
import { query } from '@/lib/db'

const AUDIO_RECORDING_COLUMNS = `id, workspace_id, uploaded_by, session_id,
  user_id, duration_seconds, sample_rate, channel_count, codec, mime_type,
  size_bytes, storage_path, status, sha256, error_code, created_at`

const TRANSCRIPTION_COLUMNS = `id, audio_recording_id, full_text, language,
  overall_confidence, processing_time_ms, provider, model_name, status,
  request_id, error_code, error_message, created_at`

const FUSION_COLUMNS = `id, workspace_id, session_id, audio_recording_id,
  text_emotion, audio_emotion, fused_emotion, conflict_score,
  text_contribution, audio_contribution, created_at`

const LIST_RECORDINGS_SQL = `SELECT ${AUDIO_RECORDING_COLUMNS}
  FROM audio_recordings
 WHERE workspace_id = $1
   AND ($2::uuid IS NULL OR session_id = $2::uuid)
 ORDER BY created_at DESC, id DESC
 LIMIT 200`

const FIND_RECORDING_SQL = `SELECT ${AUDIO_RECORDING_COLUMNS}
  FROM audio_recordings
 WHERE id = $1 AND workspace_id = $2`

const FIND_SESSION_SQL = `SELECT id FROM sessions
 WHERE id = $1 AND workspace_id = $2`

const INSERT_RECORDING_SQL = `INSERT INTO audio_recordings
  (id, workspace_id, uploaded_by, user_id, session_id, status, sha256,
   mime_type, size_bytes, storage_path, codec)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
 RETURNING ${AUDIO_RECORDING_COLUMNS}`

const UPDATE_RECORDING_STATUS_SQL = `UPDATE audio_recordings
   SET status = $3, error_code = $4
 WHERE id = $1 AND workspace_id = $2`

const INSERT_TRANSCRIPTION_SQL = `INSERT INTO transcriptions
  (audio_recording_id, full_text, language, overall_confidence,
   processing_time_ms, provider, model_name, status, request_id,
   error_code, error_message)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
 RETURNING ${TRANSCRIPTION_COLUMNS}`

const FIND_COMPLETED_TRANSCRIPTION_SQL = `SELECT ${TRANSCRIPTION_COLUMNS}
  FROM transcriptions
 WHERE audio_recording_id = $1
   AND status = 'completed'
   AND full_text IS NOT NULL
 ORDER BY created_at DESC, id DESC
 LIMIT 1`

const FIND_LATEST_AUDIO_EMOTION_SQL = `SELECT id, valence, arousal, dominance,
  primary_emotion, confidence, speech_rate_wpm, intensity_score, model_name,
  created_at
  FROM audio_emotions
 WHERE audio_recording_id = $1
 ORDER BY created_at DESC, id DESC
 LIMIT 1`

const INSERT_FUSION_SQL = `INSERT INTO multimodal_fusion_results
  (workspace_id, session_id, audio_recording_id, text_emotion, audio_emotion,
   fused_emotion, conflict_score, text_contribution, audio_contribution)
 VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9)
 RETURNING ${FUSION_COLUMNS}`

export type AudioRecordingStatus =
  | 'uploaded'
  | 'processing'
  | 'completed'
  | 'failed'
export type TranscriptionStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'failed'

interface AudioRecordingRow {
  id: string
  workspace_id: string | null
  uploaded_by: string | null
  session_id: string | null
  user_id: string | null
  duration_seconds: number | string | null
  sample_rate: number | string | null
  channel_count: number | string | null
  codec: string | null
  mime_type: string | null
  size_bytes: number | string | null
  storage_path: string | null
  status: string
  sha256: string | null
  error_code: string | null
  created_at: Date | string | null
}

interface TranscriptionRow {
  id: string
  audio_recording_id: string | null
  full_text: string | null
  language: string | null
  overall_confidence: number | string | null
  processing_time_ms: number | string | null
  provider: string | null
  model_name: string | null
  status: string
  request_id: string | null
  error_code: string | null
  error_message: string | null
  created_at: Date | string | null
}

interface FusionRow {
  id: string
  workspace_id: string | null
  session_id: string | null
  audio_recording_id: string | null
  text_emotion: unknown
  audio_emotion: unknown
  fused_emotion: unknown
  conflict_score: number | string | null
  text_contribution: number | string | null
  audio_contribution: number | string | null
  created_at: Date | string | null
}

interface AudioEmotionRow {
  id: string
  valence: number | string | null
  arousal: number | string | null
  dominance: number | string | null
  primary_emotion: string | null
  confidence: number | string | null
  speech_rate_wpm: number | string | null
  intensity_score: number | string | null
  model_name: string | null
  created_at: Date | string | null
}

export interface MultimodalActor {
  userId: string | null
  workspaceId: string | null
}

export interface AudioRecordingPayload {
  id: string
  workspaceId: string | null
  uploadedBy: string | null
  sessionId: string | null
  userId: string | null
  status: string
  sha256: string | null
  mimeType: string | null
  sizeBytes: number | null
  storagePath: string | null
  durationSeconds: number | null
  sampleRate: number | null
  channelCount: number | null
  codec: string | null
  errorCode: string | null
  createdAt: string | null
}

export interface TranscriptionPayload {
  id: string
  recordingId: string | null
  fullText: string | null
  language: string | null
  overallConfidence: number | null
  processingTimeMs: number | null
  provider: string | null
  modelName: string | null
  status: string
  requestId: string | null
  errorCode: string | null
  errorMessage: string | null
  createdAt: string | null
}

export interface FusionResultPayload {
  id: string
  workspaceId: string | null
  sessionId: string | null
  recordingId: string | null
  textEmotion: Record<string, unknown> | null
  audioEmotion: Record<string, unknown> | null
  fusedEmotion: Record<string, unknown> | null
  conflictScore: number | null
  textContribution: number | null
  audioContribution: number | null
  createdAt: string | null
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function toIntegerOrNull(value: unknown): number | null {
  const parsed = toNumberOrNull(value)
  return parsed === null ? null : Math.trunc(parsed)
}

function toIsoOrNull(value: Date | string | null): string | null {
  if (value === null) return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeJsonObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return isRecord(value) ? value : null
}

function mapAudioRecordingRow(row: AudioRecordingRow): AudioRecordingPayload {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    uploadedBy: row.uploaded_by,
    sessionId: row.session_id,
    userId: row.user_id,
    status: row.status,
    sha256: row.sha256,
    mimeType: row.mime_type,
    sizeBytes: toNumberOrNull(row.size_bytes),
    storagePath: row.storage_path,
    durationSeconds: toNumberOrNull(row.duration_seconds),
    sampleRate: toIntegerOrNull(row.sample_rate),
    channelCount: toIntegerOrNull(row.channel_count),
    codec: row.codec,
    errorCode: row.error_code,
    createdAt: toIsoOrNull(row.created_at),
  }
}

function mapTranscriptionRow(row: TranscriptionRow): TranscriptionPayload {
  return {
    id: row.id,
    recordingId: row.audio_recording_id,
    fullText: row.full_text,
    language: row.language,
    overallConfidence: toNumberOrNull(row.overall_confidence),
    processingTimeMs: toNumberOrNull(row.processing_time_ms),
    provider: row.provider,
    modelName: row.model_name,
    status: row.status,
    requestId: row.request_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: toIsoOrNull(row.created_at),
  }
}

function mapFusionRow(row: FusionRow): FusionResultPayload {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    recordingId: row.audio_recording_id,
    textEmotion: normalizeJsonObject(row.text_emotion),
    audioEmotion: normalizeJsonObject(row.audio_emotion),
    fusedEmotion: normalizeJsonObject(row.fused_emotion),
    conflictScore: toNumberOrNull(row.conflict_score),
    textContribution: toNumberOrNull(row.text_contribution),
    audioContribution: toNumberOrNull(row.audio_contribution),
    createdAt: toIsoOrNull(row.created_at),
  }
}

export async function resolveMultimodalActor(
  session: Session | null | undefined,
): Promise<MultimodalActor> {
  if (!session?.user) return { userId: null, workspaceId: null }
  const userId = await resolveInternalUserId(session.user, {
    propagateDatabaseErrors: true,
  })
  if (!userId) return { userId: null, workspaceId: null }
  const result = await query<{ workspace_id: string | null }>(
    'SELECT workspace_id FROM users WHERE id = $1',
    [userId],
  )
  return {
    userId,
    workspaceId: result.rows[0]?.workspace_id ?? null,
  }
}

export async function sessionBelongsToWorkspace(
  sessionId: string,
  workspaceId: string,
): Promise<boolean> {
  const result = await query<{ id: string }>(FIND_SESSION_SQL, [
    sessionId,
    workspaceId,
  ])
  return result.rows.length > 0
}

export async function insertAudioRecording(input: {
  id: string
  workspaceId: string
  uploadedBy: string
  userId: string
  sessionId: string | null
  status: AudioRecordingStatus
  sha256: string
  mimeType: string
  sizeBytes: number
  storagePath: string
  codec: string | null
}): Promise<AudioRecordingPayload> {
  const result = await query<AudioRecordingRow>(INSERT_RECORDING_SQL, [
    input.id,
    input.workspaceId,
    input.uploadedBy,
    input.userId,
    input.sessionId,
    input.status,
    input.sha256,
    input.mimeType,
    input.sizeBytes,
    input.storagePath,
    input.codec,
  ])
  const row = result.rows[0]
  if (!row) throw new Error('Audio recording insert returned no row')
  return mapAudioRecordingRow(row)
}

export async function updateAudioRecordingStatus(
  recordingId: string,
  workspaceId: string,
  status: AudioRecordingStatus,
  errorCode: string | null,
): Promise<void> {
  await query(UPDATE_RECORDING_STATUS_SQL, [
    recordingId,
    workspaceId,
    status,
    errorCode,
  ])
}

export async function listAudioRecordings(
  workspaceId: string,
  sessionId: string | null,
): Promise<AudioRecordingPayload[]> {
  const result = await query<AudioRecordingRow>(LIST_RECORDINGS_SQL, [
    workspaceId,
    sessionId,
  ])
  return result.rows.map(mapAudioRecordingRow)
}

export async function findAudioRecordingForWorkspace(
  recordingId: string,
  workspaceId: string,
): Promise<AudioRecordingPayload | null> {
  const result = await query<AudioRecordingRow>(FIND_RECORDING_SQL, [
    recordingId,
    workspaceId,
  ])
  const row = result.rows[0]
  return row ? mapAudioRecordingRow(row) : null
}

export async function insertTranscription(input: {
  recordingId: string
  fullText: string | null
  language: string | null
  overallConfidence: number | null
  processingTimeMs: number | null
  provider: string
  modelName: string
  status: TranscriptionStatus
  requestId: string | null
  errorCode: string | null
  errorMessage: string | null
}): Promise<TranscriptionPayload> {
  const result = await query<TranscriptionRow>(INSERT_TRANSCRIPTION_SQL, [
    input.recordingId,
    input.fullText,
    input.language,
    input.overallConfidence,
    input.processingTimeMs,
    input.provider,
    input.modelName,
    input.status,
    input.requestId,
    input.errorCode,
    input.errorMessage,
  ])
  const row = result.rows[0]
  if (!row) throw new Error('Transcription insert returned no row')
  return mapTranscriptionRow(row)
}

export async function findLatestCompletedTranscription(
  recordingId: string,
): Promise<TranscriptionPayload | null> {
  const result = await query<TranscriptionRow>(
    FIND_COMPLETED_TRANSCRIPTION_SQL,
    [recordingId],
  )
  const row = result.rows[0]
  return row ? mapTranscriptionRow(row) : null
}

export async function findLatestAudioEmotion(
  recordingId: string,
): Promise<Record<string, unknown> | null> {
  const result = await query<AudioEmotionRow>(FIND_LATEST_AUDIO_EMOTION_SQL, [
    recordingId,
  ])
  const row = result.rows[0]
  if (!row) return null
  return {
    id: row.id,
    valence: toNumberOrNull(row.valence),
    arousal: toNumberOrNull(row.arousal),
    dominance: toNumberOrNull(row.dominance),
    primaryEmotion: row.primary_emotion,
    confidence: toNumberOrNull(row.confidence),
    speechRateWpm: toNumberOrNull(row.speech_rate_wpm),
    intensityScore: toNumberOrNull(row.intensity_score),
    modelName: row.model_name,
    createdAt: toIsoOrNull(row.created_at),
  }
}

export async function insertFusionResult(input: {
  workspaceId: string
  sessionId: string | null
  recordingId: string
  textEmotion: Record<string, unknown>
  audioEmotion: Record<string, unknown> | null
  fusedEmotion: Record<string, unknown> | null
  conflictScore: number | null
  textContribution: number | null
  audioContribution: number | null
}): Promise<FusionResultPayload> {
  const result = await query<FusionRow>(INSERT_FUSION_SQL, [
    input.workspaceId,
    input.sessionId,
    input.recordingId,
    JSON.stringify(input.textEmotion),
    input.audioEmotion ? JSON.stringify(input.audioEmotion) : null,
    input.fusedEmotion ? JSON.stringify(input.fusedEmotion) : null,
    input.conflictScore,
    input.textContribution,
    input.audioContribution,
  ])
  const row = result.rows[0]
  if (!row) throw new Error('Fusion result insert returned no row')
  return mapFusionRow(row)
}
