import { createHash } from 'node:crypto'

import { expect, it, vi, beforeEach } from 'vitest'

import { POST, GET } from '../[sessionId]/coach'
const m = vi.hoisted(() => ({
  db: vi.fn(),
  send: vi.fn(),
  auth: vi.fn(),
  tx: vi.fn(),
  workspace: vi.fn(),
  audit: vi.fn(),
}))
vi.mock('@/lib/db', () => ({ query: m.db, transaction: m.tx }))
vi.mock('@/lib/auth/session', () => ({ getSession: m.auth }))
vi.mock('@/lib/audit/postgres', () => ({
  resolveAuditWorkspace: m.workspace,
  writeAuditEvent: m.audit,
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: async (user: { id?: string }) => user.id ?? 'internal',
}))
const id = '00000000-0000-4000-8000-000000000001'
const ctx = (method = 'POST') =>
  ({
    params: { sessionId: id },
    request: new Request('http://localhost/', {
      method,
      headers: { origin: 'http://localhost' },
    }),
  }) as unknown as Parameters<typeof POST>[0]
const snap = {
  tenant: 'org',
  epoch: 'assignment',
  revision: 'rev',
  opening: 'Example',
  turns: [{ id, text: 'Example' }],
}
const rows = (...items: unknown[]) => ({ rows: items })
beforeEach(() => {
  vi.resetAllMocks()
  m.tx.mockImplementation((run) =>
    run({
      query: (sql: string, args: unknown[]) =>
        sql.includes('set_config') ? Promise.resolve(rows()) : m.db(sql, args),
    }),
  )
  vi.stubEnv('COACH_RELEASE', 'a'.repeat(64))
  vi.stubEnv('COACH_LOCAL_KEY', crypto.randomUUID())
  vi.stubGlobal('fetch', m.send)
  m.auth.mockResolvedValue({ user: {} })
  m.send.mockResolvedValue(Response.json({ turn: 't0', skill: 'reflect' }))
  m.workspace.mockResolvedValue('00000000-0000-0000-0000-000000000001')
  m.audit.mockResolvedValue(undefined)
})
it.each([
  ['DEV', false],
  ['COACH_RELEASE', 'not-a-release-digest'],
  ['COACH_LOCAL_KEY', 'too-short'],
] as const)(
  'denies both request paths before auth when %s is invalid',
  async (key, value) => {
    vi.stubEnv(key, value)
    try {
      expect((await GET(ctx('GET'))).status).toBe(404)
      expect((await POST(ctx())).status).toBe(404)
      expect(m.auth).not.toHaveBeenCalled()
      expect(m.db).not.toHaveBeenCalled()
      expect(m.send).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  },
)
it.each([
  ['missing canary flag', { COACH_UPSTREAM_URL: 'https://coach.example.test' }],
  [
    'http upstream',
    { COACH_CANARY: '1', COACH_UPSTREAM_URL: 'http://coach.example.test' },
  ],
  [
    'path upstream',
    {
      COACH_CANARY: '1',
      COACH_UPSTREAM_URL: 'https://coach.example.test/api',
    },
  ],
  ['missing upstream', { COACH_CANARY: '1' }],
] as const)(
  'denies both request paths before auth in production when %s',
  async (_name, env) => {
    vi.stubEnv('DEV', false)
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
    try {
      expect((await GET(ctx('GET'))).status).toBe(404)
      expect((await POST(ctx())).status).toBe(404)
      expect(m.auth).not.toHaveBeenCalled()
      expect(m.send).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  },
)
it('admits a production canary request to the pinned https upstream before the row lookup', async () => {
  vi.stubEnv('DEV', false)
  vi.stubEnv('COACH_CANARY', '1')
  vi.stubEnv('COACH_UPSTREAM_URL', 'https://coach.example.test/')
  m.db.mockResolvedValue(rows())
  try {
    expect((await GET(ctx('GET'))).status).toBe(404)
    expect(m.auth).toHaveBeenCalledTimes(1)
    expect(m.send).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
  }
})
it('serves the saved answer once a row exists', async () => {
  vi.stubEnv('DEV', false)
  vi.stubEnv('COACH_CANARY', '1')
  vi.stubEnv('COACH_UPSTREAM_URL', 'https://coach.example.test/')
  m.db.mockResolvedValue(rows({ turn_id: 't0', skill: 'reflect' }))
  try {
    const response = await GET(ctx('GET'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ turn_id: 't0', skill: 'reflect' })
    expect(m.auth).toHaveBeenCalledTimes(1)
    expect(m.send).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
  }
})
it.each([
  'missing',
  'stale',
  'wrong-manifest',
  'wrong-pin',
  'wrong-db',
  'valid',
])('checks restored replay admission on both handlers: %s', async (mode) => {
  const hash = (value: string) =>
    createHash('sha256').update(value).digest('hex')
  const manifest = [
    'coach-restore-v3',
    'eligible',
    '1',
    'archive',
    'witness',
    '{}',
    String(Math.floor(Date.now() / 1000) + (mode === 'stale' ? -10 : 60)),
    'schema',
    '',
  ].join('\n')
  const database = 'coach_browser_123'
  const receipt = [
    'coach-replay-v1',
    database,
    'a'.repeat(64),
    hash(manifest),
    'replayed',
    '',
  ].join('\n')
  vi.stubEnv('COACH_RESTORE_MODE', 'required')
  vi.stubEnv(
    'COACH_RESTORE_MANIFEST',
    mode === 'wrong-manifest' ? manifest + 'x' : manifest,
  )
  vi.stubEnv('COACH_REPLAY_RECEIPT', mode === 'missing' ? undefined : receipt)
  vi.stubEnv(
    'COACH_REPLAY_RECEIPT_SHA256',
    mode === 'wrong-pin' ? '0'.repeat(64) : hash(receipt),
  )
  m.db.mockResolvedValue(
    rows({ database: mode === 'wrong-db' ? 'coach_browser_999' : database }),
  )
  m.auth.mockResolvedValue(null)
  try {
    const status = mode === 'valid' ? 401 : 404
    expect((await GET(ctx('GET'))).status).toBe(status)
    expect((await POST(ctx())).status).toBe(status)
    expect(m.auth).toHaveBeenCalledTimes(mode === 'valid' ? 2 : 0)
    expect(m.db).toHaveBeenCalledTimes(
      ['valid', 'wrong-db'].includes(mode) ? 2 : 0,
    )
    expect(m.send).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
  }
})
it('denies missing authentication', async () => {
  m.auth.mockResolvedValue(null)
  expect((await POST(ctx())).status).toBe(401)
  expect(m.db).not.toHaveBeenCalled()
})
it('denies unmapped reads and generation', async () => {
  m.db.mockResolvedValue(rows())
  expect((await GET(ctx('GET'))).status).toBe(404)
  expect((await POST(ctx())).status).toBe(404)
  expect(m.send).not.toHaveBeenCalled()
})
it('returns a stored retry without inference', async () => {
  const saved = { turn_id: id, skill: 'reflect' }
  m.db
    .mockResolvedValueOnce(rows(snap))
    .mockResolvedValueOnce(rows())
    .mockResolvedValueOnce(rows(saved))
  expect(await (await POST(ctx())).json()).toEqual(saved)
  expect(m.send).not.toHaveBeenCalled()
  expect(m.audit).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'TRAINING_COACH_READ',
      workspaceId: '00000000-0000-0000-0000-000000000001',
      metadata: { sessionId: id, release: 'a'.repeat(64) },
    }),
  )
})
it('writes TRAINING_COACH_READ on GET and TRAINING_COACH_GENERATED on POST', async () => {
  const answer = { turn_id: id, skill: 'reflect' }
  m.db.mockResolvedValueOnce(rows(answer))
  expect(await (await GET(ctx('GET'))).json()).toEqual(answer)
  expect(m.audit).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'TRAINING_COACH_READ',
      metadata: { sessionId: id, release: 'a'.repeat(64) },
    }),
  )

  m.db
    .mockResolvedValueOnce(rows(snap))
    .mockResolvedValueOnce(rows({ ticket: 'x' }))
    .mockResolvedValueOnce(rows(answer))
    .mockResolvedValueOnce(rows(answer))
  expect(await (await POST(ctx())).json()).toEqual(answer)
  expect(m.audit).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'TRAINING_COACH_GENERATED',
      metadata: { sessionId: id, release: 'a'.repeat(64) },
    }),
  )
  const serialized = JSON.stringify(
    m.audit.mock.calls.map((call: unknown[]) => call[0]),
  )
  expect(serialized).not.toContain('Example')
  expect(serialized).not.toMatch(/token|cookie|email|content|transcript/i)
})
it('withholds when final scope check fails', async () => {
  m.db
    .mockResolvedValueOnce(rows(snap))
    .mockResolvedValueOnce(rows({ ticket: 'x' }))
    .mockResolvedValueOnce(rows())
  expect((await POST(ctx())).status).toBe(409)
  expect(m.db.mock.calls[2]?.[1].slice(3, 6)).toEqual([
    'org',
    'assignment',
    'rev',
  ])
})
it('rejects fabricated citations before write', async () => {
  m.db
    .mockResolvedValueOnce(rows(snap))
    .mockResolvedValueOnce(rows({ ticket: 'x' }))
  m.send.mockResolvedValue(Response.json({ turn: 't1', skill: 'reflect' }))
  expect((await POST(ctx())).status).toBe(502)
  expect(m.db).toHaveBeenCalledTimes(2)
})
it.skipIf(process.env['COACH_SQL_TEST'] !== '1')(
  'runs route SQL across a held inference and independent commits',
  async () => {
    const { Client } = await import('pg')
    const { readFileSync } = await import('node:fs')
    const options = {
      host: '/var/run/postgresql',
      database: 'coach_rehearsal',
      port: 5432,
      statement_timeout: 3000,
      connectionTimeoutMillis: 3000,
    }
    const db = new Client(options),
      writer = new Client(options)
    const schema = 'coach_' + crypto.randomUUID().replaceAll('-', '')
    const trainee = crypto.randomUUID(),
      faculty = crypto.randomUUID(),
      other = crypto.randomUUID(),
      turn = crypto.randomUUID()
    let created = false
    try {
      await db.connect()
      await writer.connect()
      await writer.query(`CREATE SCHEMA ${schema}`)
      created = true
      for (const client of [db, writer])
        await client.query(`SET search_path TO ${schema}`)
      await writer.query(
        `CREATE TABLE users(id uuid PRIMARY KEY);CREATE TABLE sessions(id uuid PRIMARY KEY,therapist_id uuid,session_type text,context jsonb)`,
      )
      for (const file of [
        'db/migrations/017_training_session_messages.sql',
        'docs/production-ready/rehearsal.sql',
        'db/migrations/028_coach_feedback_sentence.sql',
        'db/migrations/032_training_message_authors.sql',
      ])
        await writer.query(readFileSync(file, 'utf8'))
      await writer.query('INSERT INTO users VALUES ($1),($2),($3)', [
        trainee,
        faculty,
        other,
      ])
      await writer.query(
        `INSERT INTO sessions VALUES ($1,$2,'training','{"practice":true}')`,
        [id, trainee],
      )
      await writer.query(
        `INSERT INTO training_session_messages(id,session_id,therapist_id,content) VALUES ($1,$2,$3,'Example')`,
        [turn, id, trainee],
      )
      await writer.query(
        `INSERT INTO coach_assignment(session_id,tenant,trainee,faculty,opening,release,expires,revoked) VALUES ($1,gen_random_uuid(),$2,$3,'Example',repeat('a',64),now()+interval '1 hour',false)`,
        [id, trainee, faculty],
      )
      m.db.mockImplementation((sql: string, args: unknown[]) =>
        db.query(sql, args),
      )
      m.tx.mockImplementation(async (run) => {
        await db.query('BEGIN')
        try {
          const result = await run(db)
          await db.query('COMMIT')
          return result
        } catch (error) {
          await db.query('ROLLBACK')
          throw error
        }
      })
      const login = (who: string) =>
        m.auth.mockResolvedValue({ user: { id: who } })
      login(trainee)
      await writer.query('BEGIN; LOCK coach_result IN ACCESS EXCLUSIVE MODE')
      try {
        expect((await POST(ctx())).status).toBe(503)
        expect(m.send).not.toHaveBeenCalled()
      } finally {
        await writer.query('ROLLBACK')
      }
      expect((await db.query('SHOW statement_timeout')).rows[0]).toEqual({
        statement_timeout: '3s',
      })
      for (const change of [
        'UPDATE coach_assignment SET revoked=true',
        `INSERT INTO training_session_messages(session_id,therapist_id,content) SELECT session_id,trainee,'Next' FROM coach_assignment`,
      ]) {
        const gate = Promise.withResolvers<void>()
        m.send.mockImplementationOnce(async () => {
          await gate.promise
          return Response.json({ turn: 't0', skill: 'reflect' })
        })
        const pending = POST(ctx())
        try {
          await vi.waitFor(() => expect(m.send).toHaveBeenCalledTimes(1))
          expect((await POST(ctx())).status).toBe(409)
          expect(m.send).toHaveBeenCalledTimes(1)
          const lease = await writer.query<{ bounded: boolean }>(
            `SELECT lease <= clock_timestamp() + interval '15 seconds' AS bounded
             FROM coach_result WHERE lease > clock_timestamp()`,
          )
          expect(lease.rows).toContainEqual({ bounded: true })
          await writer.query(change)
        } finally {
          gate.resolve()
        }
        expect((await pending).status).toBe(409)
        expect(
          (
            await writer.query(
              'SELECT * FROM coach_result WHERE skill IS NOT NULL',
            )
          ).rowCount,
        ).toBe(0)
        expect((await GET(ctx('GET'))).status).toBe(404)
        if (change.startsWith('UPDATE'))
          await writer.query('UPDATE coach_assignment SET revoked=false')
        m.send.mockClear()
      }
      const feedback = 'Reflect what the client said.'
      m.send.mockImplementation(async () =>
        Response.json({ turn: 't0', skill: 'reflect', feedback }),
      )
      for (let i = 0; i < 2; i++)
        expect(await (await POST(ctx())).json()).toEqual({
          turn_id: turn,
          skill: 'reflect',
          feedback,
        })
      expect(m.send).toHaveBeenCalledTimes(1)
      vi.stubEnv('COACH_RELEASE', '')
      expect((await POST(ctx())).status).toBe(404)
      expect((await GET(ctx('GET'))).status).toBe(404)
      expect(m.send).toHaveBeenCalledTimes(1)
      expect(
        (
          await writer.query(
            'SELECT id FROM training_session_messages WHERE id=$1',
            [turn],
          )
        ).rowCount,
      ).toBe(1)
      expect(
        (
          await writer.query(
            'SELECT turn_id FROM coach_result WHERE turn_id=$1',
            [turn],
          )
        ).rowCount,
      ).toBe(1)
      // A release without an assignment cannot reuse the prior result.
      vi.stubEnv('COACH_RELEASE', 'b'.repeat(64))
      expect((await GET(ctx('GET'))).status).toBe(404)
      expect((await POST(ctx())).status).toBe(404)
      expect(m.send).toHaveBeenCalledTimes(1)
      vi.stubEnv('COACH_RELEASE', 'a'.repeat(64))
      expect(await (await GET(ctx('GET'))).json()).toEqual({
        turn_id: turn,
        skill: 'reflect',
        feedback,
      })
      expect(m.send).toHaveBeenCalledTimes(1)
      login(faculty)
      expect((await GET(ctx('GET'))).status).toBe(200)
      expect((await POST(ctx())).status).toBe(404)
      login(other)
      expect((await GET(ctx('GET'))).status).toBe(404)
      expect((await POST(ctx())).status).toBe(404)
      const upgrade = readFileSync(
        'db/migrations/024_coach_result_turn_cascade.sql',
        'utf8',
      )
      const rollback = readFileSync(
        'db/migrations/024_coach_result_turn_cascade.rollback.sql',
        'utf8',
      )
      await writer.query(upgrade)
      await writer.query(rollback)
      await writer.query(
        'ALTER TABLE coach_result DROP CONSTRAINT coach_result_turn_id_fkey',
      )
      await writer.query(upgrade)
      await writer.query(rollback)
      expect(
        (
          await db.query('SELECT turn_id FROM coach_result WHERE turn_id=$1', [
            turn,
          ])
        ).rowCount,
      ).toBe(1)
      await writer.query(upgrade)
      const alternate = await writer.query<{ id: string }>(
        'SELECT id FROM training_session_messages WHERE session_id=$1 AND id<>$2',
        [id, turn],
      )
      const alternateTurn = alternate.rows[0]?.id
      expect(alternateTurn).toBeDefined()
      await writer.query(
        `INSERT INTO coach_result (session_id,tenant,epoch,revision,release,ticket,lease,turn_id,skill)
         SELECT session_id,tenant,epoch,'historical-revision',release,gen_random_uuid(),now(),$2,'reflect'
         FROM coach_assignment WHERE session_id=$1`,
        [id, alternateTurn],
      )
      await writer.query('DELETE FROM training_session_messages WHERE id=$1', [
        turn,
      ])
      login(trainee)
      expect((await GET(ctx('GET'))).status).toBe(404)
      expect(
        (
          await db.query('SELECT turn_id FROM coach_result WHERE turn_id=$1', [
            turn,
          ])
        ).rowCount,
      ).toBe(0)
      expect(
        (
          await db.query(
            'SELECT id FROM training_session_messages WHERE session_id=$1',
            [id],
          )
        ).rowCount,
      ).toBe(1)
      await writer.query(
        'UPDATE coach_assignment SET tenant=gen_random_uuid(),faculty=$1',
        [other],
      )
      for (const who of [faculty, other, trainee]) {
        login(who)
        expect((await GET(ctx('GET'))).status).toBe(404)
      }
      expect(
        (
          await db.query('SELECT turn_id FROM coach_result WHERE turn_id=$1', [
            alternateTurn,
          ])
        ).rowCount,
      ).toBe(1)
      await writer.query(
        'DELETE FROM sessions WHERE therapist_id=$1 AND session_type=$2',
        [trainee, 'training'],
      )
      for (const table of [
        'training_session_messages',
        'coach_result',
        'coach_assignment',
      ]) {
        expect(
          (await db.query(`SELECT 1 FROM ${table} WHERE session_id=$1`, [id]))
            .rowCount,
        ).toBe(0)
      }
    } finally {
      try {
        if (created) {
          await writer.query('ROLLBACK')
          await writer.query(`DROP SCHEMA ${schema} CASCADE`)
        }
      } finally {
        await Promise.allSettled([db.end(), writer.end()])
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
      }
    }
  },
  30000,
)
