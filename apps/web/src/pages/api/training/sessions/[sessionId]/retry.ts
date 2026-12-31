import type { APIRoute } from 'astro'

import { retryTrainingSessionResponse } from '../../../../../lib/services/training/session-retry'

export const POST: APIRoute = async ({ params, request }) =>
  retryTrainingSessionResponse(request, params['sessionId'])
