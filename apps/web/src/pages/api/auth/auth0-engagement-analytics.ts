import type { APIRoute } from 'astro'

import { goneSurfaceResponse } from '@/lib/api/gone-surface'

export const prerender = false

export const ALL: APIRoute = () =>
  goneSurfaceResponse(
    'AUTH0_ENGAGEMENT_ANALYTICS_API_GONE',
    'Auth0 engagement analytics API is not available',
  )
