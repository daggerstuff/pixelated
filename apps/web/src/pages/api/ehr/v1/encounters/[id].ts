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
import { EncounterRepository } from '@/lib/ehr-native/repositories'
/** EHR Native — Encounter Item API (F1.6) */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * GET /api/ehr/v1/encounters/[id]
 * Get an encounter by ID.
 * @returns 200 with encounter, or 403/404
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
  const encounter = await repo.findById(encounterId)
  if (!encounter) return ehrNotFound('Encounter', encounterId)
  return ehrSuccess(encounter)
})

/**
 * PATCH /api/ehr/v1/encounters/[id]
 * Update an encounter with partial FHIR Encounter fields.
 * @returns 200 with updated encounter, or 403/404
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

  const encounter = await repo.update(encounterId, raw)
  if (!encounter) return ehrNotFound('Encounter', encounterId)
  return ehrSuccess(encounter)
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

    const encounter = await repo.deactivate(encounterId)
    if (!encounter)
      return ehrForbidden(
        `Encounter ${encounterId} exists, but your role may not update it.`,
      )
    return ehrSuccess(encounter)
  },
)
