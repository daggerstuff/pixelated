#!/usr/bin/env node
/**
 * L05 truth reconciliation for the pilot-truth mission (VAL-CROSS-003).
 *
 * Runs against a seeded validation stack (disposable Postgres DB + identity
 * fixture + Astro dev) and compares live surfaces with their Postgres source
 * of truth:
 *
 *   1. GET /api/audit/metrics bucket counts vs audit_logs aggregates for the
 *      seeded workspace and fixed window (day and hour intervals).
 *   2. GET /api/training/cohort-metrics vs training_journey_events, source
 *      tables, and the 034 cohort views for the seeded workspace, plus the
 *      empty-workspace honest-zero response.
 *   3. Patient-rights export metadata counts vs stored data_exports content
 *      counts, payload section lengths, and source-table counts.
 *   4. The mock-surface inventory sweep
 *      (scripts/testing/sweep-mock-surfaces.mjs): every surface classified as
 *      real, removed, or honest-empty, with gated=0 (no 410) and no fabricated
 *      200; any 503 is limited to declared unconfigured external dependencies.
 *
 * Usage:
 *   node scripts/testing/reconcile-l05-truth.mjs \
 *     --base-url http://127.0.0.1:18735 \
 *     --fixture-tokens /tmp/pilot-truth-fixture/tokens \
 *     --db-name <disposable-db> \
 *     [--prepare] [--help]
 *
 * `--prepare` drives the seeded W2 journey through the real HTTP API (session
 * create, message with model-backed client reply, system feedback, retry,
 * message, faculty feedback) and requests a JSON export for the W3 subject,
 * then exits.
 * Without `--prepare` the script is read-only apart from the surfaces' own
 * audit rows and the sweep probes.
 *
 * Token values are read from the fixture tokens file and used only in request
 * headers; they are never printed. Defaults target the truth seed in
 * library/truth-infrastructure-seed.md (W2 admin token 5, W2 trainee token 7,
 * W3 subject token 8, W4 foreign admin token 17).
 */

import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import pg from 'pg'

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

async function prepareJourneyAndExport(ctx) {
  console.log('\n== Prepare: drive W2 journey + request W3 export ==')
  const { options, tokens, check, request } = ctx
  const traineeToken = requireToken(tokens, options.traineeTokenIndex, 'W2 trainee')
  const adminToken = requireToken(tokens, options.adminTokenIndex, 'W2 admin')
  const subjectToken = requireToken(tokens, options.subjectTokenIndex, 'W3 export subject')

  const created = await request('/api/training/sessions', {
    method: 'POST',
    token: traineeToken,
    body: { scenario: 'synthetic-meeting-discomfort' },
  })
  check(
    created.status === 201 || created.status === 200,
    'prepare.session.create',
    `HTTP ${created.status}`,
  )
  const sessionOne = created.json?.sessionId
  if (!sessionOne) return
  console.log(`  session_1=${sessionOne} attempt=${created.json?.attemptNumber}`)

  const messageOne = await request(
    `/api/training/sessions/${sessionOne}/messages`,
    {
      method: 'POST',
      token: traineeToken,
      headers: { 'X-Message-Submission-Id': randomUUID() },
      body: { content: 'I feel nervous about the meeting.' },
    },
  )
  check(
    messageOne.status === 201 && Boolean(messageOne.json?.clientReply),
    'prepare.session.message1',
    `HTTP ${messageOne.status} clientReply=${Boolean(messageOne.json?.clientReply)}`,
  )

  const systemFeedback = await request(
    `/api/training/sessions/${sessionOne}/feedback`,
    { method: 'POST', token: traineeToken },
  )
  check(
    systemFeedback.status === 201 || systemFeedback.status === 200,
    'prepare.session.system-feedback',
    `HTTP ${systemFeedback.status}`,
  )

  const retry = await request(
    `/api/training/sessions/${sessionOne}/retry`,
    { method: 'POST', token: traineeToken },
  )
  check(retry.status === 201, 'prepare.session.retry', `HTTP ${retry.status}`)
  const sessionTwo = retry.json?.sessionId
  if (!sessionTwo) return
  console.log(
    `  session_2=${sessionTwo} attempt=${retry.json?.attemptNumber} parent=${retry.json?.parentSessionId}`,
  )

  const messageTwo = await request(
    `/api/training/sessions/${sessionTwo}/messages`,
    {
      method: 'POST',
      token: traineeToken,
      headers: { 'X-Message-Submission-Id': randomUUID() },
      body: { content: 'I want to understand what happened.' },
    },
  )
  check(
    messageTwo.status === 201 && Boolean(messageTwo.json?.clientReply),
    'prepare.session.message2',
    `HTTP ${messageTwo.status} clientReply=${Boolean(messageTwo.json?.clientReply)}`,
  )
  const traineeTurnId = messageTwo.json?.id
  if (!traineeTurnId) return

  const facultyFeedback = await request(
    `/api/training/faculty/sessions/${sessionTwo}/feedback`,
    {
      method: 'POST',
      token: adminToken,
      body: {
        comments: 'Cohort reconciliation faculty note.',
        citedTurnIds: [traineeTurnId],
      },
    },
  )
  check(
    facultyFeedback.status === 201 || facultyFeedback.status === 200,
    'prepare.faculty.feedback',
    `HTTP ${facultyFeedback.status}`,
  )

  const exportRequest = await request('/api/patient-rights/request-export', {
    method: 'POST',
    token: subjectToken,
    body: { format: 'json' },
  })
  check(
    exportRequest.status === 201 || exportRequest.status === 200,
    'prepare.export.request',
    `HTTP ${exportRequest.status}`,
  )
  if (exportRequest.json?.exportId) {
    console.log(
      `  export_id=${exportRequest.json.exportId} counts=${stableStringify(exportRequest.json.counts)}`,
    )
  }
}

