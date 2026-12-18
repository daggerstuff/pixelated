import {
  resolveTenantId,
  requireEHRPermission,
  ehrSuccess,
  ehrValidationError,
  ehrNotFound,
  isFhirUuid,
} from '@/lib/ehr-native/api'
import { consentService } from '@/lib/ehr-native/consent'
/** EHR Native — Consent Item API (F1.6) */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * GET /api/ehr/v1/consents/[id]
 * Verify consent for a specific patient (id = patientId).
 * Query params: minimumLevel (default: general), [stateCode], [treatmentCategory]
 * @returns 200 with consent verification, or 403/400
 */
export const GET = withV1Contract('getConsent', async (ctx, caller) => {
  const patientId = ctx.params?.['id']
  if (!isFhirUuid(patientId))
    return ehrValidationError('Patient ID must be a UUID.')
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const perm = await requireEHRPermission(
    caller.user.role,
    'manage_consent',
    caller.user.id,
    tenantId,
    patientId,
  )
  if (!perm.allowed) return perm.response

  const url = new URL(ctx.request.url)
  const minimumLevel = url.searchParams.get('minimumLevel') ?? 'general'
  const stateCode = url.searchParams.get('stateCode') ?? undefined
  const treatmentCategory =
    url.searchParams.get('treatmentCategory') ?? undefined

  const result = await consentService.verifyConsent(
    patientId,
    tenantId,
    minimumLevel as never,
    { userId: caller.user.id, role: caller.user.role },
    stateCode,
    treatmentCategory,
  )
  return ehrSuccess(result)
})

/**
 * DELETE /api/ehr/v1/consents/[id]
 * Revoke a consent record (soft delete). Requires `manage_consent` permission.
 *
 * Consent deactivation is expressed through the existing `status` column
 * (`active` / `inactive`) rather than a parallel `active` boolean, because
 * `ehr_patient_has_consent()` gates every consent check on `status = 'active'`.
 * @returns 200 with the revoked consent record, or 403/404
 */
export const DELETE = withV1Contract('revokeConsent', async (ctx, caller) => {
  const consentId = ctx.params?.['id']
  if (!isFhirUuid(consentId))
    return ehrValidationError('Consent ID must be a UUID.')
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const perm = await requireEHRPermission(
    caller.user.role,
    'manage_consent',
    caller.user.id,
    tenantId,
  )
  if (!perm.allowed) return perm.response

  const revoked = await consentService.revokeConsent(consentId, tenantId, {
    userId: caller.user.id,
    role: caller.user.role,
  })
  if (!revoked) return ehrNotFound('Consent', consentId)
  return ehrSuccess(revoked)
})
