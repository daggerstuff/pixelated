import * as Sentry from '@sentry/astro'

import {
  initSentry,
  resolveSentryDsn,
  resolveSentryRelease,
} from '@/lib/sentry/config'
import { addIntegrationsWhenIdle } from '@/lib/sentry/deferred-integrations'
import { isPrivateTrainingPath } from '@/lib/sentry/training-privacy'

if (
  typeof window !== 'undefined' &&
  !isPrivateTrainingPath(window.location.pathname)
) {
  const clientDsn = resolveSentryDsn()

  if (!clientDsn && import.meta.env.MODE === 'production') {
    console.warn(
      '[Sentry] Sentry DSN is missing. Client-side errors will not be sent.',
    )
  }

  const replayProbe =
    import.meta.env.DEV &&
    import.meta.env['PUBLIC_COACH_REPLAY_PROBE'] === '1' &&
    window.location.hostname === '127.0.0.1' &&
    /^http:\/\/fixture@127\.0\.0\.1:\d+\/1$/.test(clientDsn ?? '')

  const clientConfig = initSentry({
    dsn: resolveSentryDsn(),
    release: resolveSentryRelease(),
    integrations: [
      // Browser tracing integration for performance monitoring. Kept in init so
      // pageload spans and web vitals are captured from the start.
      Sentry.browserTracingIntegration(),
    ],
    // A public-page transaction can retain data from a later private navigation.
    beforeSendTransaction: () => null,
    // Session replay sample rate (read when the deferred Replay integration is added)
    replaysSessionSampleRate: replayProbe ? 1 : 0,
    // A recording started on a public page can capture private navigation.
    replaysOnErrorSampleRate: 0,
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
      ...(replayProbe
        ? [() => Sentry.replayIntegration({ useCompression: false })]
        : []),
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
}
