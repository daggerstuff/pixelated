import type { APIRoute } from 'astro'

import { goneSurfaceResponse } from '@/lib/api/gone-surface'
import { getSession } from '@/lib/auth/session'

export const prerender = false

async function handle(request: Request): Promise<Response> {
  const session = await getSession(request)
  if (!session?.user) {
    return new Response(JSON.stringify({ error: 'Authentication required' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  return goneSurfaceResponse(
    'ANALYTICS_DASHBOARD_API_GONE',
    'Analytics dashboard API is not available',
  )
}

export const GET: APIRoute = ({ request }) => handle(request)

export const POST: APIRoute = ({ request }) => handle(request)
