/**
 * Defers non-critical Sentry browser integrations until the main thread is
 * idle so their setup does not run inside the initial page-load task.
 *
 * Setting up Session Replay (DOM recorder) and the Feedback widget (shadow DOM
 * + styles) synchronously during `Sentry.init` produced ~300ms long animation
 * frames on page load (PIXEL-ASTRO-1A). Tracing stays in `Sentry.init` so
 * pageload instrumentation is unaffected.
 */
import type { addIntegration } from '@sentry/astro'

type Integration = Parameters<typeof addIntegration>[0]

export interface DeferredIntegrationDeps {
  addIntegration: (integration: Integration) => void
  hasClient: () => boolean
  captureException: (error: unknown) => void
}

type IdleCallback = () => void

const IDLE_TIMEOUT_MS = 2000

/**
 * Run `cb` when the browser is idle (or after `IDLE_TIMEOUT_MS` at the
 * latest). Falls back to a macrotask after the window `load` event when
 * `requestIdleCallback` is unavailable (e.g. Safari).
 */
export function scheduleIdle(cb: IdleCallback): void {
  if (typeof window === 'undefined') {
    return
  }
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => cb(), { timeout: IDLE_TIMEOUT_MS })
    return
  }
  const run = (): void => {
    setTimeout(cb, 0)
  }
  if (document.readyState === 'complete') {
    run()
  } else {
    window.addEventListener('load', run, { once: true })
  }
}

/**
 * Add each integration in its own idle task so no two integration setups
 * share a single frame. Failures are reported to Sentry rather than swallowed.
 */
export function addIntegrationsWhenIdle(
  factories: Array<() => Integration>,
  deps: DeferredIntegrationDeps,
  schedule: (cb: IdleCallback) => void = scheduleIdle,
): void {
  for (const factory of factories) {
    schedule(() => {
      if (!deps.hasClient()) {
        return
      }
      try {
        deps.addIntegration(factory())
      } catch (err) {
        console.warn('[Sentry] Failed to add deferred integration:', err)
        deps.captureException(err)
      }
    })
  }
}
