import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import * as auth0AnalyticsCharts from '../auth/auth0-analytics-charts'
import * as auth0EngagementAnalytics from '../auth/auth0-engagement-analytics'
import * as auth0RecoveryTests from '../auth/auth0-recovery-tests'
import * as biasDetectionMetrics from '../bias-detection/metrics'
import * as clinicalValidity from '../dashboard/clinical-validity'
import * as exportConversation from '../export/conversation'
import * as backupIndex from '../security/backup/index'
import * as backupRecoveryTests from '../security/backup/recovery-tests'
import * as securityEvents from '../security/events'
import * as productionReadiness from '../v1/production-readiness'
import * as multimodalStream from '../ws/pixel/multimodal-stream'

type Handler = (context: unknown) => Response | Promise<Response>

interface GatedRoute {
  name: string
  file: string
  path: string
  code: string
  error: string
  module: Record<string, unknown>
}

const apiDir = dirname(dirname(fileURLToPath(import.meta.url)))

const gatedRoutes: GatedRoute[] = [
  {
    name: 'clinical-validity',
    file: 'dashboard/clinical-validity.ts',
    path: '/api/dashboard/clinical-validity',
    code: 'CLINICAL_VALIDITY_API_GONE',
    error: 'Clinical validity benchmark API is not available',
    module: clinicalValidity as unknown as Record<string, unknown>,
  },
  {
    name: 'export/conversation',
    file: 'export/conversation.ts',
    path: '/api/export/conversation',
    code: 'EXPORT_CONVERSATION_API_GONE',
    error: 'Conversation export API is not available',
    module: exportConversation as unknown as Record<string, unknown>,
  },
  {
    name: 'security/backup',
    file: 'security/backup/index.ts',
    path: '/api/security/backup',
    code: 'SECURITY_BACKUP_API_GONE',
    error: 'Backup management API is not available',
    module: backupIndex as unknown as Record<string, unknown>,
  },
  {
    name: 'security/backup/recovery-tests',
    file: 'security/backup/recovery-tests.ts',
    path: '/api/security/backup/recovery-tests',
    code: 'SECURITY_RECOVERY_TESTS_API_GONE',
    error: 'Backup recovery test API is not available',
    module: backupRecoveryTests as unknown as Record<string, unknown>,
  },
  {
    name: 'auth/auth0-recovery-tests',
    file: 'auth/auth0-recovery-tests.ts',
    path: '/api/auth/auth0-recovery-tests',
    code: 'AUTH0_RECOVERY_TESTS_API_GONE',
    error: 'Auth0 recovery test API is not available',
    module: auth0RecoveryTests as unknown as Record<string, unknown>,
  },
  {
    name: 'security/events',
    file: 'security/events.ts',
    path: '/api/security/events',
    code: 'SECURITY_EVENTS_API_GONE',
    error: 'Security events API is not available',
    module: securityEvents as unknown as Record<string, unknown>,
  },
  {
    name: 'auth/auth0-analytics-charts',
    file: 'auth/auth0-analytics-charts.ts',
    path: '/api/auth/auth0-analytics-charts',
    code: 'AUTH0_ANALYTICS_CHARTS_API_GONE',
    error: 'Auth0 analytics charts API is not available',
    module: auth0AnalyticsCharts as unknown as Record<string, unknown>,
  },
  {
    name: 'auth/auth0-engagement-analytics',
    file: 'auth/auth0-engagement-analytics.ts',
    path: '/api/auth/auth0-engagement-analytics',
    code: 'AUTH0_ENGAGEMENT_ANALYTICS_API_GONE',
    error: 'Auth0 engagement analytics API is not available',
    module: auth0EngagementAnalytics as unknown as Record<string, unknown>,
  },
  {
    name: 'bias-detection/metrics',
    file: 'bias-detection/metrics.ts',
    path: '/api/bias-detection/metrics',
    code: 'BIAS_DETECTION_METRICS_API_GONE',
    error: 'Bias detection metrics API is not available',
    module: biasDetectionMetrics as unknown as Record<string, unknown>,
  },
  {
    name: 'v1/production-readiness',
    file: 'v1/production-readiness.ts',
    path: '/api/v1/production-readiness',
    code: 'PRODUCTION_READINESS_API_GONE',
    error: 'Production readiness API is not available',
    module: productionReadiness as unknown as Record<string, unknown>,
  },
  {
    name: 'ws/pixel/multimodal-stream',
    file: 'ws/pixel/multimodal-stream.ts',
    path: '/api/ws/pixel/multimodal-stream',
    code: 'PIXEL_MULTIMODAL_STREAM_API_GONE',
    error: 'Pixel multimodal streaming API is not available',
    module: multimodalStream as unknown as Record<string, unknown>,
  },
]

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

const fabricatedFields = [
  'passRate',
  'scoreDistribution',
  'queueDepth',
  'weeklyTrend',
  'mockData',
  'mockMetrics',
  'mockEvents',
  'mockStats',
  'mockBackups',
  'backups',
  'tests',
  'config',
  'events',
  'metrics',
  'available',
  'data',
  'test',
]

async function invoke(
  route: GatedRoute,
  method: string,
  query = '',
): Promise<Response> {
  const handler = route.module['ALL'] as Handler | undefined
  expect(handler).toBeTypeOf('function')
  const url = new URL(`http://localhost${route.path}${query}`)
  return (handler as Handler)({
    request: new Request(url.toString(), { method }),
    url,
  })
}

describe.each(gatedRoutes)('$name refusal', (route) => {
  it('returns 410 with a stable JSON code on every HTTP method', async () => {
    for (const method of methods) {
      const response = await invoke(route, method)
      expect(response.status).toBe(410)
      expect(response.headers.get('Content-Type')).toBe('application/json')
      expect(await response.json()).toEqual({
        error: route.error,
        code: route.code,
      })
    }
  })

  it('ignores ?mock=true and returns an identical non-random refusal on repeated calls', async () => {
    const first = await invoke(route, 'GET')
    const firstBody = await first.text()
    const second = await invoke(route, 'GET', '?mock=true')
    const secondBody = await second.text()

    expect(first.status).toBe(410)
    expect(second.status).toBe(410)
    expect(secondBody).toBe(firstBody)

    const body = JSON.parse(secondBody) as Record<string, unknown>
    expect(body).toEqual({ error: route.error, code: route.code })
    for (const field of fabricatedFields) {
      expect(body).not.toHaveProperty(field)
    }
  })

  it('has no randomized or fabricated literals in the route source', () => {
    const source = readFileSync(join(apiDir, route.file), 'utf8')
    expect(source).not.toMatch(/Math\.random/)
    expect(source).not.toMatch(
      /mockData|mockMetrics|mockEvents|mockStats|mockBackups/,
    )
    expect(source).not.toMatch(/simulateRecoveryTest/)
    expect(source).not.toMatch(/RecoveryTestStatus\.(PASSED|FAILED)/)
  })
})
