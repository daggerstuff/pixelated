import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  query: mocks.query,
}))

import { isClientId, readClientTemporalAnalysis } from '../temporal-analysis'

const CLIENT_ID = '33333333-3333-4333-8333-333333333333'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('readClientTemporalAnalysis', () => {
  it('rejects invalid identifiers or a missing workspace without querying', async () => {
    expect(isClientId('not-a-uuid')).toBe(false)
    expect(
      await readClientTemporalAnalysis('not-a-uuid', WORKSPACE_ID),
    ).toBeNull()
    expect(await readClientTemporalAnalysis(CLIENT_ID, null)).toBeNull()
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns null when the client is absent from the workspace', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [], rowCount: 0 })

    const result = await readClientTemporalAnalysis(CLIENT_ID, WORKSPACE_ID)
    expect(result).toBeNull()
    expect(mocks.query).toHaveBeenCalledTimes(1)
    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('workspace_id = $2')
    expect(params).toEqual([CLIENT_ID, WORKSPACE_ID])
  })

  it('queries workspace-scoped sessions and audio emotions and maps real rows', async () => {
    mocks.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: CLIENT_ID,
            email: 'client@example.invalid',
            name: null,
            first_name: 'Synthetic',
            last_name: 'Client',
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: '44444444-4444-4444-8444-444444444444',
            therapist_id: '00000000-0000-4000-8000-0000000000a1',
            client_id: CLIENT_ID,
            session_type: 'individual',
            state: 'completed',
            started_at: '2026-12-29T09:00:00.000Z',
            created_at: '2026-12-29T08:55:00.000Z',
            summary: null,
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            valence: '0.400',
            arousal: '0.200',
            dominance: '0.500',
            primary_emotion: 'calm',
            confidence: '0.800',
            created_at: '2026-12-29T09:30:00.000Z',
          },
        ],
        rowCount: 1,
      })

    const result = await readClientTemporalAnalysis(CLIENT_ID, WORKSPACE_ID)
    expect(result).not.toBeNull()
    expect(result?.client).toEqual({
      id: CLIENT_ID,
      name: 'Synthetic Client',
      email: 'client@example.invalid',
      avatar: null,
    })
    expect(result?.sessions).toEqual([
      {
        id: '44444444-4444-4444-8444-444444444444',
        clientId: CLIENT_ID,
        therapistId: '00000000-0000-4000-8000-0000000000a1',
        startTime: '2026-12-29T09:00:00.000Z',
        status: 'completed',
        title: 'Individual session',
      },
    ])
    expect(result?.emotions).toEqual([
      {
        id: '55555555-5555-4555-8555-555555555555',
        primaryEmotion: 'calm',
        valence: 0.4,
        arousal: 0.2,
        dominance: 0.5,
        confidence: 0.8,
        createdAt: '2026-12-29T09:30:00.000Z',
      },
    ])

    const sqls = mocks.query.mock.calls.map(([sql]) => String(sql))
    expect(sqls[1]).toContain('s.client_id = $1')
    expect(sqls[1]).toContain('u.workspace_id = $2')
    expect(sqls[2]).toContain('audio_emotions')
    expect(sqls[2]).toContain('audio_recordings')
    expect(sqls[2]).toContain('u.workspace_id = $2')
    expect(mocks.query.mock.calls[1]?.[1]).toEqual([CLIENT_ID, WORKSPACE_ID])
    expect(mocks.query.mock.calls[2]?.[1]).toEqual([CLIENT_ID, WORKSPACE_ID])
  })
})
