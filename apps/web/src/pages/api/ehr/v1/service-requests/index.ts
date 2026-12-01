import {
  resolveTenantId,
  requireEHRPermission,
  ehrCreated,
  ehrValidationError,
  ehrPaginated,
  sanitizeFhirId,
  sanitizeSearchParam,
  sanitizeLimitParam,
  sanitizeOffsetParam,
} from '@/lib/ehr-native/api'
import { ServiceRequestService } from '@/lib/ehr-native/services'
/** EHR Native — Service Requests Collection API */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * GET /api/ehr/v1/service-requests
 * List service requests by patient, practitioner, or status.
 * Soft-deleted requests are excluded unless `active=false` is passed.
 * @returns 200 with service request list, or 403/400
 */
export const GET = withV1Contract(
  'listServiceRequests',
  async (ctx, caller) => {
    const tenantId = resolveTenantId(caller.user.accountId)
    if (!tenantId)
      return ehrValidationError('Tenant association required for EHR access.')
    const perm = await requireEHRPermission(
      caller.user.role,
      'read_encounter',
      caller.user.id,
      tenantId,
    )
    if (!perm.allowed) return perm.response
    const service = new ServiceRequestService(perm.rlsContext)

    const url = new URL(ctx.request.url)
    const rawPatientId = url.searchParams.get('patient') ?? undefined
    const rawPractitionerId = url.searchParams.get('practitioner') ?? undefined
    const rawStatus = url.searchParams.get('status') ?? undefined
    const includeInactive = url.searchParams.get('active') === 'false'
    const limit = sanitizeLimitParam(
      parseInt(url.searchParams.get('limit') ?? '50', 10),
    )
    const offset = sanitizeOffsetParam(
      parseInt(url.searchParams.get('offset') ?? '0', 10),
    )

    let serviceRequests
    try {
      serviceRequests = await service.listServiceRequests({
        patientId: rawPatientId
          ? sanitizeFhirId(rawPatientId, 'patient ID')
          : undefined,
        practitionerId: rawPractitionerId
          ? sanitizeFhirId(rawPractitionerId, 'practitioner ID')
          : undefined,
        status: rawStatus ? sanitizeSearchParam(rawStatus, 64) : undefined,
        includeInactive,
        limit,
        offset,
      })
    } catch (err) {
      return ehrValidationError(
        err instanceof Error ? err.message : 'Invalid search parameters.',
      )
    }
    return ehrPaginated(serviceRequests, {
      limit,
      offset,
      total: serviceRequests.length,
    })
  },
)

/**
 * POST /api/ehr/v1/service-requests
 * Create a new service request from a FHIR ServiceRequest resource.
 * @returns 201 with created service request, or 403/400
 */
export const POST = withV1Contract(
  'createServiceRequest',
  async (ctx, caller) => {
    const tenantId = resolveTenantId(caller.user.accountId)
    if (!tenantId)
      return ehrValidationError('Tenant association required for EHR access.')
    const perm = await requireEHRPermission(
      caller.user.role,
      'write_encounter',
      caller.user.id,
      tenantId,
    )
    if (!perm.allowed) return perm.response
    const service = new ServiceRequestService(perm.rlsContext)

    const raw = await ctx.request.json().catch(() => null)
    if (!raw) return ehrValidationError('Request body must be valid JSON.')

    try {
      const serviceRequest = await service.createServiceRequest(raw)
      return ehrCreated(serviceRequest)
    } catch (err) {
      return ehrValidationError(
        err instanceof Error
          ? err.message
          : 'Invalid service request resource.',
      )
    }
  },
)
