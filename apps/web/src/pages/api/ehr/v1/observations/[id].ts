import {
  resolveTenantId,
  requireEHRPermission,
  createEHRRLSContext,
  ehrSuccess,
  ehrValidationError,
  ehrNotFound,
  ehrForbidden,
  isFhirUuid,
} from '@/lib/ehr-native/api'
import { ObservationRepository } from '@/lib/ehr-native/repositories'
/** EHR Native — Observation Item API (F1.6) */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * GET /api/ehr/v1/observations/[id]
 * Get an observation by ID.
 * @returns 200 with observation, or 403/404
 */
export const GET = withV1Contract('getObservation', async (ctx, caller) => {
  const observationId = ctx.params?.['id']
  if (!isFhirUuid(observationId))
    return ehrValidationError('Observation ID must be a UUID.')
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const repo = new ObservationRepository(
    createEHRRLSContext(caller.user.id, caller.user.role, tenantId),
  )
  const patientId = await repo.findPatientIdById(observationId)
  if (!patientId) return ehrNotFound('Observation', observationId)
  const perm = await requireEHRPermission(
    caller.user.role,
    'read_observation',
    caller.user.id,
    tenantId,
    patientId,
  )
  if (!perm.allowed) return perm.response

  const observation = await repo.findById(observationId)
  if (!observation) return ehrNotFound('Observation', observationId)
  return ehrSuccess(observation)
})

/**
 * PATCH /api/ehr/v1/observations/[id]
 * Update an observation with partial fields.
 * @returns 200 with updated observation, or 403/404
 */
export const PATCH = withV1Contract(
  'updateObservation',
  async (ctx, caller) => {
    const observationId = ctx.params?.['id']
    if (!isFhirUuid(observationId))
      return ehrValidationError('Observation ID must be a UUID.')
    const tenantId = resolveTenantId(caller.user.accountId)
    if (!tenantId)
      return ehrValidationError('Tenant association required for EHR access.')
    const repo = new ObservationRepository(
      createEHRRLSContext(caller.user.id, caller.user.role, tenantId),
    )
    const patientId = await repo.findPatientIdById(observationId)
    if (!patientId) return ehrNotFound('Observation', observationId)
    const perm = await requireEHRPermission(
      caller.user.role,
      'write_observation',
      caller.user.id,
      tenantId,
      patientId,
    )
    if (!perm.allowed) return perm.response

    const raw = await ctx.request.json().catch(() => null)
    if (!raw) return ehrValidationError('Request body must be valid JSON.')

    const observation = await repo.update(observationId, raw)
    if (!observation) return ehrNotFound('Observation', observationId)
    return ehrSuccess(observation)
  },
)

/**
 * DELETE /api/ehr/v1/observations/[id]
 * Deactivate an observation (soft delete). Requires `write_observation` permission.
 * @returns 200 with deactivated observation, or 403/404
 */
export const DELETE = withV1Contract(
  'deactivateObservation',
  async (ctx, caller) => {
    const observationId = ctx.params?.['id']
    if (!isFhirUuid(observationId))
      return ehrValidationError('Observation ID must be a UUID.')
    const tenantId = resolveTenantId(caller.user.accountId)
    if (!tenantId)
      return ehrValidationError('Tenant association required for EHR access.')
    const repo = new ObservationRepository(
      createEHRRLSContext(caller.user.id, caller.user.role, tenantId),
    )
    const patientId = await repo.findPatientIdById(observationId)
    if (!patientId) return ehrNotFound('Observation', observationId)
    const perm = await requireEHRPermission(
      caller.user.role,
      'write_observation',
      caller.user.id,
      tenantId,
      patientId,
    )
    if (!perm.allowed) return perm.response

    const observation = await repo.deactivate(observationId)
    if (!observation)
      return ehrForbidden(
        `Observation ${observationId} exists, but your role may not update it.`,
      )
    return ehrSuccess(observation)
  },
)
