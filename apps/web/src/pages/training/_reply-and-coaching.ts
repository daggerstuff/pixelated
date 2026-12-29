/**
 * The synthetic-client reply seam and the transcript-grounded coaching surface.
 *
 * Scripted client replies are authored in the approved scenario catalog and
 * selected by `lib/training/client-reply.ts` when a message is stored. This
 * module reports what the transcript contains and whether the coaching surface
 * can say anything about it yet.
 *
 * Coaching feedback still has no approved assembly path: nothing here scores a
 * response, ranks a competency, or writes feedback copy.
 *
 * Lives beside the pages rather than in `lib/` because the granted area is
 * `apps/web/src/pages/training/**`; the leading underscore keeps Astro's router
 * from treating it as a route (the same convention as `_session-load-state.ts`).
 */

/**
 * A product decision a journey surface is waiting on.
 *
 * Owners are roles, not people: a role survives staff changes and tells a
 * reviewer who unblocks the surface.
 */
export interface ScaffoldBlocker {
  /** Stable machine-readable id, so a reviewer can grep for the decision. */
  readonly id: string
  /** The role that owns the decision. */
  readonly owner: string
  /** One sentence the trainee reads first. */
  readonly headline: string
  /** Why the surface cannot do the thing yet. */
  readonly detail: string
}

/**
 * Coaching feedback is not assembled yet.
 *
 * The stored transcript and rubric are available, but no feedback assembly
 * path is wired. Nothing in this module scores a response, ranks a competency,
 * or writes feedback copy.
 */
export const COACHING_MODEL_BLOCKER: ScaffoldBlocker = {
  id: 'coaching-feedback-unavailable',
  owner: 'Clinical content owner',
  headline: 'Coaching feedback is not yet available',
  detail:
    'The transcript and rubric are stored, but feedback assembly is not wired in this build. This surface produces no score, no rating, and no feedback sentence yet.',
}

/**
 * The stored transcript is one-sided, which limits what coaching could ground in.
 *
 * Recorded as a separate blocker because a session with no stored client turn
 * would still be one-sided even after feedback assembly is wired.
 */
export const COACHING_TRANSCRIPT_BLOCKER: ScaffoldBlocker = {
  id: 'coaching-transcript-one-sided',
  owner: 'Clinical content owner',
  headline: 'The transcript is one-sided',
  detail:
    'No client turn is stored yet, so coaching grounded in this transcript today would be grounded in half a conversation.',
}

/** One persisted message, as the training session read path returns it. */
export interface TranscriptMessage {
  readonly id: string
  readonly content: string
  readonly createdAt: string
  readonly authorRole?: string | null
}

/**
 * What a surface may say about the transcript it read.
 *
 * Deliberately mechanical: counts and timestamps. No interpretation, no
 * sentiment, no competence signal — those would be the coaching model.
 */
export interface TranscriptSummary {
  readonly messageCount: number
  readonly firstMessageAt: string | null
  readonly lastMessageAt: string | null
  readonly clientTurnCount: number
}

export const summarizeTranscript = (
  messages: readonly TranscriptMessage[],
): TranscriptSummary => {
  const first = messages[0]?.createdAt ?? null
  const last = messages[messages.length - 1]?.createdAt ?? null
  let clientTurnCount = 0

  for (const message of messages) {
    if (message.authorRole === 'client') {
      clientTurnCount += 1
    }
  }

  return {
    messageCount: messages.length,
    firstMessageAt: first,
    lastMessageAt: last,
    clientTurnCount,
  }
}

/**
 * The input the reply seam receives for a stored transcript.
 *
 * `sessionId` is absent until the page has a session to point at; the reply
 * seam reports the same transcript summary either way rather than inventing one.
 */
export interface ClientReplyRequest {
  readonly sessionId: string | undefined
  readonly transcript: readonly TranscriptMessage[]
}

/**
 * The reply seam's outcome.
 *
 * Scripted replies are authored in the approved scenario catalog and persisted
 * atomically with the trainee message by the messages API. This module does not
 * author reply text; it only reports the transcript summary.
 */
export interface ClientReplyOutcome {
  readonly status: 'scripted'
  readonly transcript: TranscriptSummary
}

/**
 * Report what the scripted reply path would have been grounded in.
 *
 * This is a read-only seam over the transcript summary. The persisted scripted
 * reply is returned by the message API response, not produced here.
 */
export const requestClientReply = async (
  request: ClientReplyRequest,
): Promise<ClientReplyOutcome> => ({
  status: 'scripted',
  transcript: summarizeTranscript(request.transcript),
})

/** The input the coaching surface receives for a stored transcript. */
export interface CoachingRequest {
  readonly sessionId: string | undefined
  readonly transcript: readonly TranscriptMessage[]
}

/**
 * The coaching surface's outcome until feedback assembly is wired.
 *
 * There is no `ready` variant, so no score, rating, rubric line, or feedback
 * sentence can reach a trainee through this module.
 */
export interface CoachingOutcome {
  readonly status: 'unavailable'
  readonly blockers: readonly ScaffoldBlocker[]
  readonly transcript: TranscriptSummary
}

/**
 * Ask the coaching surface what it can say about this transcript.
 *
 * It can say what it read and which decisions it is waiting on. It cannot say
 * anything about the trainee's performance, because feedback assembly is not
 * wired in this build.
 */
export const buildCoachingReport = async (
  request: CoachingRequest,
): Promise<CoachingOutcome> => {
  const transcript = summarizeTranscript(request.transcript)
  const blockers: ScaffoldBlocker[] = [COACHING_MODEL_BLOCKER]

  if (transcript.clientTurnCount === 0) {
    blockers.push(COACHING_TRANSCRIPT_BLOCKER)
  }

  return {
    status: 'unavailable',
    blockers,
    transcript,
  }
}
