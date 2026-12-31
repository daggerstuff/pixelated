/// <reference types="node" />
/**
 * Pilot-truth browser journey.
 *
 * Runs against an already-running server (`DISABLE_PLAYWRIGHT_WEBSERVER=1`,
 * `BASE_URL`) with headless Chromium. Identity tokens come from
 * `PILOT_TRUTH_TRAINEE_TOKEN` / `PILOT_TRUTH_FACULTY_TOKEN` or the fixture
 * token array at `PILOT_TRUTH_FIXTURE_DIR/tokens`. When
 * `PILOT_TRUTH_TRAINEE_EMAIL` and `PILOT_TRUTH_TRAINEE_PASSWORD` are set, the
 * spec signs in through the real `/login` form; otherwise it installs the
 * fixture session cookie directly.
 *
 * Set `DB_NAME` to the disposable database name to enable direct psql
 * readback assertions. Local socket defaults are `/var/run/postgresql`,
 * port `5432`, user `vivi`; override with `PILOT_TRUTH_PGHOST`,
 * `PILOT_TRUTH_PGPORT`, and `PILOT_TRUTH_PGUSER`.
 *
 * The model-failure and new-surface smoke tests stop and restart the local
 * validation doubles through their pid files under `PILOT_TRUTH_FIXTURE_DIR`
 * (default `/tmp/pilot-truth-fixture`). The doubles must be started from this
 * repository (`scripts/testing/*-double.mjs`) on their mission ports:
 * model 18736, STT 18737, text-emotion 18738.
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { expect, test } from '@playwright/test'
import type { BrowserContext, Locator, Page } from '@playwright/test'

const BASE_URL = process.env['BASE_URL'] ?? 'http://127.0.0.1:18735'
const SCENARIO_ID = 'synthetic-meeting-discomfort'
const SESSION_PATH_PATTERN = /^\/training\/session\/[0-9a-f-]{36}$/i
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const MODEL_DOUBLE_CLIENT_REPLY =
  'I could use a moment to think about what feels hardest.'
const W1_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const W2_WORKSPACE_ID = '00000000-0000-4000-8000-000000000002'
const W2_SEEDED_AUDIT_ID = '00000000-0000-4000-8000-0000000b0203'
const W1_SEEDED_AUDIT_ID = '00000000-0000-4000-8000-0000000a0102'
const FOREIGN_W3_SESSION_ID = '00000000-0000-4000-8000-0000000c0101'
const FIXTURE_DIR =
  process.env['PILOT_TRUTH_FIXTURE_DIR'] ?? '/tmp/pilot-truth-fixture'

const loadFixtureTokens = (): readonly string[] => {
  const configuredDir = process.env['PILOT_TRUTH_FIXTURE_DIR']
  const fallbackDir = '/tmp/pilot-truth-fixture'
  const fixtureDir =
    configuredDir ?? (existsSync(fallbackDir) ? fallbackDir : '')
  if (!fixtureDir) return []
  const tokensPath = join(fixtureDir, 'tokens')
  if (!existsSync(tokensPath)) return []
  const parsed: unknown = JSON.parse(readFileSync(tokensPath, 'utf8'))
  if (!Array.isArray(parsed)) return []
  return parsed.filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  )
}

const fixtureTokens = loadFixtureTokens()
const TRAINEE_TOKEN =
  process.env['PILOT_TRUTH_TRAINEE_TOKEN'] ?? fixtureTokens[0] ?? ''
const FACULTY_TOKEN =
  process.env['PILOT_TRUTH_FACULTY_TOKEN'] ?? fixtureTokens[1] ?? ''
const TRAINEE_LOGIN_EMAIL = process.env['PILOT_TRUTH_TRAINEE_EMAIL'] ?? ''
const TRAINEE_LOGIN_PASSWORD = process.env['PILOT_TRUTH_TRAINEE_PASSWORD'] ?? ''
const ADMIN_TOKEN =
  process.env['PILOT_TRUTH_ADMIN_TOKEN'] ?? fixtureTokens[2] ?? ''
const SECOND_WORKSPACE_ADMIN_TOKEN =
  process.env['PILOT_TRUTH_SECOND_ADMIN_TOKEN'] ?? fixtureTokens[5] ?? ''
const DB_NAME =
  process.env['DB_NAME'] ?? process.env['PILOT_TRUTH_DB_NAME'] ?? ''

const sqlLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`

const sqlUuid = (value: string): string => {
  if (!UUID_PATTERN.test(value)) {
    throw new Error(`Expected a UUID value, received: ${value}`)
  }
  return `${sqlLiteral(value)}::uuid`
}

const dbQuery = (sql: string): string => {
  if (!DB_NAME) {
    throw new Error('DB_NAME is required for database readback')
  }
  const output = execFileSync(
    'psql',
    ['-X', '-q', '-A', '-t', '-w', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PGCONNECT_TIMEOUT: '5',
        PGHOST: process.env['PILOT_TRUTH_PGHOST'] ?? '/var/run/postgresql',
        PGPORT: process.env['PILOT_TRUTH_PGPORT'] ?? '5432',
        PGUSER: process.env['PILOT_TRUTH_PGUSER'] ?? 'vivi',
        PGDATABASE: DB_NAME,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  return output.trim()
}

interface ApiSessionMessage {
  readonly id: string
  readonly content: string
  readonly authorRole: string
  readonly scenarioTurnIndex: number | null
}

interface ApiSessionDetail {
  readonly sessionId: string
  readonly scenarioId: string | null
  readonly scenarioVersion: string | null
  readonly attemptNumber: number
  readonly parentSessionId: string | null
  readonly rootSessionId: string
  readonly messages: readonly ApiSessionMessage[]
  readonly attemptChain: readonly {
    readonly sessionId: string
    readonly attemptNumber: number
    readonly isCurrent: boolean
  }[]
}

interface ApiFeedbackRow {
  readonly id: string
  readonly authorRole: string
  readonly comments: string
  readonly citedTurnIds: readonly string[]
}

interface ApiFeedbackEnvelope {
  readonly sessionId: string
  readonly count: number
  readonly feedback: readonly ApiFeedbackRow[]
}

interface ApiFacultySessionList {
  readonly sessions: readonly {
    readonly sessionId: string
    readonly attemptNumber: number
  }[]
}

interface ApiFacultyTranscript {
  readonly sessionId: string
  readonly messages: readonly ApiSessionMessage[]
  readonly feedback: readonly ApiFeedbackRow[]
}

interface ApiMessageReply {
  readonly id: string
  readonly content: string
  readonly idempotentReplay: boolean
  readonly clientReply: {
    readonly id: string
    readonly content: string
  } | null
}

interface CreatedSession {
  readonly sessionId: string
  readonly openingText: string
}

interface SentMessage {
  readonly messageId: string
  readonly clientReplyId: string
  readonly clientReplyText: string
}

interface ApiErrorBody {
  readonly error?: string
  readonly code?: string
}

interface AnalyticsDashboardBody {
  readonly workspaceId: string
  readonly cohort: {
    readonly sessionCount: number
    readonly messageCount: number
  }
  readonly bias: { readonly totalAnalyses: number }
}

interface SecurityEventsBody {
  readonly events: readonly {
    readonly id: string
    readonly action: string
    readonly severity: string
  }[]
  readonly stats: {
    readonly total: number
    readonly bySeverity: Readonly<Record<string, number>>
  }
}

interface BiasMetricsBody {
  readonly aggregates: {
    readonly totalAnalyses: number
    readonly alertsTriggered: number
    readonly alertLevels: Readonly<Record<string, number>>
  }
  readonly latency: { readonly scope: string }
  readonly meta: {
    readonly workspaceScoped: boolean
    readonly latencyScope: string
  }
}

interface ExportCounts {
  readonly messages: number
  readonly traineeMessages: number
  readonly clientMessages: number
}

interface ExportCreateBody {
  readonly exportId: string
  readonly downloadUrl: string
  readonly expiresAt: string
  readonly downloadToken: string
  readonly counts: ExportCounts
}

interface ExportDownloadBody {
  readonly metadata: { readonly counts: ExportCounts }
  readonly session: { readonly id: string }
  readonly messages: readonly { readonly id: string }[]
}

interface ReadinessBody {
  readonly status: string
  readonly probes: {
    readonly database: { readonly status: string }
    readonly schemaMigrations: {
      readonly status: string
      readonly appliedCount: number | null
    }
    readonly environment: {
      readonly variables: readonly {
        readonly name: string
        readonly present: boolean
      }[]
    }
  }
  readonly buildManifest: Readonly<Record<string, unknown>>
}

interface ClinicalValidityBody {
  readonly latestRun: unknown
  readonly runs: readonly unknown[]
}

interface BackupListBody {
  readonly configured: boolean
  readonly runs: readonly { readonly id: string }[]
}

interface BackupCreateBody {
  readonly runId: string
  readonly status: string
  readonly run: {
    readonly id: string
    readonly status: string
  }
}

interface RecoveryListBody {
  readonly configured: boolean
  readonly environmentAvailable: boolean
  readonly backupConfigured: boolean
  readonly auth0RecoveryConfigured: boolean
  readonly runs: readonly unknown[]
}

interface UploadBody {
  readonly recordingId: string
  readonly status: string
  readonly recording: {
    readonly id: string
    readonly workspaceId: string | null
    readonly sessionId: string | null
    readonly sha256: string | null
    readonly sizeBytes: number | null
    readonly mimeType: string | null
  }
}

interface RecordingsBody {
  readonly recordings: readonly {
    readonly id: string
    readonly workspaceId: string | null
  }[]
}

interface TranscribeBody {
  readonly recordingId: string
  readonly transcriptionId: string
  readonly status: string
  readonly transcription: {
    readonly fullText: string
    readonly language: string | null
    readonly overallConfidence: number | null
    readonly provider: string | null
    readonly modelName: string | null
  }
}

interface FusionBody {
  readonly fusionId: string
  readonly recordingId: string
  readonly fusion: {
    readonly id: string
    readonly workspaceId: string | null
    readonly sessionId: string | null
    readonly textEmotion: unknown
    readonly fusedEmotion: unknown
    readonly audioEmotion: unknown
  }
}

interface ApiResponse<T> {
  readonly status: number
  readonly headers: Headers
  readonly body: T
  readonly text: string
}

interface ValidationDouble {
  readonly name: string
  readonly script: string
  readonly port: number
  readonly pidFile: string
  readonly healthPath: string
}

const resolveRepoRoot = (): string => {
  const candidates: string[] = []
  const configured = process.env['PILOT_TRUTH_REPO_ROOT']
  if (configured) candidates.push(configured)
  candidates.push(process.cwd())
  if (typeof __dirname === 'string')
    candidates.push(join(__dirname, '../../..'))
  for (const candidate of candidates) {
    if (
      existsSync(join(candidate, 'scripts/testing/training-model-double.mjs'))
    ) {
      return candidate
    }
  }
  throw new Error('Repository root not found for validation double control')
}

const REPO_ROOT = resolveRepoRoot()

const DOUBLE_MODEL: ValidationDouble = {
  name: 'model double',
  script: join(REPO_ROOT, 'scripts/testing/training-model-double.mjs'),
  port: Number(process.env['PILOT_TRUTH_MODEL_DOUBLE_PORT'] ?? 18736),
  pidFile: join(FIXTURE_DIR, 'model-double.pid'),
  healthPath: '/health',
}

const DOUBLE_STT: ValidationDouble = {
  name: 'STT double',
  script: join(REPO_ROOT, 'scripts/testing/stt-double.mjs'),
  port: Number(process.env['PILOT_TRUTH_STT_DOUBLE_PORT'] ?? 18737),
  pidFile: join(FIXTURE_DIR, 'stt-double.pid'),
  healthPath: '/health',
}

const DOUBLE_TEXT_EMOTION: ValidationDouble = {
  name: 'text-emotion double',
  script: join(REPO_ROOT, 'scripts/testing/text-emotion-double.mjs'),
  port: Number(process.env['PILOT_TRUTH_TEXT_EMOTION_DOUBLE_PORT'] ?? 18738),
  pidFile: join(FIXTURE_DIR, 'text-emotion-double.pid'),
  healthPath: '/health',
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const isDoubleHealthy = async (double: ValidationDouble): Promise<boolean> => {
  try {
    const response = await fetch(
      `http://127.0.0.1:${double.port}${double.healthPath}`,
      { signal: AbortSignal.timeout(1_000) },
    )
    if (!response.ok) return false
    await response.arrayBuffer()
    return true
  } catch {
    return false
  }
}

const waitForDoubleState = async (
  double: ValidationDouble,
  expectedHealthy: boolean,
  timeoutMs: number,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await isDoubleHealthy(double)) === expectedHealthy) return
    await sleep(100)
  }
  throw new Error(
    `${double.name} did not become ${expectedHealthy ? 'healthy' : 'stopped'} within ${timeoutMs}ms`,
  )
}

const pidMatchesDoubleScript = (pid: number, script: string): boolean => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(
      basename(script),
    )
  } catch {
    return false
  }
}

const findDoublePids = (double: ValidationDouble): number[] => {
  const pids = new Set<number>()
  try {
    const raw = readFileSync(double.pidFile, 'utf8').trim()
    const pid = Number(raw)
    if (
      Number.isInteger(pid) &&
      pid > 1 &&
      pidMatchesDoubleScript(pid, double.script)
    ) {
      pids.add(pid)
    }
  } catch {
    // No pid file yet; the port scan below still finds a listener.
  }
  try {
    const output = execFileSync('lsof', ['-ti', `:${double.port}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    for (const token of output.split(/\s+/)) {
      const pid = Number(token)
      if (
        Number.isInteger(pid) &&
        pid > 1 &&
        pidMatchesDoubleScript(pid, double.script)
      ) {
        pids.add(pid)
      }
    }
  } catch {
    // lsof exits non-zero when nothing is listening on the port.
  }
  return [...pids]
}

const stopDouble = async (double: ValidationDouble): Promise<void> => {
  if (!(await isDoubleHealthy(double))) return
  for (const pid of findDoublePids(double)) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // The process exited between discovery and signal.
    }
  }
  try {
    await waitForDoubleState(double, false, 5_000)
    return
  } catch {
    // Fall through to SIGKILL for a process that ignored SIGTERM.
  }
  for (const pid of findDoublePids(double)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // The process already exited.
    }
  }
  await waitForDoubleState(double, false, 5_000)
}

const ensureDoubleRunning = async (double: ValidationDouble): Promise<void> => {
  if (await isDoubleHealthy(double)) return
  mkdirSync(FIXTURE_DIR, { recursive: true, mode: 0o700 })
  const child = spawn(
    process.execPath,
    [double.script, '--port', String(double.port)],
    {
      cwd: REPO_ROOT,
      detached: true,
      stdio: 'ignore',
    },
  )
  child.unref()
  writeFileSync(double.pidFile, `${child.pid}\n`, { mode: 0o600 })
  await waitForDoubleState(double, true, 15_000)
}

let apiRequestCounter = 0

const apiRequest = async <T = unknown>(
  token: string | null,
  path: string,
  init: RequestInit = {},
): Promise<ApiResponse<T>> => {
  const headers = new Headers(init.headers)
  if (token) headers.set('cookie', `auth_token=${token}`)
  const method = (init.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('origin', BASE_URL)
  }
  apiRequestCounter += 1
  headers.set('x-forwarded-for', `198.18.42.${apiRequestCounter}`)
  const response = await fetch(new URL(path, BASE_URL), {
    ...init,
    headers,
    redirect: 'manual',
  })
  const text = await response.text()
  let body: T | undefined
  try {
    body = JSON.parse(text) as T
  } catch {
    body = undefined
  }
  return {
    status: response.status,
    headers: response.headers,
    body: body as T,
    text,
  }
}

const sha256Hex = (value: Buffer | string): string =>
  createHash('sha256').update(value).digest('hex')

const jsonHeaders = { 'content-type': 'application/json' } as const

test.beforeAll(() => {
  if (!TRAINEE_TOKEN) {
    throw new Error(
      'PILOT_TRUTH_TRAINEE_TOKEN or PILOT_TRUTH_FIXTURE_DIR/tokens is required',
    )
  }
  if (!FACULTY_TOKEN) {
    throw new Error(
      'PILOT_TRUTH_FACULTY_TOKEN or PILOT_TRUTH_FIXTURE_DIR/tokens is required',
    )
  }
})

async function dismissDevToolbar(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      document.querySelector('astro-dev-toolbar')?.remove()
    })
    .catch(() => undefined)
}

async function getJson<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(new URL(path, BASE_URL).toString())
  expect(response.status(), `GET ${path}`).toBe(200)
  const payload: unknown = await response.json()
  return payload as T
}

function sessionIdFromPath(pathname: string): string {
  const match = /^\/training\/session\/([0-9a-f-]{36})$/i.exec(pathname)
  const sessionId = match?.[1] ?? ''
  if (!UUID_PATTERN.test(sessionId)) {
    throw new Error(`Unexpected session path: ${pathname}`)
  }
  return sessionId
}

async function setAuthCookie(
  context: BrowserContext,
  token: string,
): Promise<void> {
  await context.clearCookies()
  await context.addCookies([
    {
      name: 'auth_token',
      value: token,
      url: BASE_URL,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])
}

async function loginViaForm(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  const emailInput = page.locator('#email')
  await expect(emailInput).toBeVisible({ timeout: 60_000 })
  await page.waitForFunction(
    () => {
      const form = document.querySelector('[data-testid="login-form"]')
      if (!form) return false
      return Object.keys(form).some((key) => key.startsWith('__reactProps$'))
    },
    undefined,
    { timeout: 60_000 },
  )
  await emailInput.fill('')
  await emailInput.fill(email)
  const passwordInput = page.locator('#password')
  await passwordInput.fill('')
  await passwordInput.fill(password)
  await expect(emailInput).toHaveValue(email)
  await expect(passwordInput).toHaveValue(password)
  await page.locator('[data-testid="login-form"] button[type="submit"]').click()
  await expect(page).toHaveURL((url) => !url.pathname.startsWith('/login'), {
    timeout: 60_000,
  })
}

async function signInTrainee(
  page: Page,
  context: BrowserContext,
  targetPath: string,
): Promise<void> {
  if (TRAINEE_LOGIN_EMAIL && TRAINEE_LOGIN_PASSWORD) {
    const alreadyOnLogin = page.url().includes('/login')
    if (!alreadyOnLogin) {
      await page.goto(new URL(targetPath, BASE_URL).toString(), {
        timeout: 60_000,
      })
      await expect(page).toHaveURL(/\/login(?:\?|$)/, { timeout: 30_000 })
    }
    await loginViaForm(page, TRAINEE_LOGIN_EMAIL, TRAINEE_LOGIN_PASSWORD)
    await expect(page).toHaveURL((url) => url.pathname === targetPath, {
      timeout: 60_000,
    })
    await dismissDevToolbar(page)
    return
  }
  await setAuthCookie(context, TRAINEE_TOKEN)
  await page.goto(new URL(targetPath, BASE_URL).toString(), {
    timeout: 60_000,
  })
  await dismissDevToolbar(page)
}

async function createSessionOnTrainingPage(
  page: Page,
  scenarioId: string,
): Promise<CreatedSession> {
  await expect(page.locator('#scenario-list')).toBeVisible({
    timeout: 60_000,
  })
  await dismissDevToolbar(page)
  await page.locator(`#scenario-input-${scenarioId}`).check()
  await page.locator('#create-session').click()
  await page.waitForURL((url) => SESSION_PATH_PATTERN.test(url.pathname), {
    timeout: 60_000,
  })
  const sessionId = sessionIdFromPath(new URL(page.url()).pathname)
  await expect(page.locator('#messages-container')).toBeVisible({
    timeout: 60_000,
  })
  await dismissDevToolbar(page)
  const openingText = (
    await page
      .locator('#messages-container .message-client .message-content')
      .first()
      .innerText()
  ).trim()
  expect(openingText.length).toBeGreaterThan(0)
  return { sessionId, openingText }
}

async function createSession(
  page: Page,
  scenarioId: string,
): Promise<CreatedSession> {
  await page.goto(new URL('/training', BASE_URL).toString(), {
    timeout: 60_000,
  })
  return createSessionOnTrainingPage(page, scenarioId)
}

async function sendTraineeMessage(
  page: Page,
  sessionId: string,
  content: string,
): Promise<SentMessage> {
  const path = `/training/session/${sessionId}`
  if (new URL(page.url()).pathname !== path) {
    await page.goto(new URL(path, BASE_URL).toString(), { timeout: 60_000 })
  }
  await expect(page.locator('#message-input')).toBeVisible({
    timeout: 60_000,
  })
  await dismissDevToolbar(page)
  const traineeBubbles = page.locator('#messages-container .message-therapist')
  const clientBubbles = page.locator('#messages-container .message-client')
  const traineeBefore = await traineeBubbles.count()
  const clientBefore = await clientBubbles.count()
  await page.locator('#message-input').fill(content)
  const sendButton = page.locator('#send-message')
  await expect(sendButton).toBeEnabled({ timeout: 30_000 })
  const responsePromise = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/training/sessions/${sessionId}/messages`) &&
      response.request().method() === 'POST',
    { timeout: 60_000 },
  )
  await sendButton.click()
  const response = await responsePromise
  expect(response.status()).toBe(201)
  const payload = (await response.json()) as ApiMessageReply
  expect(payload.idempotentReplay).toBe(false)
  expect(payload.id).toMatch(UUID_PATTERN)
  const clientReply = payload.clientReply
  expect(clientReply).not.toBeNull()
  if (!clientReply) throw new Error('Expected a model-backed client reply')
  expect(clientReply.id).toMatch(UUID_PATTERN)
  await expect(traineeBubbles).toHaveCount(traineeBefore + 1, {
    timeout: 60_000,
  })
  await expect(clientBubbles).toHaveCount(clientBefore + 1, {
    timeout: 60_000,
  })
  const traineeBubble = traineeBubbles.nth(traineeBefore)
  await expect(traineeBubble.locator('.message-content')).toHaveText(content)
  const clientReplyText = (
    await clientBubbles
      .nth(clientBefore)
      .locator('.message-content')
      .innerText()
  ).trim()
  expect(clientReplyText.length).toBeGreaterThan(0)
  expect(clientReply.content).toBe(clientReplyText)
  return {
    messageId: payload.id,
    clientReplyId: clientReply.id,
    clientReplyText,
  }
}

async function requestSystemFeedback(
  page: Page,
  sessionId: string,
): Promise<string> {
  await expect(page.locator('#request-feedback')).toBeVisible({
    timeout: 30_000,
  })
  await dismissDevToolbar(page)
  await page.locator('#request-feedback').click()
  await expect(page.locator('#feedback-status')).toHaveText(
    'Feedback stored.',
    { timeout: 60_000 },
  )
  const systemItem = page.locator('#feedback-system article').first()
  await expect(systemItem).toBeVisible({ timeout: 30_000 })
  const feedbackItemId = await systemItem.getAttribute('id')
  expect(feedbackItemId).toMatch(/^feedback-item-/)
  await expect(systemItem.locator('[data-cited-turn-id]').first()).toBeVisible({
    timeout: 30_000,
  })
  return (feedbackItemId ?? '').replace('feedback-item-', '')
}

async function collectCitedTurnIds(scope: Locator): Promise<string[]> {
  return scope
    .locator('[data-cited-turn-id]')
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-cited-turn-id') ?? ''),
    )
}

function expectTraineeCitations(
  citedTurnIds: readonly string[],
  messages: readonly ApiSessionMessage[],
): void {
  const traineeTurnIds = messages
    .filter((message) => message.authorRole === 'trainee')
    .map((message) => message.id)
  expect(traineeTurnIds.length).toBeGreaterThan(0)
  expect(citedTurnIds.length).toBeGreaterThan(0)
  for (const turnId of citedTurnIds) {
    expect(traineeTurnIds).toContain(turnId)
  }
}

function watchConsoleErrors(page: Page, label: string): string[] {
  const errors: string[] = []
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    const source = message.location().url
    // The login page probes the current session via auth0-profile, which
    // intentionally answers 401 while signed out.
    if (source.endsWith('/api/auth/auth0-profile') && text.includes('401')) {
      return
    }
    errors.push(`${label}: ${text} (${source})`)
  })
  page.on('pageerror', (error) => {
    errors.push(`${label}: ${error.message}`)
  })
  return errors
}

test.describe('pilot-truth browser journey', () => {
  test('signs in, runs the trainee journey, retries, and sees faculty feedback after reload', async ({
    page,
    context,
    browser,
  }) => {
    test.setTimeout(240_000)
    const traineeConsoleErrors = watchConsoleErrors(page, 'trainee')
    await context.setExtraHTTPHeaders({ 'X-Forwarded-For': '198.18.41.1' })
    await signInTrainee(page, context, '/training')
    const first = await createSessionOnTrainingPage(page, SCENARIO_ID)
    const attemptOneSessionId = first.sessionId

    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT scenario_id || '|' || attempt_number FROM sessions WHERE id = ${sqlUuid(attemptOneSessionId)}`,
        ),
      ).toBe(`${SCENARIO_ID}|1`)
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(attemptOneSessionId)} AND author_role = 'client'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(attemptOneSessionId)} AND author_role = 'trainee'`,
        ),
      ).toBe('0')
    }

    const firstMessage = await sendTraineeMessage(
      page,
      attemptOneSessionId,
      'I hear that the meeting feels overwhelming for you.',
    )
    const secondMessage = await sendTraineeMessage(
      page,
      attemptOneSessionId,
      'Can you tell me more about what worries you most?',
    )
    expect(firstMessage.clientReplyText).toBe(MODEL_DOUBLE_CLIENT_REPLY)
    expect(secondMessage.clientReplyText).toBe(MODEL_DOUBLE_CLIENT_REPLY)
    await expect(
      page.locator('#messages-container .message-therapist'),
    ).toHaveCount(2)
    await expect(
      page.locator('#messages-container .message-client'),
    ).toHaveCount(3)

    await page.reload({ timeout: 60_000 })
    await expect(
      page.locator('#messages-container .message-therapist'),
    ).toHaveCount(2, { timeout: 60_000 })
    await expect(
      page.locator('#messages-container .message-client'),
    ).toHaveCount(3)
    await expect(
      page.locator('#messages-container [data-message-id]'),
    ).toHaveCount(5)
    await expect(
      page.locator(
        `#messages-container [data-message-id="${firstMessage.messageId}"]`,
      ),
    ).toHaveCount(1)
    await expect(
      page.locator(
        `#messages-container [data-message-id="${secondMessage.messageId}"]`,
      ),
    ).toHaveCount(1)

    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(attemptOneSessionId)} AND author_role = 'trainee'`,
        ),
      ).toBe('2')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(attemptOneSessionId)} AND author_role = 'client'`,
        ),
      ).toBe('3')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_journey_events WHERE session_id = ${sqlUuid(attemptOneSessionId)} AND UPPER(TRIM(event_type)) = 'TRAINEE_MESSAGE_SENT'`,
        ),
      ).toBe('2')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_journey_events WHERE session_id = ${sqlUuid(attemptOneSessionId)} AND UPPER(TRIM(event_type)) = 'CLIENT_REPLY_SENT'`,
        ),
      ).toBe('3')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_generation_provenance WHERE session_id = ${sqlUuid(attemptOneSessionId)} AND kind = 'client_reply' AND model = 'training-double' AND attempts >= 1`,
        ),
      ).toBe('2')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_generation_provenance WHERE message_id = ${sqlUuid(firstMessage.clientReplyId)} AND session_id = ${sqlUuid(attemptOneSessionId)}`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_generation_provenance WHERE message_id = ${sqlUuid(secondMessage.clientReplyId)} AND session_id = ${sqlUuid(attemptOneSessionId)}`,
        ),
      ).toBe('1')
    }

    const feedbackId = await requestSystemFeedback(page, attemptOneSessionId)
    const detailOne = await getJson<ApiSessionDetail>(
      page,
      `/api/training/sessions/${attemptOneSessionId}`,
    )
    const feedbackOne = await getJson<ApiFeedbackEnvelope>(
      page,
      `/api/training/sessions/${attemptOneSessionId}/feedback`,
    )
    expect(feedbackOne.count).toBe(1)
    expect(feedbackOne.feedback[0]?.id).toBe(feedbackId)
    expect(feedbackOne.feedback[0]?.authorRole).toBe('system')
    const systemCited = await collectCitedTurnIds(
      page.locator(`#feedback-item-${feedbackId}`),
    )
    expectTraineeCitations(systemCited, detailOne.messages)
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_feedback WHERE session_id = ${sqlUuid(attemptOneSessionId)} AND author_role = 'system'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_feedback WHERE session_id = ${sqlUuid(attemptOneSessionId)}`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_journey_events WHERE session_id = ${sqlUuid(attemptOneSessionId)} AND UPPER(TRIM(event_type)) = 'TRAINING_FEEDBACK_GENERATED'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT kind || '|' || model || '|' || (attempts >= 1)::text || '|' || COALESCE(feedback_id::text, '-') FROM training_generation_provenance WHERE feedback_id = ${sqlUuid(feedbackId)} AND session_id = ${sqlUuid(attemptOneSessionId)}`,
        ),
      ).toBe(`rubric|training-double|true|${feedbackId}`)
    }

    await page.reload({ timeout: 60_000 })
    await expect(page.locator(`#feedback-item-${feedbackId}`)).toBeVisible({
      timeout: 60_000,
    })
    expect(
      await collectCitedTurnIds(page.locator(`#feedback-item-${feedbackId}`)),
    ).toEqual(systemCited)

    await dismissDevToolbar(page)
    await page.locator('#retry-session').click()
    await page.waitForURL(
      (url) =>
        SESSION_PATH_PATTERN.test(url.pathname) &&
        url.pathname !== `/training/session/${attemptOneSessionId}`,
      { timeout: 60_000 },
    )
    const attemptTwoSessionId = sessionIdFromPath(new URL(page.url()).pathname)
    await expect(page.locator('#attempt-badge')).toHaveText('Attempt 2', {
      timeout: 60_000,
    })
    await expect(
      page.locator('#messages-container .message-client'),
    ).toHaveCount(1, { timeout: 60_000 })
    const copiedOpening = (
      await page
        .locator('#messages-container .message-client .message-content')
        .first()
        .innerText()
    ).trim()
    expect(copiedOpening).toBe(first.openingText)
    await expect(page.locator('#attempt-history a')).toHaveCount(2)
    await expect(
      page.locator(
        `#attempt-history a[href="/training/session/${attemptOneSessionId}"]`,
      ),
    ).toHaveText('Attempt 1')
    await expect(
      page.locator(
        `#attempt-history a[href="/training/session/${attemptTwoSessionId}"]`,
      ),
    ).toHaveText('Attempt 2')
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM sessions WHERE id = ${sqlUuid(attemptTwoSessionId)} AND parent_session_id = ${sqlUuid(attemptOneSessionId)} AND attempt_number = 2 AND scenario_id = (SELECT scenario_id FROM sessions WHERE id = ${sqlUuid(attemptOneSessionId)}) AND scenario_version = (SELECT scenario_version FROM sessions WHERE id = ${sqlUuid(attemptOneSessionId)}) AND therapist_id = (SELECT therapist_id FROM sessions WHERE id = ${sqlUuid(attemptOneSessionId)}) AND workspace_id = (SELECT workspace_id FROM sessions WHERE id = ${sqlUuid(attemptOneSessionId)})`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(attemptTwoSessionId)} AND author_role = 'client'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT (SELECT content FROM training_session_messages WHERE session_id = ${sqlUuid(attemptTwoSessionId)} AND author_role = 'client' ORDER BY scenario_turn_index ASC, created_at ASC LIMIT 1) = (SELECT content FROM training_session_messages WHERE session_id = ${sqlUuid(attemptOneSessionId)} AND author_role = 'client' ORDER BY scenario_turn_index ASC, created_at ASC LIMIT 1)`,
        ),
      ).toBe('t')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_journey_events WHERE session_id = ${sqlUuid(attemptTwoSessionId)} AND UPPER(TRIM(event_type)) = 'TRAINING_RETRY_CREATED'`,
        ),
      ).toBe('1')
    }

    const attemptTwoMessage = await sendTraineeMessage(
      page,
      attemptTwoSessionId,
      'I want to understand what happened at the meeting.',
    )
    await page.reload({ timeout: 60_000 })
    await expect(page.locator('#attempt-badge')).toHaveText('Attempt 2', {
      timeout: 60_000,
    })
    await expect(page.locator('#attempt-history a')).toHaveCount(2)
    await expect(
      page.locator('#messages-container .message-therapist'),
    ).toHaveCount(1)
    await expect(
      page.locator('#messages-container .message-client'),
    ).toHaveCount(2)
    await expect(
      page.locator(
        `#messages-container [data-message-id="${attemptTwoMessage.messageId}"]`,
      ),
    ).toBeVisible()

    const facultyComment =
      'Clear reflection; keep naming the client concern before asking a question.'
    const facultyContext = await browser.newContext({
      extraHTTPHeaders: { 'X-Forwarded-For': '198.18.41.2' },
    })
    let facultyConsoleErrors: string[] = []
    try {
      await setAuthCookie(facultyContext, FACULTY_TOKEN)
      const facultyPage = await facultyContext.newPage()
      facultyConsoleErrors = watchConsoleErrors(facultyPage, 'faculty')
      await facultyPage.goto(
        new URL('/training/faculty-review', BASE_URL).toString(),
        { timeout: 60_000 },
      )
      await expect(facultyPage.locator('#faculty-session-list')).toBeVisible({
        timeout: 60_000,
      })
      await expect(
        facultyPage.locator(`#faculty-session-row-${attemptTwoSessionId}`),
      ).toBeVisible({ timeout: 30_000 })
      const facultyList = await getJson<ApiFacultySessionList>(
        facultyPage,
        '/api/training/faculty/sessions',
      )
      expect(
        facultyList.sessions.some(
          (session) => session.sessionId === attemptTwoSessionId,
        ),
      ).toBe(true)
      await dismissDevToolbar(facultyPage)
      await facultyPage
        .locator(`#faculty-session-row-${attemptTwoSessionId}`)
        .click()
      await facultyPage.waitForURL(
        (url) =>
          url.pathname === '/training/faculty-review' &&
          url.searchParams.get('sessionId') === attemptTwoSessionId,
        { timeout: 60_000 },
      )
      await expect(facultyPage.locator('#faculty-transcript')).toBeVisible({
        timeout: 60_000,
      })
      await expect(
        facultyPage.locator(
          `#faculty-transcript [data-message-id="${attemptTwoMessage.messageId}"]`,
        ),
      ).toBeVisible()
      await expect(
        facultyPage.locator('#faculty-transcript .message-therapist'),
      ).toHaveCount(1)
      await expect(
        facultyPage.locator('#faculty-transcript .message-client'),
      ).toHaveCount(2)
      await facultyPage
        .locator('#faculty-feedback-comment')
        .fill(facultyComment)
      await facultyPage
        .locator(`#faculty-cited-turn-${attemptTwoMessage.messageId}`)
        .check()
      await dismissDevToolbar(facultyPage)
      await facultyPage.locator('#faculty-feedback-submit').click()
      await expect(
        facultyPage.locator('#faculty-feedback-existing'),
      ).toBeVisible({ timeout: 60_000 })
      await expect(
        facultyPage.locator('#faculty-feedback-existing'),
      ).toContainText(facultyComment)
      const facultyFeedbackItem = facultyPage
        .locator('#faculty-feedback-existing [data-feedback-author="faculty"]')
        .first()
      await expect(facultyFeedbackItem).toContainText(facultyComment)
      const facultyCited = await collectCitedTurnIds(facultyFeedbackItem)
      expect(facultyCited).toContain(attemptTwoMessage.messageId)
      const facultyDetail = await getJson<ApiFacultyTranscript>(
        facultyPage,
        `/api/training/faculty/sessions/${attemptTwoSessionId}`,
      )
      expect(facultyDetail.sessionId).toBe(attemptTwoSessionId)
      expect(
        facultyDetail.messages.some(
          (message) => message.id === attemptTwoMessage.messageId,
        ),
      ).toBe(true)
      expect(
        facultyDetail.feedback.some(
          (feedback) =>
            feedback.authorRole === 'faculty' &&
            feedback.comments === facultyComment,
        ),
      ).toBe(true)
    } finally {
      await facultyContext.close()
    }

    await page.reload({ timeout: 60_000 })
    const facultyPanel = page.locator('#feedback-faculty')
    await expect(facultyPanel).toBeVisible({ timeout: 60_000 })
    await expect(facultyPanel).toContainText(facultyComment)
    const facultyItem = facultyPanel
      .locator('[data-feedback-author="faculty"]')
      .first()
    await expect(facultyItem).toContainText(facultyComment)
    expect(await collectCitedTurnIds(facultyItem)).toContain(
      attemptTwoMessage.messageId,
    )
    const finalFeedback = await getJson<ApiFeedbackEnvelope>(
      page,
      `/api/training/sessions/${attemptTwoSessionId}/feedback`,
    )
    expect(
      finalFeedback.feedback.filter(
        (feedback) =>
          feedback.authorRole === 'faculty' &&
          feedback.comments === facultyComment,
      ),
    ).toHaveLength(1)
    const finalDetail = await getJson<ApiSessionDetail>(
      page,
      `/api/training/sessions/${attemptTwoSessionId}`,
    )
    expect(
      finalDetail.attemptChain.map((attempt) => attempt.attemptNumber),
    ).toEqual([1, 2])
    expect(
      finalDetail.attemptChain.find((attempt) => attempt.isCurrent)?.sessionId,
    ).toBe(attemptTwoSessionId)

    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(attemptTwoSessionId)} AND author_role = 'trainee'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(attemptTwoSessionId)} AND author_role = 'client'`,
        ),
      ).toBe('2')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id IN (${sqlUuid(attemptOneSessionId)}, ${sqlUuid(attemptTwoSessionId)})`,
        ),
      ).toBe('8')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_feedback WHERE session_id = ${sqlUuid(attemptTwoSessionId)} AND author_role = 'faculty' AND comments = ${sqlLiteral(facultyComment)}`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT ${sqlLiteral(attemptTwoMessage.messageId)}::uuid = ANY(cited_turn_ids) FROM training_session_feedback WHERE session_id = ${sqlUuid(attemptTwoSessionId)} AND author_role = 'faculty'`,
        ),
      ).toBe('t')
      expect(
        dbQuery(
          `SELECT count(*) FROM audit_logs WHERE action = 'FACULTY_FEEDBACK_CREATED' AND resource_id = ${sqlLiteral(attemptTwoSessionId)}`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT UPPER(TRIM(event_type)) || ':' || count(*) FROM training_journey_events WHERE session_id IN (${sqlUuid(attemptOneSessionId)}, ${sqlUuid(attemptTwoSessionId)}) GROUP BY UPPER(TRIM(event_type)) ORDER BY 1`,
        ),
      ).toBe(
        [
          'CLIENT_REPLY_SENT:5',
          'FACULTY_FEEDBACK_CREATED:1',
          'TRAINEE_MESSAGE_SENT:3',
          'TRAINING_FEEDBACK_GENERATED:1',
          'TRAINING_RETRY_CREATED:1',
          'TRAINING_SESSION_CREATED:1',
        ].join('\n'),
      )
      expect(
        dbQuery(
          `SELECT kind || ':' || count(*) FROM training_generation_provenance WHERE session_id IN (${sqlUuid(attemptOneSessionId)}, ${sqlUuid(attemptTwoSessionId)}) GROUP BY kind ORDER BY kind`,
        ),
      ).toBe(['client_reply:3', 'rubric:1'].join('\n'))
      expect(
        dbQuery(
          `SELECT count(*) FROM training_generation_provenance WHERE message_id = ${sqlUuid(attemptTwoMessage.clientReplyId)} AND session_id = ${sqlUuid(attemptTwoSessionId)} AND kind = 'client_reply'`,
        ),
      ).toBe('1')
    }
    expect(traineeConsoleErrors, 'trainee console errors').toEqual([])
    expect(facultyConsoleErrors, 'faculty console errors').toEqual([])
  })

  test('reload keeps transcript and feedback while expired or cleared auth redirects to login and re-auth restores the session', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000)
    await context.setExtraHTTPHeaders({ 'X-Forwarded-For': '198.18.41.3' })
    await setAuthCookie(context, TRAINEE_TOKEN)
    const created = await createSession(page, SCENARIO_ID)
    const sessionId = created.sessionId
    const message = await sendTraineeMessage(
      page,
      sessionId,
      'I can see this has been weighing on you.',
    )
    const feedbackId = await requestSystemFeedback(page, sessionId)
    const beforeDetail = await getJson<ApiSessionDetail>(
      page,
      `/api/training/sessions/${sessionId}`,
    )
    const beforeFeedback = await getJson<ApiFeedbackEnvelope>(
      page,
      `/api/training/sessions/${sessionId}/feedback`,
    )
    const beforeCited = await collectCitedTurnIds(
      page.locator(`#feedback-item-${feedbackId}`),
    )
    expectTraineeCitations(beforeCited, beforeDetail.messages)

    await page.reload({ timeout: 60_000 })
    await expect(
      page.locator(
        `#messages-container [data-message-id="${message.messageId}"]`,
      ),
    ).toBeVisible({ timeout: 60_000 })
    await expect(
      page.locator('#messages-container .message-client'),
    ).toHaveCount(2)
    await expect(page.locator(`#feedback-item-${feedbackId}`)).toBeVisible()
    expect(
      await collectCitedTurnIds(page.locator(`#feedback-item-${feedbackId}`)),
    ).toEqual(beforeCited)

    const sessionPath = `/training/session/${sessionId}`
    // The shared rate-limit bucket is keyed by client IP across paths, so give
    // the anonymous login flow a fresh bucket after the authenticated API calls.
    await context.setExtraHTTPHeaders({ 'X-Forwarded-For': '198.18.41.31' })
    await context.addCookies([
      {
        name: 'auth_token',
        value: 'expired-token',
        url: BASE_URL,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    await page.reload({ timeout: 60_000 })
    await expect(page).toHaveURL(/\/login(?:\?|$)/, { timeout: 30_000 })
    expect(new URL(page.url()).searchParams.get('redirect')).toBe(sessionPath)

    // Re-authenticate while the expired auth_token cookie is still present:
    // login clears the legacy cookie so the new session cookie is accepted.
    await signInTrainee(page, context, sessionPath)
    await expect(
      page.locator(
        `#messages-container [data-message-id="${message.messageId}"]`,
      ),
    ).toBeVisible({ timeout: 60_000 })
    await expect(page.locator(`#feedback-item-${feedbackId}`)).toBeVisible({
      timeout: 30_000,
    })

    await context.setExtraHTTPHeaders({ 'X-Forwarded-For': '198.18.41.32' })
    await context.clearCookies()
    await page.reload({ timeout: 60_000 })
    await expect(page).toHaveURL(/\/login(?:\?|$)/, { timeout: 30_000 })
    expect(new URL(page.url()).searchParams.get('redirect')).toBe(sessionPath)

    await signInTrainee(page, context, sessionPath)
    await expect(
      page.locator(
        `#messages-container [data-message-id="${message.messageId}"]`,
      ),
    ).toBeVisible({ timeout: 60_000 })
    await expect(page.locator(`#feedback-item-${feedbackId}`)).toBeVisible({
      timeout: 30_000,
    })
    const afterDetail = await getJson<ApiSessionDetail>(
      page,
      `/api/training/sessions/${sessionId}`,
    )
    expect(afterDetail.messages.map((entry) => entry.id)).toEqual(
      beforeDetail.messages.map((entry) => entry.id),
    )
    const afterFeedback = await getJson<ApiFeedbackEnvelope>(
      page,
      `/api/training/sessions/${sessionId}/feedback`,
    )
    expect(afterFeedback.count).toBe(beforeFeedback.count)
    expect(afterFeedback.feedback.map((entry) => entry.id)).toEqual(
      beforeFeedback.feedback.map((entry) => entry.id),
    )
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)}`,
        ),
      ).toBe('3')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_feedback WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'system'`,
        ),
      ).toBe('1')
    }
  })

  test('failed message submission surfaces a retryable error and retry creates exactly one trainee row', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000)
    await context.setExtraHTTPHeaders({ 'X-Forwarded-For': '198.18.41.4' })
    await setAuthCookie(context, TRAINEE_TOKEN)
    const created = await createSession(page, SCENARIO_ID)
    const sessionId = created.sessionId
    const content = 'I am here with you; take your time.'
    const messagesPattern = `**/api/training/sessions/${sessionId}/messages`
    let interceptedOnce = false
    await page.route(messagesPattern, async (route) => {
      if (!interceptedOnce && route.request().method() === 'POST') {
        interceptedOnce = true
        const upstream = await route.fetch()
        if (upstream.status() !== 201) {
          await route.fulfill({ response: upstream })
          return
        }
        await route.fulfill({
          status: 503,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
          body: JSON.stringify({
            error: 'Training session temporarily unavailable',
          }),
        })
        return
      }
      await route.continue()
    })
    try {
      await expect(page.locator('#message-input')).toBeVisible({
        timeout: 60_000,
      })
      await dismissDevToolbar(page)
      await page.locator('#message-input').fill(content)
      const sendButton = page.locator('#send-message')
      await expect(sendButton).toBeEnabled({ timeout: 30_000 })
      await sendButton.click()
      await expect(page.locator('#feedback-messages')).toContainText(
        'Message could not be saved; your text remains available to retry',
        { timeout: 30_000 },
      )
      await expect(
        page.locator('#messages-container .message-therapist'),
      ).toHaveCount(0)
      await expect(page.locator('#message-input')).toHaveValue(content)
      await expect(sendButton).toBeEnabled({ timeout: 30_000 })
      expect(interceptedOnce).toBe(true)
      if (DB_NAME) {
        expect(
          dbQuery(
            `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'trainee' AND content = ${sqlLiteral(content)}`,
          ),
        ).toBe('1')
      }
    } finally {
      await page.unroute(messagesPattern)
    }

    const retryResponsePromise = page.waitForResponse(
      (response) =>
        response
          .url()
          .endsWith(`/api/training/sessions/${sessionId}/messages`) &&
        response.request().method() === 'POST',
      { timeout: 60_000 },
    )
    await page.locator('#send-message').click()
    const retryResponse = await retryResponsePromise
    expect(retryResponse.status()).toBe(201)
    const retryPayload = (await retryResponse.json()) as ApiMessageReply
    expect(retryPayload.idempotentReplay).toBe(true)
    expect(retryPayload.clientReply).not.toBeNull()
    await expect(
      page.locator('#messages-container .message-therapist'),
    ).toHaveCount(1, { timeout: 60_000 })
    await expect(
      page.locator('#messages-container .message-client'),
    ).toHaveCount(2, { timeout: 60_000 })
    await expect(
      page.locator('#messages-container .message-therapist .message-content'),
    ).toHaveText(content)
    await expect(page.locator('#message-input')).toHaveValue('')

    await page.reload({ timeout: 60_000 })
    await expect(
      page.locator('#messages-container .message-therapist'),
    ).toHaveCount(1, { timeout: 60_000 })
    await expect(
      page.locator('#messages-container .message-client'),
    ).toHaveCount(2)
    await expect(
      page.locator(
        `#messages-container [data-message-id="${retryPayload.id}"]`,
      ),
    ).toBeVisible()
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'trainee' AND content = ${sqlLiteral(content)}`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'trainee'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)}`,
        ),
      ).toBe('3')
      expect(
        dbQuery(
          `SELECT id FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'trainee'`,
        ),
      ).toBe(retryPayload.id)
      expect(
        dbQuery(
          `SELECT count(*) FROM training_journey_events WHERE session_id = ${sqlUuid(sessionId)} AND UPPER(TRIM(event_type)) = 'TRAINEE_MESSAGE_SENT'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_journey_events WHERE session_id = ${sqlUuid(sessionId)} AND UPPER(TRIM(event_type)) = 'CLIENT_REPLY_SENT'`,
        ),
      ).toBe('2')
    }
  })

  test('model-backed 503 failures are retryable, retry persists one row, and replay does not call the model', async ({
    page,
    context,
  }) => {
    test.setTimeout(240_000)
    await context.setExtraHTTPHeaders({ 'X-Forwarded-For': '198.18.41.5' })
    await setAuthCookie(context, TRAINEE_TOKEN)
    const created = await createSession(page, SCENARIO_ID)
    const sessionId = created.sessionId
    const content = 'I am here with you; take your time.'
    let submissionId = ''

    try {
      await stopDouble(DOUBLE_MODEL)
      await expect(page.locator('#message-input')).toBeVisible({
        timeout: 60_000,
      })
      await dismissDevToolbar(page)
      await page.locator('#message-input').fill(content)
      const sendButton = page.locator('#send-message')
      await expect(sendButton).toBeEnabled({ timeout: 30_000 })
      const requestPromise = page.waitForRequest(
        (request) =>
          request
            .url()
            .endsWith(`/api/training/sessions/${sessionId}/messages`) &&
          request.method() === 'POST',
        { timeout: 60_000 },
      )
      const responsePromise = page.waitForResponse(
        (response) =>
          response
            .url()
            .endsWith(`/api/training/sessions/${sessionId}/messages`) &&
          response.request().method() === 'POST',
        { timeout: 60_000 },
      )
      await sendButton.click()
      const failedRequest = await requestPromise
      submissionId = failedRequest.headers()['x-message-submission-id'] ?? ''
      expect(submissionId).toMatch(UUID_PATTERN)
      const failedResponse = await responsePromise
      expect(failedResponse.status()).toBe(503)
      expect(failedResponse.headers()['retry-after']).toBe('1')
      const failedBody = (await failedResponse.json()) as ApiErrorBody
      expect(failedBody.code).toBe('CLIENT_REPLY_UNAVAILABLE')
      await expect(page.locator('#feedback-messages')).toContainText(
        'Message could not be saved; your text remains available to retry',
        { timeout: 30_000 },
      )
      await expect(
        page.locator('#messages-container .message-therapist'),
      ).toHaveCount(0)
      await expect(
        page.locator('#messages-container .message-client'),
      ).toHaveCount(1)
      await expect(page.locator('#message-input')).toHaveValue(content)
      await expect(sendButton).toBeEnabled({ timeout: 30_000 })
      if (DB_NAME) {
        expect(
          dbQuery(
            `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'trainee' AND content = ${sqlLiteral(content)}`,
          ),
        ).toBe('1')
        expect(
          dbQuery(
            `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'client'`,
          ),
        ).toBe('1')
        expect(
          dbQuery(
            `SELECT count(*) FROM training_generation_provenance WHERE session_id = ${sqlUuid(sessionId)} AND kind = 'client_reply'`,
          ),
        ).toBe('0')
        expect(
          dbQuery(
            `SELECT count(*) FROM training_journey_events WHERE session_id = ${sqlUuid(sessionId)} AND UPPER(TRIM(event_type)) = 'CLIENT_REPLY_SENT'`,
          ),
        ).toBe('1')
      }
    } finally {
      await ensureDoubleRunning(DOUBLE_MODEL)
    }

    const retryResponsePromise = page.waitForResponse(
      (response) =>
        response
          .url()
          .endsWith(`/api/training/sessions/${sessionId}/messages`) &&
        response.request().method() === 'POST',
      { timeout: 60_000 },
    )
    await page.locator('#send-message').click()
    const retryResponse = await retryResponsePromise
    expect(retryResponse.status()).toBe(201)
    const retryPayload = (await retryResponse.json()) as ApiMessageReply
    expect(retryPayload.idempotentReplay).toBe(false)
    const retryReply = retryPayload.clientReply
    expect(retryReply).not.toBeNull()
    if (!retryReply) throw new Error('Expected a client reply after retry')
    expect(retryReply.content).toBe(MODEL_DOUBLE_CLIENT_REPLY)
    await expect(
      page.locator('#messages-container .message-therapist'),
    ).toHaveCount(1, { timeout: 60_000 })
    await expect(
      page.locator('#messages-container .message-client'),
    ).toHaveCount(2, { timeout: 60_000 })
    await expect(page.locator('#message-input')).toHaveValue('')
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'trainee'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'client'`,
        ),
      ).toBe('2')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_generation_provenance WHERE session_id = ${sqlUuid(sessionId)} AND kind = 'client_reply' AND message_id = ${sqlUuid(retryReply.id)} AND model = 'training-double'`,
        ),
      ).toBe('1')
    }

    // Replay the same submission while the model double is stopped: a 201
    // idempotent replay is only possible if the model was not called.
    try {
      await stopDouble(DOUBLE_MODEL)
      const replay = await apiRequest<ApiMessageReply>(
        TRAINEE_TOKEN,
        `/api/training/sessions/${sessionId}/messages`,
        {
          method: 'POST',
          headers: {
            ...jsonHeaders,
            'x-message-submission-id': submissionId,
          },
          body: JSON.stringify({ content }),
        },
      )
      expect(replay.status).toBe(201)
      expect(replay.body.idempotentReplay).toBe(true)
      expect(replay.body.id).toBe(retryPayload.id)
      expect(replay.body.clientReply?.id).toBe(retryReply.id)
      expect(replay.body.clientReply?.content).toBe(MODEL_DOUBLE_CLIENT_REPLY)
    } finally {
      await ensureDoubleRunning(DOUBLE_MODEL)
    }
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'trainee'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'client'`,
        ),
      ).toBe('2')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_generation_provenance WHERE session_id = ${sqlUuid(sessionId)} AND kind = 'client_reply'`,
        ),
      ).toBe('1')
    }

    // Feedback has the same model-failure contract: 503 + Retry-After, no
    // fabricated row, retry stores one row, and replay answers 200 without
    // calling the model.
    let feedbackId = ''
    try {
      await stopDouble(DOUBLE_MODEL)
      await dismissDevToolbar(page)
      const feedbackRequestPromise = page.waitForResponse(
        (response) =>
          response
            .url()
            .endsWith(`/api/training/sessions/${sessionId}/feedback`) &&
          response.request().method() === 'POST',
        { timeout: 60_000 },
      )
      await page.locator('#request-feedback').click()
      const failedFeedback = await feedbackRequestPromise
      expect(failedFeedback.status()).toBe(503)
      expect(failedFeedback.headers()['retry-after']).toBe('1')
      const failedFeedbackBody = (await failedFeedback.json()) as ApiErrorBody
      expect(failedFeedbackBody.code).toBe('CLIENT_REPLY_UNAVAILABLE')
      await expect(page.locator('#feedback-status')).toHaveText(
        'Feedback is temporarily unavailable. Try again shortly.',
        { timeout: 30_000 },
      )
      await expect(page.locator('#request-feedback')).toBeEnabled({
        timeout: 30_000,
      })
      if (DB_NAME) {
        expect(
          dbQuery(
            `SELECT count(*) FROM training_session_feedback WHERE session_id = ${sqlUuid(sessionId)}`,
          ),
        ).toBe('0')
        expect(
          dbQuery(
            `SELECT count(*) FROM training_generation_provenance WHERE session_id = ${sqlUuid(sessionId)} AND kind = 'rubric'`,
          ),
        ).toBe('0')
      }
    } finally {
      await ensureDoubleRunning(DOUBLE_MODEL)
    }

    const feedbackRetryPromise = page.waitForResponse(
      (response) =>
        response
          .url()
          .endsWith(`/api/training/sessions/${sessionId}/feedback`) &&
        response.request().method() === 'POST',
      { timeout: 60_000 },
    )
    await page.locator('#request-feedback').click()
    const feedbackRetry = await feedbackRetryPromise
    expect(feedbackRetry.status()).toBe(201)
    const feedbackRetryBody = (await feedbackRetry.json()) as ApiFeedbackRow & {
      readonly idempotentReplay: boolean
    }
    expect(feedbackRetryBody.idempotentReplay).toBe(false)
    feedbackId = feedbackRetryBody.id
    expect(feedbackId).toMatch(UUID_PATTERN)
    await expect(page.locator('#feedback-status')).toHaveText(
      'Feedback stored.',
      { timeout: 60_000 },
    )
    await expect(page.locator(`#feedback-item-${feedbackId}`)).toBeVisible({
      timeout: 30_000,
    })
    const citedTurns = await collectCitedTurnIds(
      page.locator(`#feedback-item-${feedbackId}`),
    )
    expect(citedTurns).toContain(retryPayload.id)
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_feedback WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'system'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_generation_provenance WHERE session_id = ${sqlUuid(sessionId)} AND kind = 'rubric' AND feedback_id = ${sqlUuid(feedbackId)} AND model = 'training-double'`,
        ),
      ).toBe('1')
    }

    try {
      await stopDouble(DOUBLE_MODEL)
      const feedbackReplay = await apiRequest<
        ApiFeedbackRow & {
          readonly idempotentReplay: boolean
        }
      >(TRAINEE_TOKEN, `/api/training/sessions/${sessionId}/feedback`, {
        method: 'POST',
      })
      expect(feedbackReplay.status).toBe(200)
      expect(feedbackReplay.body.idempotentReplay).toBe(true)
      expect(feedbackReplay.body.id).toBe(feedbackId)
    } finally {
      await ensureDoubleRunning(DOUBLE_MODEL)
    }

    await page.reload({ timeout: 60_000 })
    await expect(
      page.locator('#messages-container .message-therapist'),
    ).toHaveCount(1, { timeout: 60_000 })
    await expect(
      page.locator('#messages-container .message-client'),
    ).toHaveCount(2)
    await expect(page.locator(`#feedback-item-${feedbackId}`)).toBeVisible({
      timeout: 30_000,
    })
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_messages WHERE session_id = ${sqlUuid(sessionId)} AND author_role = 'trainee'`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT count(*) FROM training_session_feedback WHERE session_id = ${sqlUuid(sessionId)}`,
        ),
      ).toBe('1')
      expect(
        dbQuery(
          `SELECT kind || ':' || count(*) FROM training_generation_provenance WHERE session_id = ${sqlUuid(sessionId)} GROUP BY kind ORDER BY kind`,
        ),
      ).toBe(['client_reply:1', 'rubric:1'].join('\n'))
    }
  })

  test('new production surfaces return real, empty, or 503 contracts with auth and workspace scoping', async ({
    page,
    context,
  }) => {
    test.setTimeout(300_000)
    if (!ADMIN_TOKEN || !SECOND_WORKSPACE_ADMIN_TOKEN) {
      throw new Error(
        'Fixture tokens with admin identities (indices 2 and 5) are required for the production-surface smoke',
      )
    }
    await ensureDoubleRunning(DOUBLE_MODEL)
    await context.setExtraHTTPHeaders({ 'X-Forwarded-For': '198.18.41.6' })
    await setAuthCookie(context, TRAINEE_TOKEN)
    const created = await createSession(page, SCENARIO_ID)
    const sessionId = created.sessionId
    const sent = await sendTraineeMessage(
      page,
      sessionId,
      'I hear that the meeting feels overwhelming for you.',
    )

    const observedStatuses: number[] = []
    const expectStatus = (
      response: ApiResponse<unknown>,
      expected: number,
      label: string,
    ): void => {
      observedStatuses.push(response.status)
      expect(response.status, label).toBe(expected)
      expect(response.status, `${label} must not return 410`).not.toBe(410)
    }
    const trainee = <T>(path: string, init: RequestInit = {}) =>
      apiRequest<T>(TRAINEE_TOKEN, path, init)
    const admin = <T>(path: string, init: RequestInit = {}) =>
      apiRequest<T>(ADMIN_TOKEN, path, init)
    const secondAdmin = <T>(path: string, init: RequestInit = {}) =>
      apiRequest<T>(SECOND_WORKSPACE_ADMIN_TOKEN, path, init)
    const anonymous = <T>(path: string, init: RequestInit = {}) =>
      apiRequest<T>(null, path, init)

    // Analytics: real workspace-scoped data for W1, honest empty for W2.
    const analytics = await trainee<AnalyticsDashboardBody>(
      '/api/analytics/dashboard?timeRange=30d',
    )
    expectStatus(analytics, 200, 'analytics W1')
    expect(analytics.body.workspaceId).toBe(W1_WORKSPACE_ID)
    expect(analytics.body.cohort.sessionCount).toBeGreaterThanOrEqual(1)
    expect(analytics.body.cohort.messageCount).toBeGreaterThanOrEqual(3)
    expect(analytics.headers.get('cache-control')).toContain('no-store')
    const analyticsW2 = await secondAdmin<AnalyticsDashboardBody>(
      '/api/analytics/dashboard',
    )
    expectStatus(analyticsW2, 200, 'analytics W2')
    expect(analyticsW2.body.workspaceId).toBe(W2_WORKSPACE_ID)
    expect(analyticsW2.body.cohort.sessionCount).toBe(0)
    expect(analyticsW2.body.bias.totalAnalyses).toBe(0)
    expectStatus(
      await anonymous('/api/analytics/dashboard'),
      401,
      'analytics unauthenticated',
    )
    const analyticsBad = await trainee<ApiErrorBody>(
      '/api/analytics/dashboard?timeRange=decade',
    )
    expectStatus(analyticsBad, 400, 'analytics invalid query')
    expect(analyticsBad.body.code).toBe('invalid-query-params')

    // Security events: admin-only and workspace-scoped.
    expectStatus(
      await anonymous('/api/security/events'),
      401,
      'security events unauthenticated',
    )
    expectStatus(
      await trainee('/api/security/events'),
      403,
      'security events non-admin',
    )
    const eventsW1 = await admin<SecurityEventsBody>(
      '/api/security/events?limit=50',
    )
    expectStatus(eventsW1, 200, 'security events W1')
    expect(eventsW1.body.stats.total).toBeGreaterThan(0)
    expect(eventsW1.body.events.length).toBeGreaterThan(0)
    expect(
      eventsW1.body.events.some((event) => event.id === W2_SEEDED_AUDIT_ID),
    ).toBe(false)
    const eventsW2 = await secondAdmin<SecurityEventsBody>(
      '/api/security/events?limit=50',
    )
    expectStatus(eventsW2, 200, 'security events W2')
    expect(
      eventsW2.body.events.some((event) => event.id === W2_SEEDED_AUDIT_ID),
    ).toBe(true)
    expect(
      eventsW2.body.events.some((event) => event.id === W1_SEEDED_AUDIT_ID),
    ).toBe(false)
    expect(eventsW2.body.stats.bySeverity['high']).toBeGreaterThanOrEqual(1)
    expectStatus(
      await admin('/api/security/events?severity=urgent'),
      400,
      'security events invalid query',
    )

    // Bias metrics: real workspace-scoped aggregate (honest zero) + Prometheus.
    expectStatus(
      await anonymous('/api/bias-detection/metrics'),
      401,
      'bias metrics unauthenticated',
    )
    const bias = await trainee<BiasMetricsBody>(
      '/api/bias-detection/metrics?format=json&aggregation=summary',
    )
    expectStatus(bias, 200, 'bias metrics W1')
    expect(bias.body.meta.workspaceScoped).toBe(true)
    expect(bias.body.meta.latencyScope).toBe('isolate')
    expect(bias.body.latency.scope).toBe('isolate')
    expect(bias.body.aggregates.totalAnalyses).toBe(0)
    expect(bias.body.aggregates.alertsTriggered).toBe(0)
    expect(bias.body.aggregates.alertLevels).toEqual({
      low: 0,
      medium: 0,
      high: 0,
      critical: 0,
    })
    const biasPrometheus = await admin(
      '/api/bias-detection/metrics?format=prometheus',
    )
    expectStatus(biasPrometheus, 200, 'bias metrics prometheus')
    expect(biasPrometheus.headers.get('content-type')).toContain('text/plain')
    expect(biasPrometheus.text).toContain(
      'bias_detection_workspace_analyses_total 0',
    )
    expectStatus(
      await trainee('/api/bias-detection/metrics?format=xml'),
      400,
      'bias metrics invalid format',
    )

    // Conversation export: owned session exports 3 messages, download requires
    // the header token, foreign/unknown ids are 404.
    expectStatus(
      await anonymous('/api/export/conversation', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ sessionId }),
      }),
      401,
      'conversation export unauthenticated',
    )
    expectStatus(
      await trainee('/api/export/conversation', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ sessionId: 'not-a-uuid' }),
      }),
      400,
      'conversation export invalid session id',
    )
    expectStatus(
      await trainee('/api/export/conversation', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ sessionId: FOREIGN_W3_SESSION_ID }),
      }),
      404,
      'conversation export foreign session',
    )
    const exportCreated = await trainee<ExportCreateBody>(
      '/api/export/conversation',
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ sessionId }),
      },
    )
    expectStatus(exportCreated, 201, 'conversation export create')
    expect(exportCreated.body.exportId).toMatch(UUID_PATTERN)
    expect(exportCreated.body.downloadUrl).toBe(
      `/api/export/download/${exportCreated.body.exportId}`,
    )
    expect(exportCreated.body.downloadToken.length).toBeGreaterThan(0)
    expect(exportCreated.headers.get('x-export-token')).toBe(
      exportCreated.body.downloadToken,
    )
    expect(exportCreated.body.counts).toEqual({
      messages: 3,
      traineeMessages: 1,
      clientMessages: 2,
    })
    const exportId = exportCreated.body.exportId
    const exportToken = exportCreated.body.downloadToken
    const queryToken = await trainee<ApiErrorBody>(
      `/api/export/download/${exportId}?token=${encodeURIComponent(exportToken)}`,
    )
    expectStatus(queryToken, 400, 'export download query token')
    expect(queryToken.body.code).toBe('token-in-query')
    const wrongToken = await trainee<ApiErrorBody>(
      `/api/export/download/${exportId}`,
      { headers: { 'x-export-token': 'wrong-token' } },
    )
    expectStatus(wrongToken, 403, 'export download wrong token')
    expect(wrongToken.body.code).toBe('invalid-export-token')
    expectStatus(
      await trainee(
        '/api/export/download/00000000-0000-4000-8000-00000000dead',
      ),
      404,
      'export download unknown id',
    )
    expectStatus(
      await secondAdmin(`/api/export/download/${exportId}`, {
        headers: { 'x-export-token': exportToken },
      }),
      404,
      'export download foreign workspace',
    )
    const exportDownload = await trainee<ExportDownloadBody>(
      `/api/export/download/${exportId}`,
      { headers: { 'x-export-token': exportToken } },
    )
    expectStatus(exportDownload, 200, 'export download owned')
    expect(exportDownload.body.metadata.counts).toEqual({
      messages: 3,
      traineeMessages: 1,
      clientMessages: 2,
    })
    expect(exportDownload.body.session.id).toBe(sessionId)
    expect(exportDownload.body.messages).toHaveLength(3)
    expect(exportDownload.body.messages.map((message) => message.id)).toContain(
      sent.messageId,
    )
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT workspace_id || '|' || status || '|' || format || '|' || array_to_string(data_types, ',') || '|' || content_type FROM data_exports WHERE id = ${sqlUuid(exportId)}`,
        ),
      ).toBe(
        `${W1_WORKSPACE_ID}|completed|json|session_messages|application/json; charset=utf-8`,
      )
      expect(
        dbQuery(
          `SELECT length(file_sha256) || '|' || (file_size_bytes > 0)::text FROM data_exports WHERE id = ${sqlUuid(exportId)}`,
        ),
      ).toBe('64|true')
    }

    // Readiness: admin-only runtime probes over the migrated database.
    expectStatus(
      await anonymous('/api/v1/production-readiness'),
      401,
      'readiness unauthenticated',
    )
    expectStatus(
      await trainee('/api/v1/production-readiness'),
      403,
      'readiness non-admin',
    )
    const readiness = await admin<ReadinessBody>('/api/v1/production-readiness')
    expectStatus(readiness, 200, 'readiness admin')
    expect(readiness.body.status).toBe('ready')
    expect(readiness.body.probes.database.status).toBe('ok')
    expect(readiness.body.probes.schemaMigrations.status).toBe('ok')
    expect(
      readiness.body.probes.schemaMigrations.appliedCount ?? 0,
    ).toBeGreaterThanOrEqual(40)
    expect(
      readiness.body.probes.environment.variables.some(
        (variable) =>
          variable.name === 'TRAINING_LLM_BASE_URL' && variable.present,
      ),
    ).toBe(true)
    expect(JSON.stringify(readiness.body)).not.toContain('"fs"')

    // Clinical validity: honest empty reads; runner unconfigured -> 503.
    expectStatus(
      await anonymous('/api/dashboard/clinical-validity'),
      401,
      'clinical validity unauthenticated',
    )
    const clinicalW1 = await trainee<ClinicalValidityBody>(
      '/api/dashboard/clinical-validity',
    )
    expectStatus(clinicalW1, 200, 'clinical validity W1')
    expect(clinicalW1.body.latestRun).toBeNull()
    expect(clinicalW1.body.runs).toEqual([])
    const clinicalW2 = await secondAdmin<ClinicalValidityBody>(
      '/api/dashboard/clinical-validity',
    )
    expectStatus(clinicalW2, 200, 'clinical validity W2')
    expect(clinicalW2.body.latestRun).toBeNull()
    expect(clinicalW2.body.runs).toEqual([])
    const clinicalRunTrainee = await trainee<ApiErrorBody>(
      '/api/dashboard/clinical-validity/runs',
      { method: 'POST', headers: jsonHeaders, body: '{}' },
    )
    expectStatus(clinicalRunTrainee, 503, 'clinical validity enqueue')
    expect(clinicalRunTrainee.body.code).toBe(
      'CLINICAL_VALIDITY_RUNNER_NOT_CONFIGURED',
    )
    expect(clinicalRunTrainee.headers.get('retry-after')).toBe('1')
    const clinicalRunAdmin = await admin<ApiErrorBody>(
      '/api/dashboard/clinical-validity/runs',
      { method: 'POST', headers: jsonHeaders, body: '{}' },
    )
    expectStatus(clinicalRunAdmin, 503, 'clinical validity enqueue admin')
    expect(clinicalRunAdmin.body.code).toBe(
      'CLINICAL_VALIDITY_RUNNER_NOT_CONFIGURED',
    )
    if (DB_NAME) {
      expect(dbQuery('SELECT count(*) FROM clinical_validity_runs')).toBe('0')
    }

    // Backup: configured local target, real enqueue row, workspace-scoped.
    expectStatus(
      await anonymous('/api/security/backup'),
      401,
      'backup unauthenticated',
    )
    expectStatus(await trainee('/api/security/backup'), 403, 'backup non-admin')
    const backupBefore = await admin<BackupListBody>('/api/security/backup')
    expectStatus(backupBefore, 200, 'backup list W1')
    expect(backupBefore.body.configured).toBe(true)
    const backupW2Before = await secondAdmin<BackupListBody>(
      '/api/security/backup',
    )
    expectStatus(backupW2Before, 200, 'backup list W2')
    expect(backupW2Before.body.configured).toBe(true)
    expect(backupW2Before.body.runs).toEqual([])
    const backupCreate = await admin<BackupCreateBody>('/api/security/backup', {
      method: 'POST',
    })
    expectStatus(backupCreate, 202, 'backup enqueue')
    expect(backupCreate.body.runId).toMatch(UUID_PATTERN)
    expect(backupCreate.body.status).toBe('queued')
    expect(backupCreate.body.run.id).toBe(backupCreate.body.runId)
    expect(backupCreate.body.run.status).toBe('queued')
    const backupAfter = await admin<BackupListBody>('/api/security/backup')
    expectStatus(backupAfter, 200, 'backup list after enqueue')
    expect(
      backupAfter.body.runs.some((run) => run.id === backupCreate.body.runId),
    ).toBe(true)
    const backupW2After = await secondAdmin<BackupListBody>(
      '/api/security/backup',
    )
    expectStatus(backupW2After, 200, 'backup list W2 after enqueue')
    expect(backupW2After.body.runs).toEqual([])
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT workspace_id || '|' || status FROM backup_runs WHERE id = ${sqlUuid(backupCreate.body.runId)}`,
        ),
      ).toBe(`${W1_WORKSPACE_ID}|queued`)
    }

    // Recovery: honest empty/unconfigured read, 503s for unavailable restore
    // capability and auth0 recovery, invalid request 400.
    expectStatus(
      await anonymous('/api/security/backup/recovery-tests'),
      401,
      'recovery unauthenticated',
    )
    expectStatus(
      await trainee('/api/security/backup/recovery-tests'),
      403,
      'recovery non-admin',
    )
    const recovery = await admin<RecoveryListBody>(
      '/api/security/backup/recovery-tests',
    )
    expectStatus(recovery, 200, 'recovery list W1')
    expect(recovery.body.environmentAvailable).toBe(false)
    expect(recovery.body.backupConfigured).toBe(true)
    expect(recovery.body.auth0RecoveryConfigured).toBe(false)
    expect(recovery.body.configured).toBe(false)
    expect(recovery.body.runs).toEqual([])
    const recoveryDatabase = await admin<ApiErrorBody>(
      '/api/security/backup/recovery-tests',
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ kind: 'database' }),
      },
    )
    expectStatus(recoveryDatabase, 503, 'recovery database enqueue')
    expect(recoveryDatabase.body.code).toBe(
      'RECOVERY_TEST_ENVIRONMENT_UNAVAILABLE',
    )
    expect(recoveryDatabase.headers.get('retry-after')).toBe('1')
    const recoveryAuth0 = await admin<ApiErrorBody>(
      '/api/security/backup/recovery-tests',
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ kind: 'auth0_config' }),
      },
    )
    expectStatus(recoveryAuth0, 503, 'recovery auth0 enqueue')
    expect(recoveryAuth0.body.code).toBe('AUTH0_RECOVERY_NOT_CONFIGURED')
    expect(recoveryAuth0.headers.get('retry-after')).toBe('1')
    const recoveryBad = await admin<ApiErrorBody>(
      '/api/security/backup/recovery-tests',
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ kind: 'bogus' }),
      },
    )
    expectStatus(recoveryBad, 400, 'recovery invalid request')
    expect(recoveryBad.body.code).toBe('RECOVERY_TEST_INVALID_REQUEST')
    if (DB_NAME) {
      expect(dbQuery('SELECT count(*) FROM recovery_test_runs')).toBe('0')
    }

    // Multimodal HTTP flow: upload -> transcribe -> fuse with local doubles.
    const audioBytes = new TextEncoder().encode(
      'RIFF$\x00\x00\x00WAVEfmt synthetic validation audio\n',
    )
    const audioSha = sha256Hex(Buffer.from(audioBytes))
    const buildAudioForm = (
      audioSessionId: string,
      filename: string,
      bytes: Uint8Array = audioBytes,
    ): FormData => {
      const form = new FormData()
      form.append(
        'file',
        new Blob([new Uint8Array(bytes)], { type: 'audio/wav' }),
        filename,
      )
      form.append('sessionId', audioSessionId)
      return form
    }
    expectStatus(
      await anonymous('/api/pixel/multimodal/uploads', {
        method: 'POST',
        body: buildAudioForm(sessionId, 'validation.wav'),
      }),
      401,
      'multimodal upload unauthenticated',
    )
    expectStatus(
      await trainee('/api/pixel/multimodal/uploads', {
        method: 'POST',
        body: buildAudioForm(FOREIGN_W3_SESSION_ID, 'validation.wav'),
      }),
      404,
      'multimodal upload foreign session',
    )
    const upload = await trainee<UploadBody>('/api/pixel/multimodal/uploads', {
      method: 'POST',
      body: buildAudioForm(sessionId, 'validation.wav'),
    })
    expectStatus(upload, 201, 'multimodal upload')
    expect(upload.body.recordingId).toMatch(UUID_PATTERN)
    expect(upload.body.status).toBe('uploaded')
    expect(upload.body.recording.workspaceId).toBe(W1_WORKSPACE_ID)
    expect(upload.body.recording.sessionId).toBe(sessionId)
    expect(upload.body.recording.sha256).toBe(audioSha)
    expect(upload.body.recording.sizeBytes).toBe(audioBytes.length)
    expect(upload.body.recording.mimeType).toBe('audio/wav')
    const recordingId = upload.body.recordingId

    expectStatus(
      await anonymous('/api/pixel/multimodal/recordings'),
      401,
      'recordings list unauthenticated',
    )
    const recordingsW1 = await trainee<RecordingsBody>(
      `/api/pixel/multimodal/recordings?sessionId=${sessionId}`,
    )
    expectStatus(recordingsW1, 200, 'recordings list W1')
    expect(
      recordingsW1.body.recordings.some(
        (recording) => recording.id === recordingId,
      ),
    ).toBe(true)
    expect(
      recordingsW1.body.recordings.every(
        (recording) => recording.workspaceId === W1_WORKSPACE_ID,
      ),
    ).toBe(true)
    const recordingsW2 = await secondAdmin<RecordingsBody>(
      '/api/pixel/multimodal/recordings',
    )
    expectStatus(recordingsW2, 200, 'recordings list W2')
    expect(recordingsW2.body.recordings).toEqual([])

    const fuseEarly = await trainee<ApiErrorBody>(
      `/api/pixel/multimodal/recordings/${recordingId}/fuse`,
      { method: 'POST' },
    )
    expectStatus(fuseEarly, 409, 'multimodal fuse before transcription')
    expect(fuseEarly.body.code).toBe('TRANSCRIPTION_REQUIRED')

    const transcribe = await trainee<TranscribeBody>(
      `/api/pixel/multimodal/recordings/${recordingId}/transcribe`,
      { method: 'POST' },
    )
    expectStatus(transcribe, 200, 'multimodal transcribe')
    expect(transcribe.body.status).toBe('completed')
    const transcriptText = transcribe.body.transcription.fullText
    expect(transcriptText).toBe(`Synthetic validation transcript ${audioSha}`)
    expect(transcribe.body.transcription.language).toBe('en')
    expect(transcribe.body.transcription.overallConfidence).toBe(0.9)
    expect(transcribe.body.transcription.provider).toBe('openai-compatible')
    expect(transcribe.body.transcription.modelName).toBe('whisper-1')

    const fuse = await trainee<FusionBody>(
      `/api/pixel/multimodal/recordings/${recordingId}/fuse`,
      { method: 'POST' },
    )
    expectStatus(fuse, 200, 'multimodal fuse')
    expect(fuse.body.recordingId).toBe(recordingId)
    expect(fuse.body.fusion.workspaceId).toBe(W1_WORKSPACE_ID)
    expect(fuse.body.fusion.sessionId).toBe(sessionId)
    const transcriptDigest = createHash('sha256')
      .update(transcriptText, 'utf8')
      .digest()
    const expectedEmotions = ['sadness', 'anxiety', 'neutral'].map(
      (label, index) => ({
        label,
        score: Number((transcriptDigest[index] / 255).toFixed(2)),
      }),
    )
    expect(fuse.body.fusion.textEmotion).toEqual({ emotions: expectedEmotions })
    expect(fuse.body.fusion.fusedEmotion).toEqual({
      emotions: expectedEmotions,
    })
    expect(fuse.body.fusion.audioEmotion).toBeNull()
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT status || '|' || workspace_id || '|' || sha256 FROM audio_recordings WHERE id = ${sqlUuid(recordingId)}`,
        ),
      ).toBe(`completed|${W1_WORKSPACE_ID}|${audioSha}`)
      expect(
        dbQuery(
          `SELECT status || '|' || provider || '|' || model_name || '|' || full_text FROM transcriptions WHERE audio_recording_id = ${sqlUuid(recordingId)} AND status = 'completed'`,
        ),
      ).toBe(`completed|openai-compatible|whisper-1|${transcriptText}`)
      expect(
        dbQuery(
          `SELECT audio_recording_id || '|' || jsonb_array_length(text_emotion->'emotions') || '|' || jsonb_array_length(fused_emotion->'emotions') FROM multimodal_fusion_results WHERE id = ${sqlUuid(fuse.body.fusionId)}`,
        ),
      ).toBe(`${recordingId}|3|3`)
      expect(
        dbQuery(
          `SELECT count(*) FROM audit_logs WHERE action = 'MULTIMODAL_FUSION_COMPLETED' AND resource_id = ${sqlLiteral(fuse.body.fusionId)}`,
        ),
      ).toBe('1')
    }

    // Retryable 503s when the configured local doubles are unavailable.
    const uploadRetry = await trainee<UploadBody>(
      '/api/pixel/multimodal/uploads',
      {
        method: 'POST',
        body: buildAudioForm(sessionId, 'validation-retry.wav'),
      },
    )
    expectStatus(uploadRetry, 201, 'multimodal second upload')
    const retryRecordingId = uploadRetry.body.recordingId
    expect(retryRecordingId).not.toBe(recordingId)
    try {
      await stopDouble(DOUBLE_STT)
      const transcribeUnavailable = await trainee<ApiErrorBody>(
        `/api/pixel/multimodal/recordings/${retryRecordingId}/transcribe`,
        { method: 'POST' },
      )
      expectStatus(
        transcribeUnavailable,
        503,
        'multimodal transcribe unavailable',
      )
      expect(transcribeUnavailable.body.code).toBe('STT_UNAVAILABLE')
      expect(transcribeUnavailable.headers.get('retry-after')).toBe('1')
      if (DB_NAME) {
        expect(
          dbQuery(
            `SELECT status || '|' || error_code FROM transcriptions WHERE audio_recording_id = ${sqlUuid(retryRecordingId)} AND status = 'failed'`,
          ),
        ).toBe('failed|STT_UNAVAILABLE')
      }
    } finally {
      await ensureDoubleRunning(DOUBLE_STT)
    }
    const transcribeRetry = await trainee<TranscribeBody>(
      `/api/pixel/multimodal/recordings/${retryRecordingId}/transcribe`,
      { method: 'POST' },
    )
    expectStatus(transcribeRetry, 200, 'multimodal transcribe retry')
    expect(transcribeRetry.body.status).toBe('completed')
    try {
      await stopDouble(DOUBLE_TEXT_EMOTION)
      const fuseUnavailable = await trainee<ApiErrorBody>(
        `/api/pixel/multimodal/recordings/${retryRecordingId}/fuse`,
        { method: 'POST' },
      )
      expectStatus(fuseUnavailable, 503, 'multimodal fuse unavailable')
      expect(fuseUnavailable.body.code).toBe('TEXT_EMOTION_UNAVAILABLE')
      expect(fuseUnavailable.headers.get('retry-after')).toBe('1')
      if (DB_NAME) {
        expect(
          dbQuery(
            `SELECT count(*) FROM multimodal_fusion_results WHERE audio_recording_id = ${sqlUuid(retryRecordingId)}`,
          ),
        ).toBe('0')
      }
    } finally {
      await ensureDoubleRunning(DOUBLE_TEXT_EMOTION)
    }
    const fuseRetry = await trainee<FusionBody>(
      `/api/pixel/multimodal/recordings/${retryRecordingId}/fuse`,
      { method: 'POST' },
    )
    expectStatus(fuseRetry, 200, 'multimodal fuse retry')
    expect(fuseRetry.body.recordingId).toBe(retryRecordingId)
    expect(
      (fuseRetry.body.fusion.textEmotion as { emotions?: unknown[] }).emotions,
    ).toHaveLength(3)
    if (DB_NAME) {
      expect(
        dbQuery(
          `SELECT count(*) FROM multimodal_fusion_results WHERE audio_recording_id = ${sqlUuid(retryRecordingId)}`,
        ),
      ).toBe('1')
    }

    // Removed websocket route answers 404, never 410.
    expectStatus(
      await anonymous('/api/ws/pixel/multimodal-stream'),
      404,
      'removed multimodal websocket GET',
    )
    expectStatus(
      await anonymous('/api/ws/pixel/multimodal-stream', { method: 'POST' }),
      404,
      'removed multimodal websocket POST',
    )
    expect(observedStatuses).not.toContain(410)
  })
})
