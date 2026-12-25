import { createInterface } from 'node:readline/promises'
import { chromium, expect } from '@playwright/test'
import { saveMessage } from './coach-save-message.mjs'

const [origin, session, database] = process.argv.slice(2)
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin ?? '') || !uuid.test(session ?? '') || !/^coach_browser_[0-9]+$/.test(database ?? '') || !process.stdin.isTTY) {
  throw new Error('Usage (interactive): node scripts/testing/coach-auth0-acceptance.mjs http://127.0.0.1:PORT SESSION_UUID DISPOSABLE_DB')
}

const approvedText = process.env.COACH_REHEARSAL_MESSAGE?.trim()
if (!approvedText || approvedText.length > 1000) throw new Error('Set COACH_REHEARSAL_MESSAGE to the approved synthetic trainee turn')

const endpoint = `${origin}/api/training/sessions/${session}/coach`
const terminal = createInterface({ input: process.stdin, output: process.stdout })
const browser = await chromium.launch({ headless: false }).catch((error) => { terminal.close(); throw error })
try {
  let turn
  for (const [role, expectedStatus] of [['trainee', 200], ['faculty', 200], ['unrelated', 404]]) {
    const context = await browser.newContext()
    try {
      expect((await context.request.get(endpoint)).status()).toBe(401)
      const page = await context.newPage()
      await page.goto(origin)
      const confirmed = await terminal.question(`Sign in through the isolated Auth0 tenant as ${role}. Type ready after completing sign-in: `)
      if (confirmed.trim() !== 'ready') throw new Error('Acceptance interrupted')
      if (role === 'trainee') {
        expect((await context.request.get(endpoint)).status()).toBe(404)
        await page.goto(`${origin}/training/session/${session}`)
        turn = await saveMessage(page, origin, session, database, approvedText)
        const panel = page.locator('#local-coach')
        const status = panel.getByRole('status')
        const generated = page.waitForResponse((response) => response.url() === endpoint && response.request().method() === 'POST')
        await panel.getByRole('button', { name: 'Request feedback' }).click()
        expect((await generated).status()).toBe(200)
        await expect(status).toContainText(`Cited turn: ${turn}`)
        await page.reload()
        await panel.getByRole('button', { name: 'Load saved feedback' }).click()
        await expect(status).toContainText(`Cited turn: ${turn}`)
      } else {
        const saved = await context.request.get(endpoint)
        expect(saved.status()).toBe(expectedStatus)
        if (expectedStatus === 200) expect((await saved.json()).turn_id).toBe(turn)
        expect((await context.request.post(endpoint, { headers: { Origin: origin } })).status()).toBe(404)
      }
      await context.clearCookies()
      expect((await context.request.get(endpoint)).status()).toBe(401)
      console.log(`PASS: ${role} session and access checks`)
    } finally {
      await context.close()
    }
  }
} finally {
  terminal.close()
  await browser.close()
}
