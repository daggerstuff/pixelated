import type {
  AIResponse,
  ParticipantDemographics,
  TherapeuticSession,
} from '../../apps/web/src/lib/ai/bias-detection/types'
import { scrubPII } from '../../apps/web/src/lib/ai/security/pii-scrubber'

/**
 * Real-data loader for the monthly bias audit.
 *
 * Each `bias_analyses` row is one analyzed AI response: its `confidence`,
 * `demographics`, and timestamps are persisted, while the analyzed text itself
 * is only stored as a content hash. The redacted `sessions.summary` is used as
 * the response text when present; when absent the response carries no text
 * (never a synthetic placeholder). The schema has no per-response expected
 * outcomes, so none are fabricated.
 */

export interface BiasAuditRow {
  id: string
  session_id: string
  confidence: string | number | null
  demographics: unknown
  created_at: string | Date
  summary: string | null
  context: unknown
  session_type?: string | null
}

export interface LoadedBiasAuditSessions {
  sessions: TherapeuticSession[]
  totalRows: number
  skippedNoDemographics: number
  skippedNoConfidence: number
}

export type BiasAuditQueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<BiasAuditRow[]>

export interface LoadBiasAuditSessionsOptions {
  month: string
  databaseUrl?: string | undefined
  queryFn?: BiasAuditQueryFn
}

const BIAS_AUDIT_QUERY = `
  SELECT
    ba.id,
    ba.session_id,
    ba.confidence,
    ba.demographics,
    ba.created_at,
    s.summary,
    s.context,
    s.session_type
  FROM bias_analyses ba
  JOIN sessions s ON s.id = ba.session_id
  WHERE ba.created_at >= $1::timestamptz
    AND ba.created_at < $2::timestamptz
  ORDER BY ba.created_at ASC, ba.id ASC
`

const PII_CATEGORIES = [
  'names',
  'emails',
  'phones',
  'addresses',
  'ssn',
  'dates',
  'financial',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const entries = value
      .map((entry) => asString(entry))
      .filter((entry): entry is string => entry !== undefined)
    return entries.length > 0 ? entries : undefined
  }
  const single = asString(value)
  return single ? [single] : undefined
}

export function normalizeDemographics(
  raw: unknown,
): ParticipantDemographics | undefined {
  if (!isRecord(raw)) return undefined

  const demographics: ParticipantDemographics = {}
  const age = asString(raw['age'] ?? raw['ageGroup'] ?? raw['age_group'])
  const gender = asString(raw['gender'] ?? raw['sex'])
  const ethnicity = asString(raw['ethnicity'] ?? raw['race'])
  const primaryLanguage = asString(
    raw['primaryLanguage'] ?? raw['primary_language'],
  )
  const socioeconomicStatus = asString(
    raw['socioeconomicStatus'] ?? raw['socioeconomic_status'],
  )
  const education = asString(raw['education'])
  const region = asString(raw['region'])
  const disabilityStatus = asString(
    raw['disabilityStatus'] ?? raw['disability_status'],
  )
  const culturalBackground = asStringArray(
    raw['culturalBackground'] ?? raw['cultural_background'],
  )

  if (age) demographics.age = age
  if (gender) demographics.gender = gender
  if (ethnicity) demographics.ethnicity = ethnicity
  if (primaryLanguage) demographics.primaryLanguage = primaryLanguage
  if (socioeconomicStatus) {
    demographics.socioeconomicStatus = socioeconomicStatus
  }
  if (education) demographics.education = education
  if (region) demographics.region = region
  if (disabilityStatus) demographics.disabilityStatus = disabilityStatus
  if (culturalBackground) {
    demographics.culturalBackground = culturalBackground
  }

  return Object.keys(demographics).length > 0 ? demographics : undefined
}

function parseConfidence(value: unknown): number | undefined {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : Number.NaN
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 1) {
    return undefined
  }
  return numeric
}

