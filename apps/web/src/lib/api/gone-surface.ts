/**
 * `410 Gone` for an API surface excluded from the pilot release.
 *
 * A stable JSON code lets callers distinguish an excluded surface from a
 * transient failure, and the body carries no fabricated data.
 */
export function goneSurfaceResponse(code: string, error: string): Response {
  return new Response(JSON.stringify({ error, code }), {
    status: 410,
    headers: {
      'Content-Type': 'application/json',
      'Deprecation': 'true',
    },
  })
}
