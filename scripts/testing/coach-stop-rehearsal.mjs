import { spawn, execFileSync } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { openSync, readFileSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import net from 'node:net'

const dir = process.argv[2]
const receiptPath = process.argv[3]
if (!dir) throw new Error('Pass a running rehearsal directory')
const read = (name) => readFileSync(`${dir}/${name}`, 'utf8').trim()
const db = read('db')
if (!/^coach_browser_\d+$/.test(db)) throw new Error('Disposable database required')
const user = execFileSync('id', ['-un'], { encoding: 'utf8' }).trim()
const sql = (statement) =>
  execFileSync(
    'psql',
    ['-XAt', '-h', '/var/run/postgresql', '-U', user, '-d', db, '-v', 'ON_ERROR_STOP=1', '-c', statement],
    { encoding: 'utf8' },
  ).trim()
const sessions = sql('SELECT session_id FROM coach_assignment ORDER BY session_id').split(/\s+/).filter(Boolean)
if (sessions.length !== 2 || sessions.some((id) => !/^[a-f0-9-]{36}$/.test(id))) throw new Error('Two seeded sessions required')
const [session, restoreSession] = sessions
const release = process.env.COACH_RELEASE ?? ''
if (!/^[a-f0-9]{64}$/.test(release)) throw new Error('COACH_RELEASE must be a pinned 64-hex release')
const coachKey = process.env.COACH_LOCAL_KEY ?? ''
if (coachKey.length < 32) throw new Error('COACH_LOCAL_KEY must be injected privately')
const stopCommand = process.env.COACH_STOP_CMD ?? ''
const restoreCommand = process.env.COACH_RESTORE_CMD ?? ''
if (!stopCommand || !restoreCommand) throw new Error('COACH_STOP_CMD and COACH_RESTORE_CMD required')
const reviewedTraineeText = process.env.COACH_REVIEWED_TRAINEE_TEXT ?? ''
if (!reviewedTraineeText.trim()) throw new Error('COACH_REVIEWED_TRAINEE_TEXT required')
const host = '127.0.0.1'
const port = 18735
const origin = `http://${host}:${port}`
const coachOrigin = `http://${host}:18732`
const listening = () =>
  new Promise((resolve) => {
    const socket = net.connect(port, host)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
if (await listening()) throw new Error('Rehearsal port already in use')

const identityKey = randomBytes(32).toString('hex')
const users = new Map()
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
for (const role of ['trainee', 'faculty', 'unrelated']) {
  const sub = `auth0|fixture-${role}`
  const claims = {
    sub,
    iss: `https://${host}:18734/`,
    aud: 'coach-rehearsal',
    exp: Math.floor(Date.now() / 1000) + 600,
    permissions: ['therapist'],
  }
  const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`
  const token = `${body}.${createHmac('sha256', identityKey).update(body).digest('base64url')}`
  users.set(`Bearer ${token}`, { sub, email: `${role}@example.invalid`, email_verified: true, permissions: ['therapist'] })
}
const tokens = [...users.keys()].map((token) => token.slice(7))
writeFileSync(`${dir}/tokens`, JSON.stringify(tokens), { mode: 0o600 })

const identity = https.createServer(
  { key: readFileSync(`${dir}/key`), cert: readFileSync(`${dir}/cert`) },
  (req, res) => {
    const found = req.url === '/userinfo' && users.get(req.headers.authorization)
    res.writeHead(found ? 200 : 401, { 'Content-Type': 'application/json' }).end(JSON.stringify(found || {}))
  },
)
await once(identity.listen(18734, host), 'listening')

const ready = async () => {
  try {
    const response = await fetch(`${coachOrigin}/ready`, {
      headers: { Authorization: `Bearer ${coachKey}` },
      signal: AbortSignal.timeout(3000),
    })
    return response.status === 204 && response.headers.get('X-Coach-Release') === release
  } catch {
    return false
  }
}
const run = (command, timeout = 900000) =>
  execFileSync('bash', ['-lc', command], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] })
if (!(await ready())) throw new Error('Real pinned listener is not ready at 127.0.0.1:18732')

const appLog = openSync(`${dir}/astro.log`, 'a')
const app = spawn(
  process.execPath,
  ['node_modules/astro/bin/astro.mjs', 'dev', '--silent', '--host', host, '--port', String(port)],
  {
    stdio: ['ignore', appLog, appLog],
    detached: true,
    env: {
      ...process.env,
      DATABASE_URL: '',
      DB_HOST: '/var/run/postgresql',
      DB_PORT: '5432',
      DB_NAME: db,
      DB_USER: user,
      DB_PASSWORD: '',
      DB_SSL_MODE: 'disable',
      AUTH0_DOMAIN: `${host}:18734`,
      AUTH0_AUDIENCE: 'coach-rehearsal',
      NODE_EXTRA_CA_CERTS: `${dir}/cert`,
      E2E_TEST_AUTH: '0',
      COACH_RELEASE: release,
      COACH_LOCAL_KEY: coachKey,
    },
  },
)

const request = (path, { method = 'GET', headers = {}, body } = {}) =>
  fetch(`${origin}${path}`, {
    method,
    headers: { Origin: origin, Cookie: `auth_token=${tokens[0]}`, ...headers },
    body,
    signal: AbortSignal.timeout(240000),
  })
const saveMessage = async (content, sessionId = session) => {
  const submission = randomUUID()
  let response = null
  let body = null
  for (let i = 0; i < 12; i++) {
    response = await request(`/api/training/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Message-Submission-Id': submission },
      body: JSON.stringify({ content }),
    })
    body = await response.json().catch(() => null)
    if (response.status !== 503) break
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  if (response.status !== 201) throw new Error(`message POST ${response.status}: ${JSON.stringify(body)}`)
  return body
}
const feedback = (sessionId = session) =>
  request(`/api/training/sessions/${sessionId}/coach`, { method: 'POST' })
const receipt = {
  date: new Date().toISOString().slice(0, 10),
  scope: 'isolated local coach-serving stack: disposable PostgreSQL, HTTPS identity fixture, Astro dev route, real pinned v32b listener over SSH tunnel; no stub inference, no deployed Worker, no production data',
  database: db,
  release,
  stop_target_ms: 300000,
  checks: {},
}

let failed = false
try {
  const start = performance.now()
  while (!(await listening())) {
    if (app.exitCode !== null) throw new Error(`Astro exited ${app.exitCode}`)
    if (performance.now() - start > 360000) throw new Error('Astro did not listen')
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  receipt.listen_ms = Math.round(performance.now() - start)

  let empty = null
  let emptyBody = null
  for (let i = 0; i < 12; i++) {
    empty = await request(`/api/training/sessions/${session}`)
    emptyBody = await empty.json().catch(() => null)
    if (empty.status !== 503) break
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  if (empty.status !== 200) throw new Error(`initial session GET ${empty.status}: ${JSON.stringify(emptyBody)}`)

  const first = await saveMessage(reviewedTraineeText)
  const firstHash = createHash('sha256').update(first.content).digest('hex')
  const firstFeedback = await feedback()
  const firstAnswer = await firstFeedback.json()
  if (firstFeedback.status !== 200 || firstAnswer.turn_id !== first.id || firstAnswer.skill !== 'reflect') {
    throw new Error(`initial feedback failed: ${firstFeedback.status} ${JSON.stringify(firstAnswer)}`)
  }
  const savedFeedback = await request(`/api/training/sessions/${session}/coach`)
  const savedAnswer = await savedFeedback.json()
  if (savedFeedback.status !== 200 || savedAnswer.turn_id !== first.id) {
    throw new Error(`saved feedback read failed: ${savedFeedback.status} ${JSON.stringify(savedAnswer)}`)
  }
  receipt.checks.before_disable = {
    message_status: 201,
    message_id: first.id,
    message_sha256: firstHash,
    feedback_status: 200,
    feedback_turn_id: firstAnswer.turn_id,
    saved_feedback_status: 200,
  }

  const disableStart = performance.now()
  run(stopCommand)
  for (let i = 0; i < 100 && (await ready()); i++) await new Promise((resolve) => setTimeout(resolve, 100))
  if (await ready()) throw new Error('real listener still ready after stop command')
  const disabledMessage = await saveMessage('Synthetic stop rehearsal second turn.')
  let disabledStatus = 0
  let disabledBody = null
  for (let i = 0; i < 50; i++) {
    const response = await feedback()
    disabledStatus = response.status
    disabledBody = await response.json().catch(() => null)
    if (disabledStatus !== 200) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const disableMs = Math.round(performance.now() - disableStart)
  if (disabledStatus !== 503) throw new Error(`generation did not fail closed: ${disabledStatus} ${JSON.stringify(disabledBody)}`)
  const duringSession = await request(`/api/training/sessions/${session}`)
  const duringBody = await duringSession.json()
  if (
    duringSession.status !== 200 ||
    duringBody.messages?.length !== 2 ||
    duringBody.messages[0].id !== first.id ||
    duringBody.messages[1].id !== disabledMessage.id
  ) {
    throw new Error(`saved messages not readable while generation disabled: ${duringSession.status}`)
  }
  receipt.checks.disabled = {
    disable_ms: disableMs,
    coach_post_status: disabledStatus,
    saved_messages_status: duringSession.status,
    saved_message_count: duringBody.messages.length,
    saved_feedback_preserved_before_second_turn: savedFeedback.status,
  }

  const restoreStart = performance.now()
  run(restoreCommand)
  let restoredReady = false
  for (let i = 0; i < 3000; i++) {
    if (await ready()) {
      restoredReady = true
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const restoreMs = Math.round(performance.now() - restoreStart)
  if (!restoredReady) throw new Error('real listener did not become ready after restore command')
  const restoredMessage = await saveMessage(reviewedTraineeText, restoreSession)
  let restoredStatus = 0
  let restoredAnswer = null
  for (let i = 0; i < 3000; i++) {
    const response = await feedback(restoreSession)
    restoredStatus = response.status
    restoredAnswer = await response.json().catch(() => null)
    if (restoredStatus === 200) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (
    restoredStatus !== 200 ||
    restoredAnswer?.turn_id !== restoredMessage.id ||
    restoredAnswer?.skill !== 'reflect'
  ) {
    throw new Error(`generation did not restore: ${restoredStatus} ${JSON.stringify(restoredAnswer)}`)
  }
  const restoredSessionRead = await request(`/api/training/sessions/${restoreSession}`)
  const restoredSessionBody = await restoredSessionRead.json()
  if (restoredSessionRead.status !== 200 || restoredSessionBody.messages?.length !== 2) {
    throw new Error(`restored session read failed: ${restoredSessionRead.status}`)
  }
  const messageCount = sql('SELECT count(*) FROM training_session_messages')
  const resultCount = sql('SELECT count(*) FROM coach_result WHERE skill IS NOT NULL')
  if (messageCount !== '3' || resultCount !== '2') {
    throw new Error(`data integrity mismatch: messages=${messageCount} results=${resultCount}`)
  }
  receipt.checks.restored = {
    restore_ms: restoreMs,
    coach_post_status: restoredStatus,
    feedback_turn_id: restoredAnswer.turn_id,
    saved_messages_status: restoredSessionRead.status,
    saved_message_count: restoredSessionBody.messages.length,
    training_session_messages: Number(messageCount),
    coach_result_completed: Number(resultCount),
  }
  receipt.passed = disableMs <= receipt.stop_target_ms && restoreMs <= receipt.stop_target_ms
  if (!receipt.passed) throw new Error(`stop/restore exceeded ${receipt.stop_target_ms} ms`)
  console.log(JSON.stringify(receipt))
  if (receiptPath) writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 })
} catch (error) {
  failed = true
  receipt.passed = false
  receipt.error = String(error.message ?? error)
  try {
    receipt.astro_log_tail = readFileSync(`${dir}/astro.log`, 'utf8').slice(-4000)
  } catch {}
  console.error(JSON.stringify(receipt))
  if (receiptPath) writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 })
} finally {
  await new Promise((resolve) => identity.close(resolve))
  if (app.pid && app.exitCode === null) {
    const closed = once(app, 'close')
    process.kill(-app.pid, 'SIGTERM')
    await closed
  }
  process.exitCode = failed ? 1 : 0
}
