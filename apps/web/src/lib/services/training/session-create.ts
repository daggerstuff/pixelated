/**
 * POST /api/training/sessions — create a synthetic training session.
 *
 * One transaction writes the session row, the scenario's opening client turn,
 * and the strict audit event. It also writes the journey event when that table
 * is available. An idempotency key maps to a deterministic UUIDv8 session id,
 * so a replay returns the existing session without repeating any writes.
 */
import { writeAuditEventStrict } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { canUseTraineeJourney } from '@/lib/auth/training-roles'
import { isDatabaseUnavailableError, transaction } from '@/lib/db'
import {
  loadScenarioCatalog,
  selectScenario,
  type ApprovedScenario,
  type ScenarioCatalogSnapshot,
} from '@/lib/training/catalog'

import {
  journeyEventsTableExists,
  writeJourneyEventStrict,
  writeOpeningClientTurnJourneyEvent,
} from './journey-events'
import {
  TrainingDataDeadlineExceededError,
  TRAINING_DATA_DEADLINE_MS,
  withDeadline,
} from './session-api'
import {
  deriveDeterministicUuidV8,
  jsonResponse,
  resolveTrainingActor,
  RETRY_AFTER_SECONDS,
  toIsoTimestamp,
} from './session-http'

type ApprovedCatalog = Extract<ScenarioCatalogSnapshot, { status: 'approved' }>

export type ScenarioResolution =
  | {
      readonly status: 'approved'
      readonly scenario: ApprovedScenario
      readonly catalog: ApprovedCatalog
    }
  | { readonly status: 'catalog-not-approved'; readonly reason: string }
  | { readonly status: 'scenario-not-found' }

export const resolveScenarioForCreation = (
  catalog: ScenarioCatalogSnapshot,
  scenarioId: string | null | undefined,
): ScenarioResolution => {
  if (catalog.status !== 'approved') {
    return { status: 'catalog-not-approved', reason: catalog.reason }
  }
  const scenario = selectScenario(catalog, scenarioId)
  if (!scenario) return { status: 'scenario-not-found' }
  return { status: 'approved', scenario, catalog }
}

class RequestInputError extends Error {
  readonly code: string
  constructor(message: string, code: string) {
    super(message)
    this.name = 'RequestInputError'
    this.code = code
  }
}

interface CreateSessionInput {
  readonly scenarioId: string
  readonly idempotencyKey: string | null
  readonly redirect: boolean
}

const JSON_CONTENT_TYPE = /^application\/(?:[\w.+-]*\+)?json\b/i
const FORM_CONTENT_TYPE =
  /^(?:application\/x-www-form-urlencoded|multipart\/form-data)\b/i

