import {
  isSealedValue,
  openFromStorage,
} from '../../../security/field-encryption'

// Rows written through the repositories are sealed when ENCRYPTION_KEY is
// set (CI exports one) and plain JSON strings otherwise; both shapes must
// decode to the same resource.
export function storedResource<T = Record<string, unknown>>(raw: unknown): T {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (isSealedValue(parsed)) {
        return openFromStorage(parsed) as T
      }
      return parsed as T
    } catch {
      return raw as unknown as T
    }
  }
  return openFromStorage(raw) as T
}
