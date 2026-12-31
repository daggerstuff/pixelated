import type { APIRoute } from 'astro'

import { getFacultySessionsResponse } from '../../../../../lib/services/training/session-faculty'

export const GET: APIRoute = async ({ request }) =>
  getFacultySessionsResponse(request)
