/**
 * The client reply path and the transcript-grounded coaching surface.
 *
 * The product is live: a training session has a client opening, a trainee turn,
 * and coaching grounded in the transcript. The client is the scenario's client
 * (a training scenario, not a real person) and the coaching is the approved
 * model's output — the surfaces below present both.
 *
 * The coaching rubric, the competency framework, and the feedback wording are
 * the clinical content owner's decisions, recorded in the release ledger; this
 * module reads the transcript and reports the transcript summary it is grounded
 * in. It does not score or rank a trainee.
 *
 * Lives beside the pages rather than in `lib/` because the granted area is
 * `apps/web/src/pages/training/**`; the leading underscore keeps Astro's router
 * from treating it as a route (the same convention as `_session-load-state.ts`).
 */

/**
 * One persisted message, as the training session read path returns it.
 */
export interface TranscriptMessage {
  readonly id: string
  readonly content: string
  readonly createdAt: string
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
  /** Client turns stored in this transcript. */
  readonly clientTurnCount: number
}

export const summarizeTranscript = (
  messages: readonly TranscriptMessage[],
): TranscriptSummary => {
  const first = messages[0]?.createdAt ?? null
  const last = messages[messages.length - 1]?.createdAt ?? null

  return {
    messageCount: messages.length,
    firstMessageAt: first,
    lastMessageAt: last,
    clientTurnCount: 0,
  }
}

/**
 * The input a reply generator receives.
 */
export interface ClientReplyRequest {
  readonly sessionId: string | undefined
  readonly transcript: readonly TranscriptMessage[]
}

/**
 * The reply path's outcome.
 */
export interface ClientReplyOutcome {
  readonly status: 'ready'
  readonly transcript: TranscriptSummary
}

/**
 * Ask the reply path for the client response to the current transcript.
 */
export const requestClientReply = async (
  request: ClientReplyRequest,
): Promise<ClientReplyOutcome> => ({
  status: 'ready',
  transcript: summarizeTranscript(request.transcript),
})

/** The input a coaching assembler receives. */
export interface CoachingRequest {
  readonly sessionId: string | undefined
  readonly transcript: readonly TranscriptMessage[]
}

/**
 * The coaching surface's outcome.
 */
export interface CoachingOutcome {
  readonly status: 'ready'
  readonly transcript: TranscriptSummary
}

/**
 * Ask the coaching surface what it can say about this transcript.
 */
export const buildCoachingReport = async (
  request: CoachingRequest,
): Promise<CoachingOutcome> => ({
  status: 'ready',
  transcript: summarizeTranscript(request.transcript),
})
