/** @vitest-environment node */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { describe, expect, it } from 'vitest'

import BackupSecurityManagerModule from '@/components/admin/BackupSecurityManager.astro'
import DataRetentionSystemModule from '@/components/admin/DataRetentionSystem.astro'
import RetentionAuditLogsModule from '@/components/admin/RetentionAuditLogs.astro'
import RetentionReportsModule from '@/components/admin/RetentionReports.astro'
import WebPerformanceDashboardModule from '@/components/monitoring/WebPerformanceDashboard.astro'

type RenderableComponent = Parameters<
  Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']
>[0]

// The shared `*.astro` ambient declaration types components as `unknown`.
const BackupSecurityManager =
  BackupSecurityManagerModule as unknown as RenderableComponent
const DataRetentionSystem =
  DataRetentionSystemModule as unknown as RenderableComponent
const RetentionAuditLogs =
  RetentionAuditLogsModule as unknown as RenderableComponent
const RetentionReports =
  RetentionReportsModule as unknown as RenderableComponent
const WebPerformanceDashboard =
  WebPerformanceDashboardModule as unknown as RenderableComponent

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

const pages = {
  dataRetention: readRepoFile('apps/web/src/pages/admin/data-retention.astro'),
  securityIndex: readRepoFile('apps/web/src/pages/admin/security/index.astro'),
  disasterRecovery: readRepoFile(
    'apps/web/src/pages/admin/security/disaster-recovery/index.astro',
  ),
  riskAssessment: readRepoFile(
    'apps/web/src/pages/admin/security/risk-assessment/index.astro',
  ),
  baaManagement: readRepoFile(
    'apps/web/src/pages/admin/security/baa/management.astro',
  ),
  baaVendors: readRepoFile(
    'apps/web/src/pages/admin/security/baa/vendors.astro',
  ),
  baaVerify: readRepoFile(
    'apps/web/src/pages/admin/security/baa/vendors/[id]/verify.astro',
  ),
  compatibilityDashboard: readRepoFile(
    'apps/web/src/pages/admin/compatibility-dashboard.astro',
  ),
  oversight: readRepoFile('apps/web/src/pages/admin/oversight.astro'),
  backupSecurityPage: readRepoFile(
    'apps/web/src/pages/admin/backup-security.astro',
  ),
  performanceDashboardPage: readRepoFile(
    'apps/web/src/pages/admin/performance-dashboard.astro',
  ),
} as const

const components = {
  dataRetentionSystem: readRepoFile(
    'apps/web/src/components/admin/DataRetentionSystem.astro',
  ),
  retentionAuditLogs: readRepoFile(
    'apps/web/src/components/admin/RetentionAuditLogs.astro',
  ),
  retentionReports: readRepoFile(
    'apps/web/src/components/admin/RetentionReports.astro',
  ),
  backupSecurityManager: readRepoFile(
    'apps/web/src/components/admin/BackupSecurityManager.astro',
  ),
  webPerformanceDashboard: readRepoFile(
    'apps/web/src/components/monitoring/WebPerformanceDashboard.astro',
  ),
} as const

const FORBIDDEN_LITERALS: Record<string, string[]> = {
  dataRetention: [
    'statusData',
    'quickStats',
    'compliancePercentage',
    '287,412',
    '15,943',
    '+24%',
    '+12%',
    '94%',
  ],
  dataRetentionSystem: [
    'Sample data',
    'patient-records',
    'mental-health-data',
    'Automated Monthly Archive',
    'Quarterly Data Review',
    '2025-07-01',
  ],
  retentionAuditLogs: [
    'Sample audit log data',
    'log-001',
    '1287',
    '543',
    'admin@example.com',
    'provider@example.com',
    '2025-07-15',
  ],
  retentionReports: [
    'Sample report types',
    'compliance-summary',
    'Monthly Compliance Summary',
    'schedule-001',
    'admin@example.com',
    '2025-07-01',
  ],
  securityIndex: [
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
    '95%',
    '96%',
    'recentUpdates',
  ],
  disasterRecovery: [
    'recoveryMetrics',
    'recoveryPlans',
    'scheduledTests',
    'DR-001',
    'Database Failure Recovery',
    'Ransomware Response',
    'TEST-001',
    'Recovery time: 28 minutes',
    'Ransomware Recovery Test',
    'Database Recovery Test',
    '45 min',
    '95%',
    '100%',
    '80%',
    '75%',
  ],
  riskAssessment: [
    'riskMetrics',
    'recentFindings',
    'scheduledScans',
    'F-2025-001',
    'TLS 1.2 Configuration Weakness',
    'SCAN-001',
    'Full Infrastructure Scan',
    'Outdated NPM Dependencies',
    '92%',
    '95%',
    '90%',
    '88%',
  ],
  baaManagement: [
    'mockUpcomingActions',
    'Analytics Partners LLC',
    'Secure Health Storage Inc.',
    'Healthcare API Solutions',
    'Upcoming BAA Actions',
    'Compliance Review',
    'Document Update',
    'Renewal',
  ],
  baaVendors: [
    'Sample business associates',
    'Secure Health Storage Inc.',
    'Analytics Partners LLC',
    'Healthcare API Solutions',
    'John Smith',
    'Sarah Johnson',
    'Michael Wong',
    'john@securehealth.example.com',
    '555-123-4567',
    'HITRUST certified',
  ],
  baaVerify: [
    'Demo data',
    'Document upload would be processed',
    'Verification would be recorded',
    'alert(',
    'select-documents-btn',
  ],
  compatibilityDashboard: [
    'mockPolyfillData',
    'IntersectionObserver',
    '12.4',
    '68.2',
    '2025-03-01',
    'Mozilla/5.0 (iPhone',
    'Data is updated daily',
    'polyfillUsageChart',
    'parseUserAgent',
  ],
  oversight: [
    'demoPending',
    'demoAudit',
    'demoOverrides',
    'req-demo-001',
    'session-101',
    'override-demo-001',
    'therapist-001',
    'Demo: Complete Checklist',
    'Demo: Enqueue Sample',
    'enqueue-demo-btn',
    'checklist-demo-btn',
    'I understand you are feeling overwhelmed',
  ],
  backupSecurityPage: ['isAuthorized = true', 'mockBackups'],
  backupSecurityManager: [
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
    '0 0 * * 0',
  ],
  performanceDashboardPage: [
    'getRandomMetrics',
    'Math.random',
    'DashboardLayout',
  ],
  webPerformanceDashboard: [
    'getRandomMetrics',
    'Math.random',
    'generateTrendData',
    'cdn.jsdelivr.net/npm/chart.js',
    'rgba(255, 99, 132',
    'Loading...',
    'Resource Size Distribution',
    '1000-4000ms',
  ],
}

