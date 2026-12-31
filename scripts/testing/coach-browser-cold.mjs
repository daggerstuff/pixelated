import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import { networkInterfaces } from 'node:os'
import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { chromium, expect } from '@playwright/test'
import { saveMessage } from './coach-save-message.mjs'

const dir = process.argv[2]
if (!dir) throw new Error('Pass a running synthetic fixture directory')
const read = (name) => readFileSync(`${dir}/${name}`, 'utf8').trim()
const db = read('db')
if (!/^coach_browser_\d+$/.test(db)) throw new Error('Disposable database required')
const dbSocket = process.env['COACH_BROWSER_DB_SOCKET'] ?? '/var/run/postgresql'
const dbPort = process.env['COACH_BROWSER_DB_PORT'] ?? '5432'
const user = execFileSync('id', ['-un'], { encoding: 'utf8' }).trim()
const sql = (statement) => execFileSync('psql', ['-XAt', '-h', dbSocket, '-p', dbPort, '-U', user, '-d', db, '-v', 'ON_ERROR_STOP=1', '-c', statement], { encoding: 'utf8' }).trim()
expect(sql('SELECT count(*) FROM coach_result')).toBe('0')
expect(sql('SELECT count(*) FROM training_session_messages')).toBe('0')
const session = sql('SELECT session_id FROM coach_assignment')
expect(session).toMatch(/^[a-f0-9-]{36}$/)
const host = '127.0.0.1'
const port = 18735
const identityPort = process.env['FIXTURE_IDENTITY_PORT'] ?? '18734'
const origin = `http://${host}:${port}`
const listening = () => new Promise((resolve) => {
  const socket = net.connect(port, host)
  socket.once('connect', () => { socket.destroy(); resolve(true) })
  socket.once('error', () => resolve(false))
})
if (await listening()) throw new Error('Rehearsal port already in use')
const telemetry = process.env.COACH_TELEMETRY === '1'
const sdkProbe = process.env.COACH_SDK_PROBE === '1'
const replayProbe = sdkProbe && process.env.COACH_REPLAY_BASELINE === '1'
if (sdkProbe && !telemetry) throw new Error('SDK probe requires telemetry capture')
if ((telemetry || process.env.COACH_LOAD === '1') && Object.values(networkInterfaces()).flat().some((entry) => entry && !entry.internal)) {
  throw new Error('Telemetry probe requires a loopback-only network namespace')
}
const canary = 'synthetic-coach-telemetry-canary-23'
const channels = new Map()
const capture = (channel, text) => {
  const entries = channels.get(channel) ?? []
  entries.push(text)
  channels.set(channel, entries)
}
const collector = createServer((request, response) => {
  if (request.method === 'OPTIONS') {
    response.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS' }).end()
    return
  }
  const chunks = []
  request.on('data', (chunk) => chunks.push(chunk))
  request.on('end', () => {
    const body = Buffer.concat(chunks)
    const decoded = request.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body
    capture('envelopes', decoded.toString())
    let offset = decoded.indexOf(10) + 1
    if (!offset) capture('item:unparsed', decoded.toString())
    while (offset > 0 && offset < decoded.length) {
      const end = decoded.indexOf(10, offset)
      try {
        if (end < 0) throw new Error('Missing item header delimiter')
        const header = JSON.parse(decoded.subarray(offset, end).toString())
        const start = end + 1
        const newline = decoded.indexOf(10, start)
        const stop = Number.isSafeInteger(header.length) ? start + header.length : newline < 0 ? decoded.length : newline
        if (stop < start || stop > decoded.length || (stop < decoded.length && decoded[stop] !== 10)) throw new Error('Invalid item boundary')
        const type = /^(event|transaction|span|log|replay_event|replay_recording|session|client_report|feedback|attachment)$/.test(header.type) ? header.type : 'other'
        capture(`item:${type}`, decoded.subarray(offset, stop).toString())
        if (type === "transaction" || type === "event") {
          const runtime = request.headers.origin === origin ? "browser" : request.headers.origin ? "other" : "no-origin"
          capture(`item:${type}:${runtime}`, decoded.subarray(start, stop).toString())
        }
        offset = stop + 1
      } catch {
        capture('item:unparsed', decoded.subarray(offset).toString())
        break
      }
    }
    capture('envelope-headers', JSON.stringify(request.headers))
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }).end('{}')
  })
})
if (telemetry) {
  collector.listen(0, host)
  await once(collector, 'listening')
  const control = await fetch(`http://${host}:${collector.address().port}/api/1/envelope/`, {
    method: 'POST',
    body: '{}\n{"type":"event"}\n{"message":"coach-telemetry-collector-control"}',
  })
  expect(control.status).toBe(200)
}
const dsn = telemetry ? `http://fixture@${host}:${collector.address().port}/1` : undefined
const controls = {
  'astro-stdout': 'coach-rehearsal-stdout-control',
  'astro-stderr': 'coach-rehearsal-stderr-control',
}
const preload = `data:text/javascript,${encodeURIComponent(`console.log('${controls['astro-stdout']}');console.error('${controls['astro-stderr']}')`)}`
const start = performance.now()
const modelPort = process.env['TRAINING_MODEL_DOUBLE_PORT'] ?? '18736'
const trainingEnv = {
  AUTH0_CLIENT_ID: process.env['AUTH0_CLIENT_ID'] ?? 'fixture',
  AUTH0_CLIENT_SECRET: process.env['AUTH0_CLIENT_SECRET'] ?? 'fixture',
  AUTH0_MANAGEMENT_CLIENT_ID: process.env['AUTH0_MANAGEMENT_CLIENT_ID'] ?? 'fixture',
  AUTH0_MANAGEMENT_CLIENT_SECRET: process.env['AUTH0_MANAGEMENT_CLIENT_SECRET'] ?? 'fixture',
  TRAINING_LLM_BASE_URL: process.env['TRAINING_LLM_BASE_URL'] ?? `http://127.0.0.1:${modelPort}/v1`,
  TRAINING_LLM_API_KEY: process.env['TRAINING_LLM_API_KEY'] ?? 'fixture',
  TRAINING_LLM_MODEL: process.env['TRAINING_LLM_MODEL'] ?? 'training-double',
}
const app = spawn(process.execPath, [...(telemetry ? ['--import', preload] : []), 'node_modules/astro/bin/astro.mjs', 'dev', '--silent', '--host', host, '--port', String(port)], {
  stdio: telemetry ? ['ignore', 'pipe', 'pipe'] : 'ignore', detached: true,
  env: { ...process.env, ...trainingEnv, ASTRO_DEV_BACKGROUND: '0', ...(dsn ? { PUBLIC_SENTRY_DSN: dsn, SENTRY_DSN: dsn, PUBLIC_SENTRY_TRACES_SAMPLE_RATE: '1', PUBLIC_SENTRY_ALLOW_LOCALHOST: sdkProbe ? '1' : '0', PUBLIC_COACH_REPLAY_PROBE: replayProbe ? '1' : '0' } : {}), DATABASE_URL: '', DB_HOST: dbSocket, DB_PORT: dbPort, DB_NAME: db, DB_USER: user, DB_PASSWORD: '', DB_SSL_MODE: 'disable', AUTH0_DOMAIN: `${host}:${identityPort}`, AUTH0_AUDIENCE: 'coach-rehearsal', NODE_EXTRA_CA_CERTS: `${dir}/cert`, E2E_TEST_AUTH: '0', COACH_RELEASE: '0'.repeat(64), COACH_LOCAL_KEY: read('bearer') },
})
app.stdout?.on('data', (chunk) => capture('astro-stdout', String(chunk)))
app.stderr?.on('data', (chunk) => capture('astro-stderr', String(chunk)))
let browser
try {
  while (!(await listening())) {
    if (app.exitCode !== null || performance.now() - start > 180000) throw new Error('Astro did not listen')
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  console.log(`Listen: ${Math.round(performance.now() - start)} ms`)
  if (process.env.COACH_LOAD === '1') {
    const { rehearseLoad } = await import('./coach-load.mjs')
    await rehearseLoad({ origin, sql, tokens: JSON.parse(read('tokens')) })
  } else {
    const legacyPath = `${origin}/training-session`
    const options = { redirect: 'manual', signal: AbortSignal.timeout(120000) }
    const token = JSON.parse(read('tokens'))[0]
    const headers = { Cookie: `auth_token=${token}` }
    const anonymous = await fetch(legacyPath, options)
    expect(anonymous.status).toBe(302)
    expect(anonymous.headers.get('location')).toBe('/login')
    const authenticated = await fetch(legacyPath, { ...options, headers })
    expect(authenticated.status).toBe(302)
    expect(authenticated.headers.get('location')).toBe('/training')
    for (const method of ['GET', 'POST']) {
      const retired = await fetch(`${origin}/api/test-bias`, {
        ...options,
        headers: { ...headers, Origin: origin },
        method,
      })
      expect(retired.status).toBe(404)
      await retired.body?.cancel()
    }
    console.log('Legacy training redirects and retired bias endpoint passed')
    browser = await chromium.launch({ timeout: 60000 })
    const context = await browser.newContext()
    await context.addCookies([{ name: 'auth_token', value: token, url: origin }])
    const page = await context.newPage()
    if (telemetry) {
      page.on('console', (msg) => capture('browser-console', msg.text()))
      const cdp = await context.newCDPSession(page)
      cdp.on('Log.entryAdded', ({ entry }) => {
        const source = ['network', 'security', 'javascript', 'deprecation', 'intervention', 'violation'].includes(entry.source) ? entry.source : 'other'
        capture(`browser-log:${source}`, `${entry.text}\n${entry.url ?? ''}\n`)
      })
      await cdp.send('Log.enable')
    }
    if (sdkProbe) {
      const control = 'coach-sdk-browser-positive-control'
      await page.goto(`${origin}/about`, { timeout: 120000, waitUntil: 'load' })
      await expect.poll(() => (channels.get('item:event:no-origin') ?? []).some((item) => item.includes('coach-sdk-server-positive-control')), { timeout: 20000 }).toBe(true)
      console.log('Node public-context error control reached collector')
      await page.evaluate((marker) => setTimeout(() => { throw new Error(marker) }, 0), control)
      await expect.poll(() => (channels.get('item:event:browser') ?? []).some((item) => item.includes(control)), { timeout: 15000 }).toBe(true)
      if (replayProbe) {
        await expect.poll(() => (channels.get('item:replay_recording') ?? []).length, { timeout: 30000 }).toBeGreaterThan(0)
        console.log('Public Replay recording reached collector')
      }
      await page.evaluate((path) => {
        history.pushState(null, '', path)
        setTimeout(() => { throw new Error('coach-sdk-private-page-control') }, 0)
      }, `/training/session/${session}`)
      await page.waitForURL(`${origin}/training/session/${session}`)
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 12000)))
    }
    const navigation = performance.now()
    const response = await page.goto(`${origin}/training/session/${session}`, { timeout: telemetry ? 120000 : 45000, waitUntil: telemetry ? 'domcontentloaded' : 'load' })
    expect(response?.status()).toBe(200)
    console.log(`First navigation: ${Math.round(performance.now() - navigation)} ms`)
    if (sdkProbe) {
      await page.evaluate(() => setTimeout(() => { throw new Error('coach-sdk-private-page-control') }, 0))
      const direct = await context.newPage()
      await direct.goto(`${origin}/training/session/${session}`, { timeout: 120000, waitUntil: 'load' })
      await direct.evaluate(() => setTimeout(() => { throw new Error('coach-sdk-private-page-control') }, 0))
      await direct.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1000)))
      await direct.close()
    }
    if (telemetry) await page.evaluate(() => console.info('coach-telemetry-browser-control'))
    const panel = page.locator('#local-coach')
    const status = panel.getByRole('status')
    const load = panel.getByRole('button', { name: 'Load saved feedback' })
    await load.click()
    await expect(status).toHaveText('No feedback available for this session.', { timeout: 20000 })
    const turn = await saveMessage(page, origin, session, db, telemetry ? canary : undefined)
    const malformedSession = `invalid-${session}`
    if (telemetry) {
      for (const [id, headers, body] of [
        [malformedSession, {}, JSON.stringify({ content: canary })],
        [session, { 'X-Message-Submission-Id': `invalid-${session}` }, JSON.stringify({ content: canary })],
        [session, {}, `{"content":"${canary}`],
        [session, {}, JSON.stringify({ content: canary.repeat(100) })],
      ]) {
        const rejected = await context.request.post(`${origin}/api/training/sessions/${id}/messages`, {
          headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
          data: body,
        })
        expect(rejected.status()).toBe(400)
      }
      expect(sql('SELECT count(*) FROM training_session_messages')).toBe('1')
      console.log('PASS: four malformed requests rejected; only the valid message persisted')
    }
    const feedback = performance.now()
    await panel.getByRole('button', { name: 'Request feedback' }).click()
    await expect(status).toContainText(`Cited turn: ${turn}`, { timeout: 20000 })
    console.log(`First feedback: ${Math.round(performance.now() - feedback)} ms`)
    await page.reload()
    await load.click()
    await expect(status).toContainText(`Cited turn: ${turn}`, { timeout: 20000 })
    await context.clearCookies()
    await load.click()
    await expect(status).toHaveText('No feedback available for this session.', { timeout: 20000 })
    const tokens = JSON.parse(read('tokens'))
    for (const [index, getStatus] of [[1, 200], [3, 404]]) {
      const viewer = await browser.newContext()
      try {
        await viewer.addCookies([{ name: 'auth_token', value: tokens[index], url: origin }])
        const endpoint = `${origin}/api/training/sessions/${session}/coach`
        const saved = await viewer.request.get(endpoint)
        expect(saved.status()).toBe(getStatus)
        if (getStatus === 200) expect(await saved.json()).toMatchObject({ turn_id: turn, skill: 'reflect' })
        expect((await viewer.request.post(endpoint, { headers: { Origin: origin } })).status()).toBe(404)
      } finally {
        await viewer.close()
      }
    }
    expect(sql('SELECT count(*) FROM coach_current JOIN coach_result USING(session_id,tenant,epoch,revision,release) WHERE skill IS NOT NULL')).toBe('1')
    console.log('PASS: fixture identity, stub inference, rendered citation, reload, cookie denial, one persisted result')
  }
} finally {
  if (telemetry && browser) await new Promise((resolve) => setTimeout(resolve, 5000))
  await browser?.close()
  if (app.pid && app.exitCode === null) {
    const closed = once(app, 'close')
    process.kill(-app.pid, 'SIGTERM')
    await closed
  }
  if (telemetry) {
    collector.closeAllConnections()
    await new Promise((resolve) => collector.close(resolve))
    const secrets = [read('bearer'), ...JSON.parse(read('tokens'))]
    const dbLog = process.env.COACH_PG_LOG
    if (dbLog) {
      const control = `coach-db-control-${db}`
      sql(`DO $$ BEGIN RAISE LOG '${control}'; END $$;`)
      const lines = execFileSync('sudo', ['-n', '-u', 'postgres', 'tail', '-n', '2000', '--', dbLog], { encoding: 'utf8' })
      const scoped = lines.split('\n').filter((line) => line.includes(`@${db} `)).join('\n')
      const matched = scoped.includes(canary) || scoped.includes(session) || secrets.some((secret) => scoped.includes(secret))
      console.log(JSON.stringify({ channel: 'postgres-log', control: scoped.includes(control), matched }))
      if (!scoped.includes(control) || matched) process.exitCode = 1
    }
    const envelopeBodies = channels.get('envelopes') ?? []
    const collectorPassed = sdkProbe ? envelopeBodies.some((body) => body.includes('coach-sdk-browser-positive-control')) && !envelopeBodies.some((body) => body.includes('coach-sdk-private-page-control')) : envelopeBodies.length === 1 && envelopeBodies[0].includes('coach-telemetry-collector-control')
    for (const channel of ['astro-stdout', 'astro-stderr', 'browser-console', 'envelopes', 'envelope-headers', ...([...channels.keys()].filter((name) => name.startsWith('item:') || name.startsWith('browser-log:')).sort())]) {
      const entries = channels.get(channel) ?? []
      const text = entries.join('')
      const control = text.includes(controls[channel] ?? 'coach-telemetry-browser-control') || (sdkProbe && text.includes('coach-sdk-browser-positive-control'))
      const transcript = text.includes(canary)
      const sessionMatch = text.includes(session)
      const credentials = secrets.some((secret) => text.includes(secret))
      if ((channel === 'envelopes' || channel === 'envelope-headers') && (transcript || sessionMatch || credentials)) process.exitCode = 1
      if (Object.hasOwn(controls, channel) && (!control || transcript || sessionMatch || credentials)) process.exitCode = 1
      console.log(JSON.stringify({ channel, entries: entries.length, control, transcript, session: sessionMatch, credentials, trace: /"type":"(?:transaction|span)"/.test(text), replay: /"type":"replay_(?:event|recording)"/.test(text) }))
    }
    if (!collectorPassed) {
      console.error('Telemetry containment failed: unexpected collector controls or envelopes')
      process.exitCode = 1
    }
  }
}
