/**
 * Audit metrics reconciliation for the L05 truth check.
 */
import {
  AUDIT_BUCKET_SQL,
  AUDIT_FORBIDDEN_LITERALS,
  requireToken,
  toCount,
  toIsoString,
} from './reconcile-l05-common.mjs'

async function reconcileAudit(ctx) {
  console.log('\n== Audit metrics vs audit_logs source counts ==')
  const { options, tokens, check, request, queryRows } = ctx
  const { workspaceId, auditStart, auditEnd } = options
  const adminToken = requireToken(tokens, options.adminTokenIndex, 'W2 admin')

  const totalRows = await queryRows(
    `SELECT count(*)::int AS total
       FROM audit_logs
      WHERE workspace_id = $1
        AND created_at >= $2
        AND created_at <= $3`,
    [workspaceId, auditStart, auditEnd],
  )
  const psqlTotal = toCount(totalRows[0]?.total)
  console.log(
    `  workspace=${workspaceId} window=${auditStart}..${auditEnd} psql_total=${psqlTotal}`,
  )
  const nonVacuous = psqlTotal > 0
  check(
    nonVacuous,
    'audit.source.non-vacuous',
    `psql audit_logs count=${psqlTotal}${nonVacuous ? '' : '; seed the workspace with the truth seed SQL'}`,
  )
  if (!nonVacuous) return

  for (const interval of ['day', 'hour']) {
    const psqlRows = await queryRows(AUDIT_BUCKET_SQL, [
      workspaceId,
      interval,
      auditStart,
      auditEnd,
    ])
    const psqlBuckets = new Map(
      psqlRows.map((row) => [
        toIsoString(row.bucket),
        {
          count: toCount(row.total),
          LOW: toCount(row.low),
          MEDIUM: toCount(row.medium),
          HIGH: toCount(row.high),
        },
      ]),
    )

    const response = await request(
      `/api/audit/metrics?startTime=${encodeURIComponent(auditStart)}&endTime=${encodeURIComponent(auditEnd)}&interval=${interval}`,
      { token: adminToken },
    )
    check(
      response.status === 200,
      `audit.metrics.${interval}.status`,
      `HTTP ${response.status}`,
    )
    const cacheControl = response.headers.get('cache-control') ?? ''
    check(
      cacheControl.includes('no-store'),
      `audit.metrics.${interval}.no-store`,
      `cache-control=${cacheControl}`,
    )
    check(
      Array.isArray(response.json),
      `audit.metrics.${interval}.array`,
      `body_is_array=${Array.isArray(response.json)}`,
    )
    check(
      !AUDIT_FORBIDDEN_LITERALS.some((literal) =>
        response.text.includes(literal),
      ),
      `audit.metrics.${interval}.no-hardcoded-literals`,
      'no user1 or 192.168.1.1 in body',
    )
    if (!Array.isArray(response.json)) continue

    const apiBuckets = new Map(
      response.json.map((bucket) => [
        toIsoString(bucket.bucket),
        {
          count: toCount(bucket.count),
          LOW: toCount(bucket.severity?.LOW),
          MEDIUM: toCount(bucket.severity?.MEDIUM),
          HIGH: toCount(bucket.severity?.HIGH),
        },
      ]),
    )
    const psqlKeys = [...psqlBuckets.keys()].sort()
    const apiKeys = [...apiBuckets.keys()].sort()
    check(
      psqlKeys.join('|') === apiKeys.join('|'),
      `audit.metrics.${interval}.buckets`,
      `api=${apiKeys.join(',')} psql=${psqlKeys.join(',')}`,
    )

    let countsMatch = apiBuckets.size === psqlBuckets.size
    let severityMatch = true
    let apiTotal = 0
    let apiLow = 0
    let apiMedium = 0
    let apiHigh = 0
    for (const key of psqlKeys) {
      const psql = psqlBuckets.get(key)
      const api = apiBuckets.get(key)
      if (!api || api.count !== psql.count) countsMatch = false
      if (
        !api ||
        api.LOW !== psql.LOW ||
        api.MEDIUM !== psql.MEDIUM ||
        api.HIGH !== psql.HIGH
      ) {
        severityMatch = false
      }
      console.log(
        `  bucket ${key}: api count=${api?.count ?? 'missing'} LOW=${api?.LOW ?? '?'} MEDIUM=${api?.MEDIUM ?? '?'} HIGH=${api?.HIGH ?? '?'} | psql count=${psql.count} LOW=${psql.LOW} MEDIUM=${psql.MEDIUM} HIGH=${psql.HIGH}`,
      )
      apiTotal += api?.count ?? 0
      apiLow += api?.LOW ?? 0
      apiMedium += api?.MEDIUM ?? 0
      apiHigh += api?.HIGH ?? 0
    }
    const psqlLow = psqlRows.reduce((sum, row) => sum + toCount(row.low), 0)
    const psqlMedium = psqlRows.reduce((sum, row) => sum + toCount(row.medium), 0)
    const psqlHigh = psqlRows.reduce((sum, row) => sum + toCount(row.high), 0)

    check(
      countsMatch,
      `audit.metrics.${interval}.counts`,
      'per-bucket event counts equal psql',
    )
    check(
      severityMatch,
      `audit.metrics.${interval}.severity`,
      'per-bucket LOW/MEDIUM/HIGH equal psql',
    )
    check(
      apiTotal === psqlTotal,
      `audit.metrics.${interval}.total`,
      `api_total=${apiTotal} psql_total=${psqlTotal}`,
    )
    check(
      apiLow === psqlLow && apiMedium === psqlMedium && apiHigh === psqlHigh,
      `audit.metrics.${interval}.severity-total`,
      `api=${apiLow}/${apiMedium}/${apiHigh} psql=${psqlLow}/${psqlMedium}/${psqlHigh}`,
    )
  }
}

export { reconcileAudit }
