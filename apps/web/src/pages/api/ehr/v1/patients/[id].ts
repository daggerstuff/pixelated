import {
  resolveTenantId,
  requireEHRPermission,
  ehrSuccess,
  ehrValidationError,
  ehrNotFound,
  ehrPreconditionFailed,
  ehrForbidden,
  withETag,
  isFhirUuid,
} from '@/lib/ehr-native/api'
/** EHR Native — Patient Item API (F1.6) */
import { generateETag, getIfMatch } from '@/lib/ehr-native/fhir/etag'
import {
  PreconditionFailedError,
  WriteForbiddenError,
  type VersionedResource,
} from '@/lib/ehr-native/repositories'
import { PatientService } from '@/lib/ehr-native/services'
import type { Patient } from '@/lib/ehr-native/types'
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * GET /api/ehr/v1/patients/[id]
 * Get a patient by ID. Requires `read_patient` permission.
 * The response carries the resource's weak ETag for use in `If-Match`.
 * @param ctx - Astro route context
 * @param caller - Authenticated caller
 * @returns 200 with patient + ETag, or 403/404
 */
export const GET = withV1Contract('getPatient', async (ctx, caller) => {
  const patientId = ctx.params?.['id']
  if (!isFhirUuid(patientId))
    return ehrValidationError('Patient ID must be a UUID.')
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const perm = await requireEHRPermission(
    caller.user.role,
    'read_patient',
    caller.user.id,
    tenantId,
    patientId,
  )
  if (!perm.allowed) return perm.response
  const service = new PatientService(perm.rlsContext)

  const versioned = await service.getPatientVersioned(patientId)
  if (!versioned) return ehrNotFound('Patient', patientId)
  return withETag(ehrSuccess(versioned.resource), versioned.etag)
})

/**
 * PATCH /api/ehr/v1/patients/[id]
 * Update a patient. Requires `write_patient` permission.
 *
 * When the request carries `If-Match`, the write is conditional: a stale
 * validator returns 412 and the resource is left untouched.
 * @param ctx - Astro route context
 * @param caller - Authenticated caller
 * @returns 200 with updated patient + ETag, or 400/403/404/412
 */
export const PATCH = withV1Contract('updatePatient', async (ctx, caller) => {
  const patientId = ctx.params?.['id']
  if (!isFhirUuid(patientId))
    return ehrValidationError('Patient ID must be a UUID.')
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const perm = await requireEHRPermission(
    caller.user.role,
    'write_patient',
    caller.user.id,
    tenantId,
    patientId,
  )
  if (!perm.allowed) return perm.response
  const service = new PatientService(perm.rlsContext)

  const raw = await ctx.request.json().catch(() => null)
  if (!raw || typeof raw !== 'object')
    return ehrValidationError('Request body must be a JSON object.')

  try {
    const updated = await service.updatePatient(patientId, {
      fhirResource: raw as Partial<Patient>,
      ifMatch: getIfMatch(ctx.request),
    })
    if (!updated) return ehrNotFound('Patient', patientId)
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
    return ehrValidationError(
      err instanceof Error ? err.message : 'Invalid patient update data.',
    )
  }
})

/**
 * DELETE /api/ehr/v1/patients/[id]
 * Deactivate a patient (soft delete). Requires `write_patient` permission.
 * @param ctx - Astro route context
 * @param caller - Authenticated caller
 * @returns 200 with deactivated patient, or 403/404
 */
export const DELETE = withV1Contract(
  'deactivatePatient',
  async (ctx, caller) => {
    const patientId = ctx.params?.['id']
    if (!isFhirUuid(patientId))
      return ehrValidationError('Patient ID must be a UUID.')
    const tenantId = resolveTenantId(caller.user.accountId)
    if (!tenantId)
      return ehrValidationError('Tenant association required for EHR access.')
    const perm = await requireEHRPermission(
      caller.user.role,
      'write_patient',
      caller.user.id,
      tenantId,
      patientId,
    )
    if (!perm.allowed) return perm.response
    const service = new PatientService(perm.rlsContext)

    let deactivated: VersionedResource<Patient> | null
    try {
      deactivated = await service.deactivatePatient(patientId)
    } catch (err) {
      if (err instanceof WriteForbiddenError) return ehrForbidden(err.message)
      throw err
    }
    if (!deactivated) return ehrNotFound('Patient', patientId)
    return ehrSuccess(deactivated.resource)
  },
)
