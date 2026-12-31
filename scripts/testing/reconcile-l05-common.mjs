/**
 * Shared constants, CLI parsing, and request helpers for the L05
 * reconciliation script.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..', '..')
const sweepScriptPath = path.join(
  repoRoot,
  'scripts/testing/sweep-mock-surfaces.mjs',
)
const inventoryRegistryPath = path.join(
  repoRoot,
  'apps/web/src/lib/audit/mock-surface-inventory.json',
)

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const CANONICAL_EVENT_TYPES = [
  'TRAINING_SESSION_CREATED',
  'TRAINEE_MESSAGE_SENT',
  'CLIENT_REPLY_SENT',
  'TRAINING_FEEDBACK_GENERATED',
  'TRAINING_RETRY_CREATED',
  'FACULTY_FEEDBACK_CREATED',
]

const EXPORT_COUNT_KEYS = [
  'sessions',
  'training_session_messages',
  'coachAssignments',
  'coachResults',
  'auditLogs',
  'consents',
]

const AUDIT_FORBIDDEN_LITERALS = ['user1', '192.168.1.1']
const EXPORT_FORBIDDEN_LITERALS = ['Jane Doe', 'mock-dummy-token']

const COHORT_EVENT_COUNTS_SQL = `SELECT
  UPPER(TRIM(e.event_type)) AS event_type,
  COUNT(*)::int AS event_count
FROM training_journey_events e
JOIN sessions s
  ON s.id = e.session_id
 AND s.workspace_id = e.workspace_id
WHERE e.workspace_id = $1
  AND s.session_type = 'training'
  AND (s.context->>'practice' = 'true' OR s.context->>'synthetic' = 'true')
GROUP BY 1
ORDER BY 1`

const COHORT_SOURCE_COUNTS_SQL = `WITH scoped_sessions AS (
  SELECT id
  FROM sessions
  WHERE workspace_id = $1
    AND session_type = 'training'
    AND (context->>'practice' = 'true' OR context->>'synthetic' = 'true')
)
SELECT
  (SELECT COUNT(*)::int FROM scoped_sessions) AS session_count,
  (SELECT COUNT(*)::int
     FROM sessions s
     JOIN scoped_sessions ss ON ss.id = s.id
    WHERE s.parent_session_id IS NOT NULL) AS retry_count,
  (SELECT COUNT(*)::int
     FROM training_session_messages m
     JOIN scoped_sessions ss ON ss.id = m.session_id) AS message_count,
  (SELECT COUNT(*)::int
     FROM training_session_messages m
     JOIN scoped_sessions ss ON ss.id = m.session_id
    WHERE m.author_role = 'trainee') AS trainee_message_count,
  (SELECT COUNT(*)::int
     FROM training_session_messages m
     JOIN scoped_sessions ss ON ss.id = m.session_id
    WHERE m.author_role = 'client') AS client_message_count,
  (SELECT COUNT(*)::int
     FROM training_session_feedback f
     JOIN scoped_sessions ss ON ss.id = f.session_id) AS feedback_count,
  (SELECT COUNT(*)::int
     FROM training_session_feedback f
     JOIN scoped_sessions ss ON ss.id = f.session_id
    WHERE f.author_role = 'system') AS system_feedback_count,
  (SELECT COUNT(*)::int
     FROM training_session_feedback f
     JOIN scoped_sessions ss ON ss.id = f.session_id
    WHERE f.author_role = 'faculty') AS faculty_feedback_count`

const COHORT_FACTS_SQL = `SELECT
  COUNT(*)::int AS session_count,
  COUNT(*) FILTER (WHERE is_retry)::int AS retry_count,
  COUNT(*) FILTER (WHERE is_completed)::int AS completed_session_count,
  COALESCE(SUM(message_count), 0)::bigint AS message_count,
  COALESCE(SUM(trainee_message_count), 0)::bigint AS trainee_message_count,
  COALESCE(SUM(client_message_count), 0)::bigint AS client_message_count,
  COALESCE(SUM(feedback_count), 0)::bigint AS feedback_count,
  COALESCE(SUM(system_feedback_count), 0)::bigint AS system_feedback_count,
  COALESCE(SUM(faculty_feedback_count), 0)::bigint AS faculty_feedback_count
FROM training_cohort_session_facts
WHERE workspace_id = $1`

const COHORT_DAILY_SQL = `SELECT
  cohort_day::text AS cohort_day,
  session_count::bigint AS session_count,
  retry_count::bigint AS retry_count,
  completed_session_count::bigint AS completed_session_count,
  message_count::bigint AS message_count,
  trainee_message_count::bigint AS trainee_message_count,
  client_message_count::bigint AS client_message_count,
  feedback_count::bigint AS feedback_count,
  system_feedback_count::bigint AS system_feedback_count,
  faculty_feedback_count::bigint AS faculty_feedback_count
FROM training_cohort_daily
WHERE workspace_id = $1
ORDER BY cohort_day ASC`

const AUDIT_BUCKET_SQL = `SELECT
  date_trunc($2, created_at, 'UTC') AS bucket,
  count(*)::int AS total,
  count(*) FILTER (WHERE severity = 'LOW')::int AS low,
  count(*) FILTER (WHERE severity = 'MEDIUM')::int AS medium,
  count(*) FILTER (WHERE severity = 'HIGH')::int AS high
FROM audit_logs
WHERE workspace_id = $1
  AND created_at >= $3
  AND created_at <= $4
GROUP BY 1
ORDER BY 1 ASC`

function printUsage() {
  console.log(
    [
      'Usage: node scripts/testing/reconcile-l05-truth.mjs [options]',
      '',
      'Options:',
      '  --base-url <url>             Astro server (default http://127.0.0.1:18735)',
      '  --fixture-tokens <file>      Fixture tokens JSON (default /tmp/pilot-truth-fixture/tokens)',
      '  --db-host <host>             Postgres host/socket (default /var/run/postgresql)',
      '  --db-port <port>             Postgres port (default 5432)',
      '  --db-name <name>             Disposable database name (or DB_NAME env)',
      '  --db-user <user>             Postgres user (default DB_USER env or current user)',
      '  --db-password <value>        Postgres password (default DB_PASSWORD env or empty)',
      '  --workspace-id <uuid>        Seeded audit/cohort workspace (default W2)',
      '  --admin-token-index <n>      Fixture token index for the W2 admin (default 5)',
      '  --trainee-token-index <n>    Fixture token index for the W2 trainee (default 7)',
      '  --subject-token-index <n>    Fixture token index for the W3 export subject (default 8)',
      '  --foreign-admin-token-index <n>  Fixture token index for the empty-workspace admin (default 17)',
      '  --subject-user-id <uuid>     Export subject user id (default W3 export subject)',
      '  --export-id <uuid>           Export to reconcile (default newest completed JSON export)',
      '  --client-id <uuid>           Client id for the inventory sweep (default ...a6)',
      '  --pinned-commit <sha>        Commit recorded in the output (default git HEAD)',
      '  --prepare                    Drive the W2 journey and request the W3 export, then exit',
      '  --skip-sweep                 Skip the inventory sweep',
      '  --help, -h                   Show this help',
    ].join('\n'),
  )
}

function parseArgs(argv) {
  const options = {
    baseUrl:
      process.env['RECONCILE_BASE_URL'] ??
      process.env['BASE_URL'] ??
      'http://127.0.0.1:18735',
    fixtureTokens:
      process.env['RECONCILE_FIXTURE_TOKENS'] ??
      path.join(
        process.env['PILOT_TRUTH_FIXTURE_DIR'] ?? '/tmp/pilot-truth-fixture',
        'tokens',
      ),
    dbHost: process.env['DB_HOST'] ?? '/var/run/postgresql',
    dbPort: Number(process.env['DB_PORT'] ?? '5432'),
    dbName: process.env['DB_NAME'] ?? '',
    dbUser: process.env['DB_USER'] ?? userInfo().username,
    dbPassword: process.env['DB_PASSWORD'] ?? '',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    adminTokenIndex: 5,
    traineeTokenIndex: 7,
    subjectTokenIndex: 8,
    foreignAdminTokenIndex: 17,
    foreignWorkspaceId: '00000000-0000-4000-8000-000000000004',
    subjectUserId: '00000000-0000-4000-8000-0000000000c1',
    exportId: '',
    clientId: '00000000-0000-4000-8000-0000000000a6',
    pinnedCommit: '',
    auditStart: '2026-12-26T00:00:00.000Z',
    auditEnd: '2026-12-28T23:59:59.000Z',
    prepare: false,
    skipSweep: false,
    help: false,
  }

  const valueFlags = {
    '--base-url': (value) => {
      options.baseUrl = value
    },
    '--fixture-tokens': (value) => {
      options.fixtureTokens = value
    },
    '--db-host': (value) => {
      options.dbHost = value
    },
    '--db-port': (value) => {
      options.dbPort = Number(value)
    },
    '--db-name': (value) => {
      options.dbName = value
    },
    '--db-user': (value) => {
      options.dbUser = value
    },
    '--db-password': (value) => {
      options.dbPassword = value
    },
    '--workspace-id': (value) => {
      options.workspaceId = value
    },
    '--admin-token-index': (value) => {
      options.adminTokenIndex = Number(value)
    },
    '--trainee-token-index': (value) => {
      options.traineeTokenIndex = Number(value)
    },
    '--subject-token-index': (value) => {
      options.subjectTokenIndex = Number(value)
    },
    '--foreign-admin-token-index': (value) => {
      options.foreignAdminTokenIndex = Number(value)
    },
    '--subject-user-id': (value) => {
      options.subjectUserId = value
    },
    '--export-id': (value) => {
      options.exportId = value
    },
    '--client-id': (value) => {
      options.clientId = value
    },
    '--pinned-commit': (value) => {
      options.pinnedCommit = value
    },
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--prepare') {
      options.prepare = true
    } else if (arg === '--skip-sweep') {
      options.skipSweep = true
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (valueFlags[arg]) {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`)
      }
      valueFlags[arg](next)
      i += 1
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  options.baseUrl = options.baseUrl.replace(/\/+$/, '')
  return options
}

function resolvePinnedCommit(explicit) {
  if (explicit) return explicit
  const result = spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  })
  return result.status === 0 ? result.stdout.trim() : 'unknown'
}

function loadTokens(filePath) {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`Fixture tokens file is not a non-empty JSON array: ${filePath}`)
  }
  return parsed
}

function requireToken(tokens, index, label) {
  const token = tokens[index]
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error(
      `Fixture token index ${index} (${label}) is missing in the tokens file`,
    )
  }
  return token
}

function toIsoString(value) {
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(String(value))
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString()
}

function toCount(value) {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
  return `{${entries.join(',')}}`
}

function createContext(options, tokens) {
  const results = []
  let probeSequence = 0

  const check = (pass, label, detail = '') => {
    const ok = Boolean(pass)
    results.push({ pass: ok, label })
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` (${detail})` : ''}`)
    return ok
  }

  const request = async (
    pathname,
    { token, method = 'GET', body, headers = {} } = {},
  ) => {
    probeSequence += 1
    const requestHeaders = {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': BROWSER_USER_AGENT,
      // The dev server rate-limits per client IP across /api/ paths; a
      // distinct synthetic IP per probe keeps the reconciliation from
      // tripping its own budget instead of testing the surface.
      'X-Forwarded-For': `198.18.${(process.pid % 180) + 20}.${(probeSequence % 250) + 1}`,
      ...headers,
    }
    if (token) requestHeaders['Cookie'] = `auth_token=${token}`
    if (method !== 'GET') requestHeaders['Origin'] = options.baseUrl
    const init = { method, headers: requestHeaders, redirect: 'manual' }
    if (body !== undefined) {
      requestHeaders['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const response = await fetch(`${options.baseUrl}${pathname}`, init)
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    return { status: response.status, headers: response.headers, text, json }
  }

  const ctx = {
    options,
    tokens,
    results,
    check,
    request,
    pool: null,
    async queryRows(sql, params = []) {
      const result = await ctx.pool.query(sql, params)
      return result.rows
    },
  }
  return ctx
}

export {
  AUDIT_BUCKET_SQL,
  AUDIT_FORBIDDEN_LITERALS,
  CANONICAL_EVENT_TYPES,
  COHORT_DAILY_SQL,
  COHORT_EVENT_COUNTS_SQL,
  COHORT_FACTS_SQL,
  COHORT_SOURCE_COUNTS_SQL,
  EXPORT_COUNT_KEYS,
  EXPORT_FORBIDDEN_LITERALS,
  createContext,
  inventoryRegistryPath,
  loadTokens,
  parseArgs,
  printUsage,
  repoRoot,
  requireToken,
  resolvePinnedCommit,
  stableStringify,
  sweepScriptPath,
  toCount,
  toIsoString,
}