const readStringField = (
  source: Record<string, unknown> | null,
  keys: readonly string[],
): string | null => {
  if (!source) return null
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

const hasControlCharacters = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

const validateScenarioId = (value: string | null): string => {
  if (!value) {
    throw new RequestInputError('Scenario is required', 'scenario-required')
  }
  if (value.length > 120 || hasControlCharacters(value)) {
    throw new RequestInputError('Invalid scenario id', 'invalid-scenario-id')
  }
  return value
}

const validateIdempotencyKey = (value: string | null): string | null => {
  if (value === null) return null
  const trimmed = value.trim()
  if (trimmed === '') {
    throw new RequestInputError(
      'Invalid idempotency key',
      'invalid-idempotency-key',
    )
  }
  if (trimmed.length > 200 || hasControlCharacters(trimmed)) {
    throw new RequestInputError(
      'Invalid idempotency key',
      'invalid-idempotency-key',
    )
  }
  return trimmed
}

const parseCreateSessionInput = async (
  request: Request,
): Promise<CreateSessionInput> => {
  const url = new URL(request.url)
  const contentType = request.headers.get('content-type') ?? ''
  const isJson = JSON_CONTENT_TYPE.test(contentType)
  const isForm = FORM_CONTENT_TYPE.test(contentType)
  const headerKey =
    request.headers.get('idempotency-key') ??
    request.headers.get('x-idempotency-key')

  let scenarioId: string | null = null
  let bodyKey: string | null = null

  if (isJson) {
    let payload: unknown
    try {
      payload = await request.json()
    } catch {
      throw new RequestInputError('Invalid JSON body', 'invalid-json')
    }
    if (
      typeof payload !== 'object' ||
      payload === null ||
      Array.isArray(payload)
    ) {
      throw new RequestInputError('Invalid JSON body', 'invalid-json')
    }
    const record = payload as Record<string, unknown>
    scenarioId = readStringField(record, [
      'scenario',
      'scenarioId',
      'scenario_id',
    ])
    bodyKey = readStringField(record, ['idempotencyKey', 'idempotency_key'])
  } else if (isForm) {
    let form: FormData
    try {
      form = await request.formData()
    } catch {
      throw new RequestInputError('Invalid form body', 'invalid-form')
    }
    const record: Record<string, unknown> = {}
    for (const [key, value] of form.entries()) {
      if (typeof value === 'string') record[key] = value
    }
    scenarioId = readStringField(record, [
      'scenario',
      'scenarioId',
      'scenario_id',
    ])
    bodyKey = readStringField(record, ['idempotencyKey', 'idempotency_key'])
  }

  scenarioId = scenarioId ?? url.searchParams.get('scenario')
  const idempotencyKey = validateIdempotencyKey(headerKey ?? bodyKey)
  const accept = request.headers.get('accept') ?? ''
  const wantsHtml =
    accept.includes('text/html') && !accept.includes('application/json')

  return {
    scenarioId: validateScenarioId(scenarioId),
    idempotencyKey,
    redirect: isForm || (wantsHtml && !isJson),
  }
}

export const buildSessionContext = (
  scenario: ApprovedScenario,
  catalog: Extract<ScenarioCatalogSnapshot, { status: 'approved' }>,
  scenarioVersionOverride?: string,
): Record<string, unknown> => ({
  practice: true,
  synthetic: true,
  scenarioId: scenario.id,
  scenarioVersion: scenarioVersionOverride ?? catalog.approval.version,
  difficultyLevel: scenario.difficulty,
  disclaimer: scenario.disclaimer,
  clientProfile: {
    name: scenario.profile.name,
    age: scenario.profile.age,
    gender: scenario.profile.gender,
    personalityType: scenario.profile.personalityType,
    presentingProblem: scenario.profile.presentingProblem,
    triggers: [...scenario.profile.triggers],
    strengths: [...scenario.profile.strengths],
  },
})

type SessionRow = {
  id: string
  scenario_id: string | null
  scenario_version: string | null
  attempt_number: number
  parent_session_id: string | null
  state: string | null
  created_at: Date
}

type OpeningMessageRow = {
  id: string
  content: string
  author_role: string
  scenario_turn_index: number | null
  reply_rule_id: string | null
  created_at: Date
}

const INSERT_SESSION_SQL = `INSERT INTO sessions
  (id, therapist_id, workspace_id, session_type, context, state,
   scenario_id, scenario_version, attempt_number, parent_session_id)
VALUES ($1, $2, $3, 'training', $4::jsonb, 'active', $5, $6, 1, NULL)
ON CONFLICT (id) DO NOTHING
RETURNING id, scenario_id, scenario_version, attempt_number,
          parent_session_id, state, created_at`

const INSERT_OPENING_MESSAGE_SQL = `INSERT INTO training_session_messages
  (id, session_id, therapist_id, content, author_role, scenario_turn_index, reply_rule_id)
VALUES ($1, $2, $3, $4, 'client', 0, NULL)
ON CONFLICT (id) DO NOTHING
RETURNING id, content, author_role, scenario_turn_index, reply_rule_id, created_at`

const SELECT_EXISTING_SESSION_SQL = `SELECT id, scenario_id, scenario_version,
       attempt_number, parent_session_id, state, created_at
FROM sessions
WHERE id = $1 AND therapist_id = $2 AND workspace_id = $3
LIMIT 1`

const SELECT_OPENING_MESSAGE_SQL = `SELECT id, content, author_role,
       scenario_turn_index, reply_rule_id, created_at
FROM training_session_messages
WHERE session_id = $1 AND therapist_id = $2 AND author_role = 'client'
ORDER BY created_at ASC, id ASC
LIMIT 1`

const handleCreateSession = async (request: Request): Promise<Response> => {
  const session = await getSession(request)
  if (!session) {
    return jsonResponse({ error: 'Authentication required' }, 401)
  }

  let input: CreateSessionInput
  try {
    input = await parseCreateSessionInput(request)
  } catch (error: unknown) {
    if (error instanceof RequestInputError) {
      return jsonResponse({ error: error.message, code: error.code }, 400)
    }
    throw error
  }

  try {
    const actor = await resolveTrainingActor(session.user)
    if (!actor) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!canUseTraineeJourney(actor.role)) {
      return jsonResponse(
        { error: 'Trainee journey access required', code: 'forbidden-role' },
        403,
      )
    }

    const catalog = loadScenarioCatalog()
    const resolution = resolveScenarioForCreation(catalog, input.scenarioId)
    if (resolution.status === 'catalog-not-approved') {
      return jsonResponse(
        {
          error: 'Scenario catalog is not approved',
          code: 'scenario-catalog-not-approved',
        },
        404,
      )
    }
    if (resolution.status === 'scenario-not-found') {
      return jsonResponse(
        { error: 'Scenario not found', code: 'scenario-not-found' },
        404,
      )
    }

    const { scenario, catalog: approvedCatalog } = resolution
    const scenarioVersion = approvedCatalog.approval.version
    const sessionId = input.idempotencyKey
      ? await deriveDeterministicUuidV8('training-session:v1', [
          actor.workspaceId,
          actor.userId,
          input.idempotencyKey,
        ])
      : crypto.randomUUID()
    const openingMessageId = await deriveDeterministicUuidV8(
      'training-session-opening:v1',
      [sessionId, '0', scenario.openingClientTurn.content],
    )
    const context = buildSessionContext(scenario, approvedCatalog)

    const result = await transaction(async (client) => {
      const inserted = await client.query<SessionRow>(INSERT_SESSION_SQL, [
        sessionId,
        actor.userId,
        actor.workspaceId,
        JSON.stringify(context),
        scenario.id,
        scenarioVersion,
      ])
      const insertedSession = inserted.rows[0]
      if (insertedSession) {
        const opening = await client.query<OpeningMessageRow>(
          INSERT_OPENING_MESSAGE_SQL,
          [
            openingMessageId,
            sessionId,
            actor.userId,
            scenario.openingClientTurn.content,
          ],
        )
        const metadata = {
          sessionId,
          scenarioId: scenario.id,
          scenarioVersion,
          attemptNumber: 1,
        }
        await writeAuditEventStrict(
          {
            action: 'TRAINING_SESSION_CREATED',
            userId: actor.userId,
            workspaceId: actor.workspaceId,
            severity: 'LOW',
            resourceType: 'training_session',
            resourceId: sessionId,
            status: 'success',
            metadata,
          },
          client,
        )
        if (await journeyEventsTableExists(client)) {
          await writeJourneyEventStrict(
            {
              eventType: 'TRAINING_SESSION_CREATED',
              sessionId,
              workspaceId: actor.workspaceId,
              actorUserId: actor.userId,
              messageId: openingMessageId,
              metadata,
            },
            client,
          )
          await writeOpeningClientTurnJourneyEvent(client, {
            sessionId,
            workspaceId: actor.workspaceId,
            actorUserId: actor.userId,
            messageId: openingMessageId,
          })
        }
        return {
          created: true,
          session: insertedSession,
          openingMessage: opening.rows[0] ?? null,
        }
      }

      const existing = await client.query<SessionRow>(
        SELECT_EXISTING_SESSION_SQL,
        [sessionId, actor.userId, actor.workspaceId],
      )
      const existingSession = existing.rows[0]
      if (!existingSession) {
        throw new Error('Idempotent session replay could not be resolved')
      }
      const existingMessage = await client.query<OpeningMessageRow>(
        SELECT_OPENING_MESSAGE_SQL,
        [existingSession.id, actor.userId],
      )
      return {
        created: false,
        session: existingSession,
        openingMessage: existingMessage.rows[0] ?? null,
      }
    })

    const responseScenarioId = result.session.scenario_id ?? scenario.id
    const responseScenarioVersion =
      result.session.scenario_version ?? scenarioVersion
    const responseScenario =
      selectScenario(approvedCatalog, responseScenarioId) ?? scenario

    const body = {
      sessionId: result.session.id,
      scenarioId: responseScenarioId,
      scenarioVersion: responseScenarioVersion,
      attemptNumber: result.session.attempt_number,
      parentSessionId: result.session.parent_session_id ?? null,
      state: result.session.state ?? 'active',
      createdAt: toIsoTimestamp(result.session.created_at),
      idempotentReplay: !result.created,
      scenario: {
        id: responseScenario.id,
        version: responseScenarioVersion,
        title: responseScenario.title,
        difficulty: responseScenario.difficulty,
        description: responseScenario.description,
        disclaimer: responseScenario.disclaimer,
        contentClass: approvedCatalog.contentClass,
        clinicalClaim: approvedCatalog.clinicalClaim,
        approval: approvedCatalog.approval,
      },
      openingMessage: result.openingMessage
        ? {
            id: result.openingMessage.id,
            content: result.openingMessage.content,
            authorRole: result.openingMessage.author_role,
            scenarioTurnIndex: result.openingMessage.scenario_turn_index ?? 0,
            replyRuleId: result.openingMessage.reply_rule_id ?? null,
            createdAt: toIsoTimestamp(result.openingMessage.created_at),
          }
        : null,
    }

    if (input.redirect) {
      return new Response(null, {
        status: 303,
        headers: {
          'Location': `/training/session/${result.session.id}`,
          'Cache-Control': 'no-store',
        },
      })
    }

    return jsonResponse(body, 201, { 'Cache-Control': 'no-store' })
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Training session database unavailable')
      return jsonResponse(
        { error: 'Training session temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error creating training session:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const createTrainingSessionResponse = async (
  request: Request,
): Promise<Response> => {
  try {
    return await withDeadline(
      handleCreateSession(request),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      console.error('Training session creation deadline exceeded')
      return jsonResponse(
        { error: 'Training session temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }
    throw error
  }
}
