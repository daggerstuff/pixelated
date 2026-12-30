/**
 * Patient-rights export reconciliation for the L05 truth check.
 */
import { createHash } from 'node:crypto'

import {
  EXPORT_COUNT_KEYS,
  EXPORT_FORBIDDEN_LITERALS,
  requireToken,
  stableStringify,
  toCount,
} from './reconcile-l05-common.mjs'

async function reconcileExport(ctx) {
  console.log('\n== Export metadata counts vs data_exports content counts ==')
  const { options, tokens, check, request, queryRows } = ctx
  const subjectToken = requireToken(
    tokens,
    options.subjectTokenIndex,
    'W3 export subject',
  )
  let exportId = options.exportId

  if (!exportId) {
    const listResponse = await request('/api/patient-rights/list-exports?limit=50', {
      token: subjectToken,
    })
    check(
      listResponse.status === 200,
      'export.list.status',
      `HTTP ${listResponse.status}`,
    )
    const exports = Array.isArray(listResponse.json?.exports)
      ? listResponse.json.exports
      : []
    const candidate = exports.find(
      (item) => item.format === 'json' && item.status === 'completed',
    )
    if (candidate) exportId = candidate.exportId
  }

  if (!exportId) {
    check(
      false,
      'export.present',
      `no completed JSON export for subject ${options.subjectUserId}; run --prepare to create one`,
    )
    return
  }
  console.log(`  export_id=${exportId} subject=${options.subjectUserId}`)

  const row = (
    await queryRows(
      `SELECT id, requested_by, subject_user_id, workspace_id, status, format,
              content, content_type, file_name, file_sha256, file_size_bytes,
              completed_at
         FROM data_exports
        WHERE id = $1`,
      [exportId],
    )
  )[0]
  check(Boolean(row), 'export.row.exists', `row=${Boolean(row)}`)
  if (!row) return
  check(
    row.status === 'completed' && row.format === 'json',
    'export.row.completed-json',
    `status=${row.status} format=${row.format}`,
  )
  check(
    row.subject_user_id === options.subjectUserId,
    'export.row.subject',
    `subject_user_id=${row.subject_user_id}`,
  )
  check(
    typeof row.content === 'string' && row.content.length > 0,
    'export.row.content-present',
    `bytes=${row.content?.length ?? 0}`,
  )
  if (typeof row.content !== 'string' || row.content.length === 0) return

  const contentHash = createHash('sha256').update(row.content, 'utf8').digest('hex')
  check(
    row.file_sha256 === contentHash,
    'export.content.sha256',
    `stored=${row.file_sha256} computed=${contentHash}`,
  )
  check(
    toCount(row.file_size_bytes) === Buffer.byteLength(row.content, 'utf8'),
    'export.content.size',
    `stored=${row.file_size_bytes} computed=${Buffer.byteLength(row.content, 'utf8')}`,
  )

  let storedPayload
  try {
    storedPayload = JSON.parse(row.content)
  } catch {
    check(false, 'export.content.json', 'stored content is not valid JSON')
    return
  }
  const storedCounts = storedPayload?.metadata?.counts ?? {}
  check(
    Boolean(storedPayload?.metadata?.counts),
    'export.content.metadata-counts',
    `stored=${stableStringify(storedCounts)}`,
  )

  const download = await request(
    `/api/patient-rights/download-export?exportId=${exportId}`,
    { token: subjectToken },
  )
  check(
    download.status === 200,
    'export.download.status',
    `HTTP ${download.status}`,
  )
  const cacheControl = download.headers.get('cache-control') ?? ''
  check(
    cacheControl.includes('private') && cacheControl.includes('no-store'),
    'export.download.cache-control',
    `cache-control=${cacheControl}`,
  )
  check(
    !EXPORT_FORBIDDEN_LITERALS.some((literal) =>
      download.text.includes(literal),
    ),
    'export.download.no-fabricated',
    'no Jane Doe or mock-dummy-token in download',
  )
  const downloadPayload = download.json
  check(
    Boolean(downloadPayload?.metadata?.counts),
    'export.download.json',
    `json=${Boolean(downloadPayload)}`,
  )
  if (!downloadPayload?.metadata?.counts) return
  const downloadCounts = downloadPayload.metadata.counts

  for (const key of EXPORT_COUNT_KEYS) {
    const storedVal = toCount(storedCounts[key])
    const downloadVal = toCount(downloadCounts[key])
    check(
      storedVal === downloadVal && storedCounts[key] !== undefined,
      `export.metadata.counts.${key}`,
      `download=${downloadVal} stored_content=${storedVal}`,
    )
    const section = downloadPayload[key]
    check(
      Array.isArray(section) && section.length === downloadVal,
      `export.payload.length.${key}`,
      `array=${Array.isArray(section) ? section.length : 'missing'} metadata=${downloadVal}`,
    )
  }

  const subjectId = options.subjectUserId
  const sourceQueries = {
    sessions: [
      `SELECT count(*)::int AS cnt FROM sessions
        WHERE therapist_id = $1 OR client_id = $1`,
      [subjectId],
    ],
    training_session_messages: [
      `SELECT count(*)::int AS cnt FROM training_session_messages
        WHERE therapist_id = $1
           OR session_id IN (
             SELECT id FROM sessions
              WHERE therapist_id = $1 OR client_id = $1
           )`,
      [subjectId],
    ],
    coachAssignments: [
      `SELECT count(*)::int AS cnt FROM coach_assignment
        WHERE trainee = $1 OR faculty = $1`,
      [subjectId],
    ],
    coachResults: [
      `SELECT count(*)::int AS cnt FROM coach_result r
        WHERE r.session_id IN (
          SELECT session_id FROM coach_assignment
           WHERE trainee = $1 OR faculty = $1
        )`,
      [subjectId],
    ],
    auditLogs: [
      `SELECT count(*)::int AS cnt FROM audit_logs
        WHERE (user_id = $1 OR resource_id = $1)
          AND created_at <= $2
          AND NOT (
            resource_id = $3
            AND action IN ('EXPORT_REQUESTED', 'EXPORT_DOWNLOADED')
          )`,
      [subjectId, row.completed_at, exportId],
    ],
    consents: [
      `SELECT count(*)::int AS cnt FROM consent_records WHERE client_id = $1`,
      [subjectId],
    ],
  }

  for (const key of EXPORT_COUNT_KEYS) {
    const [sql, params] = sourceQueries[key]
    const sourceRows = await queryRows(sql, params)
    const sourceCount = toCount(sourceRows[0]?.cnt)
    check(
      toCount(downloadCounts[key]) === sourceCount,
      `export.source.${key}`,
      `metadata=${downloadCounts[key]} psql=${sourceCount}`,
    )
  }
}

export { reconcileExport }
