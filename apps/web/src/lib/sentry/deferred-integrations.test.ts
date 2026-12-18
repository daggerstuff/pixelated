import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  addIntegrationsWhenIdle,
  FRAME_FALLBACK_MS,
  scheduleIdle,
} from './deferred-integrations'

const makeDeps = (hasClient = true) => ({
  addIntegration: vi.fn(),
  hasClient: vi.fn(() => hasClient),
  captureException: vi.fn(),
})

describe('addIntegrationsWhenIdle', () => {
  it('schedules the next integration only after the previous one ran', () => {
    const queue: Array<() => void> = []
    const deps = makeDeps()
    const replay = { name: 'Replay' }
    const feedback = { name: 'Feedback' }

    addIntegrationsWhenIdle([() => replay, () => feedback], deps, (cb) =>
      queue.push(cb),
    )

    expect(queue).toHaveLength(1)
    expect(deps.addIntegration).not.toHaveBeenCalled()

    queue[0]?.()
    expect(deps.addIntegration).toHaveBeenCalledTimes(1)
    expect(deps.addIntegration).toHaveBeenLastCalledWith(replay)
    expect(queue).toHaveLength(2)

    queue[1]?.()
    expect(deps.addIntegration).toHaveBeenCalledTimes(2)
    expect(deps.addIntegration).toHaveBeenLastCalledWith(feedback)
    expect(queue).toHaveLength(2)
  })

  it('skips setup but keeps going when no Sentry client is initialised', () => {
    const queue: Array<() => void> = []
    const deps = makeDeps(false)
    const first = vi.fn(() => ({ name: 'Replay' }))
    const second = vi.fn(() => ({ name: 'Feedback' }))

    addIntegrationsWhenIdle([first, second], deps, (cb) => queue.push(cb))
    queue[0]?.()
    queue[1]?.()

    expect(queue).toHaveLength(2)
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
    expect(deps.addIntegration).not.toHaveBeenCalled()
  })

  it('reports a failing setup and continues with the next one', () => {
    const deps = makeDeps()
    const error = new Error('boom')
    const feedback = { name: 'Feedback' }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    addIntegrationsWhenIdle(
      [
        () => {
          throw error
        },
        () => feedback,
      ],
      deps,
      (cb) => cb(),
    )

    expect(deps.captureException).toHaveBeenCalledWith(error)
    expect(deps.addIntegration).toHaveBeenCalledWith(feedback)
    warn.mockRestore()
  })
})

describe('scheduleIdle (default scheduler)', () => {
  let frames: Array<() => void>
  let idle: Array<() => void>
  let loadListeners: Array<() => void>
  let doc: { readyState: DocumentReadyState }

  // These tests run in the node project (see vitest.config.ts), so provide
  // the minimal browser state `scheduleIdle` relies on explicitly. This also
  // keeps document readiness deterministic under jsdom.
  beforeEach(() => {
    vi.useFakeTimers()
    frames = []
    idle = []
    loadListeners = []
    doc = { readyState: 'complete' }
    vi.stubGlobal('window', {
      requestAnimationFrame: (cb: () => void) => {
        frames.push(cb)
        return frames.length
      },
      requestIdleCallback: (cb: () => void) => {
        idle.push(cb)
        return idle.length
      },
      addEventListener: (type: string, cb: () => void) => {
        if (type === 'load') {
          loadListeners.push(cb)
        }
      },
    })
    vi.stubGlobal('document', doc)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('waits for a rendered frame, then an idle period', () => {
    const cb = vi.fn()
    scheduleIdle(cb)

    expect(frames).toHaveLength(1)
    expect(idle).toHaveLength(0)

    frames[0]?.()
    expect(idle).toHaveLength(1)
    expect(cb).not.toHaveBeenCalled()

    idle[0]?.()
    expect(cb).toHaveBeenCalledTimes(1)

    // The frame fallback timer must not schedule a second run.
    vi.advanceTimersByTime(FRAME_FALLBACK_MS)
    expect(idle).toHaveLength(1)
  })

  it('waits for the window load event when the document is still loading', () => {
    doc.readyState = 'loading'
    const cb = vi.fn()
    scheduleIdle(cb)

    expect(frames).toHaveLength(0)
    expect(loadListeners).toHaveLength(1)

    loadListeners[0]?.()
    expect(frames).toHaveLength(1)
    frames[0]?.()
    idle[0]?.()
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('falls back to a timer when animation frames are paused', () => {
    const cb = vi.fn()
    scheduleIdle(cb)

    vi.advanceTimersByTime(FRAME_FALLBACK_MS)
    expect(idle).toHaveLength(1)
    idle[0]?.()
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('runs integrations in separate frames end to end', () => {
    const deps = makeDeps()
    addIntegrationsWhenIdle(
      [() => ({ name: 'Replay' }), () => ({ name: 'Feedback' })],
      deps,
    )

    frames[0]?.()
    idle[0]?.()
    expect(deps.addIntegration).toHaveBeenCalledTimes(1)
    expect(frames).toHaveLength(2)

    frames[1]?.()
    idle[1]?.()
    expect(deps.addIntegration).toHaveBeenCalledTimes(2)
  })
})
