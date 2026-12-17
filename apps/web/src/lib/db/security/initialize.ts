import { createAuditLog, AuditEventType } from '../../audit'
import { createBuildSafeLogger } from '../../logging/build-safe-logger'
import { initializeSecurityTables } from './schema'

const logger = createBuildSafeLogger('security-initialize')

/**
 * Initialize the security database tables
 * This should be called during application startup
 */
export async function initializeSecurityDatabase() {
  try {
    logger.info('Initializing security database tables...')

    await initializeSecurityTables()

    await createAuditLog(
      AuditEventType.SYSTEM,
      'system.security.database.initialize',
      'system',
      'database',
      { timestamp: new Date().toISOString() },
    )

    logger.info('Security database tables initialized successfully')
    return true
  } catch (error: unknown) {
    logger.error(
      'Failed to initialize security database',
      error instanceof Error ? error : new Error(String(error)),
    )

    await createAuditLog(
      AuditEventType.SYSTEM,
      'system.security.database.initialize.error',
      'system',
      'database',
      {
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      },
    )

    throw error instanceof Error ? error : new Error(String(error))
  }
}
