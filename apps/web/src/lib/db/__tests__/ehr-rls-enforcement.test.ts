/* @vitest-environment node */
/**
 * Guards the EHR row-level-security enforcement contract against a real
 * PostgreSQL:
 *
 *   1. `FORCE ROW LEVEL SECURITY` is set on every EHR table, so the 015/016
 *      policies execute for the table owner too, not only for other roles.
 *   2. The application connects as a non-owner role without superuser or
 *      BYPASSRLS, so nothing about its connection can sidestep the policies.
 *   3. The policies themselves actually decide visibility: a connection with
 *      the caller claims of a non-privileged role sees only its tenant's
 *      rows, and a wrong-tenant claim sees none.
 *   4. The widened non-EHR grants hold: the app role holds full DML on every
 *      table the serving app queries, exercised live on users/sessions and
 *      the schema_migrations ledger, so the shared application DSN can serve
 *      as pixelated_ehr_app.
 *
 * Oracle: PostgreSQL's pg_class.relforcerowsecurity / pg_roles columns and
 * information_schema grants — the database's own catalog, not the migration
 * files, which can sit unapplied on disk. Wrong behavior rejected: a table
 * with only ENABLE (owner exempt), an app role holding BYPASSRLS or
 * ownership, or a missing DML grant.
 *
 * Requires TEST_DATABASE_URL (the non-owner app role) and
 * TEST_ADMIN_DATABASE_URL (superuser/BYPASSRLS); skipped when unset so CI
 * without the harness is unaffected.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'

const dsn = process.env['TEST_DATABASE_URL'] ?? ''
const adminDsn = process.env['TEST_ADMIN_DATABASE_URL'] ?? ''

const runIfDb = dsn && adminDsn ? describe : describe.skip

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

const FORCED_TABLES = [...EHR_TABLES, ...STATE_RULE_TABLES] as const

/** The role migration 021 creates; the app must connect as it. */
const APP_ROLE = 'pixelated_ehr_app'

/** A tenant row the seeder creates for tenant A. */
const TENANT_A = 'aaaaaaa1-0000-0000-0000-000000000001'
const EMPTY_TENANT = 'ccccccc1-0000-0000-0000-000000000003'
const PATIENT_A = '22222222-2222-2222-2222-222222222222'
const CONSENT_A = '33333333-3333-3333-3333-333333333333'
const APPOINTMENT_A = '66666666-6666-6666-6666-666666666661'
const APPOINTMENT_B = '66666666-6666-6666-6666-666666666662'
const DOCUMENT_A = '99999999-9999-9999-9999-999999999901'

