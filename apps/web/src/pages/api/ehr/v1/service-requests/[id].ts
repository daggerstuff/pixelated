import {
  resolveTenantId,
  requireEHRPermission,
  ehrSuccess,
  ehrValidationError,
  ehrNotFound,
} from '@/lib/ehr-native/api'
import { ServiceRequestService } from '@/lib/ehr-native/services'
/** EHR Native — Service Request Item API */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * GET /api/ehr/v1/service-requests/[id]
 * Get a service request by ID. Requires `read_encounter` permission.
 * @returns 200 with service request, or 403/404
 */
export const GET = withV1Contract('getServiceRequest', async (ctx, caller) => {
  const serviceRequestId = ctx.params?.['id']
  if (!serviceRequestId)
    return ehrValidationError('Service request ID is required.')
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

  const serviceRequest = await service.getServiceRequest(serviceRequestId)
  if (!serviceRequest) return ehrNotFound('ServiceRequest', serviceRequestId)
  return ehrSuccess(serviceRequest)
})

/**
 * PATCH /api/ehr/v1/service-requests/[id]
 * Update a service request with partial FHIR fields.
 * Requires `write_encounter` permission.
 * @returns 200 with updated service request, or 403/404
 */
export const PATCH = withV1Contract(
  'updateServiceRequest',
  async (ctx, caller) => {
    const serviceRequestId = ctx.params?.['id']
    if (!serviceRequestId)
      return ehrValidationError('Service request ID is required.')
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
      const serviceRequest = await service.updateServiceRequest(
        serviceRequestId,
        raw,
      )
      if (!serviceRequest)
        return ehrNotFound('ServiceRequest', serviceRequestId)
      return ehrSuccess(serviceRequest)
    } catch (err) {
      return ehrValidationError(
        err instanceof Error ? err.message : 'Invalid service request update.',
      )
    }
  },
)

/**
 * DELETE /api/ehr/v1/service-requests/[id]
 * Deactivate a service request (soft delete). Requires `write_encounter` permission.
 * @returns 200 with deactivated service request, or 403/404
 */
export const DELETE = withV1Contract(
  'deactivateServiceRequest',
  async (ctx, caller) => {
    const serviceRequestId = ctx.params?.['id']
    if (!serviceRequestId)
      return ehrValidationError('Service request ID is required.')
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

    const serviceRequest =
      await service.deactivateServiceRequest(serviceRequestId)
    if (!serviceRequest) return ehrNotFound('ServiceRequest', serviceRequestId)
    return ehrSuccess(serviceRequest)
  },
)