function redactSummary(summary: string | null): string {
  if (!summary) return ''
  return (
    scrubPII(summary, {
      maskType: 'placeholder',
      enabledCategories: [...PII_CATEGORIES],
    }) ?? ''
  )
}

function contextDemographics(context: unknown): unknown {
  if (!isRecord(context)) return undefined
  if (isRecord(context['clientProfile'])) return context['clientProfile']
  if (isRecord(context['participantDemographics'])) {
    return context['participantDemographics']
  }
  return undefined
}

function toIsoTimestamp(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid bias analysis timestamp: ${String(value)}`)
  }
  return date.toISOString()
}

export function parseAuditMonth(month: string): {
  start: Date
  end: Date
} {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month)
  if (!match) {
    throw new Error(
      `Invalid audit month '${month}'. Expected YYYY-MM (for example 2026-01).`,
    )
  }
  const year = Number(match[1])
  const monthIndex = Number(match[2]) - 1
  return {
    start: new Date(Date.UTC(year, monthIndex, 1)),
    end: new Date(Date.UTC(year, monthIndex + 1, 1)),
  }
}

export function mapBiasAuditRows(rows: BiasAuditRow[]): LoadedBiasAuditSessions {
  const sessions: TherapeuticSession[] = []
  let skippedNoDemographics = 0
  let skippedNoConfidence = 0

  for (const row of rows) {
    const demographics =
      normalizeDemographics(row.demographics) ??
      normalizeDemographics(contextDemographics(row.context))
    if (!demographics) {
      skippedNoDemographics += 1
      continue
    }

    const confidence = parseConfidence(row.confidence)
    if (confidence === undefined) {
      skippedNoConfidence += 1
      continue
    }

    const timestamp = toIsoTimestamp(row.created_at)
    const response: AIResponse = {
      responseId: `bias-analysis-${row.id}`,
      text: redactSummary(row.summary),
      timestamp: new Date(timestamp),
      confidence,
    }

    sessions.push({
      sessionId: row.session_id,
      sessionDate: timestamp,
      sessionType: row.session_type ?? undefined,
      participantDemographics: demographics,
      aiResponses: [response],
      timestamp: new Date(timestamp),
    })
  }

  return {
    sessions,
    totalRows: rows.length,
    skippedNoDemographics,
    skippedNoConfidence,
  }
}

export async function loadBiasAuditSessions(
  options: LoadBiasAuditSessionsOptions,
): Promise<LoadedBiasAuditSessions> {
  const { start, end } = parseAuditMonth(options.month)

  let queryFn = options.queryFn
  let closeDatabase: (() => Promise<void>) | undefined

  if (!queryFn) {
    if (!options.databaseUrl) {
      throw new Error(
        'DATABASE_URL is not set. Configure the DATABASE_URL secret for the Monthly Bias Audit workflow; refusing to run an audit without real database credentials.',
      )
    }
    const databaseUrl = options.databaseUrl
    const db = await import('../../apps/web/src/lib/db')
    const { parseDatabaseUrl } = await import(
      '../../apps/web/src/lib/db/parse-database-url'
    )
    db.initializeDatabase(parseDatabaseUrl(databaseUrl))
    queryFn = async (sql, params) => {
      const result = await db.query<BiasAuditRow>(sql, params)
      return result.rows
    }
    closeDatabase = db.closeDatabase
  }

  try {
    const rows = await queryFn(BIAS_AUDIT_QUERY, [
      start.toISOString(),
      end.toISOString(),
    ])
    if (rows.length === 0) {
      throw new Error(
        `No bias_analyses rows found for ${options.month}. Refusing to emit an empty audit report.`,
      )
    }

    const loaded = mapBiasAuditRows(rows)
    if (loaded.sessions.length === 0) {
      throw new Error(
        `Found ${rows.length} bias_analyses rows for ${options.month}, but none had usable demographics and confidence. Refusing to emit an empty audit report.`,
      )
    }

    return loaded
  } finally {
    if (closeDatabase) {
      await closeDatabase().catch(() => undefined)
    }
  }
}