async function reconcileAudit(ctx) {
  console.log('\n== Audit metrics vs audit_logs source counts ==')
  const { options, tokens, check, request, queryRows } = ctx
  const { workspaceId, auditStart, auditEnd } = options
  const adminToken = requireToken(tokens, options.adminTokenIndex, 'W2 admin')

  const totalRows = await queryRows(
    `SELECT count(*)::int AS total
       FROM audit_logs
      WHERE workspace_id = $1
        AND created_at >= $2
        AND created_at <= $3`,
    [workspaceId, auditStart, auditEnd],
  )
  const psqlTotal = toCount(totalRows[0]?.total)
  console.log(
    `  workspace=${workspaceId} window=${auditStart}..${auditEnd} psql_total=${psqlTotal}`,
  )
  const nonVacuous = psqlTotal > 0
  check(
    nonVacuous,
    'audit.source.non-vacuous',
    `psql audit_logs count=${psqlTotal}${nonVacuous ? '' : '; seed the workspace with the truth seed SQL'}`,
  )
  if (!nonVacuous) return

  for (const interval of ['day', 'hour']) {
    const psqlRows = await queryRows(AUDIT_BUCKET_SQL, [
      workspaceId,
      interval,
      auditStart,
      auditEnd,
    ])
    const psqlBuckets = new Map(
      psqlRows.map((row) => [
        toIsoString(row.bucket),
        {
          count: toCount(row.total),
          LOW: toCount(row.low),
          MEDIUM: toCount(row.medium),
          HIGH: toCount(row.high),
        },
      ]),
    )

    const response = await request(
      `/api/audit/metrics?startTime=${encodeURIComponent(auditStart)}&endTime=${encodeURIComponent(auditEnd)}&interval=${interval}`,
      { token: adminToken },
    )
    check(
      response.status === 200,
      `audit.metrics.${interval}.status`,
      `HTTP ${response.status}`,
    )
    const cacheControl = response.headers.get('cache-control') ?? ''
    check(
      cacheControl.includes('no-store'),
      `audit.metrics.${interval}.no-store`,
      `cache-control=${cacheControl}`,
    )
    check(
      Array.isArray(response.json),
      `audit.metrics.${interval}.array`,
      `body_is_array=${Array.isArray(response.json)}`,
    )
    check(
      !AUDIT_FORBIDDEN_LITERALS.some((literal) =>
        response.text.includes(literal),
      ),
      `audit.metrics.${interval}.no-hardcoded-literals`,
      'no user1 or 192.168.1.1 in body',
    )
    if (!Array.isArray(response.json)) continue

    const apiBuckets = new Map(
      response.json.map((bucket) => [
        toIsoString(bucket.bucket),
        {
          count: toCount(bucket.count),
          LOW: toCount(bucket.severity?.LOW),
          MEDIUM: toCount(bucket.severity?.MEDIUM),
          HIGH: toCount(bucket.severity?.HIGH),
        },
      ]),
    )
    const psqlKeys = [...psqlBuckets.keys()].sort()
    const apiKeys = [...apiBuckets.keys()].sort()
    check(
      psqlKeys.join('|') === apiKeys.join('|'),
      `audit.metrics.${interval}.buckets`,
      `api=${apiKeys.join(',')} psql=${psqlKeys.join(',')}`,
    )

    let countsMatch = apiBuckets.size === psqlBuckets.size
    let severityMatch = true
    let apiTotal = 0
    let apiLow = 0
    let apiMedium = 0
    let apiHigh = 0
    for (const key of psqlKeys) {
      const psql = psqlBuckets.get(key)
      const api = apiBuckets.get(key)
      if (!api || api.count !== psql.count) countsMatch = false
      if (
        !api ||
        api.LOW !== psql.LOW ||
        api.MEDIUM !== psql.MEDIUM ||
        api.HIGH !== psql.HIGH
      ) {
        severityMatch = false
      }
      console.log(
        `  bucket ${key}: api count=${api?.count ?? 'missing'} LOW=${api?.LOW ?? '?'} MEDIUM=${api?.MEDIUM ?? '?'} HIGH=${api?.HIGH ?? '?'} | psql count=${psql.count} LOW=${psql.LOW} MEDIUM=${psql.MEDIUM} HIGH=${psql.HIGH}`,
      )
      apiTotal += api?.count ?? 0
      apiLow += api?.LOW ?? 0
      apiMedium += api?.MEDIUM ?? 0
      apiHigh += api?.HIGH ?? 0
    }
    const psqlLow = psqlRows.reduce((sum, row) => sum + toCount(row.low), 0)
    const psqlMedium = psqlRows.reduce((sum, row) => sum + toCount(row.medium), 0)
    const psqlHigh = psqlRows.reduce((sum, row) => sum + toCount(row.high), 0)

    check(
      countsMatch,
      `audit.metrics.${interval}.counts`,
      'per-bucket event counts equal psql',
    )
    check(
      severityMatch,
      `audit.metrics.${interval}.severity`,
      'per-bucket LOW/MEDIUM/HIGH equal psql',
    )
    check(
      apiTotal === psqlTotal,
      `audit.metrics.${interval}.total`,
      `api_total=${apiTotal} psql_total=${psqlTotal}`,
    )
    check(
      apiLow === psqlLow && apiMedium === psqlMedium && apiHigh === psqlHigh,
      `audit.metrics.${interval}.severity-total`,
      `api=${apiLow}/${apiMedium}/${apiHigh} psql=${psqlLow}/${psqlMedium}/${psqlHigh}`,
    )
  }
}

