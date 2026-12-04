import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export const SEAL_MARKER = '__enc_v1' as const
const IV_BYTES = 12
const TAG_BYTES = 16

interface SealedValue {
  [SEAL_MARKER]: string
}

let warnedMissingKey = false

export function phiEncryptionKey(): Buffer | null {
  const raw = process.env['ENCRYPTION_KEY']
  if (!raw) return null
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

export function sealForStorage(value: unknown): unknown {
  const key = phiEncryptionKey()
  if (!key) {
    if (process.env['NODE_ENV'] === 'production') throw missingKey()
    if (!warnedMissingKey) {
      warnedMissingKey = true
      console.warn(
        '[field-encryption] ENCRYPTION_KEY unset — writing PHI plaintext (non-production only)',
      )
    }
    return value
  }
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const plaintext = Buffer.from(JSON.stringify(value ?? null), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  const sealed: SealedValue = {
    [SEAL_MARKER]: Buffer.concat([iv, tag, ciphertext]).toString('base64'),
  }
  return sealed
}

export function openFromStorage<T>(raw: T): T {
  if (!isSealedValue(raw)) return raw
  const key = phiEncryptionKey()
  if (!key) throw missingKey()
  const blob = Buffer.from((raw as SealedValue)[SEAL_MARKER], 'base64')
  if (blob.length <= IV_BYTES + TAG_BYTES) {
    throw new Error('Ciphertext payload too short')
  }
  const iv = blob.subarray(0, IV_BYTES)
  const tag = blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
  const ciphertext = blob.subarray(IV_BYTES + TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ])
  return JSON.parse(plaintext.toString('utf8')) as T
}
