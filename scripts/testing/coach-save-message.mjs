import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { expect } from '@playwright/test'

export async function saveMessage(page, origin, session, database, approvedText) {
  if (!/^coach_browser_[0-9]+$/.test(database)) throw new Error('Disposable database required')
  const text = approvedText ?? `That sounds frustrating. Synthetic rehearsal ${randomUUID()}.`
  const endpoint = `${origin}/api/training/sessions/${session}/messages`
  await page.locator('#message-input').fill(text)
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.url() === endpoint && res.request().method() === 'POST'),
    page.locator('#send-message').click(),
  ])
  expect(response.status()).toBe(201)
  const saved = await response.json()
  expect(saved.content).toBe(text)
  expect(saved.id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
  const env = { ...process.env }
  delete env.PGSERVICE
  delete env.PGOPTIONS
  env.PGUSER = execFileSync('id', ['-un'], { encoding: 'utf8' }).trim()
  const socket = process.env['COACH_BROWSER_DB_SOCKET'] ?? '/var/run/postgresql'
  const port = process.env['COACH_BROWSER_DB_PORT'] ?? '5432'
  const rowCount = execFileSync('psql', [
    '-XAt', '-h', socket, '-p', port, '-d', database,
    '-v', 'ON_ERROR_STOP=1', '-v', `session=${session}`, '-v', `turn=${saved.id}`, '-v', `content=${text}`,
  ], {
    encoding: 'utf8', timeout: 10000,
    env,
    input: `SELECT count(*) FROM training_session_messages m JOIN coach_assignment a
      ON a.session_id=m.session_id AND a.trainee=m.therapist_id
      WHERE m.session_id=:'session' AND m.id=:'turn' AND m.content=:'content';\n`,
  }).trim()
  expect(rowCount).toBe('1')
  return saved.id
}
