/**
 * The blocking states the training-journey surfaces still render.
 *
 * The catalog v2 artifact now supplies the three synthetic training scenarios,
 * including each scenario's client profile and opening client turn, so the
 * scenario-to-session template is no longer an owner decision and has no
 * unconditional blocker. What remains are request-state refusals: the catalog
 * failed closed, or no approved scenario was selected.
 *
 * Owners are roles, not people. A role survives staff changes, and it is what a
 * reviewer of this surface needs in order to know who unblocks it.
 *
 * Lives beside the pages rather than in `lib/` because the granted area is
 * `apps/web/src/pages/training/**`; the leading underscore keeps Astro's router
 * from treating it as a route (the same convention as `_session-load-state.ts`).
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
 * The catalog artifact failed closed.
 *
 * `apps/web/src/data/scenarios.ts` holds an authored list of clinical scenarios
 * that the simulator consumes. It is not the approved catalog and is
 * deliberately not read by this surface: presenting it as "the catalog" would
 * ship unapproved clinical content behind a working-looking list.
 */
export const SCENARIO_CATALOG_BLOCKER: ScaffoldBlocker = {
  id: 'scenario-catalog-not-approved',
  owner: 'Clinical content owner',
  headline: 'The approved scenario catalog could not be loaded',
  detail:
    'The scenario catalog artefact is missing, malformed, or unapproved. Until a valid synthetic training catalog loads, this surface lists no scenarios and no training session can be created.',
}

/**
 * An approved catalog exists but the request did not name one of its entries.
 *
 * This is a request-state blocker rather than an owner decision: it disappears
 * as soon as a trainee selects an approved scenario.
 */
export const SCENARIO_NOT_SELECTED_BLOCKER: ScaffoldBlocker = {
  id: 'scenario-not-selected',
  owner: 'Clinical content owner',
  headline: 'No approved scenario is selected',
  detail:
    'Session creation starts from an approved scenario. Select one from the approved catalog.',
}
