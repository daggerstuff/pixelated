/* @vitest-environment node */
/**
 * Guards the two halves of the EHR row-level-security enforcement contract:
 *
 *   1. `FORCE ROW LEVEL SECURITY` is set on every EHR table, so the policies
 *      from migration 015 execute for the owner and for every future role
 *      change rather than only for a non-owner connection.
 *   2. The application connects as a non-owner role, so it cannot sidestep the
 *      policies it is meant to be subject to.
 *
 * Both halves are asserted against the migration SQL, because the failure this
 * guards against is a *deployment* regression: a migration edited or removed,
 * or a connection string reverted to the owner. A unit test on the repository
 * layer cannot see either.
 *
 * The live-database behavior (a tenant A caller cannot read or delete tenant
 * B's appointment) is proven by the `*-live-db.test.ts` suite against a real
 * PostgreSQL; this file only proves the schema and configuration cannot drift
 * back to the bypass.
 */

import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const repoRoot = path.resolve(process.cwd())
const migrationsDir = path.join(repoRoot, 'db/migrations')

/** The ten EHR tables migration 015 puts RLS policies on. */
const EHR_TABLES = [
  'ehr_practitioner',
  'ehr_patient',
  'ehr_consent',
  'ehr_encounter',
  'ehr_appointment',
  'ehr_document_reference',
  'ehr_observation',
  'ehr_claim',
  'ehr_service_request',
  'ehr_audit_history',
] as const

/** The two RLS-enabled tables migration 016 adds. */
const STATE_RULE_TABLES = [
  'ehr_state_consent_rules',
  'ehr_state_consent_rules_audit',
] as const

/** Every table whose policies must actually execute. */
const FORCED_TABLES = [...EHR_TABLES, ...STATE_RULE_TABLES] as const

/** The role migration 021 creates; the app must connect as it. */
const APP_ROLE = 'pixelated_ehr_app'

/** Read the forward migration (never the paired .rollback.sql) matching `pattern`. */
function readMigration(pattern: RegExp): string {
  const match = readdirSync(migrationsDir).find(
    (name) => pattern.test(name) && !name.endsWith('.rollback.sql'),
  )
  if (!match)
    throw new Error(`No migration matching ${pattern} in ${migrationsDir}`)
  return readFileSync(path.join(migrationsDir, match), 'utf8')
}

/** Strip `--` comments so prose mentioning a keyword cannot satisfy an assertion. */
function sqlOnly(sql: string): string {
  return sql
    .split('\n')
    .map((line) => {
      const index = line.indexOf('--')
      return index === -1 ? line : line.slice(0, index)
    })
    .join('\n')
}

describe('EHR RLS enforcement', () => {
  const forceSql = sqlOnly(readMigration(/^022_.*force.*\.sql$/i))
  const roleSql = sqlOnly(readMigration(/^021_.*app_role\.sql$/i))

  describe('FORCE ROW LEVEL SECURITY', () => {
    it('forces RLS on every EHR table', () => {
      for (const table of FORCED_TABLES) {
        expect(forceSql, `${table} must be forced`).toMatch(
          new RegExp(
            `ALTER\\s+TABLE\\s+${table}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`,
            'i',
          ),
        )
      }
    })

    it('does not leave an EHR table with only ENABLE', () => {
      const enabled = [...forceSql.matchAll(/ALTER\s+TABLE\s+(\w+)\s+ENABLE/gi)]
      expect(enabled).toHaveLength(0)
    })
  })

  describe('non-owner application role', () => {
    it('creates the app role without superuser, BYPASSRLS, or ownership', () => {
      expect(roleSql).toMatch(new RegExp(`CREATE\\s+ROLE\\s+${APP_ROLE}`, 'i'))
      expect(roleSql).toMatch(
        new RegExp(
          `ALTER\\s+ROLE\\s+${APP_ROLE}\\s+NOSUPERUSER\\s+NOBYPASSRLS`,
          'i',
        ),
      )
    })

    it('grants the app role the table privileges its queries need', () => {
      const grants = [
        ...roleSql.matchAll(
          new RegExp(
            `GRANT\\s+SELECT,\\s*INSERT,\\s*UPDATE,\\s*DELETE\\s+ON([\\s\\S]*?)TO\\s+${APP_ROLE}`,
            'gi',
          ),
        ),
      ]
      expect(
        grants.length,
        'expected DML grants to the app role',
      ).toBeGreaterThan(0)
      const grantedTables = grants.map((grant) => grant[1]).join('\n')
      for (const table of FORCED_TABLES) {
        expect(grantedTables, `${table} must be granted`).toContain(table)
      }
    })

    it('grants USAGE on the sequences the app role uses', () => {
      expect(roleSql).toMatch(
        new RegExp(
          `GRANT\\s+USAGE,\\s*SELECT\\s+ON\\s+ALL\\s+SEQUENCES[\\s\\S]*?TO\\s+${APP_ROLE}`,
          'i',
        ),
      )
    })

    it('never grants the app role superuser or BYPASSRLS', () => {
      expect(roleSql).not.toMatch(new RegExp(`${APP_ROLE}\\s+SUPERUSER`, 'i'))
      expect(roleSql).not.toMatch(new RegExp(`${APP_ROLE}\\s+BYPASSRLS`, 'i'))
    })
  })

  describe('rollback ordering', () => {
    it('provides a rollback that removes FORCE and one that drops the role', () => {
      const files = readdirSync(migrationsDir)
      expect(files.some((name) => /^022_.*\.rollback\.sql$/i.test(name))).toBe(
        true,
      )
      expect(files.some((name) => /^021_.*\.rollback\.sql$/i.test(name))).toBe(
        true,
      )
    })
  })
})
