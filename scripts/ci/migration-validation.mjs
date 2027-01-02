#!/usr/bin/env node
/**
 * Migration rollback pairing validation.
 *
 * Every forward migration in db/migrations/*.sql must have a matching
 * *.rollback.sql, and every rollback file must have a matching forward
 * migration. The workflow uses the emitted rollback plan to apply each
 * rollback in reverse migration order, then verifies every table a rollback
 * declares it drops is actually gone.
 *
 * A small allowlist documents pre-existing unpaired migrations that are owned
 * by another work package. They are reported as visible warning annotations,
 * never silently skipped; any new unpaired forward migration fails the gate.
 *
 * Usage:
 *   node scripts/ci/migration-validation.mjs \
 *     [--dir db/migrations] [--plan rollback-plan.txt] \
 *     [--dropped-tables dropped-tables.txt]
 *
 * Exit codes: 0 = pairing valid, 1 = pairing invalid or nothing to validate.
 */

import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_MIGRATIONS_DIR = resolve(import.meta.dirname, '../../db/migrations')

/**
 * Pre-existing forward migrations without a rollback file.
 *
 * These three non-numbered migrations are owned by the DB-migrations work
 * package, which owns the lister and the other non-numbered migrations. They
 * are allowlisted here so this gate can block NEW unpaired migrations without
 * editing files owned by another package. Remove an entry once its rollback
 * lands; the script reports stale entries as notices.
 */
export const UNPAIRED_ROLLBACK_ALLOWLIST = new Set([
  'create_business_intelligence.sql',
  'create_documents.sql',
  'create_file_storage.sql',
])

function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')
}

/** Table names a rollback migration drops, ignoring comments. */
export function droppedTables(sql) {
  const tables = new Set()
  const pattern =
    /DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:public\.)?("?[A-Za-z_][A-Za-z0-9_]*"?)/gi
  const source = stripSqlComments(sql)
  let match
  while ((match = pattern.exec(source)) !== null) {
    tables.add(match[1].replaceAll('"', ''))
  }
  return [...tables]
}

/** Pair forward migrations with rollbacks and detect orphans. */
export function classifyMigrations(files, allowlist = UNPAIRED_ROLLBACK_ALLOWLIST) {
  const forward = files
    .filter((file) => file.endsWith('.sql') && !file.endsWith('.rollback.sql'))
    .sort()
  const rollbackSet = new Set(files.filter((file) => file.endsWith('.rollback.sql')))
  const forwardSet = new Set(forward)

  const missing = []
  const allowlisted = []
  for (const file of forward) {
    const rollback = `${file.slice(0, -'.sql'.length)}.rollback.sql`
    if (rollbackSet.has(rollback)) continue
    if (allowlist.has(file)) allowlisted.push(file)
    else missing.push(file)
  }

  const orphanRollbacks = []
  for (const rollback of [...rollbackSet].sort()) {
    const forwardFile = `${rollback.slice(0, -'.rollback.sql'.length)}.sql`
    if (!forwardSet.has(forwardFile)) orphanRollbacks.push(rollback)
  }

  const staleAllowlist = [...allowlist]
    .filter((file) => {
      const rollback = `${file.slice(0, -'.sql'.length)}.rollback.sql`
      return !forwardSet.has(file) || rollbackSet.has(rollback)
    })
    .sort()

  return { forward, missing, allowlisted, orphanRollbacks, staleAllowlist }
}

/**
 * Inspect a migrations directory and build the rollback execution plan.
 * Rollbacks run in reverse forward-migration order so dependencies are
 * removed newest-first. The dropped-table list is derived from the DROP TABLE
 * statements in each paired rollback, so the post-rollback check verifies the
 * declared effects rather than assuming every forward migration is reversible.
 */
export function inspectMigrations(files, dir, allowlist = UNPAIRED_ROLLBACK_ALLOWLIST) {
  const classified = classifyMigrations(files, allowlist)
  const rollbackSet = new Set(files.filter((file) => file.endsWith('.rollback.sql')))
  const rollbackPlan = []
  const expectedDroppedTables = new Set()

  for (const file of [...classified.forward].reverse()) {
    const rollback = `${file.slice(0, -'.sql'.length)}.rollback.sql`
    if (!rollbackSet.has(rollback)) continue
    rollbackPlan.push(rollback)
    const rollbackSql = readFileSync(resolve(dir, rollback), 'utf8')
    for (const table of droppedTables(rollbackSql)) {
      expectedDroppedTables.add(table)
    }
  }

  return {
    ...classified,
    rollbackPlan,
    expectedDroppedTables: [...expectedDroppedTables].sort(),
  }
}

function argValue(args, flag) {
  const index = args.indexOf(flag)
  if (index === -1) return null
  const value = args[index + 1]
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a path argument`)
  }
  return resolve(value)
}

function main(args = process.argv.slice(2)) {
  const dir = argValue(args, '--dir') ?? DEFAULT_MIGRATIONS_DIR
  const planPath = argValue(args, '--plan')
  const droppedTablesPath = argValue(args, '--dropped-tables')

  const files = readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
  const result = inspectMigrations(files, dir)

  console.log('\n══════════════════════════════════════════════')
  console.log('  Migration rollback pairing')
  console.log('══════════════════════════════════════════════\n')
  console.log(
    `  forward=${result.forward.length} rollbacks=${result.rollbackPlan.length} allowlisted=${result.allowlisted.length}`,
  )

  for (const file of result.allowlisted) {
    console.log(
      `::warning title=Unpaired migration::${file} has no matching .rollback.sql (pre-existing allowlisted debt)`,
    )
  }
  for (const file of result.staleAllowlist) {
    console.log(
      `::notice::Allowlist entry is stale and can be removed: ${file}`,
    )
  }

  const errors = []
  for (const file of result.missing) {
    errors.push(
      `Missing rollback for ${file}: add db/migrations/${file.slice(0, -'.sql'.length)}.rollback.sql`,
    )
  }
  for (const file of result.orphanRollbacks) {
    errors.push(`Orphan rollback ${file}: no matching forward migration`)
  }
  if (result.rollbackPlan.length === 0) {
    errors.push('No paired rollback migrations found — rollback test would be vacuous')
  }

  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`::error title=Migration rollback pairing::${error}`)
    }
    return 1
  }

  if (planPath) {
    writeFileSync(planPath, `${result.rollbackPlan.join('\n')}\n`, 'utf8')
  }
  if (droppedTablesPath) {
    const tables = result.expectedDroppedTables
    writeFileSync(
      droppedTablesPath,
      tables.length > 0 ? `${tables.join('\n')}\n` : '',
      'utf8',
    )
  }
  console.log(
    `::notice::Rollback pairing valid: ${result.forward.length} forward migrations, ${result.rollbackPlan.length} rollbacks, ${result.allowlisted.length} allowlisted unpaired`,
  )
  return 0
}

function isDirectInvocation() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectInvocation()) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(
      `::error title=Migration rollback pairing::${error instanceof Error ? error.message : String(error)}`,
    )
    process.exitCode = 1
  }
}
