import type { MiddlewareHandler, APIContext } from 'astro'

type CSPContext = APIContext & {
  locals: APIContext['locals'] & {
    cspNonce?: string
  }
}

export const securityHeaders: MiddlewareHandler = async (
  _context: CSPContext,
  next,
) => {
  const response = await next()

  // Astro dev sets NODE_ENV=production for SSR; import.meta.env.DEV is the real dev signal.
  // Without this check the prod CSP (nonce-based script-src-elem) blocks island scripts.
  const isRelaxedScriptEnv =
    process.env['NODE_ENV'] === 'development' ||
    process.env['NODE_ENV'] === 'test' ||
    process.env['PIXELATED_PREVIEW'] === 'true' ||
    import.meta.env?.DEV
  const scriptSourceList = [
    "'self'",
    "'unsafe-inline'",
    'https://*.sentry.io',
    'https://cdn.jsdelivr.net',
    'https://giscus.app',
    'https://analytics.pixelatedempathy.com',
    'https://ajax.cloudflare.com',
    'https://cdnjs.cloudflare.com',
  ].filter(Boolean)

  let csp = [
    // Core restrictions
    "default-src 'self'",
    `script-src ${scriptSourceList.join(' ')}`,
    // Keep inline styles only if necessary; replace with nonce/hashes when possible
    "object-src 'none'",
    // Do not allow this site to be embedded in frames
    "frame-ancestors 'none'",
    // Lock down sensitive sinks
    "base-uri 'self'",
    "form-action 'self'",
    // Network endpoints allowed (XHR/fetch/WebSocket if needed)
    "connect-src 'self' https://*.sentry.io https://pixelatedempathy.com https://cdn.pixelatedempathy.com wss://*.sentry.io https://cdn.jsdelivr.net https://analytics.pixelatedempathy.com",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net",
    // Mixed content protections
    'block-all-mixed-content',
    // Additional CSP3 hardening (widely supported)
    "script-src-attr 'none'",
    "style-src-attr 'unsafe-inline'",
  ]

  // Conditionally add upgrade-insecure-requests
  // This can cause loops with Cloudflare Flexible SSL if the browser forces HTTPS and the proxy only speaks HTTP
  if (process.env['DISABLE_HSTS'] !== 'true') {
    csp.push('upgrade-insecure-requests')
  }

  if (isRelaxedScriptEnv) {
    // In development, we need 'unsafe-inline' and 'unsafe-eval' for Vite/Astro to work.
    csp = [
      ...csp.filter(
        (rule) =>
          !rule.startsWith('default-src') &&
          !rule.startsWith('connect-src') &&
          !rule.startsWith('script-src'),
      ),
      "default-src 'self' 'unsafe-inline' 'unsafe-eval'",
      'connect-src *', // Allow any connection in dev
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://*.sentry.io https://cdn.jsdelivr.net https://giscus.app https://analytics.pixelatedempathy.com https://ajax.cloudflare.com https://cdnjs.cloudflare.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net https://ajax.cloudflare.com https://cdnjs.cloudflare.com",
    ]
  } else {
    // Production CSP
    csp.push(
      `script-src-elem ${scriptSourceList.join(' ')}`,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net https://ajax.cloudflare.com https://cdnjs.cloudflare.com",
      "frame-src 'self' https://giscus.app",
      "worker-src 'self' blob:",
      "manifest-src 'self'",
      "media-src 'self'",
    )
  }

  const applyHeaders = (headers: Headers) => {
    // Route-level CSP and referrer policies (such as attachment downloads)
    // are stricter than the site defaults and must not be overwritten here.
    if (!headers.has('Content-Security-Policy')) {
      headers.set('Content-Security-Policy', csp.join('; '))
    }
    if (!headers.has('Referrer-Policy')) {
      headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
    }
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('X-Frame-Options', 'DENY')

    // Only set HSTS header in production and if not explicitly disabled
    // disabling HSTS is necessary to avoid loops during development or when using proxies like Cloudflare Flexible SSL
    if (
      process.env['NODE_ENV'] === 'production' &&
      process.env['DISABLE_HSTS'] !== 'true'
    ) {
      headers.set(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains; preload',
      )
    }

    headers.set(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=()',
    )
  }

  try {
    applyHeaders(response.headers)
    return response
  } catch {
    // If response.headers is immutable (e.g. from Response.redirect), clone headers into a new Response
    const newHeaders = new Headers(response.headers)
    applyHeaders(newHeaders)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: newHeaders,
    })
  }
}
