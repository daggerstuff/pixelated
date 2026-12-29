import type { APIRoute } from 'astro'

import { postFacultyFeedbackResponse } from '../../../../../../lib/services/training/session-faculty'

export const POST: APIRoute = async ({ params, request }) =>
  postFacultyFeedbackResponse(request, params['sessionId'])
