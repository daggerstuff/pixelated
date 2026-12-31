import { describe, expect, it, vi } from 'vitest'

import type { AuditQueryExecutor } from '@/lib/audit/postgres'

import { writeGenerationProvenance } from '../generation-provenance'
import { deriveDeterministicUuidV8 } from '../session-http'

type RecordedQuery = { sql: string; params: unknown[] }

const createExecutor = (recorded: RecordedQuery[]): AuditQueryExecutor => ({
  query: vi.fn(async (sql: string, params?: unknown[]) => {
    recorded.push({ sql, params: params ?? [] })
    return { rows: [] }
  }),
})

const SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const MESSAGE_ID = '22222222-2222-4222-8222-222222222222'
const FEEDBACK_ID = '33333333-3333-4333-8333-333333333333'

describe('writeGenerationProvenance', () => {
  it('records a client reply with a deterministic id and null feedback target', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(recorded)

    await writeGenerationProvenance(executor, {
      kind: 'client_reply',
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      messageId: MESSAGE_ID,
      model: 'training-double',
      attempts: 2,
    })

    expect(recorded).toHaveLength(1)
    const insert = recorded[0]
    expect(insert?.sql).toContain('INSERT INTO training_generation_provenance')
    expect(insert?.sql).toContain('ON CONFLICT DO NOTHING')
    const expectedId = await deriveDeterministicUuidV8(
      'training-generation-provenance:v1',
      ['client_reply', MESSAGE_ID],
    )
    expect(insert?.params).toEqual([
      expectedId,
      SESSION_ID,
      WORKSPACE_ID,
      'client_reply',
      MESSAGE_ID,
      null,
      'training-double',
      2,
    ])
  })

  it('records a rubric artifact with a deterministic id and null message target', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(recorded)

    await writeGenerationProvenance(executor, {
      kind: 'rubric',
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      feedbackId: FEEDBACK_ID,
      model: 'training-double',
      attempts: 1,
    })

    const expectedId = await deriveDeterministicUuidV8(
      'training-generation-provenance:v1',
      ['rubric', FEEDBACK_ID],
    )
    expect(recorded[0]?.params).toEqual([
      expectedId,
      SESSION_ID,
      WORKSPACE_ID,
      'rubric',
      null,
      FEEDBACK_ID,
      'training-double',
      1,
    ])
  })

  it('refuses a client reply without a message id or with a feedback id', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(recorded)

    await expect(
      writeGenerationProvenance(executor, {
        kind: 'client_reply',
        sessionId: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        model: 'training-double',
        attempts: 1,
      }),
    ).rejects.toThrow('Client reply provenance requires only a message id')

    await expect(
      writeGenerationProvenance(executor, {
        kind: 'client_reply',
        sessionId: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        messageId: MESSAGE_ID,
        feedbackId: FEEDBACK_ID,
        model: 'training-double',
        attempts: 1,
      }),
    ).rejects.toThrow('Client reply provenance requires only a message id')

    expect(recorded).toHaveLength(0)
  })

  it('refuses a rubric artifact without a feedback id or with a message id', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(recorded)

    await expect(
      writeGenerationProvenance(executor, {
        kind: 'rubric',
        sessionId: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        model: 'training-double',
        attempts: 1,
      }),
    ).rejects.toThrow('Rubric provenance requires only a feedback id')

    await expect(
      writeGenerationProvenance(executor, {
        kind: 'rubric',
        sessionId: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        messageId: MESSAGE_ID,
        feedbackId: FEEDBACK_ID,
        model: 'training-double',
        attempts: 1,
      }),
    ).rejects.toThrow('Rubric provenance requires only a feedback id')

    expect(recorded).toHaveLength(0)
  })
})
