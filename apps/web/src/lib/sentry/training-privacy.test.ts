import { afterEach, expect, it, vi } from 'vitest'

import { beforeSend } from './config'

const sdk = vi.hoisted(() => ({
  init: vi.fn(),
  browserTracingIntegration: vi.fn(),
}))
const idle = vi.hoisted(() => vi.fn())
vi.mock('@sentry/astro', () => sdk)
vi.mock('./deferred-integrations', () => ({ addIntegrationsWhenIdle: idle }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.resetModules()
})

it.each([
  '/training',
  '/training/session/fictional',
  '/api/%74raining/sessions/fictional',
  '/%zz',
])(
  'does not initialize browser capture or schedule Replay and Feedback on %s',
  async (path) => {
    vi.stubGlobal('window', { location: { pathname: path } })
    await import('../../../../../sentry.client.config')
    expect(sdk.browserTracingIntegration).not.toHaveBeenCalled()
    expect(sdk.init).not.toHaveBeenCalled()
    expect(idle).not.toHaveBeenCalled()
  },
)

it('retains initialization and deferred integrations on an ordinary page', async () => {
  vi.stubGlobal('window', { location: { pathname: '/about' } })
  await import('../../../../../sentry.client.config')
  expect(sdk.init).toHaveBeenCalledOnce()
  expect(idle).toHaveBeenCalledOnce()
})

it('drops a training error with request context', () => {
  expect(
    beforeSend({
      request: {
        url: 'https://example.invalid/api/training/sessions/fictional',
      },
      message: 'synthetic error',
    }),
  ).toBeNull()
})

it('drops context-free Node errors but retains a public request error', async () => {
  vi.stubGlobal('window', undefined)
  await import('../../../../../sentry.server.config')
  const options = sdk.init.mock.calls[0]?.[0]
  expect(options).toBeDefined()
  expect(
    options.beforeSend({
      message: 'synthetic transcript and session canaries',
    }),
  ).toBeNull()
  const publicError = {
    request: { url: 'https://example.invalid/about' },
    message: 'public server error control',
  }
  expect(options.beforeSend(publicError)).toEqual(publicError)
})
