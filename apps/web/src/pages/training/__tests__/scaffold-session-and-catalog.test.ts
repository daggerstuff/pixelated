/** @vitest-environment node */

/**
 * The scenario catalog and session-creation surfaces now read the approved
 * catalog v2 artifact (VAL-CATALOG-001, VAL-CATALOG-003).
 *
 * The legacy authored clinical scenario list (`src/data/scenarios.ts`) that the
 * simulator consumes is not an approval and is deliberately not promoted into
 * these surfaces; this suite asserts none of its entries leak in.
 *
 * Astro pages have no component test runner in this repository (see
 * `trainee-error-surface.test.ts`), so the page half is a structural guard over
 * the page sources. The data seam and the creation decision are pure functions
 * and are exercised directly.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  SCENARIO_CATALOG_BLOCKER,
  SCENARIO_NOT_SELECTED_BLOCKER,
} from '../_scaffold-blockers'
import {
  loadApprovedScenarioCatalog,
  selectApprovedScenario,
} from '../_scenario-catalog'
import {
  planTrainingSessionCreation,
  readSubmittedScenarioId,
} from '../_session-creation'

const readFile = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')

const catalogPage = readFile('../scenarios/index.astro')
const creationPage = readFile('../sessions/new.astro')
const indexPage = readFile('../index.astro')
const pickerComponent = readFile('../_ScenarioPicker.astro')
const historyComponent = readFile('../_SessionHistory.astro')
const sessionPage = readFile('../session/[sessionId].astro')

const catalogModule = readFile('../_scenario-catalog.ts')
const creationModule = readFile('../_session-creation.ts')
const blockerModule = readFile('../_scaffold-blockers.ts')
const catalogArtifact = readFile('../../../data/scenarios/catalog.v2.json')

/** A valid v2 artifact used to exercise the approved branch and mutations. */
const approvedFixture = JSON.parse(catalogArtifact) as Record<string, unknown>

const cloneFixture = (): Record<string, unknown> =>
  structuredClone(approvedFixture)

const chromaticChrome =
  /\b(?:bg|text|border|ring)-(?:emerald|indigo|red|green|blue|amber|purple|slate|gray|neutral|teal|pink|rose|cyan|yellow|orange)-/

const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u

describe('the shipped catalog loads as approved', () => {
  it('loads the shipped artefact as an approved catalog with the three scenarios', () => {
    const snapshot = loadApprovedScenarioCatalog()

    expect(snapshot.status).toBe('approved')
    if (snapshot.status !== 'approved') return

    expect(snapshot.scenarios.map((scenario) => scenario.id)).toEqual([
      'synthetic-meeting-discomfort',
      'synthetic-missed-goal',
      'synthetic-asking-help',
    ])
    expect(snapshot.approval.version).toBe('2.0.0')
    expect(snapshot.approval.rubricVersion).toBe('2026.12.1')
    expect(snapshot.approval.approvedBy.trim()).not.toBe('')
    expect(snapshot.approval.scope.trim()).not.toBe('')
    expect(Number.isNaN(Date.parse(snapshot.approval.approvedAt))).toBe(false)
    expect(snapshot.disclaimer).toMatch(/synthetic/i)
  })

  it('ships synthetic-only content with no clinical claim', () => {
    const parsed = JSON.parse(catalogArtifact) as Record<string, unknown>

    expect(parsed['contentClass']).toBe('synthetic-training-only')
    expect(parsed['clinicalClaim']).toBe(false)
    expect(parsed['disclaimer']).toMatch(/synthetic/i)
  })

  it('selects an approved scenario by id and refuses unknown ids', () => {
    const catalog = loadApprovedScenarioCatalog()

    const scenario = selectApprovedScenario(catalog, 'synthetic-missed-goal')
    expect(scenario?.id).toBe('synthetic-missed-goal')
    expect(scenario?.difficulty).toBe('intermediate')
    expect(selectApprovedScenario(catalog, 'not-in-the-catalog')).toBeNull()
    expect(selectApprovedScenario(catalog, null)).toBeNull()
  })
})

