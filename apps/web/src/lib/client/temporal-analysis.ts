import { query } from '@/lib/db'

export interface ClientTemporalProfile {
  id: string
  name: string
  email: string
  avatar: string | null
}

export interface ClientTemporalSession {
  id: string
  clientId: string
  therapistId: string
  startTime: string
  status: string
  title: string
}

export interface ClientEmotionObservation {
  id: string
  primaryEmotion: string | null
  valence: number | null
  arousal: number | null
  dominance: number | null
  confidence: number | null
  createdAt: string | null
}

export interface ClientTemporalAnalysisData {
  client: ClientTemporalProfile
  sessions: ClientTemporalSession[]
  emotions: ClientEmotionObservation[]
}

interface ClientRow {
  id: string
  email?: string | null
  name?: string | null
  first_name?: string | null
  last_name?: string | null
}

interface SessionRow {
  id: string
  therapist_id: string
  client_id: string
  session_type?: string | null
  state?: string | null
  started_at?: Date | string | null
  created_at?: Date | string | null
  summary?: string | null
}

interface EmotionRow {
  id: string
  valence?: number | string | null
  arousal?: number | string | null
  dominance?: number | string | null
  primary_emotion?: string | null
  confidence?: number | string | null
  created_at?: Date | string | null
}

const UUID_PATTERN =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i

export function isClientId(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function toIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
  }
  return null
}

function resolveClientName(row: ClientRow): string {
  const explicit = typeof row.name === 'string' ? row.name.trim() : ''
  if (explicit.length > 0) return explicit
  const combined = [row.first_name, row.last_name]
    .filter(
      (part): part is string =>
        typeof part === 'string' && part.trim().length > 0,
    )
    .map((part) => part.trim())
    .join(' ')
  return combined.length > 0 ? combined : 'Unnamed client'
}

function formatSessionTitle(row: SessionRow): string {
  const summary = typeof row.summary === 'string' ? row.summary.trim() : ''
  if (summary.length > 0) return summary
  const type =
    typeof row.session_type === 'string' ? row.session_type.trim() : ''
  if (type.length === 0) return 'Session'
  return `${type.charAt(0).toUpperCase()}${type.slice(1)} session`
}

/**
 * Read a client's real profile, sessions, and audio emotion observations.
 *
 * Both the client and its sessions are scoped to the caller's workspace; a
 * missing or foreign-workspace client resolves to `null` so the page can
 * return a 404 without leaking another workspace's records.
 */
export async function readClientTemporalAnalysis(
  clientId: string,
  workspaceId: string | null,
): Promise<ClientTemporalAnalysisData | null> {
  if (!isClientId(clientId) || !workspaceId) return null

  const clientResult = await query<ClientRow>(
    `SELECT id, email, name, first_name, last_name
     FROM users
     WHERE id = $1 AND workspace_id = $2
     LIMIT 1`,
    [clientId, workspaceId],
  )
  const clientRow = clientResult.rows[0]
  if (!clientRow) return null

  const sessionsResult = await query<SessionRow>(
    `SELECT
       s.id,
       s.therapist_id,
       s.client_id,
       s.session_type,
       s.state,
       s.started_at,
       s.created_at,
       s.summary
     FROM sessions s
     JOIN users u ON u.id = s.therapist_id
     WHERE s.client_id = $1
       AND u.workspace_id = $2
     ORDER BY COALESCE(s.started_at, s.created_at) DESC, s.id DESC
     LIMIT 5`,
    [clientId, workspaceId],
  )

  const emotionsResult = await query<EmotionRow>(
    `SELECT
       ae.id,
       ae.valence,
       ae.arousal,
       ae.dominance,
       ae.primary_emotion,
       ae.confidence,
       ae.created_at
     FROM audio_emotions ae
     JOIN audio_recordings ar ON ar.id = ae.audio_recording_id
     WHERE ar.user_id = $1
        OR ar.session_id IN (
          SELECT s.id
          FROM sessions s
          JOIN users u ON u.id = s.therapist_id
          WHERE s.client_id = $1
            AND u.workspace_id = $2
        )
     ORDER BY ae.created_at ASC
     LIMIT 500`,
    [clientId, workspaceId],
  )

  return {
    client: {
      id: clientRow.id,
      name: resolveClientName(clientRow),
      email: clientRow.email ?? '',
      avatar: null,
    },
    sessions: sessionsResult.rows.map((row) => ({
      id: row.id,
      clientId: row.client_id,
      therapistId: row.therapist_id,
      startTime: toIsoTimestamp(row.started_at ?? row.created_at) ?? '',
      status: row.state ?? 'unknown',
      title: formatSessionTitle(row),
    })),
    emotions: emotionsResult.rows.map((row) => ({
      id: row.id,
      primaryEmotion: row.primary_emotion ?? null,
      valence: toNumberOrNull(row.valence),
      arousal: toNumberOrNull(row.arousal),
      dominance: toNumberOrNull(row.dominance),
      confidence: toNumberOrNull(row.confidence),
      createdAt: toIsoTimestamp(row.created_at),
    })),
  }
}
