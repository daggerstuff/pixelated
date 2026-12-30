// @vitest-environment node
import { describe, expect, it } from 'vitest'

import {
  AUDIT_METADATA_MAX_DEPTH,
  AUDIT_METADATA_MAX_JSON_BYTES,
  AUDIT_METADATA_MAX_STRING_LENGTH,
  redactAuditMetadata,
} from '../redaction'

const byteLength = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length

describe('redactAuditMetadata', () => {
  it('keeps allowlisted keys for the action and drops unlisted keys', () => {
    const redacted = redactAuditMetadata('TRAINING_SESSION_READ', {
      sessionId: 'session-123',
      scenarioId: 'synthetic-missed-goal',
      attemptNumber: 2,
      unexpected: 'not allowed for this action',
    })

    expect(redacted).toEqual({
      sessionId: 'session-123',
      scenarioId: 'synthetic-missed-goal',
      attemptNumber: 2,
    })
  })

  it('keeps clinical validity run request metadata and drops transcript text', () => {
    const redacted = redactAuditMetadata('CLINICAL_VALIDITY_RUN_REQUESTED', {
      runId: 'run-123',
      scope: 'workspace',
      transcript: 'client said...',
      content: 'client said...',
      token: 'tok_123',
      email: 'alice@example.test',
      unexpected: 'not allowed for this action',
    })

    expect(redacted).toEqual({ runId: 'run-123', scope: 'workspace' })
  })

  it('keeps backup run request metadata and drops secrets and storage keys', () => {
    const redacted = redactAuditMetadata('BACKUP_RUN_REQUESTED', {
      runId: 'run-123',
      kind: 'database',
      storageKey: 'backups/2026/01/run-123.dump.enc',
      encryptionKey: 'secret-key',
      unexpected: 'not allowed for this action',
    })

    expect(redacted).toEqual({ runId: 'run-123', kind: 'database' })
  })

  it('keeps recovery test request metadata and drops secrets and scratch names', () => {
    const redacted = redactAuditMetadata('RECOVERY_TEST_REQUESTED', {
      runId: 'run-123',
      kind: 'auth0_config',
      scratchDatabase: 'pilot_truth_recovery_test',
      clientSecret: 'secret-value',
      accessToken: 'tok_123',
      unexpected: 'not allowed for this action',
    })

    expect(redacted).toEqual({ runId: 'run-123', kind: 'auth0_config' })
  })

  it('keeps multimodal metadata allowlists and drops transcript text and storage keys', () => {
    const uploaded = redactAuditMetadata('MULTIMODAL_RECORDING_UPLOADED', {
      recordingId: 'rec-123',
      sessionId: 'session-123',
      sizeBytes: 1024,
      storagePath: 'audio/ws/rec-123.webm',
      transcript: 'client said...',
      unexpected: 'not allowed for this action',
    })
    expect(uploaded).toEqual({
      recordingId: 'rec-123',
      sessionId: 'session-123',
      sizeBytes: 1024,
    })

    const transcribed = redactAuditMetadata(
      'MULTIMODAL_TRANSCRIPTION_COMPLETED',
      {
        recordingId: 'rec-123',
        transcriptionId: 'tr-123',
        language: 'en',
        confidence: 0.9,
        transcript: 'client said...',
        content: 'client said...',
      },
    )
    expect(transcribed).toEqual({
      recordingId: 'rec-123',
      transcriptionId: 'tr-123',
      language: 'en',
      confidence: 0.9,
    })

    const fused = redactAuditMetadata('MULTIMODAL_FUSION_COMPLETED', {
      recordingId: 'rec-123',
      fusionId: 'fusion-123',
      sessionId: 'session-123',
      textEmotion: { valence: -0.4 },
    })
    expect(fused).toEqual({
      recordingId: 'rec-123',
      fusionId: 'fusion-123',
      sessionId: 'session-123',
    })
  })

  it('keeps analytics audit metadata allowlists and drops sensitive fields', () => {
    const dashboard = redactAuditMetadata('ANALYTICS_DASHBOARD_READ', {
      timeRange: '30d',
      userSegment: 'returning',
      skillCategory: 'therapeutic',
      sessionCount: 4,
      biasAnalysisCount: 2,
      email: 'alice@example.test',
      transcript: 'client said...',
      clientProfile: { name: 'Fictional Client' },
      unexpected: 'not allowed for this action',
    })
    expect(dashboard).toEqual({
      timeRange: '30d',
      userSegment: 'returning',
      skillCategory: 'therapeutic',
      sessionCount: 4,
      biasAnalysisCount: 2,
    })

    const componentCharts = redactAuditMetadata(
      'ANALYTICS_COMPONENTS_CHARTS_READ',
      {
        category: 'sessions',
        chartType: 'bar',
        timeRangeDays: 30,
        totalDataPoints: 12,
        token: 'tok_123',
        unexpected: 'not allowed for this action',
      },
    )
    expect(componentCharts).toEqual({
      category: 'sessions',
      chartType: 'bar',
      timeRangeDays: 30,
      totalDataPoints: 12,
    })

    const auth0Charts = redactAuditMetadata('AUTH0_ANALYTICS_CHARTS_READ', {
      category: 'progress',
      chartType: 'line',
      timeRangeDays: 30,
      totalDataPoints: 8,
      sessionId: 'token-shaped-value',
      unexpected: 'not allowed for this action',
    })
    expect(auth0Charts).toEqual({
      category: 'progress',
      chartType: 'line',
      timeRangeDays: 30,
      totalDataPoints: 8,
    })

    const engagement = redactAuditMetadata('AUTH0_ENGAGEMENT_ANALYTICS_READ', {
      timeRangeDays: 30,
      totalSessions: 5,
      activeUsers: 3,
      email: 'alice@example.test',
      unexpected: 'not allowed for this action',
    })
    expect(engagement).toEqual({
      timeRangeDays: 30,
      totalSessions: 5,
      activeUsers: 3,
    })
  })

  it('drops sensitive keys and values at top level and in nested objects', () => {
    const redacted = redactAuditMetadata('AUDIT_LOGS_READ', {
      limit: 50,
      offset: 0,
      filters: {
        severity: 'HIGH',
        email: 'alice@example.test',
        accessToken: 'tok_123',
        cookie: 'auth_token=abc',
        password: 'hunter2',
        transcript: 'client said...',
        clientProfile: { name: 'Fictional Client' },
        nested: {
          safe: 'kept',
          sessionToken: 'secret-session',
          apiKey: 'key',
          credential: 'cred',
        },
      },
      sessionId: 'token-shaped-value',
      reason: 'alice@example.test',
    })

    expect(redacted).toEqual({
      limit: 50,
      offset: 0,
      filters: {
        severity: 'HIGH',
        nested: { safe: 'kept' },
      },
    })
    const serialized = JSON.stringify(redacted)
    expect(serialized).not.toMatch(
      /token|secret|password|cookie|email|transcript|clientprofile/i,
    )
  })

  it('drops sensitive values that match the named pattern even on allowlisted keys', () => {
    const redacted = redactAuditMetadata('AUTH_FAILURE', {
      method: 'password',
      provider: 'auth0',
      reason: 'invalid_credentials',
      status: 'failure',
    })

    expect(redacted).toEqual({
      provider: 'auth0',
      status: 'failure',
    })
  })

  it('truncates containers deeper than the maximum depth', () => {
    const redacted = redactAuditMetadata('EXPORT_REQUESTED', {
      exportId: 'export-1',
      counts: {
        level2: {
          keep: 'still here',
          level3: {
            tooDeep: 'dropped',
          },
        },
        arrayAtDepth2: ['kept', { tooDeepArray: ['dropped'] }],
      },
    })

    expect(AUDIT_METADATA_MAX_DEPTH).toBe(3)
    expect(redacted).toEqual({
      exportId: 'export-1',
      counts: {
        level2: {
          keep: 'still here',
        },
        arrayAtDepth2: ['kept'],
      },
    })
  })

  it('truncates oversized strings to 256 characters', () => {
    const oversized = 'x'.repeat(AUDIT_METADATA_MAX_STRING_LENGTH + 100)
    const redacted = redactAuditMetadata('TRAINING_SESSION_READ', {
      sessionId: oversized,
    })

    expect(AUDIT_METADATA_MAX_STRING_LENGTH).toBe(256)
    expect(redacted['sessionId']).toHaveLength(256)
    expect(redacted['sessionId']).toBe(oversized.slice(0, 256))
  })

  it('keeps serialized metadata within the 4096-byte JSON budget', () => {
    const redacted = redactAuditMetadata('AUDIT_LOGS_READ', {
      limit: 500,
      filters: {
        rows: Array.from({ length: 80 }, () => 'y'.repeat(200)),
      },
    })

    expect(AUDIT_METADATA_MAX_JSON_BYTES).toBe(4096)
    expect(byteLength(redacted)).toBeLessThanOrEqual(4096)
    expect(redacted['limit']).toBe(500)
  })

  it('returns an empty object for missing or non-object metadata', () => {
    expect(redactAuditMetadata('AUTH_SUCCESS', undefined)).toEqual({})
    expect(redactAuditMetadata('AUTH_SUCCESS', null)).toEqual({})
    expect(
      redactAuditMetadata('AUTH_SUCCESS', [
        'not',
        'an',
        'object',
      ] as unknown as Record<string, unknown>),
    ).toEqual({})
  })

  it('falls back to the default allowlist for unknown actions', () => {
    const redacted = redactAuditMetadata('UNKNOWN_ACTION', {
      sessionId: 'session-1',
      reason: 'ok',
      counts: { total: 3 },
    })

    expect(redacted).toEqual({ sessionId: 'session-1', reason: 'ok' })
  })
})
