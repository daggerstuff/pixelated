export interface ExpiryCheckSummary {
  expired: number
  expiringCritical: number
  expiringSoon: number
}

/**
 * Format the GitHub Actions step outputs for the consent expiry check.
 * `needs-issue` is true whenever any urgency bucket has affected clients so
 * the workflow creates an issue for critical/soon-only states as well as
 * expired ones.
 */
export function formatExpiryCheckOutputs(summary: ExpiryCheckSummary): string {
  const affected =
    summary.expired + summary.expiringCritical + summary.expiringSoon
  return (
    [
      `expired-count=${summary.expired}`,
      `expiring-critical=${summary.expiringCritical}`,
      `expiring-soon=${summary.expiringSoon}`,
      `needs-issue=${affected > 0 ? 'true' : 'false'}`,
    ].join('\n') + '\n'
  )
}
