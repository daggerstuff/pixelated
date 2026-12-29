/**
 * Page-facing adapter for the catalog v2 loader.
 *
 * The canonical loader and types live in `lib/training/catalog.ts`; this module
 * attaches the page blocker when the artifact fails closed and re-exports the
 * selection helpers the training surfaces use.
 *
 * `apps/web/src/data/scenarios.ts` holds an authored list of clinical scenarios
 * that the simulator consumes. It is **not** an approval and is deliberately
 * not read here: the approved synthetic catalog is the artifact under
 * `apps/web/src/data/scenarios/`.
 *
 * Lives beside the pages rather than in `lib/` because the leading underscore
 * keeps Astro's router from treating it as a route (the same convention as
 * `_session-load-state.ts`).
 */
import {
  loadScenarioCatalog,
  type ApprovedScenario,
  type ScenarioCatalogSnapshot as LoadedScenarioCatalog,
} from '@/lib/training/catalog'

import {
  SCENARIO_CATALOG_BLOCKER,
  type ScaffoldBlocker,
} from './_scaffold-blockers'

export type { ApprovedScenario } from '@/lib/training/catalog'

/** What a surface may render: an approved catalog, or an explicit refusal. */
export type ScenarioCatalogSnapshot =
  | {
      readonly status: 'not-approved'
      /** The blocker every content-dependent element must render. */
      readonly blocker: ScaffoldBlocker
      /** Always empty: an unapproved catalog lists nothing. */
      readonly scenarios: readonly []
    }
  | Extract<LoadedScenarioCatalog, { status: 'approved' }>

/**
 * Read the catalog artefact into the shape a surface renders.
 *
 * `source` is injectable so the validation rules are exercised directly; the
 * page always calls this with the shipped artefact. A malformed or unapproved
 * artefact yields `not-approved` with no partial list.
 */
export const loadApprovedScenarioCatalog = (
  source?: unknown,
): ScenarioCatalogSnapshot => {
  const snapshot =
    source === undefined ? loadScenarioCatalog() : loadScenarioCatalog(source)

  if (snapshot.status === 'approved') return snapshot

  return {
    status: 'not-approved',
    blocker: SCENARIO_CATALOG_BLOCKER,
    scenarios: [],
  }
}

/** Select an approved scenario by id; refuses unknown ids and unapproved catalogs. */
export const selectApprovedScenario = (
  catalog: ScenarioCatalogSnapshot,
  scenarioId: string | null | undefined,
): ApprovedScenario | null => {
  if (catalog.status !== 'approved' || !scenarioId) return null
  return (
    catalog.scenarios.find((scenario) => scenario.id === scenarioId) ?? null
  )
}
