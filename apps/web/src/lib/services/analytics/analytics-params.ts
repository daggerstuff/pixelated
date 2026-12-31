/**
 * Query parameter parsing and small numeric helpers for analytics reads.
 */
import type {
  ChartCategory,
  ChartQueryParams,
  ChartType,
  DashboardFilters,
  DashboardSkillCategory,
  DashboardTimeRange,
  DashboardUserSegment,
  ParseResult,
} from './analytics-query-types'

export const TIME_RANGE_DAYS: Readonly<Record<DashboardTimeRange, number>> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
}

const USER_SEGMENTS: readonly DashboardUserSegment[] = [
  'all',
  'new',
  'returning',
]
const SKILL_CATEGORIES: readonly DashboardSkillCategory[] = [
  'all',
  'therapeutic',
  'technical',
  'interpersonal',
]
const CHART_TYPES: readonly ChartType[] = ['line', 'bar', 'pie', 'scatter']
const CHART_CATEGORIES: readonly ChartCategory[] = [
  'progress',
  'emotions',
  'sessions',
  'outcomes',
]
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const toNumber = (value: unknown): number => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

export const toBoolean = (value: unknown): boolean =>
  value === true || value === 't' || value === 'true'

export const roundTo = (value: number, digits: number): number => {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

const parseBoundedInteger = (
  raw: string,
  min: number,
  max: number,
): number | null => {
  if (!/^\d+$/.test(raw)) return null
  const value = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

export const computeAnalyticsDateRange = (
  days: number,
  now: Date,
): { startDate: string; endDate: string } => {
  const endUtc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  )
  const startUtc = endUtc - (Math.max(1, Math.trunc(days)) - 1) * 86_400_000
  return {
    startDate: new Date(startUtc).toISOString().slice(0, 10),
    endDate: new Date(endUtc).toISOString().slice(0, 10),
  }
}

export const parseDashboardFilters = (
  input: unknown,
): ParseResult<DashboardFilters> => {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: 'Invalid analytics filters: expected a JSON object',
    }
  }

  const { timeRange, userSegment, skillCategory } = input

  let resolvedTimeRange: DashboardTimeRange = '7d'
  if (timeRange !== undefined) {
    if (
      typeof timeRange !== 'string' ||
      !Object.prototype.hasOwnProperty.call(TIME_RANGE_DAYS, timeRange)
    ) {
      return {
        ok: false,
        error: 'Invalid timeRange. Must be one of: 7d, 30d, 90d, 1y',
      }
    }
    resolvedTimeRange = timeRange as DashboardTimeRange
  }

  let resolvedUserSegment: DashboardUserSegment = 'all'
  if (userSegment !== undefined) {
    if (
      typeof userSegment !== 'string' ||
      !USER_SEGMENTS.includes(userSegment as DashboardUserSegment)
    ) {
      return {
        ok: false,
        error: 'Invalid userSegment. Must be one of: all, new, returning',
      }
    }
    resolvedUserSegment = userSegment as DashboardUserSegment
  }

  let resolvedSkillCategory: DashboardSkillCategory = 'all'
  if (skillCategory !== undefined) {
    if (
      typeof skillCategory !== 'string' ||
      !SKILL_CATEGORIES.includes(skillCategory as DashboardSkillCategory)
    ) {
      return {
        ok: false,
        error:
          'Invalid skillCategory. Must be one of: all, therapeutic, technical, interpersonal',
      }
    }
    resolvedSkillCategory = skillCategory as DashboardSkillCategory
  }

  return {
    ok: true,
    value: {
      timeRange: resolvedTimeRange,
      userSegment: resolvedUserSegment,
      skillCategory: resolvedSkillCategory,
    },
  }
}

export const parseDashboardQuery = (
  url: URL,
): ParseResult<DashboardFilters> => {
  const input: Record<string, string> = {}
  for (const key of ['timeRange', 'userSegment', 'skillCategory'] as const) {
    if (url.searchParams.has(key)) {
      input[key] = url.searchParams.get(key) ?? ''
    }
  }
  return parseDashboardFilters(input)
}

export const parseChartParams = (url: URL): ParseResult<ChartQueryParams> => {
  const typeRaw = url.searchParams.has('type')
    ? (url.searchParams.get('type') ?? '')
    : 'line'
  if (!CHART_TYPES.includes(typeRaw as ChartType)) {
    return {
      ok: false,
      error: 'Invalid type. Must be one of: line, bar, pie, scatter',
    }
  }

  const categoryRaw = url.searchParams.has('category')
    ? (url.searchParams.get('category') ?? '')
    : 'progress'
  if (!CHART_CATEGORIES.includes(categoryRaw as ChartCategory)) {
    return {
      ok: false,
      error:
        'Invalid category. Must be one of: progress, emotions, sessions, outcomes',
    }
  }

  const timeRangeRaw = url.searchParams.has('timeRange')
    ? (url.searchParams.get('timeRange') ?? '')
    : '30'
  const timeRangeDays = parseBoundedInteger(timeRangeRaw, 1, 365)
  if (timeRangeDays === null) {
    return {
      ok: false,
      error: 'Invalid timeRange. Must be an integer between 1 and 365 days',
    }
  }

  const dataPointsRaw = url.searchParams.has('dataPoints')
    ? (url.searchParams.get('dataPoints') ?? '')
    : '50'
  const dataPoints = parseBoundedInteger(dataPointsRaw, 1, 500)
  if (dataPoints === null) {
    return {
      ok: false,
      error: 'Invalid dataPoints. Must be an integer between 1 and 500',
    }
  }

  const clientIdRaw = (url.searchParams.get('clientId') ?? '').trim()
  const clientId = clientIdRaw.length > 0 ? clientIdRaw : undefined
  if (clientId && !UUID_PATTERN.test(clientId)) {
    return { ok: false, error: 'Invalid clientId. Must be a UUID' }
  }

  const sessionIdRaw = (url.searchParams.get('sessionId') ?? '').trim()
  const sessionId = sessionIdRaw.length > 0 ? sessionIdRaw : undefined
  if (sessionId && !UUID_PATTERN.test(sessionId)) {
    return { ok: false, error: 'Invalid sessionId. Must be a UUID' }
  }

  return {
    ok: true,
    value: {
      type: typeRaw as ChartType,
      category: categoryRaw as ChartCategory,
      timeRangeDays,
      dataPoints,
      ...(clientId ? { clientId } : {}),
      ...(sessionId ? { sessionId } : {}),
    },
  }
}

export const parseEngagementParams = (
  url: URL,
): ParseResult<{ timeRangeDays: number }> => {
  const timeRangeRaw = url.searchParams.has('timeRange')
    ? (url.searchParams.get('timeRange') ?? '')
    : '30'
  const timeRangeDays = parseBoundedInteger(timeRangeRaw, 1, 365)
  if (timeRangeDays === null) {
    return {
      ok: false,
      error: 'Invalid timeRange. Must be an integer between 1 and 365 days',
    }
  }
  return { ok: true, value: { timeRangeDays } }
}