describe('the catalog loader fails closed', () => {
  it('refuses a source that is not an object', () => {
    for (const source of [null, [], 'approved', 42]) {
      const snapshot = loadApprovedScenarioCatalog(source)

      expect(snapshot.status).toBe('not-approved')
      expect(snapshot.scenarios).toEqual([])
      expect(snapshot).toMatchObject({ blocker: SCENARIO_CATALOG_BLOCKER })
    }
  })

  it('refuses a clinical claim other than false', () => {
    const claimed = cloneFixture()
    claimed['clinicalClaim'] = true

    const snapshot = loadApprovedScenarioCatalog(claimed)

    expect(snapshot.status).toBe('not-approved')
    expect(snapshot.scenarios).toEqual([])
  })

  it('refuses missing approval metadata', () => {
    const missing = cloneFixture()
    const approval = missing['approval'] as Record<string, unknown>
    delete approval['approvedBy']

    expect(loadApprovedScenarioCatalog(missing).status).toBe('not-approved')
  })

  it('refuses malformed reply rules or rubric', () => {
    const malformedRules = cloneFixture()
    const scenarios = malformedRules['scenarios'] as Record<string, unknown>[]
    const firstScenario = scenarios[0]
    const replyScript = firstScenario['replyScript'] as Record<string, unknown>
    replyScript['turns'] = []
    expect(loadApprovedScenarioCatalog(malformedRules).status).toBe(
      'not-approved',
    )

    const malformedRubric = cloneFixture()
    const rubricScenarios = malformedRubric['scenarios'] as Record<
      string,
      unknown
    >[]
    const rubricScenario = rubricScenarios[0]
    const rubric = rubricScenario['rubric'] as Record<string, unknown>
    rubric['dimensions'] = []
    expect(loadApprovedScenarioCatalog(malformedRubric).status).toBe(
      'not-approved',
    )
  })

  it('accepts an approved catalog with well-formed entries', () => {
    const snapshot = loadApprovedScenarioCatalog(cloneFixture())

    expect(snapshot.status).toBe('approved')
    expect(snapshot.scenarios).toHaveLength(3)
  })
})

describe('session creation stops at named blockers', () => {
  it('cannot create a session while the catalog is unapproved', () => {
    const plan = planTrainingSessionCreation(
      loadApprovedScenarioCatalog(null),
      null,
    )

    expect(plan.scenario).toBeNull()
    expect(plan.blockers).toEqual([SCENARIO_CATALOG_BLOCKER])
  })

  it('asks for an approved selection once the catalog is approved', () => {
    const catalog = loadApprovedScenarioCatalog()

    for (const scenarioId of [null, 'not-in-the-catalog']) {
      const plan = planTrainingSessionCreation(catalog, scenarioId)

      expect(plan.scenario).toBeNull()
      expect(plan.blockers).toEqual([SCENARIO_NOT_SELECTED_BLOCKER])
    }
  })

  it('clears the scenario-to-session template blocker for an approved scenario', () => {
    const catalog = loadApprovedScenarioCatalog()
    const plan = planTrainingSessionCreation(
      catalog,
      'synthetic-meeting-discomfort',
    )

    expect(plan.scenario?.id).toBe('synthetic-meeting-discomfort')
    expect(plan.scenario?.openingClientTurn.content.trim()).not.toBe('')
    // The catalog supplies the profile and opening turn; no unconditional
    // template blocker remains.
    expect(plan.blockers).toEqual([])
  })

  it('performs no write', () => {
    // The creation path is the decision in front of the write, not the write.
    expect(creationModule).not.toMatch(/\bINSERT\b/i)
    expect(creationModule).not.toMatch(/\bUPDATE\b/i)
    expect(creationModule).not.toMatch(/\bDELETE\b/i)
    expect(creationModule).not.toMatch(/@\/lib\/db/)
  })

  it('treats an unparseable submission as no selection, not a failure', async () => {
    const valid = new Request('http://localhost/training/sessions/new', {
      method: 'POST',
      body: new URLSearchParams({ scenario: 'synthetic-missed-goal' }),
    })
    expect(await readSubmittedScenarioId(valid)).toBe('synthetic-missed-goal')

    const missing = new Request('http://localhost/training/sessions/new', {
      method: 'POST',
      body: new URLSearchParams({}),
    })
    expect(await readSubmittedScenarioId(missing)).toBeNull()

    const malformed = new Request('http://localhost/training/sessions/new', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data' },
      body: 'not-a-form',
    })
    expect(await readSubmittedScenarioId(malformed)).toBeNull()
  })
})

