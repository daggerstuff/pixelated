import type { APIRoute } from 'astro'

import {
  getTrainingFeedbackResponse,
  postTrainingFeedbackResponse,
} from '../../../../../lib/services/training/session-feedback'

export const GET: APIRoute = async ({ params, request }) =>
  getTrainingFeedbackResponse(request, params['sessionId'])

export const POST: APIRoute = async ({ params, request }) =>
  postTrainingFeedbackResponse(request, params['sessionId'])
