// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AuditLogger } from '../../audit/logger'
import { fheService, RealFHEService } from '../../fhe'
import homomorphicOps from '../../fhe/homomorphic-ops'
import { SealService } from '../../fhe/seal-service'
import { GovernanceBridge } from '../governance-bridge'

describe('FHE Integration (governance <-> RealFHEService)', () => {
  let bridge: GovernanceBridge
  let logEventSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    GovernanceBridge.reset()
    bridge = GovernanceBridge.getInstance()
    logEventSpy = vi
      .spyOn(AuditLogger.getInstance(), 'logEvent')
      .mockResolvedValue('audit-fhe-1')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fheService.dispose()
  })

  it('blocks encryption when FHE service is not initialized', async () => {
    const uninitializedFhe = new RealFHEService()

    await expect(
      bridge.encryptWithCompliance('sensitive-phi', {
        fheService: uninitializedFhe,
        auditEnabled: true,
        consentVerified: true,
        userId: 'therapist-1',
        resourceId: 'session-note-1',
      }),
    ).rejects.toThrow('FHE encryption required')

    const govEvents = bridge.getMonitor().getEvents('governance')
    expect(govEvents).toHaveLength(1)
    expect(govEvents[0].event).toBe('compliance_failure')
    expect(govEvents[0].details).toEqual(
      expect.objectContaining({
        operation: 'encrypt_phi',
        reasons: ['FHE encryption required'],
      }),
    )

    expect(logEventSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'governance_deny',
        userId: 'therapist-1',
        resourceId: 'session-note-1',
      }),
    )
  })

  it('blocks encryption when consent or audit checks fail without invoking FHE encrypt', async () => {
    const encryptSpy = vi.fn()
    const spyFhe = {
      isInitialized: () => true,
      encrypt: encryptSpy,
      decrypt: vi.fn(),
    }

    await expect(
      bridge.encryptWithCompliance('sensitive-phi', {
        fheService: spyFhe,
        auditEnabled: false,
        consentVerified: false,
        userId: 'therapist-1',
      }),
    ).rejects.toThrow(
      'Compliance check failed: Audit trail required, Consent verification required',
    )

    expect(encryptSpy).not.toHaveBeenCalled()
    expect(logEventSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'governance_deny',
        status: 'failure',
      }),
    )
  })

  it('encrypts and decrypts payloads through RealFHEService when compliant and routes events to GovernanceBridge', async () => {
    vi.spyOn(homomorphicOps, 'initialize').mockResolvedValue(undefined)

    let storedNumbers: number[] = []
    const fakeCiphertext = {
      save: () => JSON.stringify(storedNumbers),
      load: (_ctx: unknown, serialized: string) => {
        storedNumbers = JSON.parse(serialized) as number[]
      },
      delete: vi.fn(),
      copy: vi.fn(),
    }
    const fakeSealService = {
      encrypt: vi.fn(async (nums: number[]) => {
        storedNumbers = nums
        return fakeCiphertext
      }),
      decrypt: vi.fn(async () => storedNumbers),
      getSchemeType: () => 'bfv',
      getSeal: () => ({
        CipherText: () => fakeCiphertext,
      }),
      getContext: () => ({}),
    }
    vi.spyOn(SealService, 'getInstance').mockReturnValue(
      fakeSealService as unknown as SealService,
    )

    await fheService.initialize()
    expect(fheService.isInitialized()).toBe(true)

    const payload = { moodScore: 7, diagnosisCode: 'F41.1' }
    const encrypted = await bridge.encryptWithCompliance(payload, {
      auditEnabled: true,
      consentVerified: true,
      userId: 'therapist-2',
      resourceId: 'chart-99',
    })

    expect(encrypted.id).toMatch(/^enc-/)
    expect(typeof encrypted.data).toBe('string')
    expect(encrypted.dataType).toBe('object')

    const decrypted = await bridge.decryptWithCompliance<typeof payload>(
      encrypted,
      {
        auditEnabled: true,
        consentVerified: true,
        userId: 'therapist-2',
        resourceId: 'chart-99',
      },
    )

    expect(decrypted).toEqual(payload)

    const govEvents = bridge.getMonitor().getEvents('governance')
    expect(govEvents).toHaveLength(2)
    expect(govEvents.map((e) => e.event)).toEqual([
      'compliance_allow',
      'compliance_allow',
    ])

    expect(logEventSpy).toHaveBeenCalledTimes(2)
    expect(logEventSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: 'governance_allow',
        metadata: expect.objectContaining({ operation: 'encrypt_phi' }),
      }),
    )
    expect(logEventSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'governance_allow',
        metadata: expect.objectContaining({ operation: 'decrypt_phi' }),
      }),
    )

    // Verify RealFHEService's fire-and-forget routeToGovernance actually
    // resolves GovernanceBridge and records encryption_complete & decryption_complete.
    await vi.waitFor(() => {
      const fheEvents = bridge.getMonitor().getEvents('fhe')
      expect(fheEvents.map((e) => e.event)).toEqual(
        expect.arrayContaining(['encryption_complete', 'decryption_complete']),
      )
    })
  })

  it('triggers Slack alert when repeated FHE compliance failures breach threshold', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', mockFetch)
    bridge.configureSlackWebhook('https://hooks.slack.com/test')

    const uninitializedFhe = new RealFHEService()
    for (let i = 0; i < 5; i++) {
      await expect(
        bridge.encryptWithCompliance('phi', {
          fheService: uninitializedFhe,
          auditEnabled: true,
          consentVerified: true,
        }),
      ).rejects.toThrow('FHE encryption required')
    }

    expect(mockFetch).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })
})
