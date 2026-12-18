import fs from 'node:fs'

import { createBuildSafeLogger } from '../logging/build-safe-logger'
const logger = createBuildSafeLogger('auth0-config')
/**
 * Auth0 Central Configuration Utility
 * Handles secrets from both environment variables and Docker secrets files.
 */

export interface Auth0Config {
  domain: string
  clientId: string
  clientSecret: string
  audience: string
  managementClientId: string
  managementClientSecret: string
  publicDomain: string
  publicClientId: string
}

export function readAuth0Secret(envVar: string, fileEnvVar: string): string {
  // Priority 1: Direct environment variable
  const directValue = process.env[envVar]
  if (directValue) return directValue

  // Priority 2: From file (Docker Secret)
  const filePath = process.env[fileEnvVar]
  if (filePath && fs.existsSync(filePath)) {
    try {
      return fs.readFileSync(filePath, 'utf8').trim()
    } catch (error: unknown) {
      logger.error(
        `[Auth0Config] Failed to read secret from ${filePath}:`,
        error,
      )
    }
  }

  return ''
}

export const auth0Config: Auth0Config = {
  domain: readAuth0Secret('AUTH0_DOMAIN', 'AUTH0_DOMAIN_FILE'),
  clientId: readAuth0Secret('AUTH0_CLIENT_ID', 'AUTH0_CLIENT_ID_FILE'),
  clientSecret: readAuth0Secret(
    'AUTH0_CLIENT_SECRET',
    'AUTH0_CLIENT_SECRET_FILE',
  ),
  audience: readAuth0Secret('AUTH0_AUDIENCE', 'AUTH0_AUDIENCE_FILE'),
  managementClientId: readAuth0Secret(
    'AUTH0_MANAGEMENT_CLIENT_ID',
    'AUTH0_MANAGEMENT_CLIENT_ID_FILE',
  ),
  managementClientSecret: readAuth0Secret(
    'AUTH0_MANAGEMENT_CLIENT_SECRET',
    'AUTH0_MANAGEMENT_CLIENT_SECRET_FILE',
  ),
  publicDomain:
    process.env['PUBLIC_AUTH0_DOMAIN'] ?? process.env['AUTH0_DOMAIN'] ?? '',
  publicClientId:
    process.env['PUBLIC_AUTH0_CLIENT_ID'] ??
    process.env['AUTH0_CLIENT_ID'] ??
    '',
}

/**
 * Check if the minimum required configuration for standard auth is present
 */
function isAuth0Configured(): boolean {
  return !!(
    auth0Config.domain &&
    auth0Config.clientId &&
    auth0Config.clientSecret
  )
}

/**
 * Check if the configuration for Management API is present
 */
function isAuth0ManagementConfigured(): boolean {
  return !!(
    auth0Config.domain &&
    auth0Config.managementClientId &&
    auth0Config.managementClientSecret
  )
}

/**
 * Log status of Auth0 configuration (safely)
 */
function logAuth0Status(): void {
  const status = {
    domain: !!auth0Config.domain,
    clientId: !!auth0Config.clientId,
    clientSecret: !!auth0Config.clientSecret,
    managementClientId: !!auth0Config.managementClientId,
    managementClientSecret: !!auth0Config.managementClientSecret,
  }

  logger.info('[Auth0Config] Status:', status)

  if (!isAuth0Configured()) {
    logger.warn(
      '[Auth0Config] Standard authentication features may not work due to missing config.',
    )
  }

  if (!isAuth0ManagementConfigured()) {
    logger.warn(
      '[Auth0Config] Management API features (RBAC, user management) may not work due to missing config.',
    )
  }
}

// Run status check immediately on module load
if (process.env['NODE_ENV'] !== 'test') {
  logAuth0Status()
}
