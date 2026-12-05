import {
  resolveTenantId,
  requireEHRPermission,
  ehrSuccess,
  ehrValidationError,
  ehrCreated,
  isFhirUuid,
} from '@/lib/ehr-native/api'
import { consentService } from '@/lib/ehr-native/consent'
import type { Consent } from '@/lib/ehr-native/types'
/** EHR Native — Consents Collection API (F1.6) */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * GET /api/ehr/v1/consents
 * Verify consent for a patient. Query params: patientId, minimumLevel, [stateCode], [treatmentCategory]
 * @returns 200 with consent verification result, or 403/400
 */
export const GET = withV1Contract('verifyConsent', async (ctx, caller) => {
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

  const url = new URL(ctx.request.url)
  const patientId = url.searchParams.get('patientId')
  const minimumLevel = url.searchParams.get('minimumLevel') ?? 'general'
  const stateCode = url.searchParams.get('stateCode') ?? undefined
  const treatmentCategory =
    url.searchParams.get('treatmentCategory') ?? undefined
  if (!patientId)
    return ehrValidationError('patientId query parameter is required.')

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
 * POST /api/ehr/v1/consents
 * Record (provision) a consent for a patient.
 * Body: { patientId, consentLevel, [scope], [category], [periodStart], [periodEnd] }
 * @returns 201 with the created consent, or 403/400
 */
export const POST = withV1Contract('createConsent', async (ctx, caller) => {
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

  const raw: unknown = await ctx.request.json().catch(() => null)
  if (!raw || typeof raw !== 'object')
    return ehrValidationError('Request body must be a JSON object.')

  const body = raw as Record<string, unknown>
  const patientId = body['patientId'] as string | undefined
  const consentLevel = body['consentLevel'] as string | undefined
  const scope = body['scope'] as string | undefined
  const category = body['category'] as string | undefined
  const periodStart = body['periodStart'] as string | undefined
  const periodEnd = body['periodEnd'] as string | undefined
  if (!patientId || !consentLevel)
    return ehrValidationError('patientId and consentLevel are required.')
  if (!isFhirUuid(patientId))
    return ehrValidationError('patientId must be a UUID.')
  if (!['none', 'minimal', 'limited', 'full'].includes(consentLevel))
    return ehrValidationError(
      'consentLevel must be one of: none, minimal, limited, full.',
    )

  const consent: Consent = {
    resourceType: 'Consent',
    status: 'active',
    scope: {
      coding: [
        {
          system: 'http://terminology.hl7.org/CodeSystem/consentscope',
          code: 'patient-privacy',
          display: 'Patient Privacy',
        },
      ],
      text: 'Treatment consent recorded through the EHR consents API',
    },
    category: [
      {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
            code: 'ACID',
            display: 'Accident',
          },
        ],
        text: category ?? 'General treatment consent',
      },
    ],
    patient: { reference: `Patient/${patientId}` },
    dateTime: new Date().toISOString(),
  }

  const created = await consentService.createConsent(
    {
      tenantId,
      patientId,
      consentLevel: consentLevel as never,
      ...(scope ? { scope } : {}),
      ...(category ? { category } : {}),
      ...(periodStart ? { periodStart } : {}),
      ...(periodEnd ? { periodEnd } : {}),
      fhirResource: consent,
    },
    { userId: caller.user.id, role: caller.user.role },
  )
  return ehrCreated(created)
})
