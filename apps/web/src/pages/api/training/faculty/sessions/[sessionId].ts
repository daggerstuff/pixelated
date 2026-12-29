import type { APIRoute } from 'astro'

import { getFacultySessionResponse } from '../../../../../lib/services/training/session-faculty'

export const GET: APIRoute = async ({ params, request }) =>
  getFacultySessionResponse(request, params['sessionId'])
