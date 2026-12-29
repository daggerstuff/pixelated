import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  query: mocks.query,
}))

import { readBiasDetectionSummary } from '../bias-detection'

const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('readBiasDetectionSummary', () => {
  it('reads workspace-scoped bias_analyses metrics, recent rows, alerts, and data window', async () => {
    mocks.query
      .mockResolvedValueOnce({
        rows: [
          { total_sessions: 2, avg_bias_score: '0.420', active_alerts: 1 },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            session_id: '11111111-1111-4111-8111-111111111111',
            bias_score: '0.5500',
            alert_level: 'high',
            created_at: '2026-12-29T10:00:00.000Z',
            session_type: 'anxiety-treatment',
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: '22222222-2222-4222-8222-222222222222',
            alert_level: 'high',
            created_at: '2026-12-29T10:00:00.000Z',
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [{ window_hours: 36 }],
        rowCount: 1,
      })

    const summary = await readBiasDetectionSummary(WORKSPACE_ID)

    expect(summary.metrics).toEqual({
      'total-sessions': 2,
      'avg-bias-score': '42.0%',
      'active-alerts': 1,
      'data-window-hours': 36,
    })
    expect(summary.recentAnalyses).toEqual([
      {
        sessionId: '11111111-1111-4111-8111-111111111111',
        biasScore: 0.55,
        alertLevel: 'high',
        timestamp: '2026-12-29T10:00:00.000Z',
        sessionType: 'anxiety-treatment',
      },
    ])
    expect(summary.activeAlerts).toEqual([
      {
        id: '22222222-2222-4222-8222-222222222222',
        title: 'High bias detected',
        description: 'Bias analysis flagged a high alert',
        severity: 'high',
        timestamp: '2026-12-29T10:00:00.000Z',
      },
    ])
    expect(JSON.stringify(summary)).not.toMatch(/99\.7|98\.5/)

    for (const [sql, params] of mocks.query.mock.calls as Array<
      [string, unknown[]]
    >) {
      expect(sql).toContain('u.workspace_id = $1')
      expect(params).toEqual([WORKSPACE_ID])
    }
  })

  it('returns honest zeros when the workspace has no bias analyses', async () => {
    mocks.query
      .mockResolvedValueOnce({
        rows: [{ total_sessions: 0, avg_bias_score: '0', active_alerts: 0 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ window_hours: 0 }], rowCount: 1 })

    const summary = await readBiasDetectionSummary(WORKSPACE_ID)

    expect(summary.metrics).toEqual({
      'total-sessions': 0,
      'avg-bias-score': '0.0%',
      'active-alerts': 0,
      'data-window-hours': 0,
    })
    expect(summary.recentAnalyses).toEqual([])
    expect(summary.activeAlerts).toEqual([])
  })
})
