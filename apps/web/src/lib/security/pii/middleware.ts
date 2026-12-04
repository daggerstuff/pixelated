/**
 * PII Detection Middleware
 *
 * This middleware scans requests and responses for personally identifiable information (PII)
 * and takes appropriate actions based on configuration:
 * - Log detection
 * - Redact PII from requests/responses
 * - Block requests containing PII
 * - Redirect to secure endpoints for sensitive operations
 */

import type { APIContext, MiddlewareNext } from 'astro'
import { defineMiddleware } from 'astro/middleware'

import type { PIIType } from '.'
import { createBuildSafeLogger } from '../../logging/build-safe-logger'

const logger = createBuildSafeLogger('PIIMiddleware')

/**
 * PII Detection Middleware Configuration
 */
export interface PIIMiddlewareConfig {
  enabled: boolean
  redactRequests: boolean
  redactResponses: boolean
  blockRequests: boolean
  auditDetections: boolean
  sensitivePathPatterns: RegExp[]
  excludePathPatterns: RegExp[]
  sensitiveContentTypes: string[]
  sensitiveParameters: string[]
  redirectPath?: string
  typesToCheck?: PIIType[]
}

// Default configuration
const DEFAULT_CONFIG: PIIMiddlewareConfig = {
  enabled: true,
  redactRequests: true,
  redactResponses: true,
  blockRequests: false,
  auditDetections: true,
  sensitivePathPatterns: [
    /\/api\/therapy\/.*/,
    /\/api\/ai\/.*/,
    /\/api\/patients\/.*/,
    /\/api\/medical\/.*/,
  ],
  excludePathPatterns: [/\/static\/.*/, /\/images\/.*/, /\/favicon\.ico/],
  sensitiveContentTypes: [
    'application/json',
    'application/x-www-form-urlencoded',
    'text/plain',
    'multipart/form-data',
  ],
  sensitiveParameters: [
    'password',
    'token',
    'api_key',
    'email',
    'phone',
    'address',
    'ssn',
    'dob',
    'birthdate',
  ],
}

/**
 * Main PII middleware implementation
 */
async function piiMiddleware(
  request: Request,
  next: () => Promise<Response>,
  config: Partial<PIIMiddlewareConfig> = {},
): Promise<Response> {
  // Merge with default config
  const finalConfig: PIIMiddlewareConfig = {
    ...DEFAULT_CONFIG,
    ...config,
  }

  // Skip if middleware is disabled
  if (!finalConfig.enabled) {
    return next()
  }

  try {
    // Check if path should be excluded
    const url = new URL(request.url)
    if (
      finalConfig.excludePathPatterns.some((pattern) =>
        pattern.test(url.pathname),
      )
    ) {
      return next()
    }

    // Check if path requires special handling
    const isSensitivePath = finalConfig.sensitivePathPatterns.some((pattern) =>
      pattern.test(url.pathname),
    )

    // Process request
    if (isSensitivePath) {
      // Implement your PII detection logic here
      // For now, just pass through
      // Paths can carry patient identifiers; log only the fact, never the path.
      logger.info('Processing request on a sensitive path')
    }

    // Continue to next middleware/handler
    return next()
  } catch (error: unknown) {
    // Error objects can carry request data (URL, headers); log only the
    // error's class name, which carries no request content.
    logger.error('Error in PII middleware', {
      kind: error instanceof Error ? error.name : 'unknown',
    })
    return new Response('Internal Server Error', { status: 500 })
  }
}

/**
 * PII detection middleware to scan and process requests/responses
 */
export const onRequest = defineMiddleware(
  async (context: APIContext, next: MiddlewareNext) => {
    try {
      // Do not log the request context: it carries headers, cookies and URL,
      // any of which can hold PHI.
      return await next()
    } catch (error: unknown) {
      // Do not log the error object: it can carry request data (URL, headers).
      logger.error('Error in PII middleware')
      return new Response('Internal Server Error', { status: 500 })
    }
  },
)

/**
 * Middleware factory function for easier configuration
 */
export function createPIIMiddleware(config: Partial<PIIMiddlewareConfig> = {}) {
  return async (request: Request, next: () => Promise<Response>) =>
    piiMiddleware(request, next, config)
}

// Export default for convenience
export default createPIIMiddleware
