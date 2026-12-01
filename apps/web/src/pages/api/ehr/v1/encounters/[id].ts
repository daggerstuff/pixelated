import {
  resolveTenantId,
  requireEHRPermission,
  createEHRRLSContext,
  ehrSuccess,
  ehrValidationError,
  ehrNotFound,
  ehrPreconditionFailed,
  withETag,
  ehrForbidden,
  isFhirUuid,
} from '@/lib/ehr-native/api'
import { generateETag, getIfMatch } from '@/lib/ehr-native/fhir/etag'
import {
  EncounterRepository,
  PreconditionFailedError,
  WriteForbiddenError,
} from '@/lib/ehr-native/repositories'
/** EHR Native — Encounter Item API (F1.6) */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * GET /api/ehr/v1/encounters/[id]
 * Get an encounter by ID. The response carries the resource's weak ETag.
 * @returns 200 with encounter + ETag, or 403/404
 */
export const GET = withV1Contract('getEncounter', async (ctx, caller) => {
  const encounterId = ctx.params?.['id']
  if (!isFhirUuid(encounterId))
    return ehrValidationError('Encounter ID must be a UUID.')
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const repo = new EncounterRepository(
    createEHRRLSContext(caller.user.id, caller.user.role, tenantId),
  )
  const patientId = await repo.findPatientIdById(encounterId)
  if (!patientId) return ehrNotFound('Encounter', encounterId)
  const perm = await requireEHRPermission(
    caller.user.role,
    'read_encounter',
    caller.user.id,
    tenantId,
    patientId,
  )
  if (!perm.allowed) return perm.response

  const versioned = await repo.findByIdVersioned(encounterId)
  if (!versioned) return ehrNotFound('Encounter', encounterId)
  return withETag(ehrSuccess(versioned.resource), versioned.etag)
})

/**
 * PATCH /api/ehr/v1/encounters/[id]
 * Update an encounter with partial FHIR Encounter fields.
 *
 * When the request carries `If-Match`, the write is conditional: a stale
 * validator returns 412 and the resource is left untouched.
 * @returns 200 with updated encounter + ETag, or 400/403/404/412
 */
export const PATCH = withV1Contract('updateEncounter', async (ctx, caller) => {
  const encounterId = ctx.params?.['id']
  if (!isFhirUuid(encounterId))
    return ehrValidationError('Encounter ID must be a UUID.')
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const repo = new EncounterRepository(
    createEHRRLSContext(caller.user.id, caller.user.role, tenantId),
  )
  const patientId = await repo.findPatientIdById(encounterId)
  if (!patientId) return ehrNotFound('Encounter', encounterId)
  const perm = await requireEHRPermission(
    caller.user.role,
    'write_encounter',
    caller.user.id,
    tenantId,
    patientId,
  )
  if (!perm.allowed) return perm.response

  const raw = await ctx.request.json().catch(() => null)
  if (!raw) return ehrValidationError('Request body must be valid JSON.')

  try {
    const updated = await repo.update(encounterId, raw, getIfMatch(ctx.request))
    if (!updated) return ehrNotFound('Encounter', encounterId)
    return withETag(ehrSuccess(updated.resource), updated.etag)
  } catch (err) {
    if (err instanceof PreconditionFailedError) {
      return ehrPreconditionFailed(
        err.actualVersionId === null
          ? undefined
          : generateETag(err.actualVersionId),
      )
    }
    if (err instanceof WriteForbiddenError) return ehrForbidden(err.message)
    throw err
  }
})

/**
 * DELETE /api/ehr/v1/encounters/[id]
 * Deactivate an encounter (soft delete). Requires `write_encounter` permission.
 * @returns 200 with deactivated encounter, or 403/404
 */
export const DELETE = withV1Contract(
  'deactivateEncounter',
  async (ctx, caller) => {
    const encounterId = ctx.params?.['id']
    if (!isFhirUuid(encounterId))
      return ehrValidationError('Encounter ID must be a UUID.')
    const tenantId = resolveTenantId(caller.user.accountId)
    if (!tenantId)
      return ehrValidationError('Tenant association required for EHR access.')
    const repo = new EncounterRepository(
      createEHRRLSContext(caller.user.id, caller.user.role, tenantId),
    )
    const patientId = await repo.findPatientIdById(encounterId)
    if (!patientId) return ehrNotFound('Encounter', encounterId)
    const perm = await requireEHRPermission(
      caller.user.role,
      'write_encounter',
      caller.user.id,
      tenantId,
      patientId,
    )
    if (!perm.allowed) return perm.response

    const deactivated = await repo.deactivateVersioned(encounterId)
    if (!deactivated)
      return ehrForbidden(
        `Encounter ${encounterId} exists, but your role may not update it.`,
      )
    return withETag(
      ehrSuccess({ ...deactivated.resource, active: deactivated.active }),
      deactivated.etag,
    )
  },
)
