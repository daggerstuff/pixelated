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

export const IDLE_TIMEOUT_MS = 2000
/**
 * Upper bound on waiting for an animation frame. Browsers pause
 * `requestAnimationFrame` in hidden tabs; nothing renders there anyway, so
 * fall through instead of never adding the integrations.
 */
export const FRAME_FALLBACK_MS = 100

/**
 * Resolve `cb` after the browser has had a rendering opportunity: on the next
 * animation frame, or after `FRAME_FALLBACK_MS` when frames are paused.
 */
function afterNextFrame(cb: IdleCallback): void {
  let done = false
  const run = (): void => {
    if (done) {
      return
    }
    done = true
    cb()
  }
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(run)
  }
  setTimeout(run, FRAME_FALLBACK_MS)
}

/**
 * Run `cb` once a frame has rendered and the browser is idle (or after
 * `IDLE_TIMEOUT_MS` at the latest). Falls back to a macrotask after the window
 * `load` event when `requestIdleCallback` is unavailable (e.g. Safari).
 */
export function scheduleIdle(cb: IdleCallback): void {
  if (typeof window === 'undefined') {
    return
  }
  const whenIdle = (): void => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => cb(), { timeout: IDLE_TIMEOUT_MS })
    } else {
      setTimeout(cb, 0)
    }
  }
  const start = (): void => {
    afterNextFrame(whenIdle)
  }
  if (document.readyState === 'complete') {
    start()
  } else {
    window.addEventListener('load', start, { once: true })
  }
}

/**
 * Add integrations one at a time. The next integration is only scheduled
 * after the previous setup has finished, and `schedule` waits for a rendering
 * opportunity first, so no two setups share a task or a frame. A skipped or
 * failing setup still lets the remaining integrations run; failures are
 * reported to Sentry rather than swallowed.
 */
export function addIntegrationsWhenIdle(
  factories: Array<() => Integration>,
  deps: DeferredIntegrationDeps,
  schedule: (cb: IdleCallback) => void = scheduleIdle,
): void {
  const runAt = (index: number): void => {
    const factory = factories[index]
    if (factory === undefined) {
      return
    }
    schedule(() => {
      try {
        if (deps.hasClient()) {
          deps.addIntegration(factory())
        }
      } catch (err) {
        console.warn('[Sentry] Failed to add deferred integration:', err)
        deps.captureException(err)
      } finally {
        runAt(index + 1)
      }
    })
  }
  runAt(0)
}
