// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AuditEventType, type AuditEvent } from '../../audit/events'
import {
  AUDIT_CHAIN_GENESIS,
  AuditLogger,
  verifyAuditChain,
} from '../../audit/logger'
import { GovernanceBridge } from '../governance-bridge'
import { PolicyEngine } from '../policy-engine'

function makeInMemoryAuditDb() {
  const store: AuditEvent[] = []
  let cursorSeq = 0
  let cursorHash = AUDIT_CHAIN_GENESIS

  const collection = (name: string) => {
    if (name === 'chain_audit_cursor') {
      return {
        findOneAndUpdate: async () => {
          const prevSeq = cursorSeq
          const prevHash = cursorHash
          cursorSeq += 1
          return { seq: prevSeq, hash: prevHash }
        },
      }
    }
    return {
      find: () => ({
        sort: () => ({
          limit: () => ({
            toArray: async () =>
              store.length ? [store[store.length - 1]] : [],
          }),
          toArray: async () => [...store],
        }),
      }),
      insertOne: async (doc: AuditEvent) => {
        store.push(doc)
        if (doc.hash) {
          cursorHash = doc.hash
        }
        return { insertedId: (doc as { _id?: unknown })._id }
      },
    }
  }

  return { collection, store }
}

describe('Governance <-> Audit Trail E2E Integration', () => {
  let bridge: GovernanceBridge
  let db: ReturnType<typeof makeInMemoryAuditDb>
  let ensureSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    GovernanceBridge.reset()
    bridge = GovernanceBridge.getInstance()
    db = makeInMemoryAuditDb()
    const auditLogger = AuditLogger.getInstance()
    ensureSpy = vi
      .spyOn(
        auditLogger as unknown as { ensureConnected: () => Promise<unknown> },
        'ensureConnected',
      )
      .mockResolvedValue(db)
  })

  afterEach(() => {
    ensureSpy.mockRestore()
    vi.restoreAllMocks()
  })

  it('persists hash-chained governance allow and deny decisions with structured evidence and routes to monitor', async () => {
    const engine = new PolicyEngine()
    await engine.loadPolicy({
      id: 'hipaa-phi-access',
      version: '2.0.0',
      rules: [
        {
          id: 'rule-therapist-read',
          action: 'access_phi',
          conditions: [
            { field: 'userRole', operator: 'equals', value: 'therapist' },
          ],
          required: ['fhe_encryption', 'audit_logged', 'consent_verified'],
        },
      ],
    })

    const allowResult = await bridge.evaluatePolicyWithCompliance(engine, {
      action: 'access_phi',
      userId: 'therapist-1',
      resourceId: 'patient-chart-42',
      context: {
        userRole: 'therapist',
        fheEncryptionActive: true,
        auditEnabled: true,
        consentVerified: true,
      },
    })

    expect(allowResult.compliant).toBe(true)
    expect(allowResult.evidence).toEqual(
      expect.objectContaining({
        operation: 'access_phi',
        resourceId: 'patient-chart-42',
        userId: 'therapist-1',
        policyId: 'hipaa-phi-access',
        ruleId: 'rule-therapist-read',
        checks: {
          fheActive: true,
          auditEnabled: true,
          consentVerified: true,
          policyAllowed: true,
        },
      }),
    )

    const denyResult = await bridge.evaluatePolicyWithCompliance(engine, {
      action: 'access_phi',
      userId: 'guest-99',
      resourceId: 'patient-chart-42',
      context: {
        userRole: 'guest',
        fheEncryptionActive: true,
        auditEnabled: true,
        consentVerified: true,
      },
    })

    expect(denyResult.compliant).toBe(false)
    expect(denyResult.reasons).toContain('No matching policy')

    // Wait for AuditPersistenceQueue and fire-and-forget routeToGovernance to settle
    await vi.waitFor(() => {
      expect(db.store).toHaveLength(2)
      expect(bridge.getMonitor().getEvents('audit')).toHaveLength(2)
    })

    expect(db.store[0].type).toBe(AuditEventType.GOVERNANCE_ALLOW)
    expect(db.store[0].status).toBe('success')
    expect(db.store[0].metadata).toEqual(
      expect.objectContaining({
        operation: 'access_phi',
        policyId: 'hipaa-phi-access',
        ruleId: 'rule-therapist-read',
        reasons: [],
      }),
    )

    expect(db.store[1].type).toBe(AuditEventType.GOVERNANCE_DENY)
    expect(db.store[1].status).toBe('failure')
    expect(db.store[1].metadata).toEqual(
      expect.objectContaining({
        operation: 'access_phi',
        policyId: 'none',
        reasons: ['No matching policy'],
      }),
    )

    // Verify tamper-evident SHA-256 hash chain over persisted governance records
    const verification = verifyAuditChain(db.store)
    expect(verification.valid).toBe(true)

    // Verify UnifiedMonitor captured both governance and audit lanes
    const govEvents = bridge.getMonitor().getEvents('governance')
    expect(govEvents.map((e) => e.event)).toEqual([
      'compliance_allow',
      'compliance_failure',
    ])

    const auditMonitorEvents = bridge.getMonitor().getEvents('audit')
    expect(auditMonitorEvents.map((e) => e.details?.['type'])).toEqual([
      AuditEventType.GOVERNANCE_ALLOW,
      AuditEventType.GOVERNANCE_DENY,
    ])
  })
})
