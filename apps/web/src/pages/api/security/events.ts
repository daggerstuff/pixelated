import type { APIRoute } from 'astro'

import { goneSurfaceResponse } from '@/lib/api/gone-surface'

export const prerender = false

export const ALL: APIRoute = () =>
  goneSurfaceResponse(
    'SECURITY_EVENTS_API_GONE',
    'Security events API is not available',
  )
