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
 * The blocker markup was extracted into `_FacultyReviewPanel.astro` (the session
 * page is held to an 800-line hard limit), so the copy assertions read the seam
 * that owns the words and the panel that renders them. The branch assertion
 * still reads the page, and it now also proves the panel appears exactly once
 * inside the faculty branch — an extraction that left a second copy behind, or
 * dropped the panel out of the branch, fails here.
 *
 * The pages consume the session role through the shared capability helpers; they
 * do not map or rewrite Auth0 claims themselves.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const readFile = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')

const indexPage = readFile('../index.astro')
const sessionPage = readFile('../session/[sessionId].astro')
const facultyPanel = readFile('../_FacultyReviewPanel.astro')
const facultySeam = readFile('../_faculty-review.ts')
const trainingScript = readFile('../../../../public/js/training-session.js')

describe('faculty role vocabulary', () => {
  it('gates faculty access with the shared capability helper on both training surfaces', () => {
    for (const source of [indexPage, sessionPage]) {
      expect(source).toMatch(/from '@\/lib\/auth\/training-roles'/)
      expect(source).toMatch(/isFacultyReviewer\(userRole\)/)
    }
  })

  it('gates the trainee journey with the shared capability helper', () => {
    expect(sessionPage).toMatch(/canUseTraineeJourney\(userRole\)/)
  })

  it('leaves no inline role comparison in journey authorization', () => {
    for (const source of [indexPage, sessionPage]) {
      expect(source).not.toMatch(/userRole\s*===\s*'/)
      expect(source).not.toMatch(/userRole\s*!==\s*'/)
    }
  })

  it('does not map or rewrite Auth0 claims in the pages', () => {
    // The pages consume the session's role; they do not map or rewrite it.
    for (const source of [indexPage, sessionPage]) {
      expect(source).not.toMatch(/extractRoleFromPayload|app_metadata/)
    }
  })
})

describe('faculty review stays blocked', () => {
  it('renders the faculty panel instead of an empty supervisor container', () => {
    expect(sessionPage).toMatch(/\{isSupervisor &&[\s(]*<FacultyReviewPanel\b/)
    // Exactly one panel: the extraction must not leave a second copy behind.
    expect(sessionPage.match(/<FacultyReviewPanel\b/g)).toHaveLength(1)
    // An empty container is a dead surface: nothing ever populates it.
    expect(sessionPage).not.toContain('id="supervisor-dashboard"')
  })

  it('renders an explicit blocker naming the missing relation', () => {
    // The copy lives in the seam so the session panel and the faculty-review
    // route cannot drift apart; the panel renders it rather than restating it.
    expect(facultyPanel).toMatch(/scopeBlocker\.headline/)
    expect(facultyPanel).toMatch(/scopeBlocker\.detail/)
    expect(facultySeam).toContain('Faculty review is not available')
    expect(facultySeam).toMatch(/not linked to a workspace/)
    expect(facultySeam).toContain('`workspace_id`')
  })

  it('keeps the faculty panel in the faculty branch, not the trainee one', () => {
    const facultyBranchStart = sessionPage.search(/\{isSupervisor &&/)
    const panelStart = sessionPage.indexOf('<FacultyReviewPanel')
    const traineeBranchStart = sessionPage.search(/\{isTrainee &&/)

    expect(facultyBranchStart).toBeGreaterThan(-1)
    expect(traineeBranchStart).toBeGreaterThan(-1)
    expect(panelStart).toBeGreaterThan(facultyBranchStart)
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