async function reconcileCohort(ctx) {
  console.log('\n== Cohort metrics vs training_journey_events/source counts ==')
  const { options, tokens, check, request, queryRows } = ctx
  const adminToken = requireToken(tokens, options.adminTokenIndex, 'W2 admin')

  const response = await request('/api/training/cohort-metrics', {
    token: adminToken,
  })
  check(
    response.status === 200,
    'cohort.metrics.status',
    `HTTP ${response.status}`,
  )
  const cacheControl = response.headers.get('cache-control') ?? ''
  check(
    cacheControl.includes('no-store'),
    'cohort.metrics.no-store',
    `cache-control=${cacheControl}`,
  )
  const metrics = response.json
  check(
    metrics?.workspaceId === options.workspaceId,
    'cohort.metrics.workspace',
    `workspaceId=${metrics?.workspaceId}`,
  )
  if (!metrics) return

  const eventRows = await queryRows(COHORT_EVENT_COUNTS_SQL, [
    options.workspaceId,
  ])
  const sourceRow =
    (await queryRows(COHORT_SOURCE_COUNTS_SQL, [options.workspaceId]))[0] ?? {}
  const factsRow =
    (await queryRows(COHORT_FACTS_SQL, [options.workspaceId]))[0] ?? {}
  const dailyRows = await queryRows(COHORT_DAILY_SQL, [options.workspaceId])

  const psqlByType = {}
  for (const type of CANONICAL_EVENT_TYPES) psqlByType[type] = 0
  let psqlEventTotal = 0
  for (const row of eventRows) {
    const type = String(row.event_type).toUpperCase().trim()
    const count = toCount(row.event_count)
    psqlByType[type] = (psqlByType[type] ?? 0) + count
    psqlEventTotal += count
  }
  const expectedEvents = {
    total: psqlEventTotal,
    sessions:
      (psqlByType['TRAINING_SESSION_CREATED'] ?? 0) +
      (psqlByType['TRAINING_RETRY_CREATED'] ?? 0),
    messages:
      (psqlByType['TRAINEE_MESSAGE_SENT'] ?? 0) +
      (psqlByType['CLIENT_REPLY_SENT'] ?? 0),
    feedback:
      (psqlByType['TRAINING_FEEDBACK_GENERATED'] ?? 0) +
      (psqlByType['FACULTY_FEEDBACK_CREATED'] ?? 0),
    retries: psqlByType['TRAINING_RETRY_CREATED'] ?? 0,
  }
  const expectedSource = {
    sessions: toCount(sourceRow.session_count),
    retries: toCount(sourceRow.retry_count),
    messages: toCount(sourceRow.message_count),
    traineeMessages: toCount(sourceRow.trainee_message_count),
    clientMessages: toCount(sourceRow.client_message_count),
    feedback: toCount(sourceRow.feedback_count),
    systemFeedback: toCount(sourceRow.system_feedback_count),
    facultyFeedback: toCount(sourceRow.faculty_feedback_count),
  }
  const expectedCohort = {
    sessionCount: toCount(factsRow.session_count),
    retryCount: toCount(factsRow.retry_count),
    completedSessionCount: toCount(factsRow.completed_session_count),
    messageCount: toCount(factsRow.message_count),
    traineeMessageCount: toCount(factsRow.trainee_message_count),
    clientMessageCount: toCount(factsRow.client_message_count),
    feedbackCount: toCount(factsRow.feedback_count),
    systemFeedbackCount: toCount(factsRow.system_feedback_count),
    facultyFeedbackCount: toCount(factsRow.faculty_feedback_count),
  }

  console.log(
    `  events (psql): total=${expectedEvents.total} sessions=${expectedEvents.sessions} messages=${expectedEvents.messages} feedback=${expectedEvents.feedback} retries=${expectedEvents.retries}`,
  )
  console.log(
    `  events (api): total=${metrics.events?.total} sessions=${metrics.events?.sessions} messages=${metrics.events?.messages} feedback=${metrics.events?.feedback} retries=${metrics.events?.retries}`,
  )
  console.log(`  source (psql): ${stableStringify(expectedSource)}`)
  console.log(`  source (api): ${stableStringify(metrics.source ?? {})}`)
  console.log(`  cohort (psql facts): ${stableStringify(expectedCohort)}`)
  const apiCohortForDisplay = { ...metrics.cohort }
  delete apiCohortForDisplay.daily
  console.log(`  cohort (api): ${stableStringify(apiCohortForDisplay)}`)
  console.log(
    `  daily rows: psql=${dailyRows.length} api=${Array.isArray(metrics.cohort?.daily) ? metrics.cohort.daily.length : 'missing'}`,
  )

  const nonVacuous =
    expectedSource.sessions >= 1 &&
    expectedSource.messages >= 1 &&
    expectedSource.feedback >= 1 &&
    expectedSource.retries >= 1
  check(
    nonVacuous,
    'cohort.source.non-vacuous',
    `source sessions=${expectedSource.sessions} messages=${expectedSource.messages} feedback=${expectedSource.feedback} retries=${expectedSource.retries}${nonVacuous ? '' : '; run --prepare to drive the journey'}`,
  )
  if (!nonVacuous) return

  for (const key of ['total', 'sessions', 'messages', 'feedback', 'retries']) {
    check(
      toCount(metrics.events?.[key]) === expectedEvents[key],
      `cohort.events.${key}`,
      `api=${metrics.events?.[key]} psql=${expectedEvents[key]}`,
    )
  }
  const byTypeKeys = [
    ...new Set([
      ...Object.keys(psqlByType),
      ...Object.keys(metrics.events?.byType ?? {}),
    ]),
  ].sort()
  let byTypeMatch = true
  for (const key of byTypeKeys) {
    if (
      toCount(metrics.events?.byType?.[key]) !== toCount(psqlByType[key])
    ) {
      byTypeMatch = false
    }
  }
  check(
    byTypeMatch,
    'cohort.events.byType',
    `api=${stableStringify(metrics.events?.byType ?? {})} psql=${stableStringify(psqlByType)}`,
  )

  for (const key of Object.keys(expectedSource)) {
    check(
      toCount(metrics.source?.[key]) === expectedSource[key],
      `cohort.source.${key}`,
      `api=${metrics.source?.[key]} psql=${expectedSource[key]}`,
    )
  }

  check(
    metrics.events?.sessions === metrics.source?.sessions &&
      metrics.events?.messages === metrics.source?.messages &&
      metrics.events?.feedback === metrics.source?.feedback &&
      metrics.events?.retries === metrics.source?.retries,
    'cohort.events-match-source',
    `events sessions/messages/feedback/retries=${metrics.events?.sessions}/${metrics.events?.messages}/${metrics.events?.feedback}/${metrics.events?.retries} source=${metrics.source?.sessions}/${metrics.source?.messages}/${metrics.source?.feedback}/${metrics.source?.retries}`,
  )

  for (const key of Object.keys(expectedCohort)) {
    check(
      toCount(metrics.cohort?.[key]) === expectedCohort[key],
      `cohort.aggregate.${key}`,
      `api=${metrics.cohort?.[key]} facts=${expectedCohort[key]}`,
    )
  }

  const apiDaily = Array.isArray(metrics.cohort?.daily)
    ? metrics.cohort.daily
    : []
  check(
    apiDaily.length === dailyRows.length,
    'cohort.daily.rows',
    `api=${apiDaily.length} psql=${dailyRows.length}`,
  )
  if (apiDaily.length === dailyRows.length) {
    for (let i = 0; i < dailyRows.length; i += 1) {
      const row = dailyRows[i]
      const apiRow = apiDaily[i]
      const expectedRow = {
        cohortDay: String(row.cohort_day),
        sessionCount: toCount(row.session_count),
        retryCount: toCount(row.retry_count),
        completedSessionCount: toCount(row.completed_session_count),
        messageCount: toCount(row.message_count),
        traineeMessageCount: toCount(row.trainee_message_count),
        clientMessageCount: toCount(row.client_message_count),
        feedbackCount: toCount(row.feedback_count),
        systemFeedbackCount: toCount(row.system_feedback_count),
        facultyFeedbackCount: toCount(row.faculty_feedback_count),
      }
      const matches = Object.keys(expectedRow).every(
        (key) => apiRow?.[key] === expectedRow[key],
      )
      check(
        matches,
        `cohort.daily.row.${expectedRow.cohortDay}`,
        `api=${stableStringify(apiRow)} psql=${stableStringify(expectedRow)}`,
      )
    }
  }

  const reconciliation = metrics.reconciliation ?? {}
  check(
    reconciliation.sessionsMatch === true &&
      reconciliation.messagesMatch === true &&
      reconciliation.feedbackMatch === true &&
      reconciliation.retriesMatch === true &&
      reconciliation.balanced === true,
    'cohort.reconciliation.balanced',
    stableStringify(reconciliation),
  )

  const foreignToken = tokens[options.foreignAdminTokenIndex]
  if (typeof foreignToken === 'string' && foreignToken.length > 0) {
    const emptyResponse = await request('/api/training/cohort-metrics', {
      token: foreignToken,
    })
    check(
      emptyResponse.status === 200,
      'cohort.empty-workspace.status',
      `HTTP ${emptyResponse.status}`,
    )
    const empty = emptyResponse.json
    const eventKeys = ['total', 'sessions', 'messages', 'feedback', 'retries']
    const eventsZero =
      Boolean(empty) &&
      eventKeys.every((key) => toCount(empty.events?.[key]) === 0)
    const sourceZero =
      Boolean(empty) &&
      Object.keys(expectedSource).every(
        (key) => toCount(empty.source?.[key]) === 0,
      )
    const cohortZero =
      Boolean(empty) &&
      Object.keys(expectedCohort).every(
        (key) => toCount(empty.cohort?.[key]) === 0,
      )
    check(
      empty?.workspaceId === options.foreignWorkspaceId &&
        eventsZero &&
        sourceZero &&
        cohortZero &&
        Array.isArray(empty?.cohort?.daily) &&
        empty.cohort.daily.length === 0 &&
        empty?.reconciliation?.balanced === true,
      'cohort.empty-workspace.honest-zeros',
      `workspaceId=${empty?.workspaceId} events=${stableStringify(empty?.events ?? {})} balanced=${empty?.reconciliation?.balanced}`,
    )
    const emptyPsql = await queryRows(
      `SELECT
         (SELECT count(*)::int FROM sessions
           WHERE workspace_id = $1
             AND session_type = 'training'
             AND (context->>'practice' = 'true' OR context->>'synthetic' = 'true')) AS session_count,
         (SELECT count(*)::int FROM training_journey_events
           WHERE workspace_id = $1) AS event_count`,
      [options.foreignWorkspaceId],
    )
    const emptyRow = emptyPsql[0] ?? {}
    check(
      toCount(emptyRow.session_count) === 0 &&
        toCount(emptyRow.event_count) === 0,
      'cohort.empty-workspace.psql-empty',
      `sessions=${emptyRow.session_count} events=${emptyRow.event_count}`,
    )
  }
}

