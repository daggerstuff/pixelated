import {
  isSealedValue,
  openFromStorage,
} from '../../../security/field-encryption'

// Rows written through the repositories are sealed when ENCRYPTION_KEY is
// set (CI exports one) and plain JSON strings otherwise; both shapes must
// decode to the same resource.
export interface StoredResource {
  id?: string
  meta?: { versionId?: string } & Record<string, unknown>
  [key: string]: unknown
}

export function storedResource(raw: unknown): StoredResource {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isSealedValue(parsed)) {
        return openFromStorage(parsed) as StoredResource
      }
      return parsed as StoredResource
    } catch {
      return { value: raw }
    }
  }
  return openFromStorage(raw) as StoredResource
}
