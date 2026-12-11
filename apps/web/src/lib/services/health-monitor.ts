import { promises as fsPromises } from 'fs'
import os from 'os'
import { performance } from 'perf_hooks'

import {
  auditAuth0ManagementScopes,
  REQUIRED_AUTH0_MANAGEMENT_SCOPES,
} from '../auth/auth0-management-scopes'
import { createBuildSafeLogger } from '../logging/build-safe-logger'
const logger = createBuildSafeLogger('health-monitor')

export interface HealthCheck {
  name: string
  status: 'healthy' | 'unhealthy' | 'degraded'
  responseTime?: number
  message?: string
  details?: Record<string, unknown>
}

export interface SystemHealth {
  status: 'healthy' | 'unhealthy' | 'degraded'
  timestamp: string
  uptime: number
  responseTime: number
  checks: HealthCheck[]
  system: {
    memory: {
      total: number
      free: number
      used: number
      usagePercent: number
    }
    cpu: {
      cores: number
      loadAverage: number[]
      model: string
    }
    platform: string
    nodeVersion: string
  }
}

export class HealthMonitor {
  private readonly checks: Map<string, () => Promise<HealthCheck>> = new Map()

  constructor() {
    // Register default health checks
    this.registerCheck('system', this.checkSystem.bind(this))
    this.registerCheck('memory', this.checkMemory.bind(this))
    this.registerCheck('disk', this.checkDisk.bind(this))
    this.registerCheck(
      'auth0-management-scopes',
      this.checkAuth0ManagementScopes.bind(this),
    )
  }

  registerCheck(name: string, checkFn: () => Promise<HealthCheck>): void {
    this.checks.set(name, checkFn)
  }

  registerService(name: string, checkFn: () => Promise<HealthCheck>): void {
    this.registerCheck(name, checkFn)
  }

  startMonitoring(): void {
    // Start monitoring services
    logger.info('Health monitoring started')
  }

  async getHealth(): Promise<SystemHealth> {
    const startTime = performance.now()
    const checks: HealthCheck[] = []

    // Run all health checks in parallel
    const checkPromises = Array.from(this.checks.entries()).map(
      async ([name, checkFn]) => {
        try {
          const checkStart = performance.now()
          const result = await Promise.race([
            checkFn(),
            this.timeoutPromise(5000, name), // 5 second timeout
          ])
          result.responseTime = performance.now() - checkStart
          return result
        } catch (error: unknown) {
          return {
            name,
            status: 'unhealthy' as const,
            message:
              error instanceof Error
                ? error instanceof Error
                  ? error.message
                  : 'Unknown error'
                : 'Unknown error',
            responseTime: performance.now() - startTime,
          }
        }
      },
    )

    const checkResults = await Promise.all(checkPromises)
    checks.push(...checkResults)

    // Determine overall status
    const hasUnhealthy = checks.some((check) => check.status === 'unhealthy')
    const hasDegraded = checks.some((check) => check.status === 'degraded')

    let overallStatus: 'healthy' | 'unhealthy' | 'degraded' = 'healthy'
    if (hasUnhealthy) {
      overallStatus = 'unhealthy'
    } else if (hasDegraded) {
      overallStatus = 'degraded'
    }

    const responseTime = performance.now() - startTime

    return {
      status: overallStatus,
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      responseTime,
      checks,
      system: this.getSystemInfo(),
    }
  }

  private async timeoutPromise(
    ms: number,
    checkName: string,
  ): Promise<HealthCheck> {
    return new Promise((_, reject) => {
      setTimeout(() => {
        reject(new Error(`Health check '${checkName}' timed out after ${ms}ms`))
      }, ms)
    })
  }

  private async checkSystem(): Promise<HealthCheck> {
    try {
      const uptime = os.uptime()
      const loadAvg = os.loadavg()
      const cpuCount = os.cpus().length

      // Check if system load is reasonable (< 2x CPU cores)
      const highLoad = loadAvg?.[0] > cpuCount * 2

      return {
        name: 'system',
        status: highLoad ? 'degraded' : 'healthy',
        message: highLoad
          ? 'High system load detected'
          : 'System operating normally',
        details: {
          uptime,
          loadAverage: loadAvg,
          cpuCores: cpuCount,
          platform: os.platform(),
          release: os.release(),
        },
      }
    } catch (error: unknown) {
      return {
        name: 'system',
        status: 'unhealthy',
        message: error instanceof Error ? String(error) : 'System check failed',
      }
    }
  }

