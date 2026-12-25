import { createHash } from 'node:crypto'

import type { APIRoute } from 'astro'

import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import { getSession } from '@/lib/auth/session'
import { query } from '@/lib/db'

type Snapshot = {
  tenant: string
  epoch: string
  revision: string
  opening: string
  turns: { id: string; text: string }[]
}
type Answer = { turn_id: string; skill: string }
const current = `FROM coach_current c WHERE c.session_id=$1 AND c.release=$2 AND c.trainee=$3`
const same = `${current} AND c.tenant=$4 AND c.epoch=$5 AND c.revision=$6`
const read = `SELECT r.turn_id,r.skill FROM coach_current c JOIN coach_result r
 USING(session_id,tenant,epoch,revision,release) WHERE c.session_id=$1 AND c.release=$2
 AND (c.trainee=$3 OR c.faculty=$3) AND r.skill IS NOT NULL`
function reply(status: number, value: unknown = null) {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'private, no-store' },
  })
}
function restoredDatabase(release: string): string | null {
  const manifest = process.env['COACH_RESTORE_MANIFEST']
  const receipt = process.env['COACH_REPLAY_RECEIPT']
  const pin = process.env['COACH_REPLAY_RECEIPT_SHA256']
  const digest = (value: string) =>
    createHash('sha256').update(value).digest('hex')
  if (!manifest || !receipt || digest(receipt) !== pin) return null
  const fields = receipt.split('\n')
  const database = fields[1]
  if (!database || !/^coach_browser_[0-9]+$/.test(database)) return null
  const manifestFields = manifest.split('\n')
  const expires = manifestFields[6] ?? ''
  const remaining = Number(expires) - Math.floor(Date.now() / 1000)
  if (
    manifestFields[0] !== 'coach-restore-v3' ||
    !/^[1-9][0-9]{9}$/.test(expires) ||
    remaining <= 0 ||
    remaining > 900
  )
    return null
  return receipt ===
    [
      'coach-replay-v1',
      database,
      release,
      digest(manifest),
      'replayed',
      '',
    ].join('\n')
    ? database
    : null
}
const handle: APIRoute = async ({ request, params }) => {
  const release = process.env['COACH_RELEASE'],
    key = process.env['COACH_LOCAL_KEY']
  if (
    !import.meta.env.DEV ||
    !release ||
    !/^[a-f0-9]{64}$/.test(release) ||
    !key ||
    key.length < 32
  )
    return reply(404)
  const restore = process.env['COACH_RESTORE_MODE']
  const restored = restore === undefined ? null : restoredDatabase(release)
  if (restore !== undefined && (restore !== 'required' || restored === null))
    return reply(404)
  const post = request.method === 'POST'
  if (post && request.headers.get('origin') !== new URL(request.url).origin)
    return reply(403)
  const id = params['sessionId']
  if (!id || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    return reply(400)
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15000)])
  async function run() {
    if (restored !== null) {
      const binding = await query<{ database: string }>(
        'SELECT current_database() AS database',
      )
      if (binding.rows[0]?.database !== restored) return reply(404)
    }
    const session = await getSession(request)
    if (!session) return reply(401)
    const user = await resolveInternalUserId(session.user, {
      propagateDatabaseErrors: true,
    })
    if (!user) return reply(403)
    const args = [id, release, user]
    if (!post) {
      const row = (await query<Answer>(read, args)).rows[0]
      return row ? reply(200, row) : reply(404)
    }
    const snap = (await query<Snapshot>(`SELECT c.* ${current}`, args)).rows[0]
    if (!snap) return reply(404)
    const scope = [...args, snap.tenant, snap.epoch, snap.revision]
    const ticket = crypto.randomUUID()
    signal.throwIfAborted()
    const claim = await query<{ ticket: string }>(
      `INSERT INTO coach_result(session_id,tenant,epoch,revision,release,ticket,lease)
    SELECT c.session_id,c.tenant,c.epoch,c.revision,c.release,$7,now()+interval '30 seconds' ${same}
    ON CONFLICT(session_id,tenant,epoch,revision,release) DO UPDATE SET ticket=excluded.ticket,lease=excluded.lease
    WHERE coach_result.skill IS NULL AND coach_result.lease<now() RETURNING ticket`,
      [...scope, ticket],
    )
    if (!claim.rows.length) {
      const saved = (
        await query<Answer>(
          `${read} AND c.tenant=$4 AND c.epoch=$5 AND c.revision=$6 AND c.trainee=$3`,
          scope,
        )
      ).rows[0]
      return saved ? reply(200, saved) : reply(409)
    }
    const turns = [
      { id: 'c0', role: 'client', text: snap.opening },
      ...snap.turns.map((t, i) => ({
        id: `t${i}`,
        role: 'trainee',
        text: t.text,
      })),
    ]
    const response = await fetch('http://127.0.0.1:18732/coach', {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: {
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ release, turns }),
    })
    if (!response.ok) return reply(503)
    const a: unknown = await response.json()
    if (
      !a ||
      typeof a !== 'object' ||
      Object.keys(a).length !== 2 ||
      !('turn' in a) ||
      !('skill' in a) ||
      (a.skill !== 'reflect' && a.skill !== 'clarify')
    )
      return reply(502)
    const turn = snap.turns.find((_, i) => a.turn === `t${i}`)
    if (!turn) return reply(502)
    signal.throwIfAborted()
    const result = await query<Answer>(
      `UPDATE coach_result r SET turn_id=$8,skill=$9 ${same}
    AND r.session_id=c.session_id AND r.tenant=c.tenant AND r.epoch=c.epoch AND r.revision=c.revision
    AND r.release=c.release AND r.ticket=$7 AND r.lease>now() AND r.skill IS NULL RETURNING r.turn_id,r.skill`,
      [...scope, ticket, turn.id, a.skill],
    )
    if (!result.rows.length) return reply(409)
    const row = (
      await query<Answer>(
        `${read} AND c.tenant=$4 AND c.epoch=$5 AND c.revision=$6 AND c.trainee=$3`,
        scope,
      )
    ).rows[0]
    return row ? reply(200, row) : reply(409)
  }
  try {
    return await Promise.race([
      run(),
      new Promise<Response>((resolve) => {
        if (signal.aborted) resolve(reply(504))
        else
          signal.addEventListener('abort', () => resolve(reply(504)), {
            once: true,
          })
      }),
    ])
  } catch {
    return reply(signal.aborted ? 504 : 503)
  }
}
export const POST = handle
export const GET = handle
