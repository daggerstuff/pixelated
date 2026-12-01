import {
  resolveTenantId,
  requireEHRPermission,
  ehrSuccess,
  ehrValidationError,
  ehrNotFound,
  ehrPreconditionFailed,
  withETag,
} from '@/lib/ehr-native/api'
import { generateETag, getIfMatch } from '@/lib/ehr-native/fhir/etag'
import {
  PreconditionFailedError,
  type VersionedResource,
} from '@/lib/ehr-native/repositories'
import type { Appointment } from '@/lib/ehr-native/types'
import {
  SchedulingService,
  type UpdateAppointmentInput,
} from '@/lib/ehr-native/services'
/** EHR Native — Appointment Item API (F1.6) */
import { withV1Contract } from '@/lib/middleware/with-v1-contract'

/**
 * GET /api/ehr/v1/appointments/[id]
 * Get an appointment by ID. The response carries the resource's weak ETag.
 * @returns 200 with appointment + ETag, or 403/404
 */
export const GET = withV1Contract('getAppointment', async (ctx, caller) => {
  const appointmentId = ctx.params?.['id']
  if (!appointmentId) return ehrValidationError('Appointment ID is required.')
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const perm = await requireEHRPermission(
    caller.user.role,
    'read_schedule',
    caller.user.id,
    tenantId,
  )
  if (!perm.allowed) return perm.response
  const service = new SchedulingService(perm.rlsContext)

  const versioned = await service.getAppointmentVersioned(appointmentId)
  if (!versioned) return ehrNotFound('Appointment', appointmentId)
  return withETag(ehrSuccess(versioned.resource), versioned.etag)
})

/**
 * PATCH /api/ehr/v1/appointments/[id]
 * Update, cancel, reschedule, check-in, complete, or no-show an appointment.
 * Pass `action` in the body to invoke a lifecycle method.
 *
 * When the request carries `If-Match`, the write is conditional: a stale
 * validator returns 412 and the resource is left untouched.
 * @returns 200 with updated appointment + ETag, or 400/403/404/412
 */
export const PATCH = withV1Contract(
  'updateAppointment',
  async (ctx, caller) => {
    const appointmentId = ctx.params?.['id']
    if (!appointmentId) return ehrValidationError('Appointment ID is required.')
    const tenantId = resolveTenantId(caller.user.accountId)
    if (!tenantId)
      return ehrValidationError('Tenant association required for EHR access.')
    const perm = await requireEHRPermission(
      caller.user.role,
      'manage_schedule',
      caller.user.id,
      tenantId,
    )
    if (!perm.allowed) return perm.response
    const service = new SchedulingService(perm.rlsContext)

    const raw = await ctx.request.json().catch(() => null)
    if (!raw || typeof raw !== 'object')
      return ehrValidationError('Request body must be a JSON object.')

    const body = raw as Record<string, unknown>
    const action = body['action'] as string | undefined
    const ifMatch = getIfMatch(ctx.request)

    try {
      let updated: VersionedResource<Appointment> | null | undefined
      switch (action) {
        case 'cancel':
          updated = await service.cancelAppointment(
            appointmentId,
            body['reason'],
            ifMatch,
          )
          break
        case 'reschedule': {
          const start = body['start'] as string | undefined
          const end = body['end'] as string | undefined
          if (!start || !end)
            return ehrValidationError('Reschedule requires start and end.')
          updated = await service.rescheduleAppointment(
            appointmentId,
            start,
            end,
            ifMatch,
          )
          break
        }
        case 'check-in':
          updated = await service.checkInAppointment(appointmentId, ifMatch)
          break
        case 'complete':
          updated = await service.completeAppointment(
            appointmentId,
            ifMatch,
          )
          break
        case 'no-show':
          updated = await service.markNoShow(appointmentId, ifMatch)
          break
        case undefined:
        default:
          updated = await service.updateAppointment(appointmentId, {
            ...(raw as UpdateAppointmentInput),
            ifMatch,
          })
      }
      if (!updated) return ehrNotFound('Appointment', appointmentId)
      return withETag(ehrSuccess(updated.resource), updated.etag)
    } catch (err) {
      if (err instanceof PreconditionFailedError) {
        return ehrPreconditionFailed(
          err.actualVersionId === null
            ? undefined
            : generateETag(err.actualVersionId),
        )
      }
      return ehrValidationError(
        err instanceof Error ? err.message : 'Appointment update failed.',
      )
    }
  },
)
