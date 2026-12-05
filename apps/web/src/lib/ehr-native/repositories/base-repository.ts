import type { PoolClient } from 'pg'

import { transaction, type DbQueryResult, type QueryResultRow } from '../../db'
import {
  openFromStorage,
  sealForStorage,
} from '../../security/field-encryption'
import { generateETag, parseETag } from '../fhir/etag'

/**
 * Stamps a just-created resource with its server-managed fields so the stored
 * JSONB agrees with the row: `id` is the caller-generated UUID the row is
 * inserted under, and `meta.versionId` is `'1'` because `version_id` defaults
 * to 1 on insert.
 */
export function stampCreatedResource<TResource extends { id?: string }>(
  resource: TResource,
  id: string,
): TResource {
  return {
    ...resource,
    id,
    meta: {
      ...(resource as { meta?: Record<string, unknown> }).meta,
      versionId: '1',
      lastUpdated: new Date().toISOString(),
    },
  }
}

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
 * Thrown when a guarded `UPDATE` matched no row although the row is readable
 * under the caller's RLS context: the read policy exposes it, the write policy
 * refused the change. The routes answer 403, never a denial dressed as absence.
 */
export class WriteForbiddenError extends Error {
  constructor(
    readonly table: string,
    readonly resourceId: string,
  ) {
    super(
      `The ${table} resource ${resourceId} exists, but your role may not update it.`,
    )
    this.name = 'WriteForbiddenError'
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
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      this.rlsContext.tenantId,
    ])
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
      return openFromStorage(res.rows[0]?.fhir_resource) ?? null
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
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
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
   * The statement touches only columns that every soft-deletable table
   * carries, so it also serves tables without a `version_id` column
   * (`ehr_claim`, `ehr_service_request`, messaging threads, homework).
   * Callers on a versioned table that must also advance the row version and
   * answer with a fresh ETag use `deactivateVersioned` instead.
   *
   * @returns The deactivated resource with its persisted `active` flag
   * (false), or null when not found or RLS denies access.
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
      return row
        ? { ...openFromStorage(row.fhir_resource), active: row.active }
        : null
    })
  }

  /**
   * Soft-deletes a resource and returns its advanced version and fresh ETag.
   *
   * The deactivation advances `version_id` and rewrites `meta.versionId` in
   * the same statement, so an ETag a client held before the delete no longer
   * satisfies an `If-Match` against the soft-deleted row: the next conditional
   * write answers 412 instead of silently reviving it.
   *
   * @returns The deactivated resource with its advanced version, or null when
   * not found or RLS denies access.
   */
  async deactivateVersioned(
    id: string,
  ): Promise<(VersionedResource<TResource> & { active: boolean }) | null> {
    return this.withRLS(async (client) => {
      const current = await client.query<{
        fhir_resource: TResource
        version_id: number
      }>(
        `SELECT fhir_resource, version_id FROM ${this.tableName}
         WHERE ${this.idColumn} = $1
         FOR UPDATE`,
        [id],
      )
      const row = current.rows[0]
      if (!row) return null
      const nextVersion = row.version_id + 1
      const opened = openFromStorage(row.fhir_resource) as TResource & {
        meta?: Record<string, unknown>
      }
      const merged = {
        ...opened,
        meta: {
          ...(opened.meta ?? {}),
          versionId: String(nextVersion),
          lastUpdated: new Date().toISOString(),
        },
      }
      const res = await client.query<{
        fhir_resource: TResource
        version_id: number
        active: boolean
      }>(
        `UPDATE ${this.tableName}
         SET active = false,
             fhir_resource = $2,
             version_id = $3, updated_at = NOW()
         WHERE ${this.idColumn} = $1
         RETURNING fhir_resource, version_id, active`,
        [id, sealForStorage(merged), nextVersion],
      )
      const updated = res.rows[0]
      return updated
        ? { ...toVersionedResult(updated), active: updated.active }
        : null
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
   * @throws WriteForbiddenError when the row is readable but the write policy
   *   matched no row (the caller maps that to 403).
   */
  protected async updateVersioned(
    id: string,
    ifMatch: string | null,
    columns: ReadonlyArray<{ column: string; value: unknown }>,
    merged: TResource,
  ): Promise<VersionedResource<TResource> | null> {
    const expected = ifMatch === null ? null : expectedVersions(ifMatch)

    return this.withRLS(async (client) => {
      // Lock the row first so the version check and the write are atomic.
      const current = await client.query<{ version_id: number }>(
        `SELECT version_id FROM ${this.tableName}
         WHERE ${this.idColumn} = $1::uuid
         FOR UPDATE`,
        [id],
      )
      const stored = current.rows[0]
      if (!stored) return null
      if (
        ifMatch !== null &&
        expected !== null &&
        !expected.includes(stored.version_id)
      ) {
        throw new PreconditionFailedError(ifMatch, String(stored.version_id))
      }

      const nextVersion = stored.version_id + 1
      const stamped = {
        ...merged,
        // id always comes from the row being updated; a client-supplied id
        // in the payload must not rewrite the resource's identity.
        id,
        meta: {
          ...((merged as { meta?: Record<string, unknown> }).meta ?? {}),
          versionId: String(nextVersion),
          lastUpdated: new Date().toISOString(),
        },
      }

      const params: unknown[] = [
        id,
        ...columns.map((entry) => entry.value),
        sealForStorage(stamped),
        stored.version_id,
      ]
      const assignments = columns
        .map((entry, index) => `${entry.column} = $${index + 2}`)
        .join(', ')
      const res = await client.query<{
        fhir_resource: TResource
        version_id: number
      }>(
        `UPDATE ${this.tableName}
         SET ${assignments},
             fhir_resource = $${params.length - 1},
             version_id = version_id + 1, updated_at = NOW()
         WHERE ${this.idColumn} = $1::uuid
           AND version_id = $${params.length}
         RETURNING fhir_resource, version_id`,
        params,
      )

      const row = res.rows[0]
      if (row) return toVersionedResult(row)
      // The row was readable but the write matched nothing: the write policy
      // refused (RLS) or a concurrent transaction moved it. Either way the
      // caller may not write, so the answer is a denial, not a 412.
      throw new WriteForbiddenError(this.tableName, id)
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

function toVersionedResult<TResource extends object>(row: {
  fhir_resource: TResource
  version_id: number
}): VersionedResource<TResource> {
  const versionId = String(row.version_id)
  const resource = openFromStorage(row.fhir_resource) as TResource & {
    meta?: { versionId?: string }
  }
  return {
    resource: {
      ...resource,
      meta: { ...resource.meta, versionId },
    },
    versionId,
    etag: generateETag(versionId),
  }
}
