/**
 * Auth0 Activity Tracking Service
 * Implements real-time user activity tracking using Auth0 Logs API
 */

import { ManagementClient } from 'auth0'
import { Db } from 'mongodb'

import { mongodb } from '../../config/mongodb.config'
import { throwIfInsufficientScope } from '../auth/auth0-management-scopes'
import { updatePhase6AuthenticationProgress } from '../mcp/phase6-integration'
import { logSecurityEvent, SecurityEventType } from '../security/index'
import { createBuildSafeLogger } from '../logging/build-safe-logger'
const logger = createBuildSafeLogger('auth0-activity-tracking-service')

// Extended Auth0 management client interface (since some methods aren't typed)
interface Auth0ManagementExtended {
  getUserSessions(params: { id: string }): Promise<Auth0Session[]>
  deleteUserSessions(params: { id: string; session_id: string }): Promise<void>
}

interface Auth0Session {
  id: string
  client_id: string
  ip: string
  user_agent: string
  started_at: string
  last_updated_at: string
  expires_at: string
  location?: {
    country_name: string
    city_name: string
  }
}

interface SessionInfo {
  id: string
  clientId: string
  ipAddress: string
  userAgent: string
  startedAt: Date
  lastUpdatedAt: Date
  expiresAt: Date
  location?: {
    country: string
    city: string
  }
}

// Auth0 Log interface (since Auth0's Log type is not exported)
interface Auth0Log {
  log_id: string
  user_id: string | null
  type: string
  date: string // ISO date string
  ip: string | null
  user_agent: string | null
  location: {
    country_name: string | null
    city_name: string | null
  } | null
  description: string | null
  client_id: string | null
  connection: string | null
  connection_id: string | null
  hostname: string | null
  audience: string | null
}

// Auth0 Configuration
const AUTH0_CONFIG = {
  domain: process.env['AUTH0_DOMAIN'] ?? '',
  managementClientId: process.env['AUTH0_MANAGEMENT_CLIENT_ID'] ?? '',
  managementClientSecret: process.env['AUTH0_MANAGEMENT_CLIENT_SECRET'] ?? '',
}

// Initialize Auth0 management client
let auth0Management: ManagementClient | null = null

/**
 * Initialize Auth0 management client
 */
function initializeAuth0Management() {
  if (
    !AUTH0_CONFIG.domain ||
    !AUTH0_CONFIG.managementClientId ||
    !AUTH0_CONFIG.managementClientSecret
  ) {
    if (process.env['NODE_ENV'] !== 'test') {
      logger.warn(
        'Auth0 management configuration is incomplete. Activity tracking will be disabled.',
      )
    }
    return
  }

  auth0Management ??= new ManagementClient({
    domain: AUTH0_CONFIG.domain,
    clientId: AUTH0_CONFIG.managementClientId,
    clientSecret: AUTH0_CONFIG.managementClientSecret,
    audience: `https://${AUTH0_CONFIG.domain}/api/v2/`,
  })
}

// Initialize the management client
initializeAuth0Management()

// Types
export interface UserActivity {
  userId: string
  eventType: string
  timestamp: Date
  ipAddress: string
  userAgent: string
  location?: {
    country?: string
    city?: string
  }
  details?: Record<string, unknown>
}

export interface ActivityFilter {
  userId?: string
  eventType?: string
  startDate?: Date
  endDate?: Date
  limit?: number
  offset?: number
}

export interface RealTimeActivityConfig {
  pollInterval: number // in milliseconds
  batchSize: number
  enableRealTime: boolean
  logRetentionDays: number
}

export interface ActivitySummary {
  userId: string
  totalActivities: number
  lastActivity: Date
  mostCommonEventType: string
  activeDays: number
  ipAddressCount: number
}

export interface SecurityEvent {
  id: string
  type: SecurityEventType
  userId?: string
  timestamp: Date
  severity: 'low' | 'medium' | 'high' | 'critical'
  description: string
  ipAddress?: string
  userAgent?: string
  details?: Record<string, unknown>
}

/**
 * Auth0 Activity Tracking Service
 * Implements real-time user activity tracking using Auth0 Logs API
 */
export class Auth0ActivityTrackingService {
  private db: Db | null = null
  private readonly collectionName = 'user_activities'
  private readonly securityEventsCollectionName = 'security_events'
  private config: RealTimeActivityConfig
  private pollingInterval: NodeJS.Timeout | null = null
  private lastLogId: string | null = null

