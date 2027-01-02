import { createHmac, timingSafeEqual } from 'node:crypto'

export interface AiValidationTokenPayload {
  purpose: 'ai-validation'
  scope: 'validation:read'
  iat: number
  exp: number
}

const TOKEN_PURPOSE = 'ai-validation' as const
const TOKEN_SCOPE = 'validation:read' as const
const DEFAULT_TTL_SECONDS = 300

function readSecret(secret: string): string {
  const trimmed = secret.trim()
  if (!trimmed) {
    throw new Error('AI_VALIDATION_SECRET is required')
  }
  return trimmed
}

export function createAiValidationToken(
  secret: string,
  options: { now?: number; expiresIn?: number } = {},
): string {
  const key = readSecret(secret)
  const now = options.now ?? Math.floor(Date.now() / 1000)
  const expiresIn = options.expiresIn ?? DEFAULT_TTL_SECONDS
  const payload: AiValidationTokenPayload = {
    purpose: TOKEN_PURPOSE,
    scope: TOKEN_SCOPE,
    iat: now,
    exp: now + expiresIn,
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64',
  )
  const signature = createHmac('sha256', key)
    .update(encoded, 'utf8')
    .digest('base64')
  return `${encoded}.${signature}`
}

export function verifyAiValidationToken(
  token: string,
  secret: string,
  options: { now?: number } = {},
): AiValidationTokenPayload | null {
  try {
    const key = readSecret(secret)
    const parts = token.split('.')
    if (parts.length !== 2) return null
    const [encoded, signature] = parts
    if (!encoded || !signature) return null

    const expected = createHmac('sha256', key)
      .update(encoded, 'utf8')
      .digest('base64')
    const actualBuffer = Buffer.from(signature, 'utf8')
    const expectedBuffer = Buffer.from(expected, 'utf8')
    if (
      actualBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(actualBuffer, expectedBuffer)
    ) {
      return null
    }

    const decoded = Buffer.from(encoded, 'base64').toString('utf8')
    const payload = JSON.parse(decoded) as Partial<AiValidationTokenPayload>
    if (payload.purpose !== TOKEN_PURPOSE || payload.scope !== TOKEN_SCOPE) {
      return null
    }
    if (typeof payload.iat !== 'number' || typeof payload.exp !== 'number') {
      return null
    }
    const now = options.now ?? Math.floor(Date.now() / 1000)
    if (payload.exp < now) return null

    return payload as AiValidationTokenPayload
  } catch {
    return null
  }
}

export function getAiValidationSecret(): string | null {
  if (typeof process === 'undefined') return null
  const raw = process.env['AI_VALIDATION_SECRET']
  if (!raw) return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}
