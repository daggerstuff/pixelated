/**
 * AES-256-GCM envelope helpers for encrypted backup artifacts.
 *
 * Envelope layout: "PBK1" (4 bytes) || IV (12 bytes) || auth tag (16 bytes) ||
 * ciphertext. The IV and auth tag travel with the ciphertext so a stored
 * artifact is self-contained; the persistent key never leaves the process.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

export const BACKUP_ENVELOPE_MAGIC = Buffer.from('PBK1', 'ascii')
export const BACKUP_ENCRYPTION_ALGORITHM = 'aes-256-gcm'
const IV_LENGTH = 12
const AUTH_TAG_LENGTH = 16
const HEADER_LENGTH =
  BACKUP_ENVELOPE_MAGIC.length + IV_LENGTH + AUTH_TAG_LENGTH

function assertKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error('Invalid backup encryption key')
  }
}

export function encryptBackupPayload(plaintext, key) {
  assertKey(key)
  if (!Buffer.isBuffer(plaintext)) {
    throw new Error('Backup plaintext must be a Buffer')
  }
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv(BACKUP_ENCRYPTION_ALGORITHM, key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const authTag = cipher.getAuthTag()
  const envelope = Buffer.concat([
    BACKUP_ENVELOPE_MAGIC,
    iv,
    authTag,
    ciphertext,
  ])
  return {
    envelope,
    iv: iv.toString('hex'),
    algorithm: BACKUP_ENCRYPTION_ALGORITHM,
  }
}

export function decryptBackupPayload(envelope, key) {
  assertKey(key)
  if (!Buffer.isBuffer(envelope) || envelope.length < HEADER_LENGTH) {
    throw new Error('Backup ciphertext is malformed')
  }
  if (
    !envelope
      .subarray(0, BACKUP_ENVELOPE_MAGIC.length)
      .equals(BACKUP_ENVELOPE_MAGIC)
  ) {
    throw new Error('Backup ciphertext header is invalid')
  }
  const iv = envelope.subarray(
    BACKUP_ENVELOPE_MAGIC.length,
    BACKUP_ENVELOPE_MAGIC.length + IV_LENGTH,
  )
  const authTag = envelope.subarray(
    BACKUP_ENVELOPE_MAGIC.length + IV_LENGTH,
    HEADER_LENGTH,
  )
  const ciphertext = envelope.subarray(HEADER_LENGTH)
  const decipher = createDecipheriv(BACKUP_ENCRYPTION_ALGORITHM, key, iv)
  decipher.setAuthTag(authTag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}
