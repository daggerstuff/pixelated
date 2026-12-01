/**
 * EHR Native — Claim Service
 *
 * Persistence-backed domain service for FHIR R4 Claim resources stored in
 * the `ehr_claim` table. Complements `claims-service.ts`, which is a
 * stateless validator/lifecycle helper with no database access.
 *
 * All operations enforce RLS via the injected RLSContext.
 */

import { ClaimRepository, type RLSContext } from '../repositories'
import type { Claim } from '../types'

// ---------------------------------------------------------------------------
// Input sanitization helpers
// ---------------------------------------------------------------------------

function validateClaimId(claimId: string): string {
  const sanitized = claimId.trim()
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      sanitized,
    )
  ) {
    throw new Error('Invalid claim ID format: expected UUID')
  }
  return sanitized
}

function sanitizeLimit(value: number, max = 100): number {
  return Math.max(1, Math.min(max, Math.floor(value)))
}

function sanitizeOffset(value: number): number {
  return Math.max(0, Math.floor(value))
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ClaimSearchParams {
  /** Filter by FHIR Claim status. */
  readonly status?: string
  /** Filter by patient UUID. */
  readonly patientId?: string
  /** Include soft-deleted claims. Defaults to false. */
  readonly includeInactive?: boolean
  /** Maximum results to return. Defaults to 50. */
  readonly limit?: number
  /** Pagination offset. Defaults to 0. */
  readonly offset?: number
}

// ---------------------------------------------------------------------------
// Claim Service
// ---------------------------------------------------------------------------

export class ClaimService {
  private readonly claimRepo: ClaimRepository

  constructor(rlsContext: RLSContext) {
    this.claimRepo = new ClaimRepository(rlsContext)
  }

  /**
   * Creates a new claim record.
   */
  async createClaim(fhirResource: unknown): Promise<Claim> {
    return this.claimRepo.create(fhirResource)
  }

  /**
   * Retrieves a claim by its UUID.
   */
  async getClaim(claimId: string): Promise<Claim | null> {
    return this.claimRepo.findById(validateClaimId(claimId))
  }

  /**
   * Updates an existing claim.
   */
  async updateClaim(
    claimId: string,
    fhirResource: Partial<Claim>,
  ): Promise<Claim | null> {
    return this.claimRepo.update(validateClaimId(claimId), fhirResource)
  }

  /**
   * Lists claims, optionally filtered by patient or status.
   *
   * Excludes soft-deleted claims unless `includeInactive` is true.
   */
  async listClaims(params: ClaimSearchParams = {}): Promise<Claim[]> {
    const {
      status,
      patientId,
      includeInactive = false,
      limit = 50,
      offset = 0,
    } = params
    const activeOnly = !includeInactive
    const safeLimit = sanitizeLimit(limit)
    const safeOffset = sanitizeOffset(offset)

    if (patientId) {
      return this.claimRepo.findByPatient(
        validateClaimId(patientId),
        safeLimit,
        safeOffset,
        activeOnly,
      )
    }
    if (status) {
      return this.claimRepo.findByStatus(
        status,
        safeLimit,
        safeOffset,
        activeOnly,
      )
    }
    throw new Error('Provide at least one filter: patientId or status.')
  }

  /**
   * Soft-deletes a claim by setting active = false.
   * The record remains for audit purposes.
   */
  async deactivateClaim(claimId: string): Promise<Claim | null> {
    return this.claimRepo.deactivate(validateClaimId(claimId))
  }
}
