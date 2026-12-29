import type { APIRoute } from 'astro'

import { goneSurfaceResponse } from '@/lib/api/gone-surface'

export const prerender = false

export const ALL: APIRoute = () =>
  goneSurfaceResponse(
    'AUTH0_ANALYTICS_CHARTS_API_GONE',
    'Auth0 analytics charts API is not available',
  )
