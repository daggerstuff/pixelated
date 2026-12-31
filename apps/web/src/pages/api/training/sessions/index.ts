import type { APIRoute } from 'astro'

import { createTrainingSessionResponse } from '../../../../lib/services/training/session-create'
import { getTrainingSessionsResponse } from '../../../../lib/services/training/session-list'

export const GET: APIRoute = async ({ request }) =>
  getTrainingSessionsResponse(request)

export const POST: APIRoute = async ({ request }) =>
  createTrainingSessionResponse(request)