  private async checkMemory(): Promise<HealthCheck> {
    try {
      const totalMem = os.totalmem()
      const freeMem = os.freemem()
      const usedMem = totalMem - freeMem
      const usagePercent = (usedMem / totalMem) * 100

      // Memory usage thresholds
      let status: 'healthy' | 'degraded' | 'unhealthy' = 'healthy'
      let message = 'Memory usage normal'

      if (usagePercent > 90) {
        status = 'unhealthy'
        message = 'Critical memory usage'
      } else if (usagePercent > 80) {
        status = 'degraded'
        message = 'High memory usage'
      }

      return {
        name: 'memory',
        status,
        message,
        details: {
          total: totalMem,
          free: freeMem,
          used: usedMem,
          usagePercent: Math.round(usagePercent * 100) / 100,
        },
      }
    } catch (error: unknown) {
      return {
        name: 'memory',
        status: 'unhealthy',
        message: error instanceof Error ? String(error) : 'Memory check failed',
      }
    }
  }

  private async checkDisk(): Promise<HealthCheck> {
    try {
      // Real filesystem usage via statfs against the current working volume.
      const stats = await fsPromises.statfs(process.cwd())
      const totalBytes = stats.blocks * stats.bsize
      const freeBytes = stats.bfree * stats.bsize
      const usedBytes = totalBytes - freeBytes
      const usagePercent = totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0

      let status: 'healthy' | 'degraded' | 'unhealthy' = 'healthy'
      let message = 'Disk usage normal'

      if (usagePercent > 95) {
        status = 'unhealthy'
        message = 'Critical disk usage'
      } else if (usagePercent > 85) {
        status = 'degraded'
        message = 'High disk usage'
      }

      return {
        name: 'disk',
        status,
        message,
        details: {
          totalBytes,
          freeBytes,
          usedBytes,
          usagePercent: Math.round(usagePercent * 100) / 100,
        },
      }
    } catch (error: unknown) {
      return {
        name: 'disk',
        status: 'unhealthy',
        message: error instanceof Error ? String(error) : 'Disk check failed',
      }
    }
  }

  private async checkAuth0ManagementScopes(): Promise<HealthCheck> {
    const audit = await auditAuth0ManagementScopes()
    if (audit.status === 'unconfigured') {
      return {
        name: 'auth0-management-scopes',
        status: 'healthy',
        message: 'Auth0 management client not configured',
        details: { configured: false },
      }
    }

    if (audit.status === 'ok') {
      return {
        name: 'auth0-management-scopes',
        status: 'healthy',
        message: 'All required Auth0 management scopes granted',
        details: {
          configured: true,
          grantedCount: audit.grantedScopes.length,
          requiredCount: REQUIRED_AUTH0_MANAGEMENT_SCOPES.length,
          checkedAt: audit.checkedAt,
        },
      }
    }

    if (audit.status === 'missing_scopes') {
      return {
        name: 'auth0-management-scopes',
        status: 'unhealthy',
        message:
          audit.error ??
          `Missing Auth0 management scopes: ${audit.missingScopes.map((s) => s.scope).join(', ')}`,
        details: {
          configured: true,
          missingScopes: audit.missingScopes.map((s) => s.scope),
          grantedCount: audit.grantedScopes.length,
          checkedAt: audit.checkedAt,
        },
      }
    }

    return {
      name: 'auth0-management-scopes',
      status: 'unhealthy',
      message: audit.error ?? 'Auth0 management scope audit failed',
      details: {
        configured: audit.configured,
        partial: audit.partial,
        checkedAt: audit.checkedAt,
      },
    }
  }

  private getSystemInfo() {
    try {
      const totalMem = os.totalmem()
      const freeMem = os.freemem()
      const usedMem = totalMem - freeMem
      const cpus = os.cpus()

      return {
        memory: {
          total: totalMem,
          free: freeMem,
          used: usedMem,
          usagePercent: Math.round((usedMem / totalMem) * 100 * 100) / 100,
        },
        cpu: {
          cores: cpus.length,
          loadAverage: os.loadavg(),
          model: cpus[0]?.model ?? 'Unknown',
        },
        platform: os.platform(),
        nodeVersion: process.version,
      }
    } catch {
      return {
        memory: { total: 0, free: 0, used: 0, usagePercent: 0 },
        cpu: { cores: 0, loadAverage: [0, 0, 0], model: 'Unknown' },
        platform: 'unknown',
        nodeVersion: process.version,
      }
    }
  }
}

// Singleton instance
export const healthMonitor = new HealthMonitor()
