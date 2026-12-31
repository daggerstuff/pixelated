/** @vitest-environment node */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { describe, expect, it } from 'vitest'

import BackupSecurityManagerModule from '@/components/admin/BackupSecurityManager.astro'
import SecurityEventsPanelModule from '@/components/admin/SecurityEventsPanel.astro'

type RenderableComponent = Parameters<
  Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']
>[0]

// The shared `*.astro` ambient declaration types components as `unknown`.
const SecurityEventsPanel =
  SecurityEventsPanelModule as unknown as RenderableComponent
const BackupSecurityManager =
  BackupSecurityManagerModule as unknown as RenderableComponent

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')
}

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

async function render(
  Component: RenderableComponent,
  props: Record<string, unknown> = {},
): Promise<string> {
  const container = await AstroContainer.create()
  return container.renderToString(Component, { props })
}

const securityPageSource = readRepoFile(
  'apps/web/src/pages/admin/security/index.astro',
)
const backupPageSource = readRepoFile(
  'apps/web/src/pages/admin/backup-security.astro',
)
const securityPanelSource = readRepoFile(
  'apps/web/src/components/admin/SecurityEventsPanel.astro',
)
const backupManagerSource = readRepoFile(
  'apps/web/src/components/admin/BackupSecurityManager.astro',
)

const SECURITY_FAKE_LITERALS = [
  'securityMetrics',
  'securityAlerts',
  'hipaaComplianceScore',
  'securityRiskScore',
  '192.168.1.45',
  'Unusual Data Access Pattern Detected',
  'Failed Login Attempts',
  'Backup Verification Successful',
  '98%',
  '92%',
  '247',
  '0.23',
  'recentUpdates',
]

const BACKUP_FAKE_LITERALS = [
  'mockBackups',
  'mockRecoveryTests',
  'mockBackupConfig',
  'backup-1',
  'test-1',
  'Full Backup Basic Verification',
  'Differential Backup Verification',
  'aws-s3',
  'primary-backup-bucket',
  'secondary-backup-bucket',
  'us-west-2',
  'handleVerifyBackup',
  'AES-256-GCM',
  '50 MB',
]

describe('admin security events panel', () => {
  it('renders honest unavailable, loading, and empty states without fabricated metrics', async () => {
    const html = await render(SecurityEventsPanel, { title: 'Security Events' })
    const text = visibleText(html)

    expect(html).toContain('id="security-events-unavailable"')
    expect(text).toContain('Security events unavailable')
    expect(text).toContain('No placeholder alerts or statistics are shown')
    expect(text).toContain('Loading security events...')
    expect(text).toContain('No security events recorded for this workspace.')
    expect(text).toContain('Total Events')
    expect(text).toContain('—')
    expect(html).toContain('<option value="critical">Critical</option>')

    for (const literal of SECURITY_FAKE_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })

  it('fetches the real security events API and handles empty/unavailable responses without random data', () => {
    expect(securityPanelSource).toContain('/api/security/events')
    expect(securityPanelSource).toContain("credentials: 'same-origin'")
    expect(securityPanelSource).toContain('Security events could not be loaded')
    expect(securityPanelSource).toContain(
      'No security events recorded for this workspace',
    )
    expect(securityPanelSource).toContain('parseResponse')
    expect(securityPanelSource).not.toContain('/api/bias-analysis/analyze')
    expect(securityPanelSource).not.toMatch(/Math\.random/)
    for (const literal of SECURITY_FAKE_LITERALS) {
      expect(securityPanelSource).not.toContain(literal)
    }
  })
})

describe('admin security and backup-security pages', () => {
  it('guards /admin/security with a plain 403 before AdminLayout and renders real events', () => {
    expect(securityPageSource).toContain('AdminLayout')
    expect(securityPageSource).toMatch(/status:\s*403/)
    expect(securityPageSource).toContain('Forbidden: admin access required')
    expect(securityPageSource).toContain('SecurityEventsPanel')
    expect(
      securityPageSource.indexOf("if (user && user.role !== 'admin')"),
    ).toBeLessThan(securityPageSource.indexOf('<AdminLayout'))
    expect(securityPageSource).not.toMatch(/Math\.random/)
    for (const literal of SECURITY_FAKE_LITERALS) {
      expect(securityPageSource).not.toContain(literal)
    }
  })

  it('guards /admin/backup-security with a plain 403 before AdminLayout and renders the real manager', () => {
    expect(backupPageSource).toContain('AdminLayout')
    expect(backupPageSource).toMatch(/status:\s*403/)
    expect(backupPageSource).toContain('Forbidden: admin access required')
    expect(backupPageSource).toContain('BackupSecurityManager')
    expect(
      backupPageSource.indexOf("if (user && user.role !== 'admin')"),
    ).toBeLessThan(backupPageSource.indexOf('<AdminLayout'))
    expect(backupPageSource).not.toMatch(/Math\.random/)
  })

  it('renders backup security honest empty/unavailable states without fabricated backup data', async () => {
    const html = await render(BackupSecurityManager)
    const text = visibleText(html)

    expect(text).toContain('Backup security data unavailable')
    expect(text).toContain('No backup runs recorded for this workspace.')
    expect(text).toContain('No recovery test runs recorded for this workspace.')
    expect(html).toContain('id="backup-security-unavailable"')

    for (const literal of BACKUP_FAKE_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })

  it('backup manager fetches both real APIs and handles configured:false and errors without random data', () => {
    expect(backupManagerSource).toContain('/api/security/backup')
    expect(backupManagerSource).toContain('/api/security/backup/recovery-tests')
    expect(backupManagerSource).toContain('!data.configured')
    expect(backupManagerSource).toContain(
      'Backup runs are unavailable right now',
    )
    expect(backupManagerSource).toContain(
      'Recovery test results are unavailable right now',
    )
    expect(backupManagerSource).not.toMatch(/Math\.random/)
    for (const literal of BACKUP_FAKE_LITERALS) {
      expect(backupManagerSource).not.toContain(literal)
    }
  })
})