async function reconcileExport(ctx) {
  console.log('\n== Export metadata counts vs data_exports content counts ==')
  const { options, tokens, check, request, queryRows } = ctx
  const subjectToken = requireToken(
    tokens,
    options.subjectTokenIndex,
    'W3 export subject',
  )
  let exportId = options.exportId

  if (!exportId) {
    const listResponse = await request('/api/patient-rights/list-exports?limit=50', {
      token: subjectToken,
    })
    check(
      listResponse.status === 200,
      'export.list.status',
      `HTTP ${listResponse.status}`,
    )
    const exports = Array.isArray(listResponse.json?.exports)
      ? listResponse.json.exports
      : []
    const candidate = exports.find(
      (item) => item.format === 'json' && item.status === 'completed',
    )
    if (candidate) exportId = candidate.exportId
  }

  if (!exportId) {
    check(
      false,
      'export.present',
      `no completed JSON export for subject ${options.subjectUserId}; run --prepare to create one`,
    )
    return
  }
  console.log(`  export_id=${exportId} subject=${options.subjectUserId}`)

  const row = (
    await queryRows(
      `SELECT id, requested_by, subject_user_id, workspace_id, status, format,
              content, content_type, file_name, file_sha256, file_size_bytes,
              completed_at
         FROM data_exports
        WHERE id = $1`,
      [exportId],
    )
  )[0]
  check(Boolean(row), 'export.row.exists', `row=${Boolean(row)}`)
  if (!row) return
  check(
    row.status === 'completed' && row.format === 'json',
    'export.row.completed-json',
    `status=${row.status} format=${row.format}`,
  )
  check(
    row.subject_user_id === options.subjectUserId,
    'export.row.subject',
    `subject_user_id=${row.subject_user_id}`,
  )
  check(
    typeof row.content === 'string' && row.content.length > 0,
    'export.row.content-present',
    `bytes=${row.content?.length ?? 0}`,
  )
  if (typeof row.content !== 'string' || row.content.length === 0) return

  const contentHash = createHash('sha256').update(row.content, 'utf8').digest('hex')
  check(
    row.file_sha256 === contentHash,
    'export.content.sha256',
    `stored=${row.file_sha256} computed=${contentHash}`,
  )
  check(
    toCount(row.file_size_bytes) === Buffer.byteLength(row.content, 'utf8'),
    'export.content.size',
    `stored=${row.file_size_bytes} computed=${Buffer.byteLength(row.content, 'utf8')}`,
  )

  let storedPayload
  try {
    storedPayload = JSON.parse(row.content)
  } catch {
    check(false, 'export.content.json', 'stored content is not valid JSON')
    return
  }
  const storedCounts = storedPayload?.metadata?.counts ?? {}
  check(
    Boolean(storedPayload?.metadata?.counts),
    'export.content.metadata-counts',
    `stored=${stableStringify(storedCounts)}`,
  )

  const download = await request(
    `/api/patient-rights/download-export?exportId=${exportId}`,
    { token: subjectToken },
  )
  check(
    download.status === 200,
    'export.download.status',
    `HTTP ${download.status}`,
  )
  const cacheControl = download.headers.get('cache-control') ?? ''
  check(
    cacheControl.includes('private') && cacheControl.includes('no-store'),
    'export.download.cache-control',
    `cache-control=${cacheControl}`,
  )
  check(
    !EXPORT_FORBIDDEN_LITERALS.some((literal) =>
      download.text.includes(literal),
    ),
    'export.download.no-fabricated',
    'no Jane Doe or mock-dummy-token in download',
  )
  const downloadPayload = download.json
  check(
    Boolean(downloadPayload?.metadata?.counts),
    'export.download.json',
    `json=${Boolean(downloadPayload)}`,
  )
  if (!downloadPayload?.metadata?.counts) return
  const downloadCounts = downloadPayload.metadata.counts

  for (const key of EXPORT_COUNT_KEYS) {
    const storedVal = toCount(storedCounts[key])
    const downloadVal = toCount(downloadCounts[key])
    check(
      storedVal === downloadVal && storedCounts[key] !== undefined,
      `export.metadata.counts.${key}`,
      `download=${downloadVal} stored_content=${storedVal}`,
    )
    const section = downloadPayload[key]
    check(
      Array.isArray(section) && section.length === downloadVal,
      `export.payload.length.${key}`,
      `array=${Array.isArray(section) ? section.length : 'missing'} metadata=${downloadVal}`,
    )
  }

  const subjectId = options.subjectUserId
  const sourceQueries = {
    sessions: [
      `SELECT count(*)::int AS cnt FROM sessions
        WHERE therapist_id = $1 OR client_id = $1`,
      [subjectId],
    ],
    training_session_messages: [
      `SELECT count(*)::int AS cnt FROM training_session_messages
        WHERE therapist_id = $1
           OR session_id IN (
             SELECT id FROM sessions
              WHERE therapist_id = $1 OR client_id = $1
           )`,
      [subjectId],
    ],
    coachAssignments: [
      `SELECT count(*)::int AS cnt FROM coach_assignment
        WHERE trainee = $1 OR faculty = $1`,
      [subjectId],
    ],
    coachResults: [
      `SELECT count(*)::int AS cnt FROM coach_result r
        WHERE r.session_id IN (
          SELECT session_id FROM coach_assignment
           WHERE trainee = $1 OR faculty = $1
        )`,
      [subjectId],
    ],
    auditLogs: [
      `SELECT count(*)::int AS cnt FROM audit_logs
        WHERE (user_id = $1 OR resource_id = $1)
          AND created_at <= $2
          AND NOT (
            resource_id = $3
            AND action IN ('EXPORT_REQUESTED', 'EXPORT_DOWNLOADED')
          )`,
      [subjectId, row.completed_at, exportId],
    ],
    consents: [
      `SELECT count(*)::int AS cnt FROM consent_records WHERE client_id = $1`,
      [subjectId],
    ],
  }

  for (const key of EXPORT_COUNT_KEYS) {
    const [sql, params] = sourceQueries[key]
    const sourceRows = await queryRows(sql, params)
    const sourceCount = toCount(sourceRows[0]?.cnt)
    check(
      toCount(downloadCounts[key]) === sourceCount,
      `export.source.${key}`,
      `metadata=${downloadCounts[key]} psql=${sourceCount}`,
    )
  }
}