runIfDb('EHR RLS enforcement (live PostgreSQL)', () => {
  let queryAsApp: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>
  let adminQuery: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>

  beforeAll(async () => {
    const { initializeDatabase } = await import('@/lib/db')
    const { parseDatabaseUrl } = await import('@/lib/db/parse-database-url')
    const db = await import('@/lib/db')
    initializeDatabase({ ...parseDatabaseUrl(dsn), max: 5 })
    queryAsApp = db.query

    const { Pool } = await import('pg')
    const adminPool = new Pool({
      ...parseDatabaseUrl(adminDsn),
      max: 2,
    })
    adminQuery = (text: string, params?: unknown[]) =>
      adminPool.query(text, params)
    ;(globalThis as Record<string, unknown>)['ehrRlsAdminPool'] = adminPool
  })

  afterAll(async () => {
    const { closeDatabase } = await import('@/lib/db')
    await closeDatabase()
    const pool = (globalThis as Record<string, unknown>)['ehrRlsAdminPool'] as
      | { end: () => Promise<unknown> }
      | undefined
    await pool?.end()
  })

  describe('FORCE ROW LEVEL SECURITY', () => {
    it('is set on every EHR table', async () => {
      const result = await adminQuery(
        `SELECT relname, relforcerowsecurity
           FROM pg_class
          WHERE relname = ANY($1)`,
        [FORCED_TABLES],
      )
      const byTable = new Map(
        result.rows.map((row) => [row['relname'], row['relforcerowsecurity']]),
      )
      for (const table of FORCED_TABLES) {
        expect(byTable.get(table), `${table} must exist`).toBe(true)
      }
    })
  })

  describe('non-owner application role', () => {
    it('is not superuser, cannot bypass RLS, and owns no EHR table', async () => {
      const roles = await adminQuery(
        `SELECT rolname, rolsuper, rolbypassrls
           FROM pg_roles
          WHERE rolname = $1`,
        [APP_ROLE],
      )
      const role = roles.rows[0]
      expect(role, `${APP_ROLE} must exist`).toBeDefined()
      expect(role?.['rolsuper']).toBe(false)
      expect(role?.['rolbypassrls']).toBe(false)

      const owned = await adminQuery(
        `SELECT relname
           FROM pg_class c
           JOIN pg_roles r ON r.oid = c.relowner
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE r.rolname = $1
            AND n.nspname = 'public'
            AND c.relname = ANY($2)`,
        [APP_ROLE, FORCED_TABLES],
      )
      expect(owned.rows, `${APP_ROLE} must own no EHR table`).toHaveLength(0)
    })

    it('the app pool connects as the non-owner role', async () => {
      const result = await queryAsApp(`SELECT current_user AS me`)
      expect(result.rows[0]?.['me']).toBe(APP_ROLE)
    })

    it('holds DML privileges on every EHR table', async () => {
      // `information_schema.role_table_grants` only shows grants the current
      // user is a party to, so a non-owner admin sees nothing even when the
      // grants exist. Read the catalog ACL instead, which is not filtered.
      const grants = await adminQuery(
        `SELECT c.relname AS table_name,
                has_table_privilege($1, c.oid, 'SELECT')   AS can_select,
                has_table_privilege($1, c.oid, 'INSERT')   AS can_insert,
                has_table_privilege($1, c.oid, 'UPDATE')   AS can_update,
                has_table_privilege($1, c.oid, 'DELETE')   AS can_delete
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = ANY($2)`,
        [APP_ROLE, FORCED_TABLES],
      )
      const byTable = new Map<string, Record<string, unknown>>()
      for (const row of grants.rows) {
        byTable.set(String(row['table_name']), row)
      }
      for (const table of FORCED_TABLES) {
        const privs = byTable.get(table)
        expect(privs, `${table} must exist for ${APP_ROLE}`).toBeDefined()
        for (const priv of [
          'can_select',
          'can_insert',
          'can_update',
          'can_delete',
        ]) {
          expect(privs?.[priv], `${table} must grant ${priv}`).toBe(true)
        }
      }
    })
  })

  describe('the policies decide visibility', () => {
    async function claimAs(
      tenantId: string,
      role: string | null,
      read: { sql: string; params?: unknown[] },
    ): Promise<Record<string, unknown> | undefined> {
      const { transaction } = await import('@/lib/db')
      return transaction(async (client) => {
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
          tenantId,
        ])
        await client.query(
          `SELECT set_config('request.jwt.claims', $1, true)`,
          [JSON.stringify({ sub: 'user-rls-probe', role, break_glass: false })],
        )
        const result = await client.query(read.sql, read.params)
        return result.rows[0] as Record<string, unknown> | undefined
      })
    }

    it('a wrong-tenant claim sees no appointments', async () => {
      const row = await claimAs(EMPTY_TENANT, 'frontDesk', {
        sql: `SELECT COUNT(*)::int AS visible
               FROM ehr_appointment
              WHERE appointment_id = ANY($1)`,
        params: [[APPOINTMENT_A, APPOINTMENT_B]],
      })
      expect(row?.['visible']).toBe(0)
    })

    it("a right-tenant claim sees its own tenant's appointments", async () => {
      const row = await claimAs(TENANT_A, 'frontDesk', {
        sql: `SELECT COUNT(*)::int AS visible
               FROM ehr_appointment
              WHERE appointment_id = ANY($1)`,
        params: [[APPOINTMENT_A, APPOINTMENT_B]],
      })
      expect(row?.['visible']).toBe(2)
    })

    it('a NULL role claim sees no consent rows even in the right tenant', async () => {
      const row = await claimAs(TENANT_A, null, {
        sql: `SELECT COUNT(*)::int AS visible
               FROM ehr_consent
              WHERE consent_id = $1`,
        params: [CONSENT_A],
      })
      expect(row?.['visible']).toBe(0)
    })

    it('the consent helper answers true for a consented patient and an admitted role', async () => {
      const row = await claimAs(TENANT_A, 'physician', {
        sql: `SELECT ehr_patient_has_consent($1::uuid, $2::uuid, 'minimal') AS has_consent`,
        params: [PATIENT_A, TENANT_A],
      })
      expect(row?.['has_consent']).toBe(true)
    })

    it("a therapist claim reads the patient's consent rows", async () => {
      const row = await claimAs(TENANT_A, 'therapist', {
        sql: `SELECT COUNT(*)::int AS visible
               FROM ehr_consent
              WHERE consent_id = $1`,
        params: [CONSENT_A],
      })
      expect(row?.['visible']).toBe(1)
    })

    it('a supervisor claim is admitted to patient reads', async () => {
      const row = await claimAs(TENANT_A, 'supervisor', {
        sql: `SELECT COUNT(*)::int AS visible
               FROM ehr_patient
              WHERE patient_id = $1`,
        params: [PATIENT_A],
      })
      expect(row?.['visible']).toBe(1)
    })

    it('a portal patient claim reads its own document rows', async () => {
      const row = await claimAs(TENANT_A, 'patient', {
        sql: `SELECT COUNT(*)::int AS visible
               FROM ehr_document_reference
              WHERE document_id = $1`,
        params: [DOCUMENT_A],
      })
      expect(row?.['visible']).toBe(1)
    })

    it('a widened role is still refused cross-tenant', async () => {
      const row = await claimAs(EMPTY_TENANT, 'supervisor', {
        sql: `SELECT COUNT(*)::int AS visible
               FROM ehr_patient
              WHERE patient_id = $1`,
        params: [PATIENT_A],
      })
      expect(row?.['visible']).toBe(0)
    })

    it('a portal patient claim can create its own appointment', async () => {
      const row = await claimAs(TENANT_A, 'patient', {
        sql: `INSERT INTO ehr_appointment
                (tenant_id, patient_id, start_time, fhir_resource)
              VALUES ($1, $2, NOW(), '{"resourceType":"Appointment"}')
              RETURNING appointment_id`,
        params: [TENANT_A, PATIENT_A],
      })
      expect(row?.['appointment_id']).toBeTruthy()
      await adminQuery(
        `DELETE FROM ehr_appointment WHERE appointment_id = $1`,
        [row?.['appointment_id']],
      )
    })

    it('a technician claim can update its own patient record', async () => {
      const row = await claimAs(TENANT_A, 'technician', {
        sql: `UPDATE ehr_patient SET family_name = 'Probe'
              WHERE patient_id = $1
              RETURNING patient_id`,
        params: [PATIENT_A],
      })
      expect(row?.['patient_id']).toBe(PATIENT_A)
      await adminQuery(
        `UPDATE ehr_patient SET family_name = NULL WHERE patient_id = $1`,
        [PATIENT_A],
      )
    })

    it('admits each mapped admin role to delete a draft state rule', async () => {
      const MAPPED_ADMIN_ROLES = [
        'systemAdmin',
        'complianceOfficer',
        'healthInformationManager',
      ]
      for (const role of MAPPED_ADMIN_ROLES) {
        const inserted = await adminQuery(
          `INSERT INTO ehr_state_consent_rules
             (tenant_id, state_code, version, status, rule_config)
           VALUES ($1, 'ZZ', 1, 'draft', '{}')
           RETURNING rule_id`,
          [TENANT_A],
        )
        const ruleId = (inserted.rows[0] as { rule_id: string })['rule_id']

        const row = await claimAs(TENANT_A, role, {
          sql: `DELETE FROM ehr_state_consent_rules
                WHERE rule_id = $1
                RETURNING rule_id`,
          params: [ruleId],
        })
        expect(row?.['rule_id'], `role ${role}`).toBe(ruleId)
      }
    })

    it('refuses a state-rule delete to a role outside the widened list', async () => {
      const inserted = await adminQuery(
        `INSERT INTO ehr_state_consent_rules
           (tenant_id, state_code, version, status, rule_config)
         VALUES ($1, 'ZZ', 1, 'draft', '{}')
         RETURNING rule_id`,
        [TENANT_A],
      )
      const ruleId = (inserted.rows[0] as { rule_id: string })['rule_id']

      const row = await claimAs(TENANT_A, 'physician', {
        sql: `DELETE FROM ehr_state_consent_rules
              WHERE rule_id = $1
              RETURNING rule_id`,
        params: [ruleId],
      })
      expect(row).toBeUndefined()

      await adminQuery(
        `DELETE FROM ehr_state_consent_rules WHERE rule_id = $1`,
        [ruleId],
      )
    })
  })

  describe('widened non-EHR grants', () => {
    const SERVING_TABLES = [
      'users',
      'user_profiles',
      'sessions',
      'bias_analyses',
      'auth_accounts',
      'workspaces',
      'consent_records',
      'consent_audit_trail',
      'defense_readings',
      'training_session_messages',
      'developer_api_keys',
      'api_key_rate_limits',
      'evaluations',
      'calendar_events',
      'contacts',
      'documents',
      'document_changes',
      'inbox_messages',
      'files',
      'file_versions',
      'folders',
      'file_permissions',
      'schema_migrations',
      'session_analytics',
      'skill_development',
      'session_milestones',
      'session_comparisons',
      'audit_log',
      'verification_tokens',
      'ehr_questionnaire',
      'ehr_questionnaire_response',
      'ehr_measure_config',
      'ehr_measure_config_audit',
    ] as const

    it('the app role holds full DML on every serving table', async () => {
      const result = await adminQuery(
        `WITH wanted AS (
           SELECT t.table_name
             FROM unnest($2::text[]) AS t(table_name)
            WHERE to_regclass(t.table_name) IS NOT NULL
         )
         SELECT w.table_name,
                has_table_privilege($1, w.table_name, 'SELECT') AS can_select,
                has_table_privilege($1, w.table_name, 'INSERT') AS can_insert,
                has_table_privilege($1, w.table_name, 'UPDATE') AS can_update,
                has_table_privilege($1, w.table_name, 'DELETE') AS can_delete
           FROM wanted w`,
        [APP_ROLE, [...SERVING_TABLES]],
      )
      expect(result.rows.length).toBeGreaterThan(0)
      for (const row of result.rows) {
        for (const priv of [
          'can_select',
          'can_insert',
          'can_update',
          'can_delete',
        ]) {
          const tableName =
            typeof row['table_name'] === 'string'
              ? row['table_name']
              : '(unknown)'
          expect(
            row[priv],
            `${tableName} must grant ${priv} to ${APP_ROLE}`,
          ).toBe(true)
        }
      }
    })

    it('keeps audit_logs append-only for the app role', async () => {
      const result = await adminQuery(
        `SELECT has_table_privilege($1, 'audit_logs', 'SELECT') AS can_select,
                has_table_privilege($1, 'audit_logs', 'INSERT') AS can_insert,
                has_table_privilege($1, 'audit_logs', 'UPDATE') AS can_update,
                has_table_privilege($1, 'audit_logs', 'DELETE') AS can_delete`,
        [APP_ROLE],
      )
      expect(result.rows[0]).toEqual({
        can_select: true,
        can_insert: true,
        can_update: false,
        can_delete: false,
      })
    })

    it('the app role reads and writes the non-EHR serving tables', async () => {
      const users = await queryAsApp(`SELECT COUNT(*)::int AS n FROM users`)
      expect(Number(users.rows[0]?.['n'])).toBeGreaterThanOrEqual(1)

      const therapist = await adminQuery(
        `SELECT id FROM users ORDER BY created_at LIMIT 1`,
      )
      const therapistId = therapist.rows[0]?.['id']
      const inserted = await queryAsApp(
        `INSERT INTO sessions (therapist_id, workspace_id)
         SELECT $1, workspace_id FROM users WHERE id = $1
         RETURNING id`,
        [therapistId],
      )
      const sessionId = inserted.rows[0]?.['id']
      expect(sessionId).toBeTruthy()
      const removed = await queryAsApp(`DELETE FROM sessions WHERE id = $1`, [
        sessionId,
      ])
      expect(removed.rowCount).toBe(1)
    })

    it('the app role reads the migration ledger', async () => {
      await adminQuery(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) UNIQUE NOT NULL,
          executed_at TIMESTAMP DEFAULT NOW()
        )`)
      await adminQuery(
        `INSERT INTO schema_migrations (name) VALUES ('021_ehr_app_role.sql')
         ON CONFLICT (name) DO NOTHING`,
      )
      const ledger = await queryAsApp(
        `SELECT name FROM schema_migrations WHERE name = '021_ehr_app_role.sql'`,
      )
      expect(ledger.rows[0]?.['name']).toBe('021_ehr_app_role.sql')
    })
  })
})
