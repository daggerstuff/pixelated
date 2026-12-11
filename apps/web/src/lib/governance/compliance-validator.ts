import { logGovernanceDecision } from '@/lib/audit/log'

import { getLogger } from '../logging'
import type { PolicyEvaluationResult } from './types'
import type { UnifiedMonitor } from './unified-monitor'

const logger = getLogger({ prefix: 'compliance-validator' })

interface ComplianceEvidence {
  operation: string
  resourceId: string
  userId?: string
  policyId?: string
  ruleId?: string
  checks: {
    fheActive: boolean
    auditEnabled: boolean
    consentVerified: boolean
    policyAllowed?: boolean
  }
  details?: Record<string, unknown>
}

export interface ComplianceContext {
  operation: string
  fheActive: boolean
  auditEnabled: boolean
  consentVerified: boolean
  /** Actor performing the operation; when present, the decision is audited. */
  userId?: string
  /** Resource the operation targets; defaults to `operation` when omitted. */
  resourceId?: string
  /** Optional policy evaluation result to enforce and capture in audit evidence. */
  policyResult?: PolicyEvaluationResult
  /** Additional structured evidence to attach to the audit record. */
  evidence?: Record<string, unknown>
  [key: string]: unknown
}

export interface ComplianceResult {
  compliant: boolean
  reasons: string[]
  timestamp: string
  evidence?: ComplianceEvidence
}

export class ComplianceValidator {
  constructor(private readonly monitor?: UnifiedMonitor) {}

  async validate(ctx: ComplianceContext): Promise<ComplianceResult> {
    const reasons: string[] = []

    if (ctx.policyResult && !ctx.policyResult.allowed) {
      reasons.push(ctx.policyResult.reason)
    }

    // HIPAA++ required conditions
    if (!ctx.fheActive) {
      reasons.push('FHE encryption required')
    }
    if (!ctx.auditEnabled) {
      reasons.push('Audit trail required')
    }
    if (!ctx.consentVerified) {
      reasons.push('Consent verification required')
    }

    const compliant = reasons.length === 0
    const resourceId = ctx.resourceId ?? ctx.operation
    const evidence: ComplianceEvidence = {
      operation: ctx.operation,
      resourceId,
      ...(ctx.userId !== undefined ? { userId: ctx.userId } : {}),
      ...(ctx.policyResult?.policyId !== undefined
        ? { policyId: ctx.policyResult.policyId }
        : {}),
      ...(ctx.policyResult?.ruleId !== undefined
        ? { ruleId: ctx.policyResult.ruleId }
        : {}),
      checks: {
        fheActive: ctx.fheActive,
        auditEnabled: ctx.auditEnabled,
        consentVerified: ctx.consentVerified,
        ...(ctx.policyResult !== undefined
          ? { policyAllowed: ctx.policyResult.allowed }
          : {}),
      },
      ...(ctx.evidence !== undefined ? { details: ctx.evidence } : {}),
    }

    logger.info(
      `Compliance validation for ${ctx.operation}: ${compliant ? 'PASS' : 'FAIL'}`,
    )
    if (!compliant) {
      logger.warn(`Compliance failures: ${reasons.join(', ')}`)
    }

    // Emit the governance decision to the audit trail. The audit call is
    // fire-and-forget and failures are swallowed so they never break the
    // validation result. Only emit when we know the actor (userId).
    if (ctx.userId) {
      try {
        await logGovernanceDecision(ctx.userId, resourceId, compliant, {
          operation: ctx.operation,
          reasons,
          ...(ctx.policyResult?.policyId !== undefined
            ? { policyId: ctx.policyResult.policyId }
            : {}),
          ...(ctx.policyResult?.ruleId !== undefined
            ? { ruleId: ctx.policyResult.ruleId }
            : {}),
          evidence: {
            checks: evidence.checks,
            ...(ctx.evidence ?? {}),
          },
        })
      } catch (err) {
        logger.warn('Failed to emit governance audit event', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // Record the decision to the unified monitor when wired at composition root.
    if (this.monitor) {
      try {
        await this.monitor.record({
          source: 'governance',
          event: compliant ? 'compliance_allow' : 'compliance_failure',
          timestamp: new Date().toISOString(),
          details: { operation: ctx.operation, reasons, userId: ctx.userId },
        })
      } catch (err) {
        logger.warn('Failed to record governance event to monitor', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    return {
      compliant,
      reasons,
      timestamp: new Date().toISOString(),
      evidence,
    }
  }
}
