/**
 * Audit metadata redaction.
 *
 * Audit rows are append-only and workspace-readable, so free-form metadata is
 * filtered through a per-action allowlist plus a sensitive-text screen before
 * it reaches `audit_logs.changes`. Tokens, cookies, passwords, emails,
 * transcript text, and client profiles never enter the audit store.
 */

export const AUDIT_METADATA_MAX_DEPTH = 3
export const AUDIT_METADATA_MAX_STRING_LENGTH = 256
export const AUDIT_METADATA_MAX_JSON_BYTES = 4096

// `transcriptionId` is an opaque identifier, not transcript text, so the
// transcript screen skips it while still rejecting transcript/transcription keys.
const SENSITIVE_METADATA_PATTERN =
  /token|secret|password|passwd|authorization|cookie|api[-_]?key|credential|session[-_]?token|email|content|transcript(?!ion[-_]?id(?![a-z0-9]))|clientprofile/i

// The named pattern does not match a bare address like `alice@example.test`,
// so email-shaped values are screened separately as well.
const EMAIL_ADDRESS_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i

/**
 * Per-action allowlist of top-level metadata keys. Nested object keys are
 * screened for sensitive names but are not required to appear here, so
 * structured fields such as `filters` or `counts` keep their contents.
 */
const AUDIT_METADATA_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  AUTH_SUCCESS: ['method', 'provider', 'role', 'sessionId'],
  AUTH_FAILURE: ['method', 'provider', 'reason', 'errorCode', 'status'],
  AUTH_LOGOUT: ['provider', 'sessionId'],
  TRAINING_SESSION_READ: ['sessionId', 'scenarioId', 'attemptNumber'],
  TRAINING_MESSAGE_SENT: ['sessionId', 'messageId', 'turnIndex'],
  TRAINING_COACH_READ: ['sessionId', 'release'],
  TRAINING_COACH_GENERATED: ['sessionId', 'release'],
  FACULTY_REVIEW_READ: ['sessionId', 'count'],
  FACULTY_FEEDBACK_CREATED: [
    'sessionId',
    'feedbackId',
    'rubricVersion',
    'turnIds',
  ],
  EXPORT_REQUESTED: ['exportId', 'format', 'dataTypes', 'counts'],
  EXPORT_DOWNLOADED: ['exportId', 'format'],
  AUDIT_LOGS_READ: ['limit', 'offset', 'filters', 'count'],
  AUDIT_METRICS_READ: ['interval', 'startTime', 'endTime', 'count'],
  TRAINING_SESSION_CREATED: [
    'sessionId',
    'scenarioId',
    'scenarioVersion',
    'attemptNumber',
  ],
  TRAINING_FEEDBACK_GENERATED: [
    'sessionId',
    'feedbackId',
    'scenarioId',
    'rubricVersion',
    'turnIds',
  ],
  TRAINING_RETRY_CREATED: [
    'sessionId',
    'parentSessionId',
    'attemptNumber',
    'scenarioId',
  ],
  TRAINING_COHORT_METRICS_READ: [
    'sessionCount',
    'messageCount',
    'feedbackCount',
    'retryCount',
  ],
  ANALYTICS_DASHBOARD_READ: [
    'timeRange',
    'userSegment',
    'skillCategory',
    'sessionCount',
    'biasAnalysisCount',
  ],
  ANALYTICS_COMPONENTS_CHARTS_READ: [
    'category',
    'chartType',
    'timeRangeDays',
    'totalDataPoints',
  ],
  AUTH0_ANALYTICS_CHARTS_READ: [
    'category',
    'chartType',
    'timeRangeDays',
    'totalDataPoints',
  ],
  AUTH0_ENGAGEMENT_ANALYTICS_READ: [
    'timeRangeDays',
    'totalSessions',
    'activeUsers',
  ],
  CLINICAL_VALIDITY_RUN_REQUESTED: ['runId', 'scope'],
  BACKUP_RUN_REQUESTED: ['runId', 'kind'],
  RECOVERY_TEST_REQUESTED: ['runId', 'kind'],
  MULTIMODAL_RECORDING_UPLOADED: ['recordingId', 'sessionId', 'sizeBytes'],
  MULTIMODAL_TRANSCRIPTION_COMPLETED: [
    'recordingId',
    'transcriptionId',
    'language',
    'confidence',
  ],
  MULTIMODAL_FUSION_COMPLETED: ['recordingId', 'fusionId', 'sessionId'],
}

const DEFAULT_ALLOWED_KEYS: readonly string[] = [
  'reason',
  'method',
  'provider',
  'role',
  'status',
  'errorCode',
  'resourceType',
  'resourceId',
  'sessionId',
]

const allowlistCache = new Map<string, Set<string>>()