  constructor() {
    if (!AUTH0_CONFIG.domain && process.env['NODE_ENV'] !== 'test') {
      logger.warn(
        'Auth0 domain is not configured. Activity tracking will remain inactive.',
      )
    }

    // Default configuration
    this.config = {
      pollInterval: 30000, // 30 seconds
      batchSize: 100,
      enableRealTime: true,
      logRetentionDays: 90, // 90 days
    }

    // Start real-time tracking only when management client is configured outside tests
    if (
      this.config.enableRealTime &&
      auth0Management &&
      process.env['NODE_ENV'] !== 'test'
    ) {
      this.startRealTimeTracking()
    }

    if (auth0Management && process.env['NODE_ENV'] !== 'test') {
      // Periodically clean up old logs
      const cleanupTimer = setInterval(() => {
        this.cleanupOldLogs().catch((error) => {
          logger.error('Error during log cleanup:', error)
        })
      }, 86400000) // Every 24 hours
      cleanupTimer.unref?.()
    }
  }

  /**
   * Connect to MongoDB
   */
  private async connectToDatabase(): Promise<Db> {
    this.db ??= await mongodb.connect()
    return this.db
  }

  /**
   * Start real-time activity tracking
   */
  startRealTimeTracking(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval)
    }

    this.pollingInterval = setInterval(() => {
      this.fetchAndStoreRecentActivities().catch((error) => {
        logger.error('Error fetching recent activities:', error)
      })
    }, this.config.pollInterval)

    logger.info('Started real-time activity tracking')
  }

  /**
   * Stop real-time activity tracking
   */
  stopRealTimeTracking(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval)
      this.pollingInterval = null
      logger.info('Stopped real-time activity tracking')
    }
  }

  /**
   * Fetch and store recent activities from Auth0 Logs
   */
  private async fetchAndStoreRecentActivities(): Promise<void> {
    try {
      if (!auth0Management) {
        throw new Error('Auth0 management client not initialized')
      }

      // Build query parameters
      const queryParams: Record<string, unknown> = {
        per_page: this.config.batchSize,
        sort: 'date:1', // Sort by date ascending
        include_totals: false,
      }

      // If we have a last log ID, fetch logs after that ID
      if (this.lastLogId) {
        queryParams['from'] = this.lastLogId
      }

      // Fetch logs from Auth0
      const logsPage = await auth0Management.logs.list(queryParams)
      const logs = logsPage.data

      if (logs.length === 0) {
        return
      }

      // Update last log ID to the ID of the last log fetched
      const lastLog = logs[logs.length - 1] as { log_id: string }
      this.lastLogId = lastLog.log_id

      // Transform and store logs
      const rawActivities = (logs as unknown as Auth0Log[])
        .filter((log) => log.user_id) // Only logs with user ID
        .map((log) => ({
          userId: log.user_id ?? undefined,
          eventType: log.type ?? 'unknown',
          timestamp: new Date(log.date),
          ipAddress: log.ip ?? undefined,
          userAgent: log.user_agent ?? undefined,
          location: log.location
            ? {
                country: log.location.country_name,
                city: log.location.city_name,
              }
            : undefined,
          details: {
            description: log.description,
            client_id: log.client_id,
            connection: log.connection,
            connection_id: log.connection_id,
            hostname: log.hostname,
            audience: log.audience,
          },
        }))
      const activities: UserActivity[] = rawActivities as UserActivity[]

      // Store activities in database
      if (activities.length > 0) {
        await this.storeActivities(activities)
      }

      // Process security events
      await this.processSecurityEvents(logs as unknown as Auth0Log[])
    } catch (error: unknown) {
      throwIfInsufficientScope(error, 'logs.list (fetchAndStoreRecentActivities)')
      logger.error('Failed to fetch and store recent activities:', error)
    }
  }

  /**
   * Store activities in database
   */
  private async storeActivities(activities: UserActivity[]): Promise<void> {
    try {
      // Connect to database
      const db = await this.connectToDatabase()
      const collection = db.collection<UserActivity>(this.collectionName)

      // Insert activities
      if (activities.length > 0) {
        await collection.insertMany(activities)
      }
    } catch (error: unknown) {
      logger.error('Failed to store activities:', error)
    }
  }

  /**
   * Process security events from Auth0 logs
   */
  private async processSecurityEvents(logs: Auth0Log[]): Promise<void> {
    try {
      // Connect to database
      const db = await this.connectToDatabase()
      const collection = db.collection<SecurityEvent>(
        this.securityEventsCollectionName,
      )

      // Process each log for security events
      for (const log of logs) {
        let securityEvent: SecurityEvent | null = null

        // Map Auth0 log types to security event types
        switch (log.type) {
          case 'f': // Failed login
            securityEvent = {
              id: log.log_id,
              type: SecurityEventType.AUTHENTICATION_FAILED,
              userId: log.user_id ?? undefined,
              timestamp: new Date(log.date),
              severity: 'medium',
              description: log.description ?? 'Failed login attempt',
              ipAddress: log.ip ?? undefined,
              userAgent: log.user_agent ?? undefined,
              details: {
                connection: log.connection,
                client_id: log.client_id,
              },
            }
            break

          case 'fp': // Failed login (password)
            securityEvent = {
              id: log.log_id,
              type: SecurityEventType.AUTHENTICATION_FAILED,
              userId: log.user_id ?? undefined,
              timestamp: new Date(log.date),
              severity: 'medium',
              description: log.description ?? 'Failed password login attempt',
              ipAddress: log.ip ?? undefined,
              userAgent: log.user_agent ?? undefined,
              details: {
                connection: log.connection,
                client_id: log.client_id,
              },
            }
            break

          case 'fs': // Failed login (signup)
            securityEvent = {
              id: log.log_id,
              type: SecurityEventType.AUTHENTICATION_FAILED,
              userId: log.user_id ?? undefined,
              timestamp: new Date(log.date),
              severity: 'medium',
              description: log.description ?? 'Failed signup attempt',
              ipAddress: log.ip ?? undefined,
              userAgent: log.user_agent ?? undefined,
              details: {
                connection: log.connection,
                client_id: log.client_id,
              },
            }
            break

          case 'limit_wc': // Too many failed attempts
            securityEvent = {
              id: log.log_id,
              type: SecurityEventType.RATE_LIMIT_EXCEEDED,
              userId: log.user_id ?? undefined,
              timestamp: new Date(log.date),
              severity: 'high',
              description: log.description ?? 'Rate limit exceeded',
              ipAddress: log.ip ?? undefined,
              userAgent: log.user_agent ?? undefined,
              details: {
                connection: log.connection,
                client_id: log.client_id,
              },
            }
            break

          case 'limit_ui': // Too many signups
            securityEvent = {
              id: log.log_id,
              type: SecurityEventType.RATE_LIMIT_EXCEEDED,
              userId: log.user_id ?? undefined,
              timestamp: new Date(log.date),
              severity: 'high',
              description: log.description ?? 'Signup rate limit exceeded',
              ipAddress: log.ip ?? undefined,
              userAgent: log.user_agent ?? undefined,
              details: {
                connection: log.connection,
                client_id: log.client_id,
              },
            }
            break

          case 's': // Success login
            // Log successful authentication
            logSecurityEvent(
              SecurityEventType.AUTHENTICATION_SUCCESS,
              log.user_id,
              {
                logId: log.log_id,
                ipAddress: log.ip,
                userAgent: log.user_agent,
                timestamp: new Date(log.date).toISOString(),
              },
            )
            break
        }

        // Store security event if we created one
        if (securityEvent) {
          await collection.insertOne(securityEvent)

          // Also log to the main security event system
          logSecurityEvent(securityEvent.type, securityEvent.userId ?? null, {
            logId: securityEvent.id,
            severity: securityEvent.severity,
            description: securityEvent.description,
            ipAddress: securityEvent.ipAddress,
            userAgent: securityEvent.userAgent,
            details: securityEvent.details,
            timestamp: securityEvent.timestamp.toISOString(),
          })
        }
      }
    } catch (error: unknown) {
      logger.error('Failed to process security events:', error)
    }
  }

  /**
   * Get user activities with filtering
   */
  async getUserActivities(
    filter: ActivityFilter = {},
  ): Promise<UserActivity[]> {
    try {
      // Connect to database
      const db = await this.connectToDatabase()
      const collection = db.collection<UserActivity>(this.collectionName)

      // Build query
      const query: Record<string, unknown> = {}

      if (filter.userId) {
        query['userId'] = filter.userId
      }

      if (filter.eventType) {
        query['eventType'] = filter.eventType
      }

      if (filter.startDate || filter.endDate) {
        query['timestamp'] = {}
        if (filter.startDate) {
          ;(query['timestamp'] as Record<string, unknown>)['$gte'] =
            filter.startDate
        }
        if (filter.endDate) {
          ;(query['timestamp'] as Record<string, unknown>)['$lte'] =
            filter.endDate
        }
      }

      // Build options
      const options: Record<string, unknown> = {}

      if (filter.limit) {
        options['limit'] = filter.limit
      }

      if (filter.offset) {
        options['skip'] = filter.offset
      }

      options['sort'] = { timestamp: -1 } // Sort by timestamp descending

      // Execute query
      const activities = await collection.find(query, options).toArray()
      return activities
    } catch (error: unknown) {
      logger.error('Failed to get user activities:', error)
      return []
    }
  }

  /**
   * Get user activity summary
   */
  async getUserActivitySummary(
    userId: string,
  ): Promise<ActivitySummary | null> {
    try {
      // Connect to database
      const db = await this.connectToDatabase()
      const collection = db.collection<UserActivity>(this.collectionName)

      // Get all activities for user
      const activities = await collection
        .find({ userId })
        .sort({ timestamp: -1 })
        .toArray()

      if (activities.length === 0) {
        return null
      }

      // Calculate summary statistics
      const eventTypes = activities.reduce(
        (acc: Record<string, number>, activity) => {
          acc[activity.eventType] = (acc[activity.eventType] ?? 0) + 1
          return acc
        },
        {},
      )

      const mostCommonEventType = Object.keys(eventTypes).reduce((a, b) =>
        (eventTypes[a] ?? 0) > (eventTypes[b] ?? 0) ? a : b,
      )

      const ipAddresses = [...new Set(activities.map((a) => a.ipAddress))]

      // Calculate active days
      const activeDays = new Set(
        activities.map((a) => a.timestamp.toISOString().split('T')[0]),
      ).size

      return {
        userId,
        totalActivities: activities.length,
        lastActivity: activities[0]?.timestamp ?? new Date(),
        mostCommonEventType,
        activeDays,
        ipAddressCount: ipAddresses.length,
      }
    } catch (error: unknown) {
      logger.error('Failed to get user activity summary:', error)
      return null
    }
  }

  /**
   * Get security events
   */
  async getSecurityEvents(
    limit: number = 100,
    severity?: 'low' | 'medium' | 'high' | 'critical',
  ): Promise<SecurityEvent[]> {
    try {
      // Connect to database
      const db = await this.connectToDatabase()
      const collection = db.collection<SecurityEvent>(
        this.securityEventsCollectionName,
      )

      // Build query
      const query: Record<string, unknown> = {}

      if (severity) {
        query['severity'] = severity
      }

      // Execute query
      const events = await collection
        .find(query)
        .sort({ timestamp: -1 })
        .limit(limit)
        .toArray()

      return events
    } catch (error: unknown) {
      logger.error('Failed to get security events:', error)
      return []
    }
  }

  /**
   * Get real-time activity stream
   */
  async getRealTimeActivityStream(limit: number = 50): Promise<UserActivity[]> {
    try {
      // Connect to database
      const db = await this.connectToDatabase()
      const collection = db.collection<UserActivity>(this.collectionName)

      // Get most recent activities
      const activities = await collection
        .find({})
        .sort({ timestamp: -1 })
        .limit(limit)
        .toArray()

      return activities
    } catch (error: unknown) {
      logger.error('Failed to get real-time activity stream:', error)
      return []
    }
  }

  /**
   * Get user session information
   */
  async getUserSessions(userId: string): Promise<SessionInfo[]> {
    try {
      if (!auth0Management) {
        throw new Error('Auth0 management client not initialized')
      }

      // Get user's sessions from Auth0
      const sessions = await (
        auth0Management as unknown as Auth0ManagementExtended
      ).getUserSessions({ id: userId })

      return sessions.map(
        (session): SessionInfo => ({
          id: session.id,
          clientId: session.client_id,
          ipAddress: session.ip,
          userAgent: session.user_agent,
          startedAt: new Date(session.started_at),
          lastUpdatedAt: new Date(session.last_updated_at),
          expiresAt: new Date(session.expires_at),
          location: session.location
            ? {
                country: session.location.country_name,
                city: session.location.city_name,
              }
            : undefined,
        }),
      )
    } catch (error: unknown) {
      throwIfInsufficientScope(error, 'getUserSessions')
      logger.error('Failed to get user sessions:', error)
      return []
    }
  }

  /**
   * Terminate user session
   */
  async terminateUserSession(
    userId: string,
    sessionId: string,
  ): Promise<boolean> {
    try {
      if (!auth0Management) {
        throw new Error('Auth0 management client not initialized')
      }

      // Terminate session in Auth0
      await (
        auth0Management as unknown as Auth0ManagementExtended
      ).deleteUserSessions({
        id: userId,
        session_id: sessionId,
      })

      // Log session termination
      logSecurityEvent(SecurityEventType.SESSION_TERMINATED, userId, {
        sessionId: sessionId,
        timestamp: new Date().toISOString(),
      })

      // Update Phase 6 MCP server with session termination
      await updatePhase6AuthenticationProgress(
        userId,
        `session_terminated_${sessionId}`,
      )

      return true
    } catch (error: unknown) {
      throwIfInsufficientScope(error, 'deleteUserSessions')
      logger.error('Failed to terminate user session:', error)

      // Log session termination error
      logSecurityEvent(SecurityEventType.SESSION_TERMINATION_ERROR, userId, {
        sessionId: sessionId,
        error:
          error instanceof Error
            ? error instanceof Error
              ? error.message
              : 'Unknown error'
            : 'Unknown error',
        timestamp: new Date().toISOString(),
      })

      return false
    }
  }

  /**
   * Update real-time tracking configuration
   */
  async updateConfiguration(
    newConfig: Partial<RealTimeActivityConfig>,
  ): Promise<void> {
    this.config = { ...this.config, ...newConfig }

    // Restart tracking if interval changed
    if (newConfig.pollInterval && this.config.enableRealTime) {
      this.startRealTimeTracking()
    }

    // Log configuration update
    logSecurityEvent(SecurityEventType.CONFIGURATION_CHANGED, null, {
      configType: 'activity_tracking',
      changes: Object.keys(newConfig),
      timestamp: new Date().toISOString(),
    })

    logger.info('Activity tracking configuration updated:', this.config)
  }

  /**
   * Get current configuration
   */
  getConfiguration(): RealTimeActivityConfig {
    return { ...this.config }
  }

  /**
   * Cleanup old logs based on retention policy
   */
  private async cleanupOldLogs(): Promise<void> {
    try {
      // Connect to database
      const db = await this.connectToDatabase()
      const collection = db.collection<UserActivity>(this.collectionName)

      // Calculate cutoff date
      const cutoffDate = new Date()
      cutoffDate.setDate(cutoffDate.getDate() - this.config.logRetentionDays)

      // Delete old activities
      const result = await collection.deleteMany({
        timestamp: { $lt: cutoffDate },
      })

      logger.info(`Cleaned up ${result.deletedCount} old activity logs`)
    } catch (error: unknown) {
      logger.error('Failed to cleanup old logs:', error)
    }
  }

  /**
   * Get activity statistics
   */
  async getActivityStatistics(): Promise<{
    totalActivities: number
    activeUsers: number
    recentActivity: number
    securityEvents: number
  }> {
    try {
      const now = new Date()
      const oneHourAgo = new Date(now.getTime() - 3600000) // 1 hour ago

      // Connect to database
      const db = await this.connectToDatabase()
      const activitiesCollection = db.collection<UserActivity>(
        this.collectionName,
      )
      const securityEventsCollection = db.collection<SecurityEvent>(
        this.securityEventsCollectionName,
      )

      // Get statistics
      const totalActivities = await activitiesCollection.countDocuments()
      const activeUsers = (await activitiesCollection.distinct('userId')).length
      const recentActivity = await activitiesCollection.countDocuments({
        timestamp: { $gte: oneHourAgo },
      })
      const securityEvents = await securityEventsCollection.countDocuments()

      return {
        totalActivities,
        activeUsers,
        recentActivity,
        securityEvents,
      }
    } catch (error: unknown) {
      logger.error('Failed to get activity statistics:', error)
      return {
        totalActivities: 0,
        activeUsers: 0,
        recentActivity: 0,
        securityEvents: 0,
      }
    }
  }

  /**
   * Search activities by keyword
   */
  async searchActivities(
    keyword: string,
    limit: number = 50,
  ): Promise<UserActivity[]> {
    try {
      // Connect to database
      const db = await this.connectToDatabase()
      const collection = db.collection<UserActivity>(this.collectionName)

      // Search for activities containing the keyword
      const activities = await collection
        .find({
          $or: [
            { 'details.description': { $regex: keyword, $options: 'i' } },
            { eventType: { $regex: keyword, $options: 'i' } },
            { ipAddress: { $regex: keyword, $options: 'i' } },
          ],
        })
        .sort({ timestamp: -1 })
        .limit(limit)
        .toArray()

      return activities
    } catch (error: unknown) {
      logger.error('Failed to search activities:', error)
      return []
    }
  }
}

// Export singleton instance
export const auth0ActivityTrackingService = new Auth0ActivityTrackingService()
export default auth0ActivityTrackingService
