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
import { ServiceRequestService } from '@/lib/ehr-native/services'
/** EHR Native — Service Request Item API */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * DELETE /api/ehr/v1/service-requests/[id]
 * Deactivate a service request (soft delete). Requires `write_encounter` permission.
 * @returns 200 with deactivated service request, or 403/404
 */
export const DELETE = withV1Contract(
  'deactivateServiceRequest',
  async (ctx, caller) => {
    const serviceRequestId = ctx.params?.['id']
    if (!isFhirUuid(serviceRequestId))
      return ehrValidationError('Service request ID must be a UUID.')
    const tenantId = resolveTenantId(caller.user.accountId)
    if (!tenantId)
      return ehrValidationError('Tenant association required for EHR access.')
    const service = new ServiceRequestService(
      createEHRRLSContext(caller.user.id, caller.user.role, tenantId),
    )
    const patientId =
      await service.findServiceRequestPatientId(serviceRequestId)
    if (!patientId) return ehrNotFound('ServiceRequest', serviceRequestId)
    const perm = await requireEHRPermission(
      caller.user.role,
      'write_encounter',
      caller.user.id,
      tenantId,
      patientId,
    )
    if (!perm.allowed) return perm.response

    const serviceRequest =
      await service.deactivateServiceRequest(serviceRequestId)
    if (!serviceRequest)
      return ehrForbidden(
        `ServiceRequest ${serviceRequestId} exists, but your role may not update it.`,
      )
    return ehrSuccess(serviceRequest)
  },
)
