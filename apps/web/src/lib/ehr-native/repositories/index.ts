/**
 * EHR Native — Repositories
 *
 * Data access layer for FHIR R4 resources stored as JSONB in Postgres.
 * Each repository handles a single FHIR resource type with:
 * - CRUD operations (create, read, update, delete)
 * - Tenant isolation (via RLS — see ADR-001)
 * - Audit emission (via audit module — see ADR-006)
 *
 * Repositories:
 * - PatientRepository
 * - EncounterRepository
 * - AppointmentRepository
 * - ObservationRepository
 * - ClaimRepository
 * - ServiceRequestRepository
 * - QuestionnaireRepository (F2.4) — outcome measure definitions
 * - QuestionnaireResponseRepository (F2.4) — client-completed measures
 */

export {
  type RLSContext,
  type VersionedResource,
  BaseRepository,
  PreconditionFailedError,
  WriteForbiddenError,
} from './base-repository'
export { PatientRepository } from './patient-repository'
export { EncounterRepository } from './encounter-repository'
export { AppointmentRepository } from './appointment-repository'
export { ObservationRepository } from './observation-repository'
export { ClaimRepository } from './claim-repository'
export { ServiceRequestRepository } from './service-request-repository'
export {
  QuestionnaireRepository,
  QuestionnaireResponseRepository,
} from './questionnaire-repository'
export { MeasureConfigRepository } from './measure-config-repository'
