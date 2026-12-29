import type { APIRoute } from 'astro'

import { goneSurfaceResponse } from '@/lib/api/gone-surface'

export const prerender = false

export const ALL: APIRoute = () =>
  goneSurfaceResponse(
    'BIAS_DETECTION_METRICS_API_GONE',
    'Bias detection metrics API is not available',
  )
