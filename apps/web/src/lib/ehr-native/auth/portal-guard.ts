/**
 * Portal authentication guard for Auth0 `ehr:client` role enforcement.
 *
 * The Auth0 `ehr:client` role maps to the platform `patient` UserRole.
 * Portal endpoints require this role (or `admin` for debugging/support).
 * All other roles are denied with 403.
 *
 * See F1.11 Client Portal acceptance criterion #6.
 */

import type { UserRole } from '@/lib/auth/roles'
import { createEHRRLSContext, ehrForbidden } from '@/lib/ehr-native/api'
import { consentService } from '@/lib/ehr-native/consent'
import type { RLSContext } from '@/lib/ehr-native/repositories/base-repository'

/** Auth0 role name for client portal access. */
export const PORTAL_CLIENT_ROLE = 'ehr:client' as const

/** Platform roles permitted to access the client portal. */
const PORTAL_ALLOWED_ROLES: ReadonlySet<UserRole> = new Set<UserRole>([
  'patient',
  'admin',
])

export interface PortalGuardResult {
  allowed: true
  rlsContext: RLSContext
}

export interface PortalGuardDenied {
  allowed: false
  response: Response
}

export type PortalGuardOutcome = PortalGuardResult | PortalGuardDenied

export interface PortalConsentGate {
  allowed: true
}

export interface PortalConsentDenied {
  allowed: false
  response: Response
}

export type PortalConsentOutcome = PortalConsentGate | PortalConsentDenied

/**
 * The consent level the portal's document surfaces (homework, messaging)
 * require; ehr_claim reads (statements) need one level lower.
 */
export const PORTAL_DOCUMENT_CONSENT_LEVEL = 'limited' as const
export const PORTAL_STATEMENT_CONSENT_LEVEL = 'minimal' as const

/**
 * Verify the portal patient has active consent, so a route can tell a
 * consented-but-empty list apart from a consent-gated one. The database's
 * consent clauses stay the enforced boundary; this makes the denial visible
 * instead of an empty response.
 */
export async function requirePortalConsent(
  patientId: string,
  tenantId: string,
  minimumLevel: string,
  role: UserRole,
  userId: string,
): Promise<PortalConsentOutcome> {
  const result = await consentService.verifyConsent(
    patientId,
    tenantId,
    minimumLevel as never,
    { userId, role },
  )
  if (!result.verified) {
    return {
      allowed: false,
      response: ehrForbidden(
        'Patient consent is required to access portal data. Ask your care team to record consent before using the portal.',
      ),
    }
  }
  return { allowed: true }
}

/**
 * Require the Auth0 `ehr:client` role (mapped to platform `patient` UserRole).
 * Admins are also permitted for debugging/support purposes.
 *
 * @param role - The caller's platform UserRole
 * @param userId - The caller's user ID
 * @param tenantId - The resolved tenant ID
 * @returns `PortalGuardResult` with RLS context on success, `PortalGuardDenied` with 403 on failure
 */
export function requirePortalClient(
  role: UserRole,
  userId: string,
  tenantId: string,
): PortalGuardOutcome {
  if (!PORTAL_ALLOWED_ROLES.has(role)) {
    return {
      allowed: false,
      response: new Response(
        JSON.stringify({
          error: {
            code: 'forbidden',
            message:
              'Portal access requires ehr:client role. Current role is not authorized for client portal access.',
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
    }
  }

  const rlsContext = createEHRRLSContext(userId, role, tenantId, false)

  return { allowed: true, rlsContext }
}

/**
 * Resolve the patient ID for the authenticated portal user.
 *
 * For portal access, the patient is the user themselves.
 * In production, this would resolve from Auth0 metadata or a user→patient mapping.
 * For now, the patient ID is the user ID itself (patient self-service).
 */
export function resolvePortalPatientId(userId: string): string {
  return userId
}
