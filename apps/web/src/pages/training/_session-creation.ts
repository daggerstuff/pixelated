/**
 * The session-creation code path.
 *
 * `/training/sessions/new` renders the surface and posts to it. This module is
 * the decision that sits in front of the write: it takes the catalog snapshot
 * and the scenario the trainee selected and returns the decisions that still
 * stand between the request and a `sessions` row. It never writes.
 *
 * The approved catalog supplies each scenario's client profile, difficulty, and
 * opening client turn, so there is no unconditional scenario-to-session
 * template blocker. The plan clears once the catalog loads as approved and the
 * selected scenario exists in it.
 *
 * Lives beside the pages rather than in `lib/` because the granted area is
 * `apps/web/src/pages/training/**`; the leading underscore keeps Astro's router
 * from treating it as a route (the same convention as `_session-load-state.ts`).
 */
import {
  SCENARIO_CATALOG_BLOCKER,
  SCENARIO_NOT_SELECTED_BLOCKER,
  type ScaffoldBlocker,
} from './_scaffold-blockers'
import type {
  ApprovedScenario,
  ScenarioCatalogSnapshot,
} from './_scenario-catalog'

/** What the creation path decided for one request. */
interface SessionCreationPlan {
  /**
   * Every decision that still blocks the write, in the order a reader should
   * consider them. An empty list means the request may proceed.
   */
  readonly blockers: readonly ScaffoldBlocker[]
  /** The selected scenario, when the approved catalog contains it. */
  readonly scenario: ApprovedScenario | null
}

/**
 * Decide whether a request may create a training session.
 *
 * Pure: it reads the catalog snapshot it is given and returns blockers. It has
 * no database access.
 */
export const planTrainingSessionCreation = (
  catalog: ScenarioCatalogSnapshot,
  scenarioId: string | null,
): SessionCreationPlan => {
  const blockers: ScaffoldBlocker[] = []

  if (catalog.status !== 'approved') {
    blockers.push(SCENARIO_CATALOG_BLOCKER)
  }

  const scenario =
    catalog.status === 'approved'
      ? (catalog.scenarios.find((candidate) => candidate.id === scenarioId) ??
        null)
      : null

  if (catalog.status === 'approved' && scenario === null) {
    blockers.push(SCENARIO_NOT_SELECTED_BLOCKER)
  }

  return { blockers, scenario }
}

/**
 * Read the scenario a form submission named.
 *
 * A malformed body is a refusal, not a 500: the creation path cannot act on a
 * request it could not parse, and the page renders the same blocker set.
 */
export const readSubmittedScenarioId = async (
  request: Request,
): Promise<string | null> => {
  try {
    const form = await request.formData()
    const value = form.get('scenario')
    return typeof value === 'string' && value !== '' ? value : null
  } catch {
    return null
  }
}
