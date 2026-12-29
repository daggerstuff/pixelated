/** @vitest-environment node */

/**
 * The coach pilot panel is exposed behind a pure render predicate
 * (VAL-COACH-001, VAL-COACH-002, VAL-COACH-003).
 *
 * The panel used to render whenever the dev server had COACH_RELEASE and
 * COACH_LOCAL_KEY set, regardless of who was viewing the session. The gate now
 * also requires COACH_CANARY outside development and the viewer to be the
 * assigned coach (`coach_assignment.trainee` or `.faculty`). The coach API
 * route keeps its own independent gate.
 *
 * Astro pages have no component test runner in this repository, so the page
 * half is a structural guard over the page, panel and route sources; the
 * predicate itself is exercised directly for every branch.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  coachPanelEnvironmentReady,
  shouldRenderCoachPanel,
  viewerIsAssignedCoach,
  type CoachPanelGateInput,
} from '../_coach-panel'

const readFile = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')

const sessionPage = readFile('../session/[sessionId].astro')
const coachPanel = readFile('../_LocalCoachPanel.astro')
const coachRoute = readFile('../../api/training/sessions/[sessionId]/coach.ts')

const RELEASE = 'a'.repeat(64)
const LOCAL_KEY = 'k'.repeat(32)
const TRAINEE_ID = '00000000-0000-4000-8000-0000000000a1'
const FACULTY_ID = '00000000-0000-4000-8000-0000000000a2'
const OTHER_ID = '00000000-0000-4000-8000-0000000000a3'

const assignment = { trainee: TRAINEE_ID, faculty: FACULTY_ID }

const gate = (
  overrides: Partial<CoachPanelGateInput> = {},
): CoachPanelGateInput => ({
  dev: false,
  canary: '1',
  release: RELEASE,
  localKey: LOCAL_KEY,
  viewerId: TRAINEE_ID,
  assignment,
  ...overrides,
})

describe('shouldRenderCoachPanel', () => {
  it('hides the panel when DEV is false and the canary flag is off', () => {
    expect(shouldRenderCoachPanel(gate({ canary: undefined }))).toBe(false)
    expect(shouldRenderCoachPanel(gate({ canary: '0' }))).toBe(false)
    expect(shouldRenderCoachPanel(gate({ canary: 'true' }))).toBe(false)
    expect(shouldRenderCoachPanel(gate({ canary: '' }))).toBe(false)
  })

  it('hides the panel in production when the canary is on but the viewer is not assigned', () => {
    expect(shouldRenderCoachPanel(gate({ viewerId: OTHER_ID }))).toBe(false)
  })

  it('shows the panel to the assigned trainee with the canary on', () => {
    expect(shouldRenderCoachPanel(gate({ viewerId: TRAINEE_ID }))).toBe(true)
  })

  it('shows the panel to the assigned faculty with the canary on', () => {
    expect(shouldRenderCoachPanel(gate({ viewerId: FACULTY_ID }))).toBe(true)
  })

  it('shows the panel in development without the canary flag', () => {
    expect(shouldRenderCoachPanel(gate({ dev: true, canary: undefined }))).toBe(
      true,
    )
  })

  it('hides the panel without an assignment row or a resolved viewer', () => {
    expect(shouldRenderCoachPanel(gate({ assignment: null }))).toBe(false)
    expect(shouldRenderCoachPanel(gate({ assignment: undefined }))).toBe(false)
    expect(shouldRenderCoachPanel(gate({ viewerId: null }))).toBe(false)
    expect(shouldRenderCoachPanel(gate({ viewerId: undefined }))).toBe(false)
    expect(shouldRenderCoachPanel(gate({ viewerId: '' }))).toBe(false)
  })

  it('hides the panel when COACH_RELEASE is missing or not 64 lowercase hex', () => {
    for (const release of [
      undefined,
      '',
      'a'.repeat(63),
      'a'.repeat(65),
      'A'.repeat(64),
      'g'.repeat(64),
    ]) {
      expect(shouldRenderCoachPanel(gate({ release }))).toBe(false)
    }
  })

  it('hides the panel when COACH_LOCAL_KEY is missing or shorter than 32 characters', () => {
    for (const localKey of [undefined, '', 'k'.repeat(31)]) {
      expect(shouldRenderCoachPanel(gate({ localKey }))).toBe(false)
    }
  })

  it('shows the panel when COACH_LOCAL_KEY is exactly 32 characters', () => {
    expect(shouldRenderCoachPanel(gate({ localKey: 'k'.repeat(32) }))).toBe(
      true,
    )
  })
})

describe('coachPanelEnvironmentReady', () => {
  it('checks only the environment half of the predicate', () => {
    const environment = {
      dev: false,
      canary: '1',
      release: RELEASE,
      localKey: LOCAL_KEY,
    }

    expect(coachPanelEnvironmentReady(environment)).toBe(true)
    expect(
      coachPanelEnvironmentReady({ ...environment, canary: undefined }),
    ).toBe(false)
    expect(coachPanelEnvironmentReady({ ...environment, release: '' })).toBe(
      false,
    )
    expect(
      coachPanelEnvironmentReady({ ...environment, localKey: 'short' }),
    ).toBe(false)
  })
})

describe('viewerIsAssignedCoach', () => {
  it('matches either the trainee or the faculty column', () => {
    expect(viewerIsAssignedCoach(assignment, TRAINEE_ID)).toBe(true)
    expect(viewerIsAssignedCoach(assignment, FACULTY_ID)).toBe(true)
    expect(viewerIsAssignedCoach(assignment, OTHER_ID)).toBe(false)
    expect(viewerIsAssignedCoach(null, TRAINEE_ID)).toBe(false)
    expect(viewerIsAssignedCoach(assignment, null)).toBe(false)
  })
})

describe('the session page renders the coach panel through the extracted gate', () => {
  it('imports the pure predicate and uses it for _LocalCoachPanel', () => {
    expect(sessionPage).toMatch(/from '\.\.\/_coach-panel'/)
    expect(sessionPage).toMatch(/shouldRenderCoachPanel\(/)
    expect(sessionPage).toMatch(/coachPanelEnvironmentReady\(/)
    expect(sessionPage).toMatch(/<LocalCoachPanel\s+sessionId=/)
  })

  it('no longer keeps the inline DEV/COACH_RELEASE/COACH_LOCAL_KEY gate in markup', () => {
    const panelGate =
      sessionPage.match(/<LocalCoachPanel[\s\S]*?\/>/)?.[0] ?? ''
    const panelRegion = sessionPage.slice(
      Math.max(0, sessionPage.indexOf('<LocalCoachPanel') - 600),
      sessionPage.indexOf('<LocalCoachPanel') + panelGate.length,
    )

    expect(panelGate).not.toBe('')
    expect(sessionPage).not.toMatch(
      /\{import\.meta\.env\.DEV\s*&&\s*\/\^\[a-f0-9\]\{64\}\$\//,
    )
    expect(panelRegion).not.toMatch(/COACH_RELEASE/)
    expect(panelRegion).not.toMatch(/COACH_LOCAL_KEY/)
  })

  it('reads the viewer assignment from coach_assignment for the session', () => {
    expect(sessionPage).toMatch(/resolveInternalUserId\(/)
    expect(sessionPage).toMatch(
      /FROM coach_assignment\s+WHERE session_id = \$1/,
    )
    expect(sessionPage).toMatch(/viewerId:\s*coachViewerId/)
    expect(sessionPage).toMatch(/assignment:\s*coachAssignment/)
  })
})

describe('the coach panel script keeps calling the coach route', () => {
  it('calls /api/training/sessions/<id>/coach with POST and GET', () => {
    expect(coachPanel).toContain('id="local-coach"')
    expect(coachPanel).toMatch(
      /\/api\/training\/sessions\/\$\{encodeURIComponent\(session\)\}\/coach/,
    )
    expect(coachPanel).toMatch(/data-method="POST"/)
    expect(coachPanel).toMatch(/data-method="GET"/)
    expect(coachPanel).toMatch(
      /dataset\['method'\] === 'POST' \? 'POST' : 'GET'/,
    )
  })

  it('renders the citation only for a valid turn_id and skill', () => {
    expect(coachPanel).toMatch(/turn_id/)
    expect(coachPanel).toMatch(/answer\.skill !== 'reflect'/)
    expect(coachPanel).toMatch(/Cited turn: \$\{answer\.turn_id\}/)
  })
})

describe('the coach route keeps its own gate unchanged', () => {
  it('still gates on DEV/canary, release, local key and upstream', () => {
    expect(coachRoute).toMatch(/process\.env\['COACH_CANARY'\] === '1'/)
    expect(coachRoute).toMatch(/import\.meta\.env\.DEV/)
    expect(coachRoute).toMatch(/COACH_RELEASE/)
    expect(coachRoute).toMatch(/COACH_LOCAL_KEY/)
    expect(coachRoute).toMatch(/\/\^\[a-f0-9\]\{64\}\$\//)
    expect(coachRoute).toMatch(/key\.length < 32/)
    expect(coachRoute).toMatch(/coachEndpoint\(\)/)
  })

  it('does not import the page render predicate', () => {
    expect(coachRoute).not.toMatch(/coach-panel/)
  })
})
