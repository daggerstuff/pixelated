import type { APIRoute } from 'astro'

import { goneSurfaceResponse } from '@/lib/api/gone-surface'

export const prerender = false

export const ALL: APIRoute = () =>
  goneSurfaceResponse(
    'AUTH0_RECOVERY_TESTS_API_GONE',
    'Auth0 recovery test API is not available',
  )
