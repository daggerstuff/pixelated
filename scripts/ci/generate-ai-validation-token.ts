#!/usr/bin/env tsx
/**
 * Generate the bearer token used by the AI validation workflow.
 *
 * The token is signed with the same HMAC-SHA256 scheme the API verifies in
 * apps/web/src/lib/ai/validation/token.ts: base64(JSON payload) + "." +
 * base64(HMAC-SHA256(base64 payload, AI_VALIDATION_SECRET)).
 */
import { appendFileSync } from 'node:fs'

import { createAiValidationToken } from '../../apps/web/src/lib/ai/validation/token'

function main(): void {
  const secret = process.env['AI_VALIDATION_SECRET']?.trim()
  if (!secret) {
    console.error(
      'AI_VALIDATION_SECRET is required to generate the AI validation token.',
    )
    process.exit(1)
  }

  const token = createAiValidationToken(secret)
  const githubOutput = process.env['GITHUB_OUTPUT']
  if (githubOutput) {
    appendFileSync(githubOutput, `token=${token}\n`)
    console.log('AI validation token written to GITHUB_OUTPUT.')
    return
  }

  process.stdout.write(`${token}\n`)
}

main()
