import type { APIRoute } from 'astro'

import { goneSurfaceResponse } from '@/lib/api/gone-surface'

export const prerender = false

export const ALL: APIRoute = () =>
  goneSurfaceResponse(
    'SECURITY_BACKUP_API_GONE',
    'Backup management API is not available',
  )
