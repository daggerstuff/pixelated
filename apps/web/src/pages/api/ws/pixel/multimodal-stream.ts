import type { APIRoute } from 'astro'

import { goneSurfaceResponse } from '@/lib/api/gone-surface'

export const prerender = false

export const ALL: APIRoute = () =>
  goneSurfaceResponse(
    'PIXEL_MULTIMODAL_STREAM_API_GONE',
    'Pixel multimodal streaming API is not available',
  )
