import type { PoolClient } from 'pg'

import { transaction, type DbQueryResult, type QueryResultRow } from '../../db'

/**
 * Context for Row-Level Security (RLS) policies.
 * All EHR repositories require this to be set before queries execute.
 */
export interface RLSContext {
  /** Tenant UUID for multi-tenant isolation */
  tenantId: string
  /** Authenticated user UUID */
  userId: string
  /** Clinical role of the authenticated user */
  role: string
  /** Whether break-glass access is active */
  breakGlass?: boolean
}

/**
 * Base repository providing RLS context management and common CRUD operations
 * for EHR-native FHIR resources stored as JSONB in PostgreSQL.
 *
 * All queries are executed within a transaction that sets RLS session variables
 * (`app.tenant_id` and `request.jwt.claims`) so Postgres RLS policies enforce
 * tenant isolation and consent checks transparently.
 */
export abstract class BaseRepository<TResource extends { id?: string }> {
  protected abstract readonly tableName: string
  protected abstract readonly idColumn: string
  protected abstract readonly resourceType: string

  constructor(protected readonly rlsContext: RLSContext) {}

  /**
   * Sets RLS session variables on a PoolClient so all subsequent queries
   * within the transaction are filtered by RLS policies.
   */
  protected async setRLSContext(client: PoolClient): Promise<void> {
    const claims = JSON.stringify({
      sub: this.rlsContext.userId,
      role: this.rlsContext.role,
      break_glass: this.rlsContext.breakGlass ?? false,
    })
    await client.query(
      `SELECT set_config('app.tenant_id', $1, true)`,
      [this.rlsContext.tenantId],
    )
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      claims,
    ])
  }

  /**
   * Runs a callback within a transaction that has RLS context set.
   */
  protected async withRLS<TResult>(
    callback: (client: PoolClient) => Promise<TResult>,
  ): Promise<TResult> {
    return transaction(async (client) => {
      await this.setRLSContext(client)
      return callback(client)
    })
  }

  /**
   * Finds a single resource by its UUID.
   * Returns null when not found or when RLS denies access.
   */
  async findById(id: string): Promise<TResource | null> {
    const result = await this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: TResource }>(
        `SELECT fhir_resource FROM ${this.tableName} WHERE ${this.idColumn} = $1`,
        [id],
      )
      return res.rows[0]?.fhir_resource ?? null
    })
    return result
  }

  /**
   * Resolves the owning patient of a record by its UUID.
   *
   * Runs the same RLS SELECT policies as `findById`, so it returns null when
   * the record is missing or the caller's role/consent denies the row. Route
   * handlers use this to obtain the patient context required by the RBAC
   * consent check before mutating a record.
   */
  async findPatientIdById(id: string): Promise<string | null> {
    const result = await this.withRLS(async (client) => {
      const res = await client.query<{ patient_id: string }>(
        `SELECT patient_id FROM ${this.tableName} WHERE ${this.idColumn} = $1`,
        [id],
      )
      return res.rows[0]?.patient_id ?? null
    })
    return result
  }

  /**
   * Retrieves all resources for a given patient, ordered by most recent first.
   *
   * Subclasses backed by tables with an `active` column override this to
   * filter soft-deleted rows by default.
   */
  async findByPatient(
    patientId: string,
    limit = 50,
    offset = 0,
  ): Promise<TResource[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: TResource }>(
        `SELECT fhir_resource FROM ${this.tableName}
         WHERE patient_id = $1
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [patientId, limit, offset],
      )
      return res.rows.map((r) => r.fhir_resource)
    })
  }

  /**
   * Soft-deletes a resource by setting `active = false`.
   *
   * The record is retained for audit purposes and remains reachable by
   * `findById`; default list queries filter on `active = true`.
   *
   * The UPDATE is filtered by the table's RLS UPDATE policy, so a caller whose
   * role may read the row but not write it also gets null back: at this layer
   * an unchanged row is indistinguishable from a missing one. Callers that can
   * read the row first (route handlers) use that split to answer 404 for an
   * absent record and 403 for a present record the role may not write.
   *
   * @returns The stored resource with its persisted `active` flag (false), or
   * null when not found or RLS denies access.
   */
  async deactivate(
    id: string,
  ): Promise<(TResource & { active: boolean }) | null> {
    return this.withRLS(async (client) => {
      const res = await client.query<{
        fhir_resource: TResource
        active: boolean
      }>(
        `UPDATE ${this.tableName}
         SET active = false, updated_at = NOW()
         WHERE ${this.idColumn} = $1
         RETURNING fhir_resource, active`,
        [id],
      )
      const row = res.rows[0]
      return row ? { ...row.fhir_resource, active: row.active } : null
    })
  }

  /**
   * Deletes a resource by its UUID. Only systemAdmin role typically passes RLS for deletes.
   */
  async delete(id: string): Promise<boolean> {
    return this.withRLS(async (client) => {
      const res = await client.query(
        `DELETE FROM ${this.tableName} WHERE ${this.idColumn} = $1`,
        [id],
      )
      return (res.rowCount ?? 0) > 0
    })
  }

  /**
   * Counts resources for a patient within the current tenant context.
   *
   * Subclasses backed by tables with an `active` column override this to
   * count only non-deleted rows.
   */
  async countByPatient(patientId: string): Promise<number> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text as count FROM ${this.tableName} WHERE patient_id = $1`,
        [patientId],
      )
      return parseInt(res.rows[0]?.count ?? '0', 10)
    })
  }

  /**
   * Helper to execute a raw query within RLS context and return rows.
   */
  protected async queryWithRLS<TResult extends QueryResultRow>(
    text: string,
    params: unknown[],
  ): Promise<DbQueryResult<TResult>> {
    return this.withRLS(async (client) => {
      return client.query<TResult>(
        text,
        params,
      ) as unknown as DbQueryResult<TResult>
    })
  }
}
