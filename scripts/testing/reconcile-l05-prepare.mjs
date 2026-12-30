/**
 * Journey and export preparation step for the L05 reconciliation.
 */
import { randomUUID } from 'node:crypto'

import { requireToken, stableStringify } from './reconcile-l05-common.mjs'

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

export { prepareJourneyAndExport }