function runInventorySweep(ctx) {
  const expectedSurfaceCount = JSON.parse(
    readFileSync(inventoryRegistryPath, 'utf8'),
  ).surfaces.length
  console.log(`\n== Inventory sweep (${expectedSurfaceCount} surfaces) ==`)
  const { options, check } = ctx
  if (options.skipSweep) {
    check(false, 'sweep.skipped', '--skip-sweep was passed')
    return
  }

  const result = spawnSync(
    process.execPath,
    [
      sweepScriptPath,
      '--base-url',
      options.baseUrl,
      '--fixture-tokens',
      options.fixtureTokens,
      '--client-id',
      options.clientId,
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        SWEEP_ADMIN_TOKEN: '',
        SWEEP_TRAINEE_TOKEN: '',
      },
    },
  )
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  process.stdout.write(output.endsWith('\n') || output.length === 0 ? output : `${output}\n`)

  check(
    result.status === 0,
    'sweep.exit-code',
    `exit=${result.status}`,
  )
  const lines = output
    .split('\n')
    .filter((line) => /^\[\d+\] (PASS|FAIL) /.test(line))
  check(
    lines.length === expectedSurfaceCount,
    'sweep.surface-count',
    `${lines.length} classified lines`,
  )
  const failLines = lines.filter((line) => /^\[\d+\] FAIL /.test(line))
  const passLines = lines.filter((line) => /^\[\d+\] PASS /.test(line))
  check(
    failLines.length === 0 && passLines.length === expectedSurfaceCount,
    'sweep.all-pass',
    `PASS=${passLines.length} FAIL=${failLines.length}`,
  )

  const observed = passLines
    .map((line) => line.match(/^\[\d+\] PASS (\S+)/)?.[1])
    .filter(Boolean)
  const allowed = new Set(['real', 'removed', 'honest-empty'])
  const counts = {}
  for (const disposition of observed) {
    counts[disposition] = (counts[disposition] ?? 0) + 1
  }
  check(
    observed.every((disposition) => allowed.has(disposition)) &&
      (counts.gated ?? 0) === 0,
    'sweep.dispositions',
    `real=${counts.real ?? 0} gated=${counts.gated ?? 0} removed=${counts.removed ?? 0} honest-empty=${counts['honest-empty'] ?? 0}`,
  )
  const summaryLine = output
    .split('\n')
    .find((line) => line.startsWith('Summary:'))
  const failedMatch = summaryLine?.match(/failed=(\d+)/)
  check(
    failedMatch?.[1] === '0',
    'sweep.summary',
    summaryLine ?? 'missing summary line',
  )
  const gatedMatch = summaryLine?.match(/gated=(\d+)/)
  check(
    gatedMatch?.[1] === '0',
    'sweep.gated-zero',
    summaryLine ?? 'missing summary line',
  )
  check(
    !/\b410\b/.test(lines.join('\n')),
    'sweep.no-410',
    'no surface observed HTTP 410',
  )
  check(
    !/fabricated/i.test(lines.join('\n')),
    'sweep.no-fabricated',
    'no surface classified as fabricated',
  )
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    printUsage()
    return 2
  }
  if (options.help) {
    printUsage()
    return 0
  }
  if (!options.prepare && !options.dbName) {
    console.error('Missing --db-name (or DB_NAME env) for reconciliation queries')
    printUsage()
    return 2
  }

  const pinnedCommit = resolvePinnedCommit(options.pinnedCommit)
  console.log('L05 truth reconciliation (VAL-CROSS-003)')
  console.log(`pinned_commit=${pinnedCommit}`)
  console.log(`base_url=${options.baseUrl}`)
  console.log(`workspace_id=${options.workspaceId}`)
  if (!options.prepare) {
    console.log(
      `database=${options.dbName} host=${options.dbHost} port=${options.dbPort}`,
    )
  }
  console.log(`generated_at=${new Date().toISOString()}`)
  if (options.prepare) console.log('mode=prepare')

  let tokens
  try {
    tokens = loadTokens(options.fixtureTokens)
  } catch (error) {
    console.error(
      `Unable to load fixture tokens: ${error instanceof Error ? error.message : String(error)}`,
    )
    return 1
  }

  const ctx = createContext(options, tokens)
  try {
    if (options.prepare) {
      await prepareJourneyAndExport(ctx)
    } else {
      ctx.pool = new pg.Pool({
        host: options.dbHost,
        port: options.dbPort,
        database: options.dbName,
        user: options.dbUser,
        password: options.dbPassword,
        max: 2,
        ssl: false,
        allowExitOnIdle: true,
      })
      await ctx.pool.query('SELECT 1')
      await reconcileAudit(ctx)
      await reconcileCohort(ctx)
      await reconcileExport(ctx)
      runInventorySweep(ctx)
    }
  } catch (error) {
    console.error(
      `Reconciliation aborted: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
    )
    ctx.check(false, 'reconciliation.runtime', error instanceof Error ? error.message : String(error))
  } finally {
    if (ctx.pool) {
      await ctx.pool.end().catch(() => {})
    }
  }

  const passed = ctx.results.filter((result) => result.pass).length
  const failed = ctx.results.filter((result) => !result.pass).length
  console.log(
    `\nResult: ${failed === 0 ? 'PASS' : 'FAIL'} (passed=${passed} failed=${failed})`,
  )
  return failed === 0 ? 0 : 1
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  })
