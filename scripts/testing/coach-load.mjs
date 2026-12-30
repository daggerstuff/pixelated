import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export async function rehearseLoad({ origin, sql, tokens }) {
  const sessions = sql(`WITH seeded AS (
    INSERT INTO sessions(id,therapist_id,workspace_id,session_type,context,state)
    SELECT gen_random_uuid(),u.id,u.workspace_id,'training','{"practice":true,"synthetic":true}','active'
    FROM users u CROSS JOIN generate_series(1,270)
    WHERE u.email IN ('trainee@example.invalid','trainee-role@example.invalid') RETURNING id,therapist_id
  ), assigned AS (
    INSERT INTO coach_assignment(session_id,tenant,trainee,faculty,opening,release,expires,revoked)
    SELECT s.id,s.therapist_id,s.therapist_id,f.id,'Fictional opening',repeat('0',64),now()+interval '30 minutes',false
    FROM seeded s CROSS JOIN users f WHERE f.email='faculty@example.invalid' RETURNING session_id,trainee
  ) SELECT a.session_id, CASE u.email WHEN 'trainee@example.invalid' THEN 0 ELSE 3 END
    FROM assigned a JOIN users u ON u.id=a.trainee ORDER BY a.session_id`).split('\n').map(row => row.split('|'))
  assert.equal(sessions.length, 540)
  const sourceBySession = new Map(sessions.map(([id], index) => [id, `198.18.${Math.floor(index / 20)}.${index % 20 + 1}`]))
  const request = (id, endpoint, actor, method = 'GET', headers = {}, body) => fetch(
    `${origin}/api/training/sessions/${id}/${endpoint}`,
    { method, headers: { origin, 'X-Forwarded-For': sourceBySession.get(id), cookie: `auth_token=${tokens[actor]}`, ...headers }, body, signal: AbortSignal.timeout(20000) },
  )
  const p95 = values => Math.round(values.sort((a,b) => a-b)[Math.ceil(values.length * .95)-1])
  let missedTargets = false
  for (const [index, concurrency] of [1,5,10].entries()) {
    const batch = sessions.slice(index * 180, (index + 1) * 180)
    const messageMs = [], feedbackMs = []
    let cursor = 0, success = 0, denied = 0
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < batch.length) {
        const [id, owner] = batch[cursor++]
        const actor = Number(owner)
        const headers = { 'Content-Type': 'application/json', 'X-Message-Submission-Id': randomUUID() }
        const body = JSON.stringify({ content: 'Synthetic load exercise.' })
        let start = performance.now()
        const saved = await request(id, 'messages', actor, 'POST', headers, body)
        messageMs.push(performance.now() - start)
        const message = await saved.json()
        start = performance.now()
        const feedback = await request(id, 'coach', actor, 'POST')
        feedbackMs.push(performance.now() - start)
        const answer = await feedback.json()
        if (saved.status === 201 && feedback.status === 200 && answer?.turn_id === message?.id) success++
        if (feedback.status === 200) {
          const retry = await request(id, 'coach', actor, 'POST')
          assert.equal(retry.status, 200)
          assert.deepEqual(await retry.json(), answer)
        }
        for (const method of ['GET', 'POST']) {
          const response = await request(id, 'coach', actor === 0 ? 3 : 0, method)
          assert.equal(response.status, 404)
          await response.arrayBuffer()
          denied++
        }
      }
    }))
    assert(batch.every(([id]) => /^[a-f0-9-]{36}$/.test(id)))
    const ids = batch.map(([id]) => `'${id}'`).join(',')
    assert.equal(sql(`SELECT count(*) FROM (SELECT session_id FROM coach_result WHERE session_id IN (${ids}) GROUP BY session_id HAVING count(*)>1) d`), '0')
    assert.equal(sql(`SELECT count(*) FROM coach_result WHERE session_id IN (${ids}) AND skill IS NOT NULL`), String(success))
    const result = { concurrency, success, attempted: batch.length, crossTenantDenied: denied, duplicateResults: 0, messageP95Ms: p95(messageMs), feedbackP95Ms: p95(feedbackMs) }
    console.log(JSON.stringify(result))
    missedTargets ||= success / batch.length < .99 || result.messageP95Ms > 5000 || result.feedbackP95Ms > 15000
  }
  const [id, owner] = sessions[0]
  const actor = Number(owner)
  assert.equal((await request(id, 'coach', actor)).status, 200)
  let start = performance.now()
  sql(`UPDATE coach_assignment SET revoked=true WHERE session_id='${id}'`)
  const committed = performance.now()
  for (const method of ['GET', 'POST']) assert.equal((await request(id, 'coach', actor, method)).status, 404)
  const blocked = performance.now()
  console.log(JSON.stringify({ revokeToBothDenialsMs: Math.round(blocked-start), commitToBothDenialsMs: Math.round(blocked-committed) }))
  assert(blocked-start <= 300000)
  assert(!missedTargets, 'One or more provisional fixture load targets missed')
}
