import {
  resolveTenantId,
  requireEHRPermission,
  ehrSuccess,
  ehrValidationError,
  ehrNotFound,
  ehrPreconditionFailed,
  withETag,
} from '@/lib/ehr-native/api'
import { generateETag, getIfMatch } from '@/lib/ehr-native/fhir/etag'
import {
  ObservationRepository,
  PreconditionFailedError,
} from '@/lib/ehr-native/repositories'
/** EHR Native — Observation Item API (F1.6) */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * GET /api/ehr/v1/observations/[id]
 * Get an observation by ID. The response carries the resource's weak ETag.
 * @returns 200 with observation + ETag, or 403/404
 */
export const GET = withV1Contract('getObservation', async (ctx, caller) => {
  const observationId = ctx.params?.['id']
  if (!observationId) return ehrValidationError('Observation ID is required.')
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const perm = await requireEHRPermission(
    caller.user.role,
    'read_observation',
    caller.user.id,
    tenantId,
  )
  if (!perm.allowed) return perm.response
  const repo = new ObservationRepository(perm.rlsContext)

  const versioned = await repo.findByIdVersioned(observationId)
  if (!versioned) return ehrNotFound('Observation', observationId)
  return withETag(ehrSuccess(versioned.resource), versioned.etag)
})

/**
 * PATCH /api/ehr/v1/observations/[id]
 * Update an observation with partial fields.
 *
 * When the request carries `If-Match`, the write is conditional: a stale
 * validator returns 412 and the resource is left untouched.
 * @returns 200 with updated observation + ETag, or 400/403/404/412
 */
export const PATCH = withV1Contract(
  'updateObservation',
  async (ctx, caller) => {
    const observationId = ctx.params?.['id']
    if (!observationId) return ehrValidationError('Observation ID is required.')
    const tenantId = resolveTenantId(caller.user.accountId)
    if (!tenantId)
      return ehrValidationError('Tenant association required for EHR access.')
    const perm = await requireEHRPermission(
      caller.user.role,
      'write_observation',
      caller.user.id,
      tenantId,
    )
    if (!perm.allowed) return perm.response
    const repo = new ObservationRepository(perm.rlsContext)

    const raw = await ctx.request.json().catch(() => null)
    if (!raw) return ehrValidationError('Request body must be valid JSON.')

    try {
      const updated = await repo.update(
        observationId,
        raw,
        getIfMatch(ctx.request),
      )
      if (!updated) return ehrNotFound('Observation', observationId)
      return withETag(ehrSuccess(updated.resource), updated.etag)
    } catch (err) {
      if (err instanceof PreconditionFailedError) {
        return ehrPreconditionFailed(
          err.actualVersionId === null
            ? undefined
            : generateETag(err.actualVersionId),
        )
      }
      throw err
    }
  },
)
