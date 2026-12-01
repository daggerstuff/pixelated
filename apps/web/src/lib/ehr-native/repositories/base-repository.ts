import type { PoolClient } from 'pg'

import { transaction, type DbQueryResult, type QueryResultRow } from '../../db'
import { generateETag, parseETag } from '../fhir/etag'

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
 * A stored FHIR resource together with the row version that guards it.
 */
export interface VersionedResource<TResource> {
  /** The stored FHIR resource, carrying `meta.versionId`. */
  readonly resource: TResource
  /** The row's current version id. */
  readonly versionId: string
  /** The weak ETag a client echoes back in `If-Match`. */
  readonly etag: string
}

/**
 * Raised when an update's `If-Match` precondition does not match the stored
 * version. Callers map this to 412 Precondition Failed.
 */
export class PreconditionFailedError extends Error {
  constructor(
    readonly ifMatch: string,
    readonly actualVersionId: string | null,
  ) {
    super(
      actualVersionId === null
        ? `If-Match precondition "${ifMatch}" names no usable resource version.`
        : `If-Match precondition "${ifMatch}" does not match the current resource version ${actualVersionId}.`,
    )
    this.name = 'PreconditionFailedError'
  }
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
    await client.query(`SET LOCAL app.tenant_id = $1`, [
      this.rlsContext.tenantId,
    ])
    await client.query(`SET LOCAL request.jwt.claims = $1`, [claims])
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
   * Finds a single resource together with the row version that guards it.
   *
   * The returned resource carries its version in `meta.versionId`, and the
   * ETag is the validator a client sends back in `If-Match` to update.
   * Returns null when not found or when RLS denies access.
   */
  async findByIdVersioned(
    id: string,
  ): Promise<VersionedResource<TResource> | null> {
    return this.withRLS(async (client) => {
      const res = await client.query<{
        fhir_resource: TResource
        version_id: number
      }>(
        `SELECT fhir_resource, version_id FROM ${this.tableName} WHERE ${this.idColumn} = $1`,
        [id],
      )
      const row = res.rows[0]
      return row ? toVersionedResult(row) : null
    })
  }

  /**
   * Retrieves all resources for a given patient, ordered by most recent first.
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
   * Writes a merged resource, guarded by an `If-Match` precondition.
   *
   * The version check and the write are one conditional UPDATE: the row is
   * locked, `version_id` is compared in the same statement that increments
   * it, so two concurrent writers cannot both pass. When the precondition
   * is omitted the write is unconditional but still advances the version.
   *
   * @param id - The resource's UUID.
   * @param ifMatch - Raw `If-Match` value, or null for an unconditional write.
   * @param columns - Denormalized column assignments to write with the JSONB.
   * @param merged - The complete validated resource to store.
   * @returns The updated resource with its new version, or null when the
   *   resource does not exist (the caller maps that to 404).
   * @throws PreconditionFailedError when a precondition was supplied and the
   *   stored version no longer satisfies it.
   */
  protected async updateVersioned(
    id: string,
    ifMatch: string | null,
    columns: ReadonlyArray<{ column: string; value: unknown }>,
    merged: TResource,
  ): Promise<VersionedResource<TResource> | null> {
    const expected = ifMatch === null ? null : expectedVersions(ifMatch)

    return this.withRLS(async (client) => {
      const params: unknown[] = [
        id,
        expected,
        ...columns.map((entry) => entry.value),
        JSON.stringify(merged),
      ]
      const assignments = columns
        .map((entry, index) => `${entry.column} = $${index + 3}`)
        .join(', ')
      const res = await client.query<{
        fhir_resource: TResource
        version_id: number
      }>(
        `UPDATE ${this.tableName}
         SET ${assignments},
             fhir_resource = $${params.length}::jsonb || jsonb_build_object(
               'id', $1::text,
               'meta', COALESCE($${params.length}::jsonb->'meta', '{}'::jsonb) || jsonb_build_object(
                 'versionId', (version_id + 1)::text,
                 'lastUpdated', to_jsonb(NOW()))),
             version_id = version_id + 1, updated_at = NOW()
         WHERE ${this.idColumn} = $1
           AND ($2::integer[] IS NULL OR version_id = ANY($2::integer[]))
         RETURNING fhir_resource, version_id`,
        params,
      )

      const row = res.rows[0]
      if (row) return toVersionedResult(row)

      if (expected === null) return null

      const current = await client.query<{ version_id: number }>(
        `SELECT version_id FROM ${this.tableName} WHERE ${this.idColumn} = $1`,
        [id],
      )
      const stored = current.rows[0]
      if (!stored) return null
      if (expected.includes(stored.version_id)) return null
      throw new PreconditionFailedError(ifMatch, String(stored.version_id))
    })
  }

  /**
   * Stamps the server-managed fields (`id`, `meta.versionId`,
   * `meta.lastUpdated`) of a just-created row into its stored JSONB so the
   * stored resource agrees with the row's identity and version.
   */
  protected async stampCreateMetadata(
    client: PoolClient,
    id: string,
  ): Promise<TResource> {
    const res = await client.query<{ fhir_resource: TResource }>(
      `UPDATE ${this.tableName}
       SET fhir_resource = fhir_resource || jsonb_build_object(
         'id', ${this.idColumn}::text,
         'meta', COALESCE(fhir_resource->'meta', '{}'::jsonb) || jsonb_build_object(
           'versionId', version_id::text,
           'lastUpdated', to_jsonb(NOW())))
       WHERE ${this.idColumn} = $1
       RETURNING fhir_resource`,
      [id],
    )
    const row = res.rows[0]
    if (!row) {
      throw new Error(
        `Failed to read back the created ${this.resourceType} ${id}.`,
      )
    }
    return row.fhir_resource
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

/**
 * The highest value the `version_id` column (int4) can hold.
 */
const MAX_ROW_VERSION = 2147483647

/**
 * Resolves an `If-Match` value to the set of acceptable version numbers.
 *
 * Returns null for the wildcard precondition, which asserts only that the
 * resource exists. Throws when the value names no usable version.
 */
function expectedVersions(ifMatch: string): number[] | null {
  const trimmed = ifMatch.trim()
  if (trimmed === '*') return null

  const versions: number[] = []
  for (const part of trimmed.split(',')) {
    const version = parseETag(part)
    if (
      version === null ||
      !/^\d+$/.test(version) ||
      Number(version) > MAX_ROW_VERSION
    ) {
      throw new PreconditionFailedError(ifMatch, null)
    }
    versions.push(Number(version))
  }
  if (versions.length === 0) {
    throw new PreconditionFailedError(ifMatch, null)
  }
  return versions
}

function toVersionedResult<
  TResource extends { meta?: { versionId?: string } },
>(row: {
  fhir_resource: TResource
  version_id: number
}): VersionedResource<TResource> {
  const versionId = String(row.version_id)
  return {
    resource: {
      ...row.fhir_resource,
      meta: { ...row.fhir_resource.meta, versionId },
    },
    versionId,
    etag: generateETag(versionId),
  }
}
