import type { APIRoute } from 'astro'

import { getTrainingSessionAttemptsResponse } from '../../../../../lib/services/training/session-retry'

export const GET: APIRoute = async ({ params, request }) =>
  getTrainingSessionAttemptsResponse(request, params['sessionId'])
