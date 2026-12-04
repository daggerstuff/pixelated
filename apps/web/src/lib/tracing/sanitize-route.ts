/**
 * Replace identifier-like path segments (UUIDs, long hex tokens, pure
 * numbers, very long opaque tokens) with `:id` so spans and logs never
 * carry patient or resource identifiers.
 */
export function sanitizeRoutePath(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) => {
      if (!segment) return segment
      if (
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          segment,
        )
      )
        return ':id'
      if (/^[0-9a-f]{16,}$/i.test(segment)) return ':id'
      if (/^\d+$/.test(segment)) return ':id'
      if (segment.length > 32) return ':id'
      return segment
    })
    .join('/')
}
