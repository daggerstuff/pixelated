/**
 * Cohort metrics reconciliation for the L05 truth check.
 */
import {
  CANONICAL_EVENT_TYPES,
  COHORT_DAILY_SQL,
  COHORT_EVENT_COUNTS_SQL,
  COHORT_FACTS_SQL,
  COHORT_SOURCE_COUNTS_SQL,
  requireToken,
  stableStringify,
  toCount,
} from './reconcile-l05-common.mjs'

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

export { reconcileCohort }
