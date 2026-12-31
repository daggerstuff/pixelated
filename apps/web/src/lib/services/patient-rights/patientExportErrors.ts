/**
 * Constants and typed errors for the patient-rights export service.
 */

export type ExportFormat = 'json' | 'csv'

export type ExportStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired'

export const EXPORT_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_EXPORT_BYTES = 4 * 1024 * 1024
export const EXPORT_STATEMENT_TIMEOUT_MS = 5000

export const EXPORT_ROW_CAPS = {
  sessions: 500,
  training_session_messages: 5000,
  auditLogs: 1000,
} as const

export const EXPORT_SECTIONS = [
  'metadata',
  'profile',
  'sessions',
  'training_session_messages',
  'coachAssignments',
  'coachResults',
  'auditLogs',
  'consents',
  'workspace',
] as const

export type PatientExportErrorCode =
  | 'invalid-request'
  | 'forbidden'
  | 'not-found'
  | 'token-in-query'
  | 'invalid-export-token'
  | 'export-not-ready'
  | 'export-cancelled'
  | 'export-expired'
  | 'export-too-large'
  | 'export-not-cancellable'

export class PatientExportError extends Error {
  readonly status: number
  readonly code: PatientExportErrorCode

  constructor(status: number, code: PatientExportErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'PatientExportError'
    this.status = status
    this.code = code
  }
}

export function isPatientExportError(
  error: unknown,
): error is PatientExportError {
  return error instanceof PatientExportError
}