const surfaces: Record<string, string> = {
  ...pages,
  ...components,
}

describe('swept admin pages', () => {
  it.each(Object.entries(pages))(
    '%s keeps AdminLayout and answers authenticated non-admins with a 403',
    (_name, source) => {
      expect(source).toContain('AdminLayout')
      expect(source).toMatch(/status:\s*403/)
      expect(source).toContain('Forbidden: admin access required')
      expect(source).toContain("if (user && user.role !== 'admin')")
      expect(source).not.toContain('DashboardLayout')
      expect(source).not.toContain('BaseLayout')
    },
  )

  it.each(Object.entries(FORBIDDEN_LITERALS))(
    '%s contains none of the previously fabricated literals',
    (name, literals) => {
      const source = surfaces[name]
      expect(source).toBeDefined()
      for (const literal of literals) {
        expect(source).not.toContain(literal)
      }
    },
  )

  it('renders explicit empty/unavailable markers on every swept page', () => {
    expect(pages.dataRetention).toContain(
      'id="data-retention-summary-unavailable"',
    )
    expect(pages.securityIndex).toContain('id="security-metrics-unavailable"')
    expect(pages.disasterRecovery).toContain(
      'id="disaster-recovery-unavailable"',
    )
    expect(pages.riskAssessment).toContain('id="risk-assessment-unavailable"')
    expect(pages.baaManagement).toContain('id="baa-vendor-data-unavailable"')
    expect(pages.baaVendors).toContain('id="vendor-directory-unavailable"')
    expect(pages.baaVerify).toContain('id="vendor-verification-unavailable"')
    expect(pages.compatibilityDashboard).toContain(
      'id="compatibility-data-unavailable"',
    )
    expect(pages.oversight).toContain('id="oversight-data-unavailable"')
    expect(pages.backupSecurityPage).toContain('BackupSecurityManager')
    expect(pages.performanceDashboardPage).toContain('WebPerformanceDashboard')
  })

  it('removes the duplicate demo markup from the vendor verify page', () => {
    expect(pages.baaVerify.match(/id="documentFile"/g)?.length ?? 0).toBe(0)
    expect(pages.baaVerify).not.toContain('>Document Expiry Date')
  })
})

describe('swept admin components render honest empty states', () => {
  it('renders data-retention components with no fabricated records', async () => {
    const policy = visibleText(
      await render(DataRetentionSystem, {
        title: 'Data Retention Policy Management',
      }),
    )
    expect(policy).toContain('Retention policy data unavailable')
    expect(policy).not.toContain('287,412')
    expect(policy).not.toContain('Patient Records')

    const audit = visibleText(
      await render(RetentionAuditLogs, {
        title: 'Data Retention Audit Logs',
      }),
    )
    expect(audit).toContain('No retention audit logs recorded')
    expect(audit).not.toContain('log-001')

    const reports = visibleText(
      await render(RetentionReports, {
        title: 'Data Retention Compliance Reports',
      }),
    )
    expect(reports).toContain('No retention reports available')
    expect(reports).not.toContain('Monthly Compliance Summary')
  })

  it('renders the backup security manager unavailable state', async () => {
    const text = visibleText(await render(BackupSecurityManager))
    expect(text).toContain('Backup security data unavailable')
    expect(text).not.toContain('backup-1')
    expect(text).not.toContain('50 MB')
  })

  it('renders the performance dashboard unavailable state without random vitals', async () => {
    const text = visibleText(
      await render(WebPerformanceDashboard, {
        title: 'Web Performance Metrics',
        description:
          'Core Web Vitals and performance metrics across the application',
        refreshInterval: 30000,
      }),
    )
    expect(text).toContain('Performance metrics unavailable')
    expect(text).not.toContain('Loading...')
    expect(text).not.toContain('LCP')
  })
})
