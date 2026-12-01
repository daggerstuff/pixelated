/**
 * EHR Native — FHIR date/time to database timestamp conversion.
 *
 * FHIR `dateTime` admits reduced precision (`2024`, `2024-01`, `2024-01-02`),
 * while the denormalized query columns are `TIMESTAMPTZ`. A reduced-precision
 * value denotes its whole period, so it binds at the start of that period in
 * UTC, and a value carrying no timezone is read as UTC so the stored instant
 * does not depend on the server's locale.
 */

const REDUCED_PRECISION = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/
const TIMEZONE_SUFFIX = /(?:Z|[+-]\d{2}:\d{2})$/

/**
 * Converts a FHIR `dateTime` into an ISO-8601 instant that binds to
 * `TIMESTAMPTZ` without the database rejecting the text form.
 *
 * @param value - FHIR `dateTime` string, or null/undefined when absent
 * @returns The instant as an ISO-8601 string, or null when absent
 * @throws RangeError when the value is not a FHIR `dateTime`
 */
export function fhirDateTimeToInstant(
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined || value === '') return null
  const reduced = REDUCED_PRECISION.exec(value)
  if (reduced) {
    const year = reduced[1]
    const month = reduced[2] ?? '01'
    const day = reduced[3] ?? '01'
    return `${year}-${month}-${day}T00:00:00.000Z`
  }
  const zoned = TIMEZONE_SUFFIX.test(value) ? value : `${value}Z`
  const parsed = new Date(zoned)
  if (Number.isNaN(parsed.getTime())) {
    throw new RangeError(`Not a FHIR dateTime: ${value}`)
  }
  return parsed.toISOString()
}
