/**
 * EHR Native — State Consent Rules audit log
 *
 * The write and read halves of the `ehr_state_consent_rules_audit` table:
 * the row type, the snake_case → camelCase mapper, the insert used inside the
 * repository's transactions, and the queries the admin audit routes read.
 *
 * Split out of `repository.ts` so that file stays inside the project's
 * 800-line hard limit, and because the audit log is a coherent unit: it is
 * append-only, immutable, and shares no state with the rule state machine.
 *
 * @see db/migrations/016_state_consent_rules.sql
 */

import type { PoolClient } from 'pg'

import type { QueryResultRow } from '@/lib/db'

import type { AuditAction, RuleStatus, StateRuleAuditRecord } from './schemas'

// ---------------------------------------------------------------------------
// Row type (maps to table columns)
// ---------------------------------------------------------------------------

export interface StateRuleAuditRow extends QueryResultRow {
  audit_id: string
  rule_id: string | null
  tenant_id: string | null
  state_code: string
  version: number
  action: AuditAction
  actor_id: string
  actor_role: string
  old_status: RuleStatus | null
  new_status: RuleStatus | null
  changes: Record<string, unknown> | null
  timestamp: string
  created_at: string
}

// ---------------------------------------------------------------------------
// Row → Record mapper
// ---------------------------------------------------------------------------

export function mapAuditRow(row: StateRuleAuditRow): StateRuleAuditRecord {
  return {
    auditId: row.audit_id,
    ruleId: row.rule_id,
    tenantId: row.tenant_id,
    stateCode: row.state_code,
    version: row.version,
    action: row.action,
    actorId: row.actor_id,
    actorRole: row.actor_role,
    oldStatus: row.old_status,
    newStatus: row.new_status,
    changes: row.changes,
    timestamp: row.timestamp,
    createdAt: row.created_at,
  }
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** An audit entry describing one state-machine transition or rule mutation. */
export interface AuditLogEntry {
  ruleId: string
  tenantId: string | null
  stateCode: string
  version: number
  action: AuditAction
  actorId: string
  actorRole: string
  oldStatus: RuleStatus | null
  newStatus: RuleStatus | null
  changes: Record<string, unknown>
}

/**
 * Insert an audit log entry.
 * Must be called within a transaction, after the mutation it records has
 * actually affected a row: the caller is responsible for not writing an entry
 * for a refused operation.
 */
export async function insertAuditLog(
  client: PoolClient,
  entry: AuditLogEntry,
): Promise<void> {
  await client.query(
    `INSERT INTO ehr_state_consent_rules_audit
       (rule_id, tenant_id, state_code, version, action,
        actor_id, actor_role, old_status, new_status, changes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      entry.ruleId,
      entry.tenantId,
      entry.stateCode,
      entry.version,
      entry.action,
      entry.actorId,
      entry.actorRole,
      entry.oldStatus,
      entry.newStatus,
      JSON.stringify(entry.changes),
    ],
  )
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Audit entries for one rule, newest first. */
export async function selectAuditLog(
  client: PoolClient,
  ruleId: string,
  limit: number,
): Promise<StateRuleAuditRecord[]> {
  const result = await client.query<StateRuleAuditRow>(
    `SELECT * FROM ehr_state_consent_rules_audit
     WHERE rule_id = $1
     ORDER BY timestamp DESC
     LIMIT $2`,
    [ruleId, limit],
  )
  return result.rows.map((row) => mapAuditRow(row))
}

/** Audit entries for one state code across all rules, newest first. */
export async function selectAuditLogByState(
  client: PoolClient,
  stateCode: string,
  limit: number,
): Promise<StateRuleAuditRecord[]> {
  const result = await client.query<StateRuleAuditRow>(
    `SELECT * FROM ehr_state_consent_rules_audit
     WHERE state_code = $1
     ORDER BY timestamp DESC
     LIMIT $2`,
    [stateCode.toUpperCase(), limit],
  )
  return result.rows.map((row) => mapAuditRow(row))
}
