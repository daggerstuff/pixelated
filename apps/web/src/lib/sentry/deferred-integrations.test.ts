import { describe, expect, it, vi } from 'vitest'

import { addIntegrationsWhenIdle } from './deferred-integrations'

describe('addIntegrationsWhenIdle', () => {
  const makeDeps = (hasClient = true) => ({
    addIntegration: vi.fn(),
    hasClient: vi.fn(() => hasClient),
    captureException: vi.fn(),
  })

  it('schedules each integration in its own idle task', () => {
    const queue: Array<() => void> = []
    const deps = makeDeps()
    const replay = { name: 'Replay' }
    const feedback = { name: 'Feedback' }

    addIntegrationsWhenIdle([() => replay, () => feedback], deps, (cb) =>
      queue.push(cb),
    )

    expect(queue).toHaveLength(2)
    expect(deps.addIntegration).not.toHaveBeenCalled()

    queue[0]?.()
    expect(deps.addIntegration).toHaveBeenCalledTimes(1)
    expect(deps.addIntegration).toHaveBeenLastCalledWith(replay)

    queue[1]?.()
    expect(deps.addIntegration).toHaveBeenCalledTimes(2)
    expect(deps.addIntegration).toHaveBeenLastCalledWith(feedback)
  })

  it('does nothing when no Sentry client is initialised', () => {
    const deps = makeDeps(false)
    const factory = vi.fn(() => ({ name: 'Replay' }))

    addIntegrationsWhenIdle([factory], deps, (cb) => cb())

    expect(factory).not.toHaveBeenCalled()
    expect(deps.addIntegration).not.toHaveBeenCalled()
  })

  it('reports integration setup failures to Sentry', () => {
    const deps = makeDeps()
    const error = new Error('boom')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    addIntegrationsWhenIdle(
      [
        () => {
          throw error
        },
      ],
      deps,
      (cb) => cb(),
    )

    expect(deps.captureException).toHaveBeenCalledWith(error)
    warn.mockRestore()
  })
})
