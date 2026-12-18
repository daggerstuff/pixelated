import { z } from 'zod'

import {
  resolveTenantId,
  requireEHRPermission,
  ehrValidationError,
  ehrPaginated,
  sanitizeSearchParam,
  sanitizeLimitParam,
  sanitizeOffsetParam,
} from '@/lib/ehr-native/api'
import { PatientService } from '@/lib/ehr-native/services'
import { withV1Contract } from '@/lib/middleware/with-v1-contract'
// PHI-safe patient search: the query travels in the JSON body, never the URL.
const searchSchema = z.object({
  q: z.string().min(1, 'q must not be empty').max(256),
  active: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
})

export const POST = withV1Contract('searchPatients', async (ctx, caller) => {
  const tenantId = resolveTenantId(caller.user.accountId)
  if (!tenantId)
    return ehrValidationError('Tenant association required for EHR access.')
  const perm = await requireEHRPermission(
    caller.user.role,
    'read_patient',
    caller.user.id,
    tenantId,
  )
  if (!perm.allowed) return perm.response
  const service = new PatientService(perm.rlsContext)

  const raw: unknown = await ctx.request.json().catch(() => null)
  if (!raw || typeof raw !== 'object')
    return ehrValidationError('Request body must be a JSON object.')

  const parsed = searchSchema.safeParse(raw)
  if (!parsed.success) {
    return ehrValidationError(parsed.error.message)
  }

  const sanitizedQuery = sanitizeSearchParam(parsed.data.q)
  if (!sanitizedQuery) {
    return ehrValidationError('q must not be empty after sanitization.')
  }

  const limit = sanitizeLimitParam(parsed.data.limit ?? 50)
  const offset = sanitizeOffsetParam(parsed.data.offset ?? 0)
  const activeOnly = parsed.data.active !== false

  const patients = await service.searchPatients({
    nameQuery: sanitizedQuery,
    activeOnly,
    limit,
    offset,
  })

  return ehrPaginated(patients, { limit, offset, total: patients.length })
})
