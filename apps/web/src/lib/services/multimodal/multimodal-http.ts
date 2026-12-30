import { createHash, randomUUID } from 'node:crypto'

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function extensionFromFilename(filename: string): string | null {
  const match = /\.([a-z0-9]{1,8})$/i.exec(filename.trim())
  if (!match?.[1]) return null
  return match[1].toLowerCase()
}

function extensionFromMimeType(mimeType: string): string | null {
  const subtype = mimeType.split('/')[1]?.split(';')[0]?.trim().toLowerCase()
  if (!subtype) return null
  if (subtype === 'mpeg') return 'mp3'
  if (subtype === 'x-wav' || subtype === 'wave') return 'wav'
  if (subtype === 'ogg') return 'ogg'
  if (subtype === 'webm') return 'webm'
  if (subtype === 'mp4' || subtype === 'm4a') return 'm4a'
  return /^[a-z0-9]{1,8}$/.test(subtype) ? subtype : null
}

export function resolveAudioFileExtension(
  filename: string,
  mimeType: string,
): string {
  return (
    extensionFromFilename(filename) ?? extensionFromMimeType(mimeType) ?? 'bin'
  )
}

export function resolveAudioCodec(mimeType: string): string | null {
  const subtype = mimeType.split('/')[1]?.split(';')[0]?.trim().toLowerCase()
  if (!subtype) return null
  if (subtype === 'mpeg') return 'mp3'
  if (subtype === 'x-wav' || subtype === 'wave') return 'wav'
  return subtype.slice(0, 50)
}

export function buildAudioStorageKey(input: {
  workspaceId: string
  recordingId?: string
  extension: string
}): { recordingId: string; storageKey: string } {
  const recordingId = input.recordingId ?? randomUUID()
  return {
    recordingId,
    storageKey: `audio/${input.workspaceId}/${recordingId}.${input.extension}`,
  }
}
