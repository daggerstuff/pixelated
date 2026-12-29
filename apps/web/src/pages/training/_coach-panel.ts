/**
 * Pure render gate for the coach pilot panel on the training session page.
 *
 * The panel is visible only when the release is configured and either the dev
 * server or COACH_CANARY=1 is active, and the viewer is the coach assigned to
 * the session (`coach_assignment.trainee` or `.faculty`). The coach API route
 * keeps its own independent gate.
 */

export const COACH_RELEASE_PATTERN = /^[a-f0-9]{64}$/
export const COACH_LOCAL_KEY_MIN_LENGTH = 32

export interface CoachAssignment {
  trainee: string
  faculty: string
}

export interface CoachPanelEnvironment {
  dev: boolean
  canary: string | undefined
  release: string | undefined
  localKey: string | undefined
}

export interface CoachPanelGateInput extends CoachPanelEnvironment {
  viewerId: string | null | undefined
  assignment: CoachAssignment | null | undefined
}

export function coachPanelEnvironmentReady(
  environment: CoachPanelEnvironment,
): boolean {
  return (
    (environment.dev || environment.canary === '1') &&
    COACH_RELEASE_PATTERN.test(environment.release ?? '') &&
    (environment.localKey?.length ?? 0) >= COACH_LOCAL_KEY_MIN_LENGTH
  )
}

export function viewerIsAssignedCoach(
  assignment: CoachAssignment | null | undefined,
  viewerId: string | null | undefined,
): boolean {
  if (!viewerId || !assignment) return false
  return assignment.trainee === viewerId || assignment.faculty === viewerId
}

export function shouldRenderCoachPanel(input: CoachPanelGateInput): boolean {
  return (
    coachPanelEnvironmentReady(input) &&
    viewerIsAssignedCoach(input.assignment, input.viewerId)
  )
}
