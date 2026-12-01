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
import {
  ClaimService,
  claimsService,
  type ClaimStatus,
} from '@/lib/ehr-native/services'
import { claimSchema } from '@/lib/ehr-native/types'
/** EHR Native — Claim Item API (F1.6) */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * Extracts the patient UUID from a caller-supplied FHIR Claim for the
 * consent-aware permission check.
 */
function extractPatientId(claim: unknown): string | null {
  const reference = (claim as { patient?: { reference?: unknown } } | null)
    ?.patient?.reference
  if (typeof reference !== 'string' || !reference.startsWith('Patient/'))
    return null
  const id = reference.slice('Patient/'.length)
  return isFhirUuid(id) ? id : null
}

/**
 * GET /api/ehr/v1/claims/[id]
 * Claims are stateless; the caller must provide the claim object in the body
 * for validation or summary. This endpoint validates a claim and returns its summary.
 * @returns 200 with claim summary, or 403/400
 */
export const GET = withV1Contract('getClaim', async (ctx, caller) => {
  const claimId = ctx.params?.['id']
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')

  const url = new URL(ctx.request.url)
  const claimJson = url.searchParams.get('claim')
  if (!claimJson) {
    return ehrValidationError(
      'Pass the claim object as a `claim` query parameter (URL-encoded JSON) for stateless validation.',
    )
  }

  let claim: unknown
  try {
    claim = JSON.parse(decodeURIComponent(claimJson))
  } catch (err) {
    return ehrValidationError(
      err instanceof Error ? err.message : 'Invalid claim JSON.',
    )
  }
  const patientId = extractPatientId(claim)
  if (!patientId)
    return ehrValidationError(
      'Claim must reference a patient (`patient.reference`: "Patient/<uuid>").',
    )
  const perm = await requireEHRPermission(
    caller.user.role,
    'read_claim',
    caller.user.id,
    tenantId,
    patientId,
  )
  if (!perm.allowed) return perm.response

  try {
    // Summarise only a claim that satisfies the schema: counts built from an
    // unvalidated body would report fields the schema rejects.
    const parsed = claimSchema.safeParse(claim)
    const validation = claimsService.validateClaim(claim)
    const summary = claimsService.getSummary(
      parsed.success ? [parsed.data] : [],
    )
    return ehrSuccess({ claimId, validation, summary })
  } catch (err) {
    return ehrValidationError(
      err instanceof Error ? err.message : 'Invalid claim JSON.',
    )
  }
})

/**
 * PATCH /api/ehr/v1/claims/[id]
 * Update a claim status (stateless). Body: { claim, newStatus }
 * @returns 200 with updated claim, or 403/400
 */
export const PATCH = withV1Contract(
  'updateClaimStatus',
  async (ctx, caller) => {
    const claimId = ctx.params?.['id']
    const tenantId = resolveTenantId(caller.user.accountId)
    if (!tenantId)
      return ehrValidationError('Tenant association required for EHR access.')

    const raw = await ctx.request.json().catch(() => null)
    if (!raw || typeof raw !== 'object')
      return ehrValidationError('Request body must be a JSON object.')

    const body = raw as Record<string, unknown>
    const claim = body['claim']
    const newStatus = body['newStatus'] as ClaimStatus | undefined
    if (!claim || !newStatus)
      return ehrValidationError('Body must include `claim` and `newStatus`.')

    const patientId = extractPatientId(claim)
    if (!patientId)
      return ehrValidationError(
        'Claim must reference a patient (`patient.reference`: "Patient/<uuid>").',
      )
    const perm = await requireEHRPermission(
      caller.user.role,
      'submit_claim',
      caller.user.id,
      tenantId,
      patientId,
    )
    if (!perm.allowed) return perm.response

    const parsed = claimSchema.safeParse(claim)
    if (!parsed.success) {
      return ehrValidationError(
        parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; '),
      )
    }

    try {
      const updated = claimsService.updateStatus(parsed.data, newStatus)
      return ehrSuccess(updated)
    } catch (err) {
      return ehrValidationError(
        err instanceof Error ? err.message : 'Claim status update failed.',
      )
    }
  },
)

/**
 * DELETE /api/ehr/v1/claims/[id]
 * Deactivate a persisted claim (soft delete). Requires `submit_claim` permission.
 * @returns 200 with deactivated claim, or 403/404
 */
export const DELETE = withV1Contract('deactivateClaim', async (ctx, caller) => {
  const claimId = ctx.params?.['id']
  // Unlike GET and PATCH, this handler reaches Postgres with the path id: the
  // claim is looked up through its `claim_id` uuid column, so a non-UUID segment
  // is rejected here rather than surfacing as a driver error.
  if (!isFhirUuid(claimId))
    return ehrValidationError('Claim ID must be a UUID.')
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const service = new ClaimService(
    createEHRRLSContext(caller.user.id, caller.user.role, tenantId),
  )
  const patientId = await service.findClaimPatientId(claimId)
  if (!patientId) return ehrNotFound('Claim', claimId)
  const perm = await requireEHRPermission(
    caller.user.role,
    'submit_claim',
    caller.user.id,
    tenantId,
    patientId,
  )
  if (!perm.allowed) return perm.response

  const claim = await service.deactivateClaim(claimId)
  // findClaimPatientId above proved the row is readable, so a null here means
  // the UPDATE was filtered by RLS, not that the claim is absent.
  if (!claim)
    return ehrForbidden(
      `Claim ${claimId} exists, but your role may not update it.`,
    )
  return ehrSuccess(claim)
})
