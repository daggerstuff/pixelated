/**
 * OpenTelemetry Tracing Middleware for Astro
 *
 * Adds distributed tracing to HTTP requests handled by Astro.
 * This middleware should be used with Astro's middleware system.
 */

import {
  trace,
  context as otelContext,
  SpanStatusCode,
  SpanKind,
} from '@opentelemetry/api'
import {
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_URL_SCHEME,
  ATTR_URL_PATH,
  ATTR_HTTP_ROUTE,
  ATTR_HTTP_RESPONSE_STATUS_CODE,
} from '@opentelemetry/semantic-conventions'
import { ATTR_HTTP_RESPONSE_SIZE } from '@opentelemetry/semantic-conventions/incubating'
import type { MiddlewareHandler } from 'astro'

import { createBuildSafeLogger } from '../logging/build-safe-logger'
import { sanitizeRoutePath } from './sanitize-route'

const logger = createBuildSafeLogger('tracing-middleware')
const tracer = trace.getTracer('pixelated-empathy-http')

/**
 * Tracing middleware for Astro requests
 *
 * Creates a span for each HTTP request and automatically tracks
 * request/response attributes and errors.
 *
 * This middleware integrates with Astro's middleware system and should
 * be added early in the middleware chain to capture all requests.
 */
export const tracingMiddleware: MiddlewareHandler = async (context, next) => {
  const startTime = Date.now()

  // Handle static prerendering scenarios where request or headers might not be available
  if (!context?.request) {
    logger.debug(
      'Skipping tracing for static prerendering - no request object available',
    )
    return next()
  }

  // Resolve a robust URL object; some runtimes may not provide `context.url` as a URL
  const req = context.request
  const url = ((): URL => {
    // context.url is typed in Astro as a URL but tests and some runtimes
    // hand us a string or nothing; normalize defensively without casts that
    // assert an impossible type.
    const ctxUrl: unknown = (context as unknown as { url?: unknown }).url
    if (ctxUrl instanceof URL) return ctxUrl
    if (typeof ctxUrl === 'string') {
      try {
        return new URL(ctxUrl)
      } catch {
        // fall through to the request URL
      }
    }
    if (typeof req?.url === 'string') {
      try {
        return new URL(req.url)
      } catch {
        // fall through to the safe default
      }
    }
    return new URL('http://localhost/')
  })()

  const method = req?.method ?? 'GET'

  // Determine if it's safe to access request headers. Astro builds prerendered
  // routes with a synthetic request whose headers getter logs a warning when
  // read, so gate on the context flag rather than a build-time env var: the
  // previous `import.meta.env['COMMAND']` check is never set and never fired.
  const canAccessHeaders =
    !context.isPrerendered &&
    !!req &&
    'headers' in req &&
    typeof req.headers?.get === 'function'

  // Extract trace context from headers only if safe
  const traceParent = canAccessHeaders ? req.headers.get('traceparent') : null
  const traceState = canAccessHeaders ? req.headers.get('tracestate') : null

  // Never record the query string or the raw path: both can carry PHI
  // (e.g. `/api/ehr/v1/patients?q=<name>` or `/patients/<uuid>`). Only a
  // sanitized route template may appear in spans.
  const safeRoute = sanitizeRoutePath(url.pathname)

  // Create span for this request
  const span = tracer.startSpan(`${method} ${safeRoute}`, {
    kind: SpanKind.SERVER,
    attributes: {
      [ATTR_HTTP_REQUEST_METHOD]: method,
      [ATTR_URL_SCHEME]: url.protocol.replace(':', ''),
      [ATTR_URL_PATH]: safeRoute,
      [ATTR_HTTP_ROUTE]: safeRoute,
      'http.user_agent': canAccessHeaders
        ? (req.headers.get('user-agent') ?? '')
        : '',
      'http.request_id': canAccessHeaders
        ? (req.headers.get('x-request-id') ?? '')
        : '',
    },
  })

  // Set trace context if provided
  if (traceParent || traceState) {
    // Note: In a real implementation, you'd parse and set the trace context
    // For now, we'll just record it as an attribute
    if (traceParent) {
      span.setAttribute('http.traceparent', traceParent)
    }
    if (traceState) {
      span.setAttribute('http.tracestate', traceState)
    }
  }

  try {
    // Execute the request within the span context
    const activeContext = trace.setSpan(otelContext.active(), span)
    const response = await otelContext.with(activeContext, async () => {
      return next()
    })

    // Calculate duration
    const duration = Date.now() - startTime

    // Update span with response information
    span.setAttributes({
      [ATTR_HTTP_RESPONSE_STATUS_CODE]: response.status,
      [ATTR_HTTP_RESPONSE_SIZE]: Number(
        response.headers.get('content-length') ?? 0,
      ),
      'http.response.duration_ms': duration,
    })

    // Set span status based on HTTP status code
    if (response.status >= 500) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: `HTTP ${response.status}`,
      })
    } else if (response.status >= 400) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: `HTTP ${response.status}`,
      })
    } else {
      span.setStatus({ code: SpanStatusCode.OK })
    }

    // Add trace ID to response headers for client correlation
    const spanContext = span.spanContext()
    const responseHeaders = new Headers(response.headers)
    responseHeaders.set('x-trace-id', spanContext.traceId)
    responseHeaders.set('x-span-id', spanContext.spanId)

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    })
  } catch (error: unknown) {
    // Calculate duration
    const duration = Date.now() - startTime

    // Mark span as error
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message:
        error instanceof Error
          ? error instanceof Error
            ? error.message
            : 'Unknown error'
          : String(error),
    })
    span.recordException(
      error instanceof Error ? error : new Error(String(error)),
    )
    span.setAttribute('http.response.duration_ms', duration)

    logger.error('Request failed in tracing middleware', {
      error:
        error instanceof Error
          ? error instanceof Error
            ? error.message
            : 'Unknown error'
          : String(error),
      method,
      pathname: url.pathname,
      duration,
    })

    throw error
  } finally {
    span.end()
  }
}
