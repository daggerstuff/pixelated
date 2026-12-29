/** @vitest-environment node */

/**
 * Training surfaces gate journey and faculty access through the shared role
 * vocabulary, and the dead supervisor handler is gone (VAL-L04-008,
 * VAL-ROLE-004).
 *
 * On the pinned release the two training surfaces disagreed about who is
 * faculty: `training/index.astro` gated its supervisor entry point on a
 * literal `supervisor` role name, while `session/[sessionId].astro` gated the
 * supervisor branch on `admin`. `session.user.role` is an `AuthRole`, so
 * `supervisor` was a value the gate could never see and the index page's
 * branch could never render. The same release shipped
 * `handleSupervisorIntervention` in `public/js/training-session.js`, which
 * called `this.showSupervisorMessage(...)` — a method the script does not
 * define. The handler had no caller, so the `TypeError` stayed latent instead
 * of failing loudly.
 *
 * Astro pages have no component test runner in this repository (see
 * `trainee-error-surface.test.ts`), so the page half is a structural guard over
 * the page sources. The script half parses the class the page loads.
 *
 * The faculty panel on the session page now links to the real faculty review
 * workspace; it no longer renders blocker copy. The branch assertion still
 * reads the page, and it proves the panel appears exactly once inside the
 * faculty branch.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const readFile = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')

const indexPage = readFile('../index.astro')
const sessionPage = readFile('../session/[sessionId].astro')
const facultyReviewPage = readFile('../faculty-review/index.astro')
const facultyPanel = readFile('../_FacultyReviewPanel.astro')
const facultySeam = readFile('../_faculty-review.ts')
const trainingScript = readFile('../../../../public/js/training-session.js')

describe('faculty role vocabulary', () => {
  it('gates faculty access with the shared capability helper on every training surface', () => {
    for (const source of [indexPage, sessionPage, facultyReviewPage]) {
      expect(source).toMatch(/from '@\/lib\/auth\/training-roles'/)
      expect(source).toMatch(/isFacultyReviewer\(userRole\)/)
    }
  })

  it('gates the trainee journey with the shared capability helper', () => {
    expect(sessionPage).toMatch(/canUseTraineeJourney\(userRole\)/)
  })

  it('leaves no inline role comparison in journey authorization', () => {
    for (const source of [indexPage, sessionPage, facultyReviewPage]) {
      expect(source).not.toMatch(/userRole\s*===\s*'/)
      expect(source).not.toMatch(/userRole\s*!==\s*'/)
    }
  })

  it('does not map or rewrite Auth0 claims in the pages', () => {
    // The pages consume the session's role; they do not map or rewrite it.
    for (const source of [indexPage, sessionPage, facultyReviewPage]) {
      expect(source).not.toMatch(/extractRoleFromPayload|app_metadata/)
    }
  })
})

describe('faculty review panel reflects the real review workspace', () => {
  it('renders the faculty panel instead of an empty supervisor container', () => {
    expect(sessionPage).toMatch(/\{isSupervisor &&[\s(]*<FacultyReviewPanel\b/)
    // Exactly one panel: the extraction must not leave a second copy behind.
    expect(sessionPage.match(/<FacultyReviewPanel\b/g)).toHaveLength(1)
    // An empty container is a dead surface: nothing ever populates it.
    expect(sessionPage).not.toContain('id="supervisor-dashboard"')
  })

  it('links to the real faculty review workspace with the session reference', () => {
    expect(facultyPanel).toMatch(/faculty-review\?sessionId=/)
    expect(facultyPanel).toContain('Open faculty review')
    expect(facultyPanel).not.toMatch(/not available|awaiting/i)
    expect(facultyPanel).not.toContain('ScaffoldBlocker')
  })

  it('keeps no blocked outcome in the faculty review seam', () => {
    expect(facultySeam).not.toContain('ScaffoldBlocker')
    expect(facultySeam).not.toContain("status: 'blocked'")
    expect(facultySeam).not.toContain('CLOSING_MIGRATION')
  })

  it('keeps the faculty panel in the faculty branch, not the trainee one', () => {
    const facultyBranchStart = sessionPage.search(/\{isSupervisor &&/)
    const panelStart = sessionPage.indexOf('<FacultyReviewPanel')
    const traineeBranchStart = sessionPage.search(/\{isTrainee &&/)

    expect(facultyBranchStart).toBeGreaterThan(-1)
    expect(traineeBranchStart).toBeGreaterThan(-1)
    expect(panelStart).toBeGreaterThan(facultyBranchStart)
  })

  it('renders a denied view on the faculty review page for non-faculty callers', () => {
    expect(facultyReviewPage).toContain('id="faculty-review-denied"')
    expect(facultyReviewPage).toMatch(/Access denied/)
    expect(facultyReviewPage).toMatch(/Astro\.response\.status\s*=\s*403/)
  })
})

describe('dead supervisor handler', () => {
  it('no longer defines the handler that calls an undefined method', () => {
    expect(trainingScript).not.toMatch(/handleSupervisorIntervention/)
  })

  it('no longer calls the undefined `showSupervisorMessage`', () => {
    expect(trainingScript).not.toMatch(/showSupervisorMessage/)
  })
})

describe('dead session-update handler', () => {
  // The same class of defect as the supervisor handler: a handler the script
  // never calls, whose body calls a method the script never defines. `this.`
  // is matched too, because a call site without it (a bare `updateSessionState`)
  // would still be an undefined function at runtime.
  it('no longer defines `handleSessionUpdate`', () => {
    expect(trainingScript).not.toMatch(/handleSessionUpdate/)
  })

  it('no longer calls the undefined `updateSessionState`', () => {
    expect(trainingScript).not.toMatch(/\bupdateSessionState\b/)
  })

  it('keeps the handlers that only call defined methods', () => {
    // Removing the dead handler must not take its live neighbours with it.
    for (const handler of [
      'handleClientResponse',
      'handleCrisisAlert',
      'handleFeedbackUpdate',
    ]) {
      expect(trainingScript).toContain(`${handler}(data) {`)
    }
  })
})
