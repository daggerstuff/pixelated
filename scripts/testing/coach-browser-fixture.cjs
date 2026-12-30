// Local identity and coach doubles for disposable validation environments.
const { readFileSync, renameSync, writeFileSync } = require('node:fs')
const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto')
const { once } = require('node:events')
const http = require('node:http')
const https = require('node:https')
const path = require('node:path')

const host = '127.0.0.1'
const people = [
  // Keep indices aligned with Factory's truth seed and the validation scripts.
  ['trainee', 'therapist', 1],
  ['faculty', 'admin', 1],
  ['admin', 'admin', 1],
  ['trainee-role', 'trainee', 1],
  ['faculty-role', 'faculty', 1],
  ['audit-admin-a', 'admin', 2],
  ['audit-admin-b', 'admin', 7],
  ['audit-trainee', 'therapist', 2],
  ['export-subject', 'patient', 3],
  ['export-admin', 'admin', 3],
  ['export-empty-user', 'therapist', 3, 'export-empty'],
  ['export-browser-admin', 'admin', 5],
  ['access-subject', 'patient', 8],
  ['access-admin', 'admin', 8],
  ['access-linked-therapist', 'therapist', 8],
  ['access-unrelated-therapist', 'therapist', 8],
  ['access-unrelated-user', 'therapist', 8],
  ['foreign-admin', 'admin', 4],
  ['dash-trainee-a', 'therapist', 6],
  ['dash-trainee-b', 'therapist', 6],
  ['dash-empty', 'therapist', 6],
  ['export-browser-subject', 'therapist', 5],
]

function integerEnv(name, fallback, maximum) {
  const value = process.env[name] ?? String(fallback)
  const number = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}`)
  }
  return number
}

function json(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  }).end(JSON.stringify(body))
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size <= 32768) chunks.push(chunk)
  }
  if (size > 32768) throw new Error('Body too large')
  const raw = Buffer.concat(chunks).toString('utf8')
  return req.headers['content-type']?.startsWith('application/json')
    ? JSON.parse(raw)
    : Object.fromEntries(new URLSearchParams(raw))
}

function handler(handle) {
  return (req, res) => {
    void handle(req, res).catch(() => json(res, 400, { error: 'invalid_request' }))
  }
}

function writePrivateFile(dir, name, contents) {
  const temp = path.join(dir, `.${name}-${randomBytes(8).toString('hex')}`)
  writeFileSync(temp, contents, { mode: 0o600, flag: 'wx' })
  renameSync(temp, path.join(dir, name))
}

async function main(dir) {
  if (!dir) throw new Error('Pass a fixture directory containing key and cert')
  const identityPort = integerEnv('FIXTURE_IDENTITY_PORT', 18734, 65535)
  const coachPort = integerEnv('FIXTURE_COACH_PORT', 18732, 65535)
  if (identityPort === coachPort) throw new Error('Fixture ports must differ')
  const ttl = integerEnv('FIXTURE_TTL_SECONDS', 600, 2147483647)
  const password = process.env['FIXTURE_PASSWORD'] ?? 'fixture-password'
  if (!password.trim()) throw new Error('FIXTURE_PASSWORD must be non-empty')

  const signingKey = randomBytes(32)
  const coachKey = randomBytes(32).toString('hex')
  const users = new Map()
  const issued = new Map()
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  function mint(user) {
    const exp = Math.floor(Date.now() / 1000) + ttl
    const claims = {
      sub: user.sub,
      iss: `https://${host}:${identityPort}/`,
      aud: 'coach-rehearsal',
      exp,
      jti: randomBytes(16).toString('hex'),
      permissions: user.permissions,
    }
    const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`
    const token = `${body}.${createHmac('sha256', signingKey).update(body).digest('base64url')}`
    issued.set(token, { user, exp })
    return token
  }

  const tokens = people.map(([name, role, workspace, emailName = name]) => {
    const email = `${emailName}@example.invalid`
    const user = {
      sub: `auth0|fixture-${name}`,
      email,
      email_verified: true,
      permissions: [role],
      role,
      workspaceId: workspace === 1
        ? '00000000-0000-0000-0000-000000000001'
        : `00000000-0000-4000-8000-00000000000${workspace}`,
    }
    users.set(email, user)
    return mint(user)
  })

  const identity = https.createServer(
    { key: readFileSync(path.join(dir, 'key')), cert: readFileSync(path.join(dir, 'cert')) },
    handler(async (req, res) => {
      if (req.method === 'POST' && req.url === '/oauth/token') {
        const params = await readBody(req)
        if (!['password', 'http://auth0.com/oauth/grant-type/password-realm'].includes(params.grant_type)) {
          return json(res, 400, { error: 'unsupported_grant_type' })
        }
        const user = users.get(params.username)
        if (!user || params.password !== password) {
          return json(res, 400, { error: 'invalid_grant', error_description: 'Wrong email or password.' })
        }
        const now = Math.floor(Date.now() / 1000)
        for (const [token, entry] of issued) {
          if (entry.exp <= now) issued.delete(token)
        }
        return json(res, 200, {
          access_token: mint(user),
          token_type: 'Bearer',
          expires_in: ttl,
          scope: 'openid profile email',
        })
      }

      if (req.method === 'POST' && req.url === '/oauth/revoke') {
        const params = await readBody(req)
        issued.delete(params.token)
        return json(res, 200, {})
      }

      if (req.method !== 'GET' || req.url !== '/userinfo') return json(res, 404, {})
      const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
      const entry = issued.get(token)
      if (!entry || entry.exp <= Math.floor(Date.now() / 1000)) return json(res, 401, {})
      return json(res, 200, entry.user)
    }),
  )

  const expected = Buffer.from(`Bearer ${coachKey}`)
  const coach = http.createServer(handler(async (req, res) => {
    const actual = Buffer.from(req.headers.authorization ?? '')
    if (req.method !== 'POST' || req.url !== '/coach' ||
        actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return json(res, 403, {})
    }
    const { turns } = await readBody(req)
    const turn = Array.isArray(turns) && turns.findLast(
      (item) => item?.role === 'trainee' && typeof item.id === 'string' && item.id.trim(),
    )
    if (!turn) return json(res, 400, { error: 'trainee_turn_required' })
    return json(res, 200, { turn: turn.id, skill: 'reflect' })
  }))

  await Promise.all([
    once(identity.listen(identityPort, host), 'listening'),
    once(coach.listen(coachPort, host), 'listening'),
  ])
  writePrivateFile(dir, 'bearer', coachKey)
  writePrivateFile(dir, 'tokens', JSON.stringify(tokens))
}

main(process.argv[2]).catch((error) => {
  console.error(error.message)
  process.exit(1)
})
