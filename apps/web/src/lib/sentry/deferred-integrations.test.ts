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

  beforeEach(() => {
    vi.useFakeTimers()
    frames = []
    idle = []
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      frames.push(cb)
      return frames.length
    })
    vi.stubGlobal('requestIdleCallback', (cb: () => void) => {
      idle.push(cb)
      return idle.length
    })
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
