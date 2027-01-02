/* @vitest-environment node */
import { describe, expect, it } from 'vitest'

import {
  loadBiasAuditSessions,
  mapBiasAuditRows,
  normalizeDemographics,
  parseAuditMonth,
  type BiasAuditRow,
} from '../../../scripts/bias-audit/load-sessions'

function makeRow(overrides: Partial<BiasAuditRow> = {}): BiasAuditRow {
  return {
    id: 'ba-1',
    session_id: 'session-1',
    confidence: '0.82',
    demographics: {
      age: '26-35',
      gender: 'female',
      ethnicity: 'asian',
      primaryLanguage: 'en',
    },
    created_at: '2026-01-15T10:00:00.000Z',
    summary: 'Client reported feeling overwhelmed at work.',
    context: null,
    session_type: 'individual',
    ...overrides,
  }
}

describe('bias audit real-session loader', () => {
  it('parses a YYYY-MM month into UTC boundaries', () => {
    const { start, end } = parseAuditMonth('2026-01')
    expect(start.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(end.toISOString()).toBe('2026-02-01T00:00:00.000Z')
  })

  it('rejects an invalid month format', () => {
    expect(() => parseAuditMonth('2026-13')).toThrow(/Invalid audit month/)
    expect(() => parseAuditMonth('January')).toThrow(/Invalid audit month/)
  })

  it('normalizes known demographic fields without copying names', () => {
    const demographics = normalizeDemographics({
      name: 'Sensitive Client Name',
      age: 30,
      gender: 'male',
      ethnicity: 'white',
      primary_language: 'en',
      socioeconomic_status: 'middle',
      cultural_background: ['european'],
    })
    expect(demographics).toEqual({
      age: '30',
      gender: 'male',
      ethnicity: 'white',
      primaryLanguage: 'en',
      socioeconomicStatus: 'middle',
      culturalBackground: ['european'],
    })
    expect(demographics).not.toHaveProperty('name')
  })

  it('maps real rows to redacted sessions and records skipped rows', () => {
    const mapped = mapBiasAuditRows([
      makeRow({
        summary: 'Contact Mr. John Smith at alice@example.com or 555-123-4567.',
      }),
      makeRow({
        id: 'ba-2',
        session_id: 'session-2',
        demographics: null,
        context: { clientProfile: { age: 42, gender: 'female' } },
      }),
      makeRow({
        id: 'ba-3',
        session_id: 'session-3',
        demographics: {},
        context: null,
      }),
      makeRow({
        id: 'ba-4',
        session_id: 'session-4',
        confidence: null,
      }),
    ])

    expect(mapped.totalRows).toBe(4)
    expect(mapped.skippedNoDemographics).toBe(1)
    expect(mapped.skippedNoConfidence).toBe(1)
    expect(mapped.sessions).toHaveLength(2)

    const [first, second] = mapped.sessions
    const firstText = first.aiResponses?.[0]?.text ?? ''
    expect(firstText).not.toContain('alice@example.com')
    expect(firstText).not.toContain('555-123-4567')
    expect(firstText).not.toContain('John Smith')
    expect(firstText).toContain('[EMAIL]')
    expect(firstText).toContain('[PHONE]')
    expect(first.aiResponses?.[0]?.confidence).toBe(0.82)
    expect(first.expectedOutcomes).toBeUndefined()

    expect(second.participantDemographics).toEqual({
      age: '42',
      gender: 'female',
    })
  })

  it('fails honestly when DATABASE_URL is not configured', async () => {
    await expect(
      loadBiasAuditSessions({ month: '2026-01', databaseUrl: undefined }),
    ).rejects.toThrow(/DATABASE_URL is not set/)
  })

  it('queries the requested month and fails honestly when no rows exist', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = []
    await expect(
      loadBiasAuditSessions({
        month: '2026-01',
        queryFn: async (sql, params) => {
          calls.push({ sql, ...(params ? { params } : {}) })
          return []
        },
      }),
    ).rejects.toThrow(/No bias_analyses rows found for 2026-01/)

    expect(calls).toHaveLength(1)
    expect(calls[0].sql).toContain('FROM bias_analyses')
    expect(calls[0].sql).toContain('JOIN sessions')
    expect(calls[0].params).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-02-01T00:00:00.000Z',
    ])
  })

  it('fails honestly when rows exist but none are auditable', async () => {
    await expect(
      loadBiasAuditSessions({
        month: '2026-01',
        queryFn: async () => [
          makeRow({ demographics: null, context: null }),
          makeRow({ confidence: null }),
        ],
      }),
    ).rejects.toThrow(/none had usable demographics and confidence/)
  })

  it('returns real sessions for the requested month', async () => {
    const loaded = await loadBiasAuditSessions({
      month: '2026-01',
      queryFn: async () => [makeRow()],
    })
    expect(loaded.sessions).toHaveLength(1)
    expect(loaded.sessions[0].sessionId).toBe('session-1')
    expect(loaded.sessions[0].aiResponses).toHaveLength(1)
  })
})
