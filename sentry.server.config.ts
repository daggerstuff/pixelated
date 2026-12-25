import {
  captureEvent,
  captureException,
  init as initServer,
} from '@sentry/astro'

import {
  beforeSend,
  initSentry,
  resolveSentryDsn,
  resolveSentryRelease,
} from '@/lib/sentry/config'

const serverConfig = initSentry({
  dsn: resolveSentryDsn(),
  release: resolveSentryRelease(),
  // Server traces can include request, database and upstream attributes that
  // cannot all be classified by the page or API route at export time.
  tracesSampleRate: undefined,
  tracesSampler: undefined,
  beforeSend: (event: Parameters<typeof beforeSend>[0]) =>
    event.request?.url ? beforeSend(event) : null,
  beforeSendTransaction: () => null,
  beforeSendLog: () => null,
  sendDefaultPii: false,
})

// Cloudflare Workers builds set DEPLOY_TARGET=cloudflare. The @sentry/astro
// (Node-based) server init is skipped there so Node-only runtime modules stay
// out of the Workers bundle.
if (import.meta.env['DEPLOY_TARGET'] !== 'cloudflare') {
  try {
    initServer(serverConfig)
    if (
      import.meta.env.DEV &&
      process.env['COACH_SDK_PROBE'] === '1' &&
      serverConfig['dsn'] === process.env['SENTRY_DSN'] &&
      /^http:\/\/fixture@127\.0\.0\.1:\d+\/1$/.test(String(serverConfig['dsn']))
    ) {
      setImmediate(() => {
        try {
          throw new Error(
            'synthetic-coach-telemetry-canary-23 00000000-0000-4000-8000-000000000001',
          )
        } catch (error) {
          captureException(error)
        }
        captureEvent({
          message: 'coach-sdk-server-positive-control',
          request: { url: 'http://127.0.0.1:18735/about' },
        })
      })
    }
  } catch (err) {
    console.warn('[Sentry] Server init failed:', err)
  }
}
