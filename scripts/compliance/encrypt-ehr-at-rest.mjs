#!/usr/bin/env node
/**
 * Re-encrypt EHR fhir_resource rows at rest to the sealed format used by
 * apps/web/src/lib/security/field-encryption.ts (AES-256-GCM, key from
 * ENCRYPTION_KEY).
 *
 * Usage:
 *   ENCRYPTION_KEY=<32-byte utf8/base64/hex-64> DATABASE_URL=... \
 *     node scripts/compliance/encrypt-ehr-at-rest.mjs          # dry run
 *   ... node scripts/compliance/encrypt-ehr-at-rest.mjs --apply
 *
 * Idempotent: rows already carrying the seal marker are skipped. Run during a
 * maintenance window; take a snapshot/backup first. Rows encrypted by a newer
 * key cannot be decrypted after rotation without the old key.
 */
import { createCipheriv, randomBytes } from 'node:crypto'
import process from 'node:process'
import pg from 'pg'

const SEAL_MARKER = '__enc_v1'
const APPLY = process.argv.includes('--apply')

function loadKey() {
  const raw = process.env.ENCRYPTION_KEY?.trim()
  if (!raw) throw new Error('ENCRYPTION_KEY is required (32 bytes: utf8, base64, or 64 hex chars)')
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex')
  const asBase64 = Buffer.from(raw, 'base64')
  if (asBase64.length === 32) return asBase64
  const asUtf8 = Buffer.from(raw, 'utf8')
  if (asUtf8.length === 32) return asUtf8
  throw new Error('ENCRYPTION_KEY must decode to exactly 32 bytes (utf8, base64, or 64 hex chars)')
}

function seal(value) {
  const key = loadKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const plaintext = Buffer.from(JSON.stringify(value ?? null), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return { [SEAL_MARKER]: Buffer.concat([iv, tag, ciphertext]).toString('base64') }
}

const TABLES_QUERY = `
  SELECT table_schema, table_name
  FROM information_schema.columns
  WHERE column_name = 'fhir_resource'
    AND table_schema = 'public'
  ORDER BY table_name
`

const main = async () => {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL is required')
  loadKey() // fail fast before touching the database

  const client = new pg.Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    const { rows: tables } = await client.query(TABLES_QUERY)
    console.log(`Tables with fhir_resource: ${tables.map((t) => t.table_name).join(', ') || '(none)'}`)
    let totalSealed = 0
    let totalSkipped = 0
    for (const { table_name: table } of tables) {
      // fhir_resource UPDATEs would otherwise bump updated_at on every row via
      // the per-table trigger; suppress it for the rewrite, in one transaction.
      await client.query('BEGIN')
      try {
        const { rows: triggers } = await client.query(
          `SELECT tgname FROM pg_trigger
            WHERE tgrelid = $1::regclass AND tgname LIKE '%updated_at%' AND NOT tgisinternal`,
          [table],
        )
        for (const { tgname } of triggers) {
          await client.query(
            'ALTER TABLE ' + pg.escapeIdentifier(table) + ' DISABLE TRIGGER ' + pg.escapeIdentifier(tgname),
          )
        }
        const isDocumentReference = table === 'ehr_document_reference'
        const { rows } = await client.query(
          'SELECT ctid::text AS ctid, fhir_resource' +
            (isDocumentReference ? ', type' : '') +
            ' FROM ' + pg.escapeIdentifier(table),
        )
        let sealed = 0
        let skipped = 0
        let typed = 0
        for (const row of rows) {
          const value = row.fhir_resource
          const alreadySealed =
            value && typeof value === 'object' && !Array.isArray(value) &&
            typeof value[SEAL_MARKER] === 'string'
          if (alreadySealed) {
            skipped += 1
            continue
          }
          const docType =
            isDocumentReference && !row.type
              ? value?.category?.[0]?.coding?.[0]?.code ?? null
              : null
          if (APPLY) {
            if (docType) {
              await client.query(
                'UPDATE ' + pg.escapeIdentifier(table) + ' SET fhir_resource = $1, type = $3 WHERE ctid = $2::tid',
                [JSON.stringify(seal(value)), row.ctid, docType],
              )
              typed += 1
            } else {
              await client.query(
                'UPDATE ' + pg.escapeIdentifier(table) + ' SET fhir_resource = $1 WHERE ctid = $2::tid',
                [JSON.stringify(seal(value)), row.ctid],
              )
            }
          }
          sealed += 1
        }
        // Re-enable the triggers before leaving the transaction: they must
        // not stay disabled. (On the failure path, ROLLBACK reverts the
        // DISABLE entirely, since DDL is transactional.)
        for (const { tgname } of triggers) {
          await client.query(
            'ALTER TABLE ' + pg.escapeIdentifier(table) + ' ENABLE TRIGGER ' + pg.escapeIdentifier(tgname),
          )
        }
        // DDL is transactional in Postgres: rolling back re-enables the triggers.
        if (APPLY) {
          await client.query('COMMIT')
        } else {
          await client.query('ROLLBACK')
        }
        totalSealed += sealed
        totalSkipped += skipped
        console.log(
          `${APPLY ? 'sealed' : 'would seal'} ${sealed} row(s) in ${table} (already sealed: ${skipped})` +
            (isDocumentReference ? `; document type backfilled: ${typed}` : ''),
        )
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }
    console.log(APPLY
      ? `Done. Sealed ${totalSealed} row(s); ${totalSkipped} already sealed.`
      : `Dry run. Would seal ${totalSealed} row(s); ${totalSkipped} already sealed. Re-run with --apply to write.`)
  } finally {
    await client.end()
  }
}

main().catch((error) => {
  console.error('encrypt-ehr-at-rest failed:', error.message)
  process.exit(1)
})
