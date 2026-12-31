/** @vitest-environment node */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { describe, expect, it } from 'vitest'

import PatientRightsSystemModule from '@/components/admin/PatientRightsSystem.astro'

type RenderableComponent = Parameters<
  Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']
>[0]

// The shared `*.astro` ambient declaration types components as `unknown`.
const PatientRightsSystem =
  PatientRightsSystemModule as unknown as RenderableComponent

const pageSource = readFileSync(
  path.resolve(process.cwd(), 'apps/web/src/pages/admin/patient-rights.astro'),
  'utf8',
)

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&#39;': "'",
  '&quot;': '"',
  '&lt;': '<',
  '&gt;': '>',
}

function visibleText(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script[^>]*>/gi, ' ')
    .replace(/<style[^>]*>[\s\S]*?<\/style[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(
      /&(?:amp|#39|quot|lt|gt);/g,
      (entity) => HTML_ENTITIES[entity] ?? entity,
    )
    .replace(/\s+/g, ' ')
    .trim()
}

const realExport = {
  exportId: '11111111-1111-4111-8111-111111111111',
  requestedBy: '00000000-0000-4000-8000-0000000000a3',
  subjectUserId: '00000000-0000-4000-8000-0000000000a1',
  status: 'completed',
  format: 'json',
  dataTypes: ['metadata', 'profile'],
  reason: 'validation export',
  priority: null,
  createdAt: '2027-01-15T10:00:00.000Z',
  updatedAt: '2027-01-15T10:00:01.000Z',
  completedAt: '2027-01-15T10:00:01.000Z',
  expiresAt: '2027-01-16T10:00:01.000Z',
  fileName: 'export-11111111.json',
  fileSizeBytes: 2048,
  errorCode: null,
} as const

const realAuditEvent = {
  id: '22222222-2222-4222-8222-222222222222',
  timestamp: '2027-01-15T10:00:00.000Z',
  action: 'EXPORT_REQUESTED',
  userId: '00000000-0000-4000-8000-0000000000a3',
  resourceType: 'data_export',
  resourceId: '11111111-1111-4111-8111-111111111111',
  status: 'success',
  severity: 'LOW',
} as const

const summary = {
  total: 1,
  completed: 1,
  inProgress: 0,
  closedUnsuccessful: 0,
} as const

async function render(props: Record<string, unknown>): Promise<string> {
  const container = await AstroContainer.create()
  return container.renderToString(PatientRightsSystem, { props })
}

const FAKE_LITERALS = [
  'Patient A',
  'Patient B',
  'Patient C',
  'Patient D',
  'Patient E',
  'REQ-2025-1234',
  'REQ-2025-1235',
  'REQ-2025-1236',
  'REQ-2025-1237',
  'REQ-2025-1238',
  '192.168.1.100',
  '10.0.0.50',
  '203.0.113.45',
  '198.51.100.75',
  '203.0.113.100',
  '198.51.100.200',
  '2.3 days',
  '12.5 days',
  '94.2%',
  '96.8%',
  '95%',
  'FHE Encryption',
  'Zero-Knowledge Processing',
  'wss://api.pixelatedempathy.com',
  '/api/patient-rights/updates',
  '/api/audit/log',
  '/api/admin/patient-rights',
  'localStorage',
  'sessionStorage',
]

describe('PatientRightsSystem', () => {
  it('renders real export rows and audit events without fabricated literals', async () => {
    const html = await render({
      exports: [realExport],
      auditEvents: [realAuditEvent],
      summary,
      unavailable: false,
      workspaceMissing: false,
    })
    const text = visibleText(html)

    expect(text).toContain(realExport.exportId)
    expect(text).toContain('completed')
    expect(text).toContain('EXPORT_REQUESTED')
    expect(text).toContain('export-11111111.json')

    for (const literal of FAKE_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })

  it('renders an explicit empty state when there are no exports or audit events', async () => {
    const html = await render({
      exports: [],
      auditEvents: [],
      summary: {
        total: 0,
        completed: 0,
        inProgress: 0,
        closedUnsuccessful: 0,
      },
      unavailable: false,
      workspaceMissing: false,
    })
    const text = visibleText(html)

    expect(text).toContain('No export requests recorded')
    expect(text).toContain('No audit activity recorded')
    for (const literal of FAKE_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })

  it('renders an honest unavailable state when data cannot be read', async () => {
    const html = await render({
      exports: [],
      auditEvents: [],
      summary: {
        total: 0,
        completed: 0,
        inProgress: 0,
        closedUnsuccessful: 0,
      },
      unavailable: true,
      workspaceMissing: false,
    })
    const text = visibleText(html)

    expect(text.toLowerCase()).toContain('unavailable')
    expect(text).not.toContain('completed')
    for (const literal of FAKE_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })
})

describe('patient-rights admin page', () => {
  it('removes fabricated summary datasets, dead endpoints, and token reads', () => {
    const forbidden = [
      'statusData',
      'quickStats',
      'accessRequests',
      'Patient A',
      'Patient B',
      'Patient C',
      'REQ-2025-',
      '192.168.1.100',
      'wss://api.pixelatedempathy.com/patient-rights/ws',
      '/api/patient-rights/updates',
      '/api/audit/log',
      '/api/admin/patient-rights',
      'localStorage',
      'sessionStorage',
      'AccessRequestsLog',
      'DataDeletionLog',
      'DataDeletionRequestForm',
    ]

    for (const token of forbidden) {
      expect(pageSource).not.toContain(token)
    }
  })

  it('guards non-admin access and shows an honest deletion-request state', () => {
    expect(pageSource).toMatch(/status:\s*403/)
    expect(pageSource).toContain('Forbidden: admin access required')
    expect(pageSource).toMatch(/Deletion Requests Unavailable/i)
    expect(pageSource).toContain('loadPatientRightsAdminData')
  })
})
