#!/usr/bin/env node
/**
 * L05 truth reconciliation for the pilot-truth mission (VAL-CROSS-003).
 *
 * Runs against a seeded validation stack (disposable Postgres DB + identity
 * fixture + Astro dev) and compares live surfaces with their Postgres source
 * of truth:
 *
 *   1. GET /api/audit/metrics bucket counts vs audit_logs aggregates for the
 *      seeded workspace and fixed window (day and hour intervals).
 *   2. GET /api/training/cohort-metrics vs training_journey_events, source
 *      tables, and the 034 cohort views for the seeded workspace, plus the
 *      empty-workspace honest-zero response.
 *   3. Patient-rights export metadata counts vs stored data_exports content
 *      counts, payload section lengths, and source-table counts.
 *   4. The mock-surface inventory sweep
 *      (scripts/testing/sweep-mock-surfaces.mjs): every surface classified as
 *      real, removed, or honest-empty, with gated=0 (no 410) and no fabricated
 *      200; any 503 is limited to declared unconfigured external dependencies.
 *
 * Usage:
 *   node scripts/testing/reconcile-l05-truth.mjs \
 *     --base-url http://127.0.0.1:18735 \
 *     --fixture-tokens /tmp/pilot-truth-fixture/tokens \
 *     --db-name <disposable-db> \
 *     [--prepare] [--help]
 *
 * `--prepare` drives the seeded W2 journey through the real HTTP API (session
 * create, message with model-backed client reply, system feedback, retry,
 * message, faculty feedback) and requests a JSON export for the W3 subject,
 * then exits.
 * Without `--prepare` the script is read-only apart from the surfaces' own
 * audit rows and the sweep probes.
 *
 * Token values are read from the fixture tokens file and used only in request
 * headers; they are never printed. Defaults target the truth seed in
 * library/truth-infrastructure-seed.md (W2 admin token 5, W2 trainee token 7,
 * W3 subject token 8, W4 foreign admin token 17).
 */
import pg from 'pg'

import { reconcileAudit } from './reconcile-l05-audit.mjs'
import {
  createContext,
  loadTokens,
  parseArgs,
  printUsage,
  resolvePinnedCommit,
} from './reconcile-l05-common.mjs'
import { reconcileCohort } from './reconcile-l05-cohort.mjs'
import { reconcileExport } from './reconcile-l05-export.mjs'
import { prepareJourneyAndExport } from './reconcile-l05-prepare.mjs'
import { runInventorySweep } from './reconcile-l05-sweep.mjs'

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    printUsage()
    return 2
  }
  if (options.help) {
    printUsage()
    return 0
  }
  if (!options.prepare && !options.dbName) {
    console.error('Missing --db-name (or DB_NAME env) for reconciliation queries')
    printUsage()
    return 2
  }

  const pinnedCommit = resolvePinnedCommit(options.pinnedCommit)
  console.log('L05 truth reconciliation (VAL-CROSS-003)')
  console.log(`pinned_commit=${pinnedCommit}`)
  console.log(`base_url=${options.baseUrl}`)
  console.log(`workspace_id=${options.workspaceId}`)
  if (!options.prepare) {
    console.log(
      `database=${options.dbName} host=${options.dbHost} port=${options.dbPort}`,
    )
  }
  console.log(`generated_at=${new Date().toISOString()}`)
  if (options.prepare) console.log('mode=prepare')

  let tokens
  try {
    tokens = loadTokens(options.fixtureTokens)
  } catch (error) {
    console.error(
      `Unable to load fixture tokens: ${error instanceof Error ? error.message : String(error)}`,
    )
    return 1
  }

  const ctx = createContext(options, tokens)
  try {
    if (options.prepare) {
      await prepareJourneyAndExport(ctx)
    } else {
      ctx.pool = new pg.Pool({
        host: options.dbHost,
        port: options.dbPort,
        database: options.dbName,
        user: options.dbUser,
        password: options.dbPassword,
        max: 2,
        ssl: false,
        allowExitOnIdle: true,
      })
      await ctx.pool.query('SELECT 1')
      await reconcileAudit(ctx)
      await reconcileCohort(ctx)
      await reconcileExport(ctx)
      runInventorySweep(ctx)
    }
  } catch (error) {
    console.error(
      `Reconciliation aborted: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
    )
    ctx.check(false, 'reconciliation.runtime', error instanceof Error ? error.message : String(error))
  } finally {
    if (ctx.pool) {
      await ctx.pool.end().catch(() => {})
    }
  }

  const passed = ctx.results.filter((result) => result.pass).length
  const failed = ctx.results.filter((result) => !result.pass).length
  console.log(
    `\nResult: ${failed === 0 ? 'PASS' : 'FAIL'} (passed=${passed} failed=${failed})`,
  )
  return failed === 0 ? 0 : 1
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  })
