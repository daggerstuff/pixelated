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
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'
import type { BrowserContext, Locator, Page } from '@playwright/test'

const BASE_URL = process.env['BASE_URL'] ?? 'http://127.0.0.1:18735'
const SCENARIO_ID = 'synthetic-meeting-discomfort'
const SESSION_PATH_PATTERN = /^\/training\/session\/[0-9a-f-]{36}$/i
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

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
  readonly clientReplyText: string
}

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
  expect(payload.clientReply).not.toBeNull()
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
  expect(payload.clientReply?.content).toBe(clientReplyText)
  return { messageId: payload.id, clientReplyText }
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
    expect(firstMessage.clientReplyText.length).toBeGreaterThan(0)
    expect(secondMessage.clientReplyText.length).toBeGreaterThan(0)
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
})
