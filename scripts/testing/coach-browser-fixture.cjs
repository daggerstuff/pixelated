const { readFileSync, writeFileSync } = require('node:fs')
const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto')
const http = require('node:http')
const https = require('node:https')
const { once } = require('node:events')

async function main(dir) {
  const host = '127.0.0.1'
  const issuer = `${host}:18734`
  const key = randomBytes(32).toString('hex')
  const users = new Map()
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  for (const role of ['trainee', 'faculty', 'unrelated']) {
    const sub = `auth0|fixture-${role}`
    const permissions = ['therapist']
    const claims = { sub, iss: `https://${issuer}/`, aud: 'coach-rehearsal', exp: Math.floor(Date.now() / 1000) + 600, permissions }
    const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`
    const token = `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`
    users.set(`Bearer ${token}`, { sub, email: `${role}@example.invalid`, email_verified: true, permissions })
  }
  const identity = https.createServer({ key: readFileSync(`${dir}/key`), cert: readFileSync(`${dir}/cert`) }, (req, res) => {
    const user = req.url === '/userinfo' && users.get(req.headers.authorization)
    res.writeHead(user ? 200 : 401, { 'Content-Type': 'application/json' }).end(JSON.stringify(user || {}))
  })
  const expected = Buffer.from(`Bearer ${key}`)
  const coach = http.createServer((req, res) => {
    const actual = Buffer.from(req.headers.authorization ?? '')
    if (req.method !== 'POST' || req.url !== '/coach' || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.writeHead(403).end()
      return
    }
    req.resume()
    req.once('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ turn: 't0', skill: 'reflect' })))
  })
  await Promise.all([once(identity.listen(18734, host), 'listening'), once(coach.listen(18732, host), 'listening')])
  writeFileSync(`${dir}/tokens`, JSON.stringify([...users.keys()].map((token) => token.slice(7))), { mode: 0o600 })
  writeFileSync(`${dir}/bearer`, key, { mode: 0o600 })
}

main(process.argv[2]).catch((error) => { console.error(error.message); process.exit(1) })
