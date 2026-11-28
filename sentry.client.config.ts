import * as Sentry from '@sentry/astro'

import { addIntegrationsWhenIdle } from '@/lib/sentry/deferred-integrations'
import {
  initSentry,
  resolveSentryDsn,
  resolveSentryRelease,
} from '@/lib/sentry/config'

const clientDsn = resolveSentryDsn()

if (!clientDsn && import.meta.env.MODE === 'production') {
  console.warn(
    '[Sentry] Sentry DSN is missing. Client-side errors will not be sent.',
  )
}

const clientConfig = initSentry({
  dsn: resolveSentryDsn(),
  release: resolveSentryRelease(),
  integrations: [
    // Browser tracing integration for performance monitoring. Kept in init so
    // pageload spans and web vitals are captured from the start.
    Sentry.browserTracingIntegration(),
  ],
  // Session replay sample rate (read when the deferred Replay integration is added)
  replaysSessionSampleRate: 0.1,
  // Sample replays when an error occurs (always capture)
  replaysOnErrorSampleRate: 1.0,
  // Enable logs
  enableLogs: true,
})

try {
  Sentry.init(clientConfig)
} catch (err) {
  console.warn(
    '[Sentry] Client init failed (CSP may be blocking inline script):',
    err,
  )
}

// Session Replay and the Feedback widget are expensive to set up and were
// blocking the main thread during page load (PIXEL-ASTRO-1A). Add them once
// the browser is idle, each in its own task.
addIntegrationsWhenIdle(
  [
    // Session replay for error reproduction
    () => Sentry.replayIntegration(),
    // User feedback widget
    () =>
      Sentry.feedbackIntegration({
        colorScheme: 'system',
      }),
  ],
  {
    addIntegration: (integration) => Sentry.addIntegration(integration),
    hasClient: () => Sentry.getClient() !== undefined,
    captureException: (error) => {
      Sentry.captureException(error)
    },
  },
)
