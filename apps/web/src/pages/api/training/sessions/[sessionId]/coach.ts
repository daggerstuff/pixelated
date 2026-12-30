import { createHash } from 'node:crypto'

import type { APIRoute } from 'astro'

import { resolveAuditWorkspace, writeAuditEvent } from '@/lib/audit/postgres'
import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import { getSession } from '@/lib/auth/session'
import { query, transaction, type QueryResultRow } from '@/lib/db'

type Snapshot = {
  tenant: string
  epoch: string
  revision: string
  opening: string
  turns: { id: string; text: string }[]
}
type Answer = { turn_id: string; skill: string; feedback?: string | null }
type TurnRow = { id: string; role: string; text: string }
const current = `FROM coach_current c WHERE c.session_id=$1 AND c.release=$2 AND c.trainee=$3`
const same = `${current} AND c.tenant=$4 AND c.epoch=$5 AND c.revision=$6`
const read = `SELECT r.turn_id,r.skill,r.feedback FROM coach_current c JOIN coach_result r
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
function coachEndpoint(): string | null {
  const upstream = process.env['COACH_UPSTREAM_URL']
  if (upstream === undefined)
    return import.meta.env.DEV ? 'http://127.0.0.1:18732/coach' : null
  try {
    const url = new URL(upstream)
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      url.protocol !== 'https:'
    )
      return null
    return `${url.origin}/coach`
  } catch {
    return null
  }
}
const handle: APIRoute = async ({ request, params }) => {
  const releaseEnv = process.env['COACH_RELEASE'],
    key = process.env['COACH_LOCAL_KEY'],
    canary = process.env['COACH_CANARY'] === '1',
    endpoint = coachEndpoint()
  if (
    (!import.meta.env.DEV && !canary) ||
    !endpoint ||
    !releaseEnv ||
    !/^[a-f0-9]{64}$/.test(releaseEnv) ||
    !key ||
    key.length < 32
  )
    return reply(404)
  const release: string = releaseEnv
  const coachUrl: string = endpoint
  const coachKey: string = key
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
  const sessionId: string = id
  const deadline = new Date(Date.now() + 15_000)
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)])
  const write = <T extends QueryResultRow>(
    sql: string,
    args: (string | null)[],
  ) =>
    transaction(async (client) => {
      signal.throwIfAborted()
      const remaining = deadline.getTime() - Date.now()
      if (remaining <= 0) throw new Error('Coach deadline exceeded')
      await client.query("SELECT set_config('statement_timeout', $1, true)", [
        String(Math.min(remaining, 2000)),
      ])
      signal.throwIfAborted()
      return client.query<T>(sql, args)
    })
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
    const args: string[] = [sessionId, release, user]
    const audit = async (
      action: 'TRAINING_COACH_READ' | 'TRAINING_COACH_GENERATED',
    ) => {
      const workspaceId = await resolveAuditWorkspace(user)
      await writeAuditEvent({
        action,
        userId: user,
        workspaceId,
        severity: 'LOW',
        resourceType: 'training_session',
        resourceId: sessionId,
        status: 'success',
        metadata: { sessionId, release },
      })
    }
    if (!post) {
      const row = (await query<Answer>(read, args)).rows[0]
      if (!row) return reply(404)
      await audit('TRAINING_COACH_READ')
      return reply(200, row)
    }
    const snap = (await query<Snapshot>(`SELECT c.* ${current}`, args)).rows[0]
    if (!snap) return reply(404)
    const scope: string[] = [
      sessionId,
      release,
      user,
      snap.tenant,
      snap.epoch,
      snap.revision,
    ]
    const ticket = crypto.randomUUID()
    signal.throwIfAborted()
    const claim = await write<{ ticket: string }>(
      `INSERT INTO coach_result(session_id,tenant,epoch,revision,release,ticket,lease)
    SELECT c.session_id,c.tenant,c.epoch,c.revision,c.release,$7,$8::timestamptz ${same} AND clock_timestamp()<$8::timestamptz
    ON CONFLICT(session_id,tenant,epoch,revision,release) DO UPDATE SET ticket=excluded.ticket,lease=excluded.lease
    WHERE coach_result.skill IS NULL AND coach_result.lease<=clock_timestamp() AND excluded.lease>clock_timestamp() RETURNING ticket`,
      [...scope, ticket, deadline.toISOString()],
    )
    if (!claim.rows.length) {
      const saved = (
        await query<Answer>(
          `${read} AND c.tenant=$4 AND c.epoch=$5 AND c.revision=$6 AND c.trainee=$3`,
          scope,
        )
      ).rows[0]
      if (!saved) return reply(409)
      await audit('TRAINING_COACH_READ')
      return reply(200, saved)
    }
    const turns: TurnRow[] = [
      { id: 'c0', role: 'client', text: snap.opening },
      ...snap.turns.map((t, i) => ({
        id: `t${i}`,
        role: 'trainee',
        text: t.text,
      })),
    ]
    const response = await fetch(coachUrl, {
      method: 'POST',
      signal,
      // workerd rejects 'error' without the fetch_redirect_error flag; 'manual'
      // still never follows redirects and non-2xx is refused below.
      redirect: 'manual',
      headers: {
        'Authorization': `Bearer ${coachKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ release, turns }),
    })
    if (!response.ok) {
      console.error('[coach] upstream rejected', response.status)
      await response.body?.cancel()
      return reply(503)
    }
    const a: unknown = await response.json()
    if (
      !a ||
      typeof a !== 'object' ||
      !('turn' in a) ||
      !('skill' in a) ||
      (a.skill !== 'reflect' && a.skill !== 'clarify')
    )
      return reply(502)
    const feedback =
      'feedback' in a && typeof a.feedback === 'string' && a.feedback.trim()
        ? a.feedback.slice(0, 400)
        : null
    const turn = snap.turns.find((_, i) => a.turn === `t${i}`)
    if (!turn) return reply(502)
    signal.throwIfAborted()
    const result = await write<Answer>(
      `UPDATE coach_result r SET turn_id=$8,skill=$9,feedback=$10 ${same}
    AND r.session_id=c.session_id AND r.tenant=c.tenant AND r.epoch=c.epoch AND r.revision=c.revision
    AND r.release=c.release AND r.ticket=$7 AND r.lease>clock_timestamp()
    AND clock_timestamp()<$11::timestamptz AND r.skill IS NULL RETURNING r.turn_id,r.skill,r.feedback`,
      [...scope, ticket, turn.id, a.skill, feedback, deadline.toISOString()],
    )
    if (!result.rows.length) return reply(409)
    const row = (
      await query<Answer>(
        `${read} AND c.tenant=$4 AND c.epoch=$5 AND c.revision=$6 AND c.trainee=$3`,
        scope,
      )
    ).rows[0]
    if (!row) return reply(409)
    await audit('TRAINING_COACH_GENERATED')
    return reply(200, row)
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
  } catch (error) {
    console.error(
      '[coach] upstream failed',
      error instanceof Error ? error.name : 'unknown',
    )
    return reply(signal.aborted ? 504 : 503)
  }
}
export const POST = handle
export const GET = handle
