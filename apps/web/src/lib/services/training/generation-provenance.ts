/**
 * Shared provenance writer for model-generated training artifacts.
 *
 * `training_generation_provenance` (migration 040) records which configured
 * model produced a client reply or rubric feedback. The row is append-only and
 * keyed by the generated artifact, so a replay can never create a second
 * provenance row for the same message or feedback entry.
 */
import type { AuditQueryExecutor } from '@/lib/audit/postgres'

import { deriveDeterministicUuidV8 } from './session-http'

type TrainingGenerationKind = 'client_reply' | 'rubric'

interface GenerationProvenanceInput {
  readonly kind: TrainingGenerationKind
  readonly sessionId: string
  readonly workspaceId: string
  readonly messageId?: string | null
  readonly feedbackId?: string | null
  readonly model: string
  readonly attempts: number
}

const PROVENANCE_KEY_NAMESPACE = 'training-generation-provenance:v1'

const INSERT_GENERATION_PROVENANCE_SQL = `INSERT INTO training_generation_provenance
  (id, session_id, workspace_id, kind, message_id, feedback_id, model, attempts)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT DO NOTHING`

const provenanceTarget = (
  input: GenerationProvenanceInput,
): {
  artifactId: string
  messageId: string | null
  feedbackId: string | null
} => {
  if (input.kind === 'client_reply') {
    if (!input.messageId || input.feedbackId) {
      throw new Error('Client reply provenance requires only a message id')
    }
    return {
      artifactId: input.messageId,
      messageId: input.messageId,
      feedbackId: null,
    }
  }
  if (!input.feedbackId || input.messageId) {
    throw new Error('Rubric provenance requires only a feedback id')
  }
  return {
    artifactId: input.feedbackId,
    messageId: null,
    feedbackId: input.feedbackId,
  }
}

export const writeGenerationProvenance = async (
  client: AuditQueryExecutor,
  input: GenerationProvenanceInput,
): Promise<void> => {
  const target = provenanceTarget(input)
  const id = await deriveDeterministicUuidV8(PROVENANCE_KEY_NAMESPACE, [
    input.kind,
    target.artifactId,
  ])
  await client.query(INSERT_GENERATION_PROVENANCE_SQL, [
    id,
    input.sessionId,
    input.workspaceId,
    input.kind,
    target.messageId,
    target.feedbackId,
    input.model,
    input.attempts,
  ])
}
