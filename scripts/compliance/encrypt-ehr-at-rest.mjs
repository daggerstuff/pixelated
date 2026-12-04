#!/usr/bin/env node
/**
 * Re-encrypt EHR fhir_resource rows at rest to the sealed format used by
 * apps/web/src/lib/security/field-encryption.ts (AES-256-GCM, key from
 * ENCRYPTION_KEY).
 *
 * Usage:
 *   ENCRYPTION_KEY=<32-byte utf8 or base64> DATABASE_URL=... \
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
  const raw = process.env.ENCRYPTION_KEY
  if (!raw) throw new Error('ENCRYPTION_KEY is required (32 bytes, utf8 or base64)')
  const asBase64 = Buffer.from(raw, 'base64')
  if (asBase64.length === 32) return asBase64
  const asUtf8 = Buffer.from(raw, 'utf8')
  if (asUtf8.length === 32) return asUtf8
  throw new Error('ENCRYPTION_KEY must decode to exactly 32 bytes')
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
      const { rows } = await client.query(
        `SELECT ctid::text AS ctid, fhir_resource FROM ${pg.escapeIdentifier(table)}`,
      )
      let sealed = 0
      let skipped = 0
      for (const row of rows) {
        const value = row.fhir_resource
        const alreadySealed =
          value && typeof value === 'object' && !Array.isArray(value) &&
          typeof value[SEAL_MARKER] === 'string'
        if (alreadySealed) {
          skipped += 1
          continue
        }
        if (APPLY) {
          await client.query(
            `UPDATE ${pg.escapeIdentifier(table)} SET fhir_resource = $1 WHERE ctid = $2::tid`,
            [JSON.stringify(seal(value)), row.ctid],
          )
        }
        sealed += 1
      }
      totalSealed += sealed
      totalSkipped += skipped
      console.log(`${APPLY ? 'sealed' : 'would seal'} ${sealed} row(s) in ${table} (already sealed: ${skipped})`)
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
