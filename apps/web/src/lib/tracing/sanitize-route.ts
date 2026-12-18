/**
 * Segments whose following path segment is always a resource identifier.
 * A name (or any other identifier) appearing there must never reach logs,
 * so it is replaced with ':id' regardless of shape.
 */
const PHI_PARENT_SEGMENTS = new Set([
  'patients',
  'patient',
  'encounters',
  'observations',
  'appointments',
  'claims',
  'consents',
  'service-requests',
  'questionnaires',
  'questionnaire-responses',
  'documents',
  'document-references',
  'notes',
])

/**
 * Replace identifier-like path segments with ':id' so spans and logs never
 * carry patient or resource identifiers. Two shapes are collapsed:
 * machine-shaped IDs (UUIDs, long hex/opaque tokens, pure numbers) anywhere,
 * and any segment directly following a PHI-bearing collection segment.
 */
export function sanitizeRoutePath(pathname: string): string {
  const segments = pathname.split('/')
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]
    if (!segment) continue
    const previous = i > 0 ? segments[i - 1]?.toLowerCase() : undefined
    if (previous && PHI_PARENT_SEGMENTS.has(previous)) {
      segments[i] = ':id'
      continue
    }
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        segment,
      )
    ) {
      segments[i] = ':id'
      continue
    }
    if (/^[0-9a-f]{16,}$/i.test(segment)) {
      segments[i] = ':id'
      continue
    }
    if (/^\d+$/.test(segment)) {
      segments[i] = ':id'
      continue
    }
    if (segment.length > 32) {
      segments[i] = ':id'
    }
  }
  return segments.join('/')
}
