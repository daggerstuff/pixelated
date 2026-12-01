/**
 * FHIR R4 Optimistic Concurrency — ETag and If-Match
 *
 * FHIR R4 REST updates support optimistic locking through the standard HTTP
 * precondition headers: a server returns a weak validator (`W/"<versionId>"`)
 * on read, and a client that wants to update a resource must send that value
 * back in `If-Match`. When the stored version has moved on, the update is
 * refused with 412 Precondition Failed rather than silently overwriting
 * another writer's change.
 *
 * @see https://hl7.org/fhir/R4/http.html#concurrency
 */

/**
 * Builds the weak ETag for a FHIR resource at a given version.
 *
 * FHIR requires the weak form (`W/"..."`) because the validator covers the
 * resource's semantic version, not a byte-exact representation.
 *
 * @param versionId - The resource's current `meta.versionId`.
 * @returns The weak ETag value, e.g. `W/"3"`.
 */
export function generateETag(versionId: string): string {
  return `W/"${versionId}"`
}

/**
 * Parses the version id out of an ETag value.
 *
 * FHIR R4 mandates the weak form (`W/"3"`) for validators in both directions.
 * This parser deliberately also accepts the strong form (`"3"`) as an
 * accepted deviation from literal FHIR conformance: some clients and proxies
 * strip the `W/` weakness marker in transit, and rejecting the bare form would
 * leave those clients unable to update at all. A version mismatch still fails
 * closed with 412 either way. A wildcard (`*`) is not a version and yields
 * null.
 *
 * @param etag - The raw `If-Match` value.
 * @returns The version id, or null when the value carries none.
 */
export function parseETag(etag: string): string | null {
  const trimmed = etag.trim()
  const match = /^(?:W\/)?"([^"]*)"$/.exec(trimmed)
  return match?.[1] ?? null
}

/**
 * Reads the `If-Match` precondition from a request's headers.
 *
 * @param request - The incoming request.
 * @returns The header value, or null when the client sent none.
 */
export function getIfMatch(request: Request): string | null {
  return request.headers.get('If-Match')
}
