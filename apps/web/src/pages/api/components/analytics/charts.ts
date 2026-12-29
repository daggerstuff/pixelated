export const prerender = false

import type { APIRoute } from 'astro'

import { goneSurfaceResponse } from '@/lib/api/gone-surface'
import { getSession } from '@/lib/auth/session'

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return new Response(JSON.stringify({ error: 'Authentication required' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  return goneSurfaceResponse(
    'COMPONENTS_ANALYTICS_CHARTS_API_GONE',
    'Analytics charts API is not available',
  )
}
