import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export const SEAL_MARKER = '__enc_v1' as const
const IV_BYTES = 12
const TAG_BYTES = 16

interface SealedValue {
  [SEAL_MARKER]: string
}

let warnedMissingKey = false

function phiEncryptionKey(): Buffer | null {
  const raw = process.env['ENCRYPTION_KEY']?.trim()
  if (!raw) return null
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex')
  const asBase64 = Buffer.from(raw, 'base64')
  if (asBase64.length === 32) return asBase64
  const asUtf8 = Buffer.from(raw, 'utf8')
  if (asUtf8.length === 32) return asUtf8
  return null
}

function missingKey(): Error {
  return new Error(
    'ENCRYPTION_KEY must be set to a 32-byte key (utf8 string or base64) to protect PHI at rest',
  )
}

export function isSealedValue(raw: unknown): raw is SealedValue {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    typeof (raw as SealedValue)[SEAL_MARKER] === 'string'
  )
}

// Returns a JSON string ready for a JSONB column: either the plain payload
// (non-production without a key) or the sealed envelope. Drivers that hand
// JSON strings to Postgres let the column parse them into jsonb objects.
export function sealForStorage(value: unknown): string {
  const key = phiEncryptionKey()
  if (!key) {
    // Passthrough is allowed only for explicit local development/test runs.
    // Every other environment (unset, staging, production) fails closed.
    const env = process.env['NODE_ENV']
    if (env !== 'development' && env !== 'test') throw missingKey()
    if (!warnedMissingKey) {
      warnedMissingKey = true
      console.warn(
        '[field-encryption] ENCRYPTION_KEY unset — writing PHI plaintext (non-production only)',
      )
    }
    return JSON.stringify(value ?? null)
  }
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const plaintext = Buffer.from(JSON.stringify(value ?? null), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  const sealed: SealedValue = {
    [SEAL_MARKER]: Buffer.concat([iv, tag, ciphertext]).toString('base64'),
  }
  return JSON.stringify(sealed)
}

export function openFromStorage<T>(raw: T, context?: string): T {
  let value: unknown = raw
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        value = JSON.parse(value)
      } catch {
        return raw
      }
    }
  }
  if (!isSealedValue(value)) return value as T
  const key = phiEncryptionKey()
  if (!key)
    throw new Error(
      `[field-encryption][${context ?? 'open'}] ${missingKey().message}`,
    )
  const blob = Buffer.from(value[SEAL_MARKER], 'base64')
  if (blob.length <= IV_BYTES + TAG_BYTES) {
    throw new Error(
      `[field-encryption][${context ?? 'open'}] Ciphertext payload too short`,
    )
  }
  const iv = blob.subarray(0, IV_BYTES)
  const tag = blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
  const ciphertext = blob.subarray(IV_BYTES + TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  try {
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ])
    return JSON.parse(plaintext.toString('utf8')) as T
  } catch (error) {
    throw new Error(
      `[field-encryption][${context ?? 'open'}] Failed to decrypt stored FHIR resource (${(error as Error).message})`,
    )
  }
}