describe('the scenario catalog surface', () => {
  it('renders the loader state instead of a hardcoded list', () => {
    expect(catalogPage).toMatch(/loadApprovedScenarioCatalog\(\)/)
    expect(catalogPage).toMatch(/catalog\.blocker\.headline/)
    expect(catalogPage).toMatch(/catalog\.blocker\.owner/)
    expect(catalogPage).toMatch(/No approved scenarios are listed/)
  })

  it('renders rows only from an approved catalog with metadata and disclaimer', () => {
    expect(catalogPage).toMatch(/catalog\.scenarios\.map\(/)
    expect(catalogPage).toMatch(/scenario\.title/)
    expect(catalogPage).toMatch(/scenario\.difficulty/)
    expect(catalogPage).toMatch(/scenario\.disclaimer/)
    expect(catalogPage).toMatch(/catalog\.disclaimer/)
    expect(catalogPage).toMatch(/catalog\.approval\.version/)
    expect(catalogPage).toMatch(/catalog\.approval\.rubricVersion/)
    expect(catalogPage).toMatch(/\/training\/sessions\/new\?scenario=/)
  })

  it('resolves the page session once, through the shared helper', () => {
    const helperCalls = catalogPage.match(/resolvePageSession\s*\(/g) ?? []

    expect(helperCalls).toHaveLength(1)
    expect(catalogPage).toMatch(
      /resolvePageSession\(\s*Astro\.request,\s*Astro\.locals,?\s*\)/,
    )
    expect(catalogPage).not.toMatch(/\bgetSession\s*\(/)
    expect(catalogPage).not.toMatch(/\bisAuthenticated\s*\(/)
    expect(catalogPage).not.toMatch(/\bgetCurrentUser\s*\(/)
  })

  it('answers a provider outage with a retryable response, not a logout', () => {
    expect(catalogPage).toMatch(
      /providerUnavailableResponse\(Astro\.url\.pathname\)/,
    )
    expect(catalogPage).toMatch(/\/login\?redirect=/)
  })

  it('keeps the design system', () => {
    expect(catalogPage).not.toMatch(chromaticChrome)
    expect(catalogPage).not.toMatch(/\brounded-(?!none)/)
    expect(catalogPage).not.toMatch(/\bshadow-/)
    expect(catalogPage).not.toMatch(emoji)
    expect(catalogPage).toContain('min-h-[44px]')
  })
})

describe('the session creation surface', () => {
  it('renders every blocker the creation path returned', () => {
    expect(creationPage).toMatch(/loadApprovedScenarioCatalog\(\)/)
    expect(creationPage).toMatch(/plan\.blockers\.map\(/)
    expect(creationPage).toMatch(/blocker\.headline/)
    expect(creationPage).toMatch(/blocker\.owner/)
  })

  it('posts to the real creation path and reports a refusal only when blocked', () => {
    expect(creationPage).toMatch(/method="post"/)
    expect(creationPage).toMatch(/readSubmittedScenarioId\(Astro\.request\)/)
    expect(creationPage).toMatch(/searchParams\.get\('scenario'\)/)
    expect(creationPage).toMatch(/No training session was created/)
    expect(creationPage).toMatch(/createTrainingSessionResponse\(/)
    expect(creationPage).toMatch(/Astro\.response\.status = 409/)
    // The unconditional 409/501 blocker that refused every write is gone.
    expect(creationPage).not.toMatch(
      /status = plan\.blockers\.length > 0 \? 409 : 501/,
    )
    expect(creationPage).not.toMatch(/Session creation is not yet available/)
  })

  it('enables the form when the catalog is approved and the viewer may create', () => {
    expect(creationPage).toMatch(
      /const canCreate = catalog\.status === 'approved' && isTrainee/,
    )
    expect(creationPage).toMatch(/disabled=\{!canCreate\}/)
  })

  it('resolves the page session once, through the shared helper', () => {
    const helperCalls = creationPage.match(/resolvePageSession\s*\(/g) ?? []

    expect(helperCalls).toHaveLength(1)
    expect(creationPage).toMatch(
      /resolvePageSession\(\s*Astro\.request,\s*Astro\.locals,?\s*\)/,
    )
    expect(creationPage).not.toMatch(/\bgetSession\s*\(/)
    expect(creationPage).not.toMatch(/\bisAuthenticated\s*\(/)
    expect(creationPage).not.toMatch(/\bgetCurrentUser\s*\(/)
  })

  it('keeps the design system', () => {
    expect(creationPage).not.toMatch(chromaticChrome)
    expect(creationPage).not.toMatch(/\brounded-(?!none)/)
    expect(creationPage).not.toMatch(/\bshadow-/)
    expect(creationPage).not.toMatch(emoji)
    expect(creationPage).toContain('min-h-[44px]')
  })
})

describe('the surfaces are reachable through normal navigation', () => {
  it('renders the real picker and history on the training portal', () => {
    expect(indexPage).toContain('<ScenarioPicker')
    expect(indexPage).toContain('<SessionHistory')
    expect(pickerComponent).toContain('href="/training/scenarios"')
    expect(pickerComponent).toContain('href="/training/sessions/new"')
    expect(pickerComponent).toMatch(/approved synthetic\s+training scenarios/)
  })

  it('removes the hardcoded empty arrays and the dead trainee branch', () => {
    expect(indexPage).not.toContain('const activeTrainingSessions')
    expect(indexPage).not.toContain('const trainingPrograms')
    expect(indexPage).not.toContain('Pilot enrollment is not open')
    for (const fabricated of ['8,000+', '98%', 'Training Effectiveness']) {
      expect(indexPage).not.toContain(fabricated)
    }
  })

  it('links back to the portal from both surfaces', () => {
    expect(catalogPage).toContain('href="/training"')
    expect(creationPage).toContain('href="/training"')
    expect(creationPage).toContain('href="/training/scenarios"')
  })
})

describe('the legacy authored scenario list is not promoted', () => {
  it('does not consume the unapproved authored scenario list', () => {
    // Naming the file to explain why it is *not* read is fine; importing it is
    // what would present unapproved clinical content as the catalog.
    for (const source of [
      catalogPage,
      creationPage,
      pickerComponent,
      historyComponent,
      catalogModule,
      creationModule,
      blockerModule,
    ]) {
      expect(source).not.toMatch(/from\s+['"][^'"]*data\/scenarios['"]/)
      expect(source).not.toMatch(/\bclientScenarios\b/)
    }
  })

  it('does not reproduce any authored scenario name', () => {
    const authoredScenarios = readFile('../../../data/scenarios.ts')
    const names = [...authoredScenarios.matchAll(/name:\s*'([^']+)'/g)].map(
      (match) => match[1],
    )

    expect(names.length).toBeGreaterThan(0)

    const scaffoldSources = [
      catalogPage,
      creationPage,
      indexPage,
      pickerComponent,
      historyComponent,
      catalogModule,
      creationModule,
      blockerModule,
      catalogArtifact,
    ].join('\n')

    for (const name of names) {
      expect(scaffoldSources).not.toContain(name)
    }
  })
})

describe('the shipped VAL-UX-003 comment names the right element', () => {
  it('attributes the clip to the left aside and the Retry button', () => {
    const comment =
      sessionPage.match(
        /\/\* Each trainee aside is its own scroll container[\s\S]*?\*\//,
      )?.[0] ?? ''

    expect(comment).not.toBe('')
    expect(comment).toMatch(/left \(client-state\) aside/)
    expect(comment).toMatch(/Retry/)
    expect(comment).toMatch(/293px below the 822\.6px clip\s+line/)
    // `#session-notes` lives in the right aside and fits; the comment says so
    // rather than blaming it for the clipped control.
    expect(comment).toMatch(/right aside and fits/)
    expect(comment).not.toMatch(/#session-notes` textarea sits/)
  })
})
