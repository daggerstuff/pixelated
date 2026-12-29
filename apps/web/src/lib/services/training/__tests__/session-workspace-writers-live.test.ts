/** @vitest-environment node */
/// <reference types="node" />
/**
 * Live-database proof that the pre-029 application session writers satisfy
 * `sessions.workspace_id NOT NULL` by resolving the therapist's workspace.
 *
 * Run against a disposable database with all migrations applied:
 *   SESSION_WRITER_SQL_TEST=1 DB_NAME=<disposable> \
 *     pnpm vitest run -c config/vitest.config.ts \
 *     apps/web/src/lib/services/training/__tests__/session-workspace-writers-live.test.ts
 */
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../../ai/bias-detection/BiasDetectionEngine', () => ({
  BiasDetectionEngine: class {
    async analyzeSession() {
      return {
        overallBiasScore: 0.12,
        alertLevel: 'low',
        confidence: 0.9,
        layerResults: {},
        recommendations: ['Reflect the client feeling.'],
      }
    }
  },
}))

vi.mock('../../../cache/redis-cache', () => ({
  getCache: () => ({
    get: async () => null,
    set: async () => undefined,
  }),
}))

import {
  closeDatabase,
  initializeDatabase,
  query,
  sessionManager,
} from '@/lib/db'
import { getOptimizedBiasDetectionService } from '@/lib/services/bias-detection-optimized'

const sqlTestEnabled = process.env['SESSION_WRITER_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'session workspace writers on a fully migrated PostgreSQL database',
  () => {
    const workspaceId = randomUUID()
    const therapistId = randomUUID()
    const clientId = randomUUID()
    const analysisSessionId = randomUUID()

    beforeAll(async () => {
      initializeDatabase({
        host: process.env['DB_HOST'] ?? '/var/run/postgresql',
        port: Number(process.env['DB_PORT'] ?? '5432'),
        database: process.env['DB_NAME'] ?? 'postgres',
        ...(process.env['DB_USER'] ? { user: process.env['DB_USER'] } : {}),
        ...(process.env['DB_PASSWORD']
          ? { password: process.env['DB_PASSWORD'] }
          : {}),
        ssl: false,
        max: 2,
      })
      await query(
        `INSERT INTO workspaces (id, name, slug) VALUES ($1, 'Writer test', $2)`,
        [workspaceId, `writer-${workspaceId}`],
      )
      await query(
        `INSERT INTO users (id, email, password_hash, role, is_active, workspace_id, email_verified, name)
         VALUES ($1, $2, 'not-used', 'therapist', true, $3, true, 'Writer Therapist')`,
        [therapistId, `${therapistId}@example.invalid`, workspaceId],
      )
    })

    afterAll(async () => {
      await query(`DELETE FROM bias_analyses WHERE therapist_id = $1`, [
        therapistId,
      ]).catch(() => undefined)
      await query(`DELETE FROM sessions WHERE therapist_id = $1`, [
        therapistId,
      ]).catch(() => undefined)
      await query(`DELETE FROM users WHERE id = $1`, [therapistId]).catch(
        () => undefined,
      )
      await query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]).catch(
        () => undefined,
      )
      await closeDatabase()
    })

    it('SessionManager.createSession stores the therapist workspace', async () => {
      const sessionId = await sessionManager.createSession({
        therapistId,
        clientId,
        sessionType: 'individual',
        context: { synthetic: true },
      })
      const row = await query<{ workspace_id: string }>(
        `SELECT workspace_id FROM sessions WHERE id = $1`,
        [sessionId],
      )
      expect(row.rows[0]?.workspace_id).toBe(workspaceId)
    })

    it('OptimizedBiasDetectionService inserts session and analysis with the therapist workspace', async () => {
      const service = getOptimizedBiasDetectionService()
      await service.analyzeBias({
        text: 'I hear that you feel unheard.',
        sessionId: analysisSessionId,
        therapistId,
        clientId,
        sessionType: 'individual',
      })
      const sessionRow = await query<{ workspace_id: string }>(
        `SELECT workspace_id FROM sessions WHERE id = $1`,
        [analysisSessionId],
      )
      expect(sessionRow.rows[0]?.workspace_id).toBe(workspaceId)
      const analysisRow = await query<{ count: string }>(
        `SELECT count(*) AS count FROM bias_analyses WHERE session_id = $1`,
        [analysisSessionId],
      )
      expect(Number(analysisRow.rows[0]?.count)).toBe(1)
    })
  },
)
