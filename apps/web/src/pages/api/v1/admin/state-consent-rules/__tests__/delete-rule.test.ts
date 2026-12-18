/**
 * Route-level tests for DELETE /api/v1/admin/state-consent-rules/{ruleId}.
 *
 * The admin auth boundary (verifyAdmin) and the db transaction are mocked;
 * the repository, role mapping, and response mapping run real code. The
 * scripted pg client records every statement so audit ordering is asserted
 * against observable behavior, not source text.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

const { mockVerifyAdmin, mockTransaction } = vi.hoisted(() => ({
  mockVerifyAdmin: vi.fn(),
  mockTransaction: vi.fn(),
}))

vi.mock('@/lib/admin/middleware', () => ({
  verifyAdmin: mockVerifyAdmin,
}))

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  transaction: mockTransaction,
}))

// Import after mocks
import { mapAdminRoleToEhrRole } from '@/lib/ehr-native/consent/state-rules/repository'

import { DELETE } from '../[ruleId]'

const RULE_ID = '550e8400-e29b-41d4-a716-446655440000'

function ctx(ruleId: string) {
  return {
    request: new Request(
      `http://localhost/api/v1/admin/state-consent-rules/${ruleId}`,
      { method: 'DELETE' },
    ),
    cookies: {} as Record<string, string>,
    params: { ruleId },
  }
}

function adminFor(role: string) {
  return { userId: 'admin-1', role, isAdmin: true, hasPermission: true }
}

function scriptClient(opts: {
  draftVisible: boolean
  deleteRowCount: number
}): { statements: string[] } {
  const statements: string[] = []
  const clientQuery = vi.fn(async (sql: unknown) => {
    const text = String(sql)
    statements.push(text)
    if (text.includes('set_config')) return { rows: [], rowCount: 0 }
    if (text.includes('SELECT')) {
      return {
        rows: opts.draftVisible
          ? [
              {
                rule_id: RULE_ID,
                tenant_id: null,
                state_code: 'CA',
                version: 1,
              },
            ]
          : [],
        rowCount: opts.draftVisible ? 1 : 0,
      }
    }
    if (text.startsWith('DELETE')) {
      return { rows: [], rowCount: opts.deleteRowCount }
    }
    if (text.includes('ehr_state_consent_rules_audit')) {
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`unexpected query: ${text}`)
  })
  mockTransaction.mockImplementation(
    async (cb: (client: { query: typeof clientQuery }) => Promise<unknown>) =>
      cb({ query: clientQuery }),
  )
  return { statements }
}

describe('DELETE /api/v1/admin/state-consent-rules/{ruleId}', () => {
  const ADMIN_ROLES = [
    'super_admin',
    'clinical_admin',
    'security_admin',
    'support_admin',
  ] as const

  beforeEach(() => {
    vi.clearAllMocks()
    mockVerifyAdmin.mockResolvedValue(adminFor('super_admin'))
  })

  it('lets each admin role delete a draft rule and audits after the match', async () => {
    for (const role of ADMIN_ROLES) {
      mockVerifyAdmin.mockResolvedValue(adminFor(role))
      const { statements } = scriptClient({
        draftVisible: true,
        deleteRowCount: 1,
      })

      const res = await DELETE(ctx(RULE_ID) as never)
      expect(res.status, `role ${role}`).toBe(200)
      const body = (await res.json()) as { success?: boolean }
      expect(body.success, `role ${role}`).toBe(true)

      const deleteIdx = statements.findIndex((s) => s.startsWith('DELETE'))
      const auditIdx = statements.findIndex((s) =>
        s.includes('ehr_state_consent_rules_audit'),
      )
      expect(deleteIdx, `role ${role}`).toBeGreaterThanOrEqual(0)
      expect(auditIdx, `role ${role}`).toBeGreaterThan(deleteIdx)
    }
  })

  it('answers 403, not 404, when the delete is refused', async () => {
    scriptClient({ draftVisible: true, deleteRowCount: 0 })

    const res = await DELETE(ctx(RULE_ID) as never)
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error?: string }
    expect(body.error).toBe(
      'Rule exists but your role is not permitted to delete it',
    )
  })

  it('writes no audit row for a refused delete', async () => {
    const { statements } = scriptClient({
      draftVisible: true,
      deleteRowCount: 0,
    })

    await DELETE(ctx(RULE_ID) as never)

    expect(
      statements.some((s) => s.includes('ehr_state_consent_rules_audit')),
    ).toBe(false)
  })

  it('answers 404 when no draft rule is visible', async () => {
    const { statements } = scriptClient({
      draftVisible: false,
      deleteRowCount: 0,
    })

    const res = await DELETE(ctx(RULE_ID) as never)
    expect(res.status).toBe(404)
    const body = (await res.json()) as { error?: string }
    expect(body.error).toBe('Rule not found or not in draft status')
    expect(
      statements.some((s) => s.includes('ehr_state_consent_rules_audit')),
    ).toBe(false)
  })

  it('answers 401 without a valid admin session', async () => {
    mockVerifyAdmin.mockResolvedValue(null)
    scriptClient({ draftVisible: true, deleteRowCount: 1 })

    const res = await DELETE(ctx(RULE_ID) as never)
    expect(res.status).toBe(401)
  })
})

describe('mapAdminRoleToEhrRole', () => {
  it('maps each admin role to an EHR role the widened delete policy admits', () => {
    expect(mapAdminRoleToEhrRole('super_admin')).toBe('systemAdmin')
    expect(mapAdminRoleToEhrRole('clinical_admin')).toBe('complianceOfficer')
    expect(mapAdminRoleToEhrRole('security_admin')).toBe('complianceOfficer')
    expect(mapAdminRoleToEhrRole('support_admin')).toBe(
      'healthInformationManager',
    )
  })
})
