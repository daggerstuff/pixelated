import {
  fheService as defaultFheService,
  type EncryptedData,
  type FHEService,
} from '../fhe'
import { getLogger } from '../logging'
import {
  ComplianceValidator,
  type ComplianceContext,
  type ComplianceResult,
} from './compliance-validator'
import type { PolicyEngine } from './policy-engine'
import { SlackAlerter } from './slack-alert'
import type { PolicyEvaluationContext } from './types'
import { UnifiedMonitor, type MonitorEvent } from './unified-monitor'

interface FHEComplianceContext {
  operation?: string
  fheActive?: boolean
  auditEnabled: boolean
  consentVerified: boolean
  userId?: string
  resourceId?: string
  fheService?: Pick<FHEService, 'isInitialized' | 'encrypt' | 'decrypt'>
  [key: string]: unknown
}

const logger = getLogger({ prefix: 'governance-bridge' })

/**
 * GovernanceBridge — composition root for governance event aggregation.
 *
 * Routes events from FHE, audit, and secrets subsystems into the UnifiedMonitor.
 * Alert handlers (e.g. Slack) are wired externally via configureSlackWebhook.
 * This is the sole entry point for governance-aware operations throughout the app.
 */
export class GovernanceBridge {
  private static instance: GovernanceBridge
  private readonly monitor: UnifiedMonitor

  private constructor() {
    this.monitor = new UnifiedMonitor()
  }

  static getInstance(): GovernanceBridge {
    if (!GovernanceBridge.instance) {
      GovernanceBridge.instance = new GovernanceBridge()
    }
    return GovernanceBridge.instance
  }

  /** Reset singleton (test cleanup). */
  static reset(): void {
    GovernanceBridge.instance = undefined as unknown as GovernanceBridge
  }

  /** Expose the underlying monitor for inspection / test assertions. */
  getMonitor(): UnifiedMonitor {
    return this.monitor
  }

  /** Create a ComplianceValidator wired to this bridge's monitor. */
  createValidator(): ComplianceValidator {
    return new ComplianceValidator(this.monitor)
  }

  /** Wire Slack alerts. Called once at app startup if SLACK_WEBHOOK_URL is set. */
  configureSlackWebhook(url: string): void {
    const alerter = new SlackAlerter(url)
    this.monitor.onAlert(async (alert) => {
      await alerter.send({
        text: `🚨 Governance Alert: ${alert.type} (count: ${alert.count}, source: ${alert.source})`,
      })
    })
    logger.info('Slack alerting configured')
  }

  /** Low-level record — delegates to UnifiedMonitor.record(). */
  async record(event: MonitorEvent): Promise<void> {
    await this.monitor.record(event)
  }

  // ── FHE integration ──────────────────────────────────────────────

  private async validateFheOperation(
    defaultOperation: string,
    context: FHEComplianceContext,
  ): Promise<Pick<FHEService, 'isInitialized' | 'encrypt' | 'decrypt'>> {
    const {
      operation = defaultOperation,
      fheActive,
      auditEnabled,
      consentVerified,
      userId,
      resourceId,
      fheService = defaultFheService,
      ...rest
    } = context

    const effectiveFheActive = (fheActive ?? true) && fheService.isInitialized()
    const validationCtx: ComplianceContext = {
      ...rest,
      operation,
      fheActive: effectiveFheActive,
      auditEnabled,
      consentVerified,
      userId,
      resourceId,
    }

    const compliance = await this.createValidator().validate(validationCtx)
    if (!compliance.compliant) {
      throw new Error(
        `Compliance check failed: ${compliance.reasons.join(', ')}`,
      )
    }

    return fheService
  }

  /**
   * Run pre-flight HIPAA++ compliance validation before encrypting with FHE.
   * Blocks and records compliance failure if FHE is uninitialized/inactive,
   * audit logging is disabled, or consent is unverified.
   */
  async encryptWithCompliance(
    plaintext: unknown,
    context: FHEComplianceContext,
  ): Promise<EncryptedData> {
    const fheService = await this.validateFheOperation('encrypt_phi', context)
    return fheService.encrypt(plaintext)
  }

  /**
   * Run pre-flight HIPAA++ compliance validation before decrypting with FHE.
   */
  async decryptWithCompliance<T = unknown>(
    encryptedData: EncryptedData,
    context: FHEComplianceContext,
  ): Promise<T> {
    const fheService = await this.validateFheOperation('decrypt_phi', context)
    // FHE's encrypt is untyped (EncryptedData), so the payload type is the
    // caller's claim, asserted once here at the decrypt boundary.
    return fheService.decrypt<T>(encryptedData as EncryptedData<T>)
  }

  async recordFHEEncryption(details?: Record<string, unknown>): Promise<void> {
    await this.record({
      source: 'fhe',
      event: 'encryption_complete',
      timestamp: new Date().toISOString(),
      details,
    })
  }

  async recordFHEDecryption(details?: Record<string, unknown>): Promise<void> {
    await this.record({
      source: 'fhe',
      event: 'decryption_complete',
      timestamp: new Date().toISOString(),
      details,
    })
  }

  // ── Audit integration ───────────────────────────────────────────

  async recordAuditEvent(details?: Record<string, unknown>): Promise<void> {
    await this.record({
      source: 'audit',
      event: 'audit_event',
      timestamp: new Date().toISOString(),
      details,
    })
  }

  // ── Secrets integration ──────────────────────────────────────────

  async recordSecretAccess(key: string): Promise<void> {
    await this.record({
      source: 'secrets',
      event: 'secret_access',
      timestamp: new Date().toISOString(),
      details: { key },
    })
  }

  async recordSecretRotation(key: string): Promise<void> {
    await this.record({
      source: 'secrets',
      event: 'secret_rotation',
      timestamp: new Date().toISOString(),
      details: { key },
    })
  }

  // ── Compliance & Policy integration ──────────────────────────────

  /**
   * Evaluate a PolicyEngine rule set and run HIPAA++ compliance validation in
   * one step, recording both the governance decision and structured audit
   * evidence.
   */
  async evaluatePolicyWithCompliance(
    policyEngine: PolicyEngine,
    evaluationContext: PolicyEvaluationContext & {
      userId?: string
      resourceId?: string
    },
  ): Promise<ComplianceResult> {
    const policyResult = await policyEngine.evaluate(evaluationContext)
    const ctx = evaluationContext.context
    const fheActive = Boolean(ctx['fheEncryptionActive'] ?? ctx['fheActive'])
    const auditEnabled = Boolean(ctx['auditEnabled'])
    const consentVerified = Boolean(ctx['consentVerified'])

    return this.createValidator().validate({
      operation: evaluationContext.action,
      fheActive,
      auditEnabled,
      consentVerified,
      userId: evaluationContext.userId,
      resourceId: evaluationContext.resourceId,
      policyResult,
      evidence: {
        policyReason: policyResult.reason,
        userRole: ctx['userRole'],
      },
    })
  }

  async recordComplianceDecision(
    operation: string,
    compliant: boolean,
    reasons: string[],
    details?: Record<string, unknown>,
  ): Promise<void> {
    await this.record({
      source: 'governance',
      event: compliant ? 'compliance_allow' : 'compliance_failure',
      timestamp: new Date().toISOString(),
      details: { ...details, operation, reasons },
    })
  }
}