function getAllowedKeys(action: string): Set<string> {
  const normalized =
    typeof action === 'string' ? action.trim().toUpperCase() : ''
  const cached = allowlistCache.get(normalized)
  if (cached) return cached
  const keys = AUDIT_METADATA_ALLOWLIST[normalized] ?? DEFAULT_ALLOWED_KEYS
  const set = new Set(keys)
  allowlistCache.set(normalized, set)
  return set
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isSensitiveText(value: string): boolean {
  return (
    SENSITIVE_METADATA_PATTERN.test(value) || EMAIL_ADDRESS_PATTERN.test(value)
  )
}

function sanitizeString(value: string): string | undefined {
  if (isSensitiveText(value)) return undefined
  if (value.length > AUDIT_METADATA_MAX_STRING_LENGTH) {
    return value.slice(0, AUDIT_METADATA_MAX_STRING_LENGTH)
  }
  return value
}

function sanitizeValue(value: unknown, parentDepth: number): unknown {
  if (typeof value === 'string') return sanitizeString(value)
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined
  }
  if (typeof value === 'boolean' || value === null) return value
  if (value instanceof Date) return sanitizeString(value.toISOString())

  if (Array.isArray(value)) {
    const containerDepth = parentDepth + 1
    if (containerDepth > AUDIT_METADATA_MAX_DEPTH) return undefined
    const result: unknown[] = []
    for (const item of value) {
      const sanitized = sanitizeValue(item, containerDepth)
      if (sanitized !== undefined) result.push(sanitized)
    }
    return result
  }

  if (isPlainObject(value)) {
    const containerDepth = parentDepth + 1
    if (containerDepth > AUDIT_METADATA_MAX_DEPTH) return undefined
    const result: Record<string, unknown> = {}
    for (const [key, nested] of Object.entries(value)) {
      if (SENSITIVE_METADATA_PATTERN.test(key)) continue
      const sanitized = sanitizeValue(nested, containerDepth)
      if (sanitized !== undefined) result[key] = sanitized
    }
    return result
  }

  return undefined
}

const textEncoder = new TextEncoder()

function jsonByteLength(value: unknown): number {
  return textEncoder.encode(JSON.stringify(value)).length
}

/**
 * Shrink the deepest array or nested object entry so oversized nested values do
 * not consume the whole JSON budget before sibling keys get a chance to survive.
 */
function trimDeepestEntry(node: unknown, isRoot: boolean): boolean {
  if (Array.isArray(node)) {
    if (node.length === 0) return false
    node.length = node.length > 1 ? Math.floor(node.length / 2) : 0
    return true
  }
  if (!isPlainObject(node)) return false

  const keys = Object.keys(node)
  for (let index = keys.length - 1; index >= 0; index -= 1) {
    const key = keys[index]
    if (key === undefined) continue
    const child = node[key]
    if (isPlainObject(child) && Object.keys(child).length > 0) {
      if (trimDeepestEntry(child, false)) return true
    }
    if (Array.isArray(child) && child.length > 0) {
      if (trimDeepestEntry(child, false)) return true
    }
  }

  if (!isRoot) {
    const lastKey = keys[keys.length - 1]
    if (lastKey !== undefined) {
      delete node[lastKey]
      return true
    }
  }
  return false
}

function enforceJsonByteBudget(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  if (jsonByteLength(metadata) <= AUDIT_METADATA_MAX_JSON_BYTES) return metadata

  const candidate = metadata
  while (jsonByteLength(candidate) > AUDIT_METADATA_MAX_JSON_BYTES) {
    if (trimDeepestEntry(candidate, true)) continue
    const keys = Object.keys(candidate)
    const lastKey = keys[keys.length - 1]
    if (lastKey === undefined) break
    delete candidate[lastKey]
  }
  return candidate
}

/**
 * Return a redacted copy of `metadata` safe to persist in `audit_logs.changes`.
 *
 * - Only top-level keys in the action's allowlist survive.
 * - Any key or string value matching the sensitive pattern (or an email
 *   address) is dropped at every nesting level.
 * - Containers deeper than `AUDIT_METADATA_MAX_DEPTH` are dropped.
 * - Strings are truncated to `AUDIT_METADATA_MAX_STRING_LENGTH` characters.
 * - The serialized object is trimmed to `AUDIT_METADATA_MAX_JSON_BYTES` UTF-8
 *   bytes.
 */
export function redactAuditMetadata(
  action: string,
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!isPlainObject(metadata)) return {}

  const allowedKeys = getAllowedKeys(action)
  const redacted: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(metadata)) {
    if (SENSITIVE_METADATA_PATTERN.test(key)) continue
    if (!allowedKeys.has(key)) continue
    const sanitized = sanitizeValue(value, 1)
    if (sanitized !== undefined) redacted[key] = sanitized
  }

  return enforceJsonByteBudget(redacted)
}
