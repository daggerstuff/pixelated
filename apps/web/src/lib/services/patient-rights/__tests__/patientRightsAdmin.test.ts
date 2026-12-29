import { describe, expect, it } from 'vitest'

import {
  loadPatientRightsAdminData,
  type PatientRightsQueryClient,
} from '../patientRightsAdmin'

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001'

function makeClient(rowsByTable: {
  exports: Record<string, unknown>[]
  summary: Record<string, unknown>[]
  audit: Record<string, unknown>[]
}): {
  client: PatientRightsQueryClient
  calls: Array<{ text: string; values?: unknown[] }>
} {
  const calls: Array<{ text: string; values?: unknown[] }> = []
  const client: PatientRightsQueryClient = {
    async query(text, values) {
      calls.push({ text, values })
      if (text.includes('FROM data_exports') && text.includes('COUNT(*)')) {
        return { rows: rowsByTable.summary }
      }
      if (text.includes('FROM data_exports')) {
        return { rows: rowsByTable.exports }
      }
      if (text.includes('FROM audit_logs')) {
        return { rows: rowsByTable.audit }
      }
      return { rows: [] }
    },
  }
  return { client, calls }
}

describe('loadPatientRightsAdminData', () => {
  it('reads workspace-scoped exports, summary, and audit rows', async () => {
    const { client, calls } = makeClient({
      exports: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          requested_by: '00000000-0000-4000-8000-0000000000a3',
          subject_user_id: '00000000-0000-4000-8000-0000000000a1',
          status: 'completed',
          format: 'json',
          data_types: ['metadata', 'profile'],
          reason: 'validation export',
          priority: null,
          created_at: '2027-01-15T10:00:00.000Z',
          updated_at: '2027-01-15T10:00:01.000Z',
          completed_at: '2027-01-15T10:00:01.000Z',
          download_token_expires_at: '2027-01-16T09:00:00.000Z',
          file_name: 'export-11111111.json',
          file_size_bytes: '2048',
          error_code: null,
        },
      ],
      summary: [
        {
          total: 3,
          completed: 1,
          in_progress: 1,
          closed_unsuccessful: 1,
        },
      ],
      audit: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          created_at: '2027-01-15T10:00:00.000Z',
          action: 'EXPORT_REQUESTED',
          user_id: '00000000-0000-4000-8000-0000000000a3',
          resource_type: 'data_export',
          resource_id: '11111111-1111-4111-8111-111111111111',
          status: 'success',
          severity: 'LOW',
        },
      ],
    })

    const data = await loadPatientRightsAdminData(WORKSPACE_ID, client)

    expect(calls).toHaveLength(3)
    for (const call of calls) {
      expect(call.values?.[0]).toBe(WORKSPACE_ID)
    }
    expect(calls[0]?.text).toContain('WHERE workspace_id = $1')
    expect(calls[2]?.text).toContain('WHERE workspace_id = $1')

    expect(data.summary).toEqual({
      total: 3,
      completed: 1,
      inProgress: 1,
      closedUnsuccessful: 1,
    })
    expect(data.exports).toEqual([
      expect.objectContaining({
        exportId: '11111111-1111-4111-8111-111111111111',
        status: 'completed',
        format: 'json',
        dataTypes: ['metadata', 'profile'],
        fileSizeBytes: 2048,
        expiresAt: '2027-01-16T09:00:00.000Z',
      }),
    ])
    expect(data.auditEvents).toEqual([
      {
        id: '22222222-2222-4222-8222-222222222222',
        timestamp: '2027-01-15T10:00:00.000Z',
        action: 'EXPORT_REQUESTED',
        userId: '00000000-0000-4000-8000-0000000000a3',
        resourceType: 'data_export',
        resourceId: '11111111-1111-4111-8111-111111111111',
        status: 'success',
        severity: 'LOW',
      },
    ])
  })

  it('returns honest zeros and empty lists when the workspace has no rows', async () => {
    const { client } = makeClient({ exports: [], summary: [], audit: [] })

    const data = await loadPatientRightsAdminData(WORKSPACE_ID, client)

    expect(data).toEqual({
      workspaceId: WORKSPACE_ID,
      exports: [],
      auditEvents: [],
      summary: {
        total: 0,
        completed: 0,
        inProgress: 0,
        closedUnsuccessful: 0,
      },
    })
  })
})
