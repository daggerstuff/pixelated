import type { APIRoute } from 'astro'

import { goneSurfaceResponse } from '@/lib/api/gone-surface'

export const prerender = false

export const ALL: APIRoute = () =>
  goneSurfaceResponse(
    'SECURITY_RECOVERY_TESTS_API_GONE',
    'Backup recovery test API is not available',
  )
