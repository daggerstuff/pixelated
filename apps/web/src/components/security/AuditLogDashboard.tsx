import { format } from 'date-fns'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'

import { Button } from '../ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../ui/card'
import { Input } from '../ui/input'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../ui/table'

interface AuditLogEntry {
  id: string
  timestamp: string
  createdAt?: string
  eventType?: string
  action: string
  userId: string | null
  resourceType?: string | null
  resourceId?: string | null
  resource?: { type: string | null; id: string | null }
  status?: string | null
  severity?: string | null
  metadata?: Record<string, unknown> | null
}

interface AuditLogPagination {
  limit: number
  offset: number
  total: number
  hasMore: boolean
}

interface AuditLogFilters {
  eventType: string
  userId: string
  sessionId: string
  resourceType: string
  status: string
  severity: string
}

interface AuditLogsResponse {
  logs?: AuditLogEntry[]
  pagination?: Partial<AuditLogPagination>
  error?: string
}

const DEFAULT_PAGE_SIZE = 25
const PAGE_SIZE_OPTIONS = [10, 25, 50, 100]
const MAX_OFFSET = 10000

const KNOWN_EVENT_TYPES = [
  'AUTH_SUCCESS',
  'AUTH_FAILURE',
  'AUTH_LOGOUT',
  'TRAINING_SESSION_CREATED',
  'TRAINING_SESSION_READ',
  'TRAINING_MESSAGE_SENT',
  'TRAINING_COACH_READ',
  'TRAINING_COACH_GENERATED',
  'TRAINING_FEEDBACK_GENERATED',
  'TRAINING_RETRY_CREATED',
  'FACULTY_REVIEW_READ',
  'FACULTY_FEEDBACK_CREATED',
  'EXPORT_REQUESTED',
  'EXPORT_DOWNLOADED',
  'AUDIT_LOGS_READ',
  'AUDIT_METRICS_READ',
]

const STATUS_OPTIONS = ['success', 'failure', 'error'] as const
const SEVERITY_OPTIONS = ['LOW', 'MEDIUM', 'HIGH'] as const

function createEmptyFilters(): AuditLogFilters {
  return {
    eventType: '',
    userId: '',
    sessionId: '',
    resourceType: '',
    status: '',
    severity: '',
  }
}

function buildQueryParams(
  filters: AuditLogFilters,
  limit: number,
  offset: number,
): URLSearchParams {
  const params = new URLSearchParams()
  for (const key of [
    'eventType',
    'userId',
    'sessionId',
    'resourceType',
    'status',
    'severity',
  ] as const) {
    const value = filters[key].trim()
    if (value.length > 0) {
      params.set(key, value)
    }
  }
  params.set('limit', String(limit))
  params.set('offset', String(offset))
  return params
}

function formatTimestamp(value: string | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return format(date, 'PPpp')
}

function formatMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string {
  if (!metadata || typeof metadata !== 'object') return '—'
  if (Object.keys(metadata).length === 0) return '—'
  try {
    return JSON.stringify(metadata)
  } catch {
    return '—'
  }
}

function resolveAction(log: AuditLogEntry): string {
  if (log.action.trim().length > 0) return log.action
  const eventType = log.eventType?.trim()
  if (eventType && eventType.length > 0) return eventType
  return '—'
}

export function AuditLogDashboard() {
  const [logs, setLogs] = useState<AuditLogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [draftFilters, setDraftFilters] =
    useState<AuditLogFilters>(createEmptyFilters)
  const [appliedFilters, setAppliedFilters] =
    useState<AuditLogFilters>(createEmptyFilters)
  const [limit, setLimit] = useState(DEFAULT_PAGE_SIZE)
  const [offset, setOffset] = useState(0)
  const requestIdRef = useRef(0)
  const [pagination, setPagination] = useState<AuditLogPagination>({
    limit: DEFAULT_PAGE_SIZE,
    offset: 0,
    total: 0,
    hasMore: false,
  })

  const loadLogs = useCallback(async () => {
    const requestId = ++requestIdRef.current
    setLoading(true)
    setError(null)
    try {
      const params = buildQueryParams(appliedFilters, limit, offset)
      const response = await fetch(`/api/audit/logs?${params.toString()}`, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      })
      const rawBody = await response.text()
      let body: AuditLogsResponse = {}
      try {
        body = JSON.parse(rawBody) as AuditLogsResponse
      } catch {
        body = {}
      }
      if (!response.ok) {
        const message =
          typeof body.error === 'string' && body.error.trim().length > 0
            ? body.error
            : `Failed to load audit logs (${response.status})`
        throw new Error(message)
      }
      if (requestId !== requestIdRef.current) return
      const nextLogs = Array.isArray(body.logs) ? body.logs : []
      const nextPagination = body.pagination ?? {}
      setLogs(nextLogs)
      setPagination({
        limit:
          typeof nextPagination.limit === 'number'
            ? nextPagination.limit
            : limit,
        offset:
          typeof nextPagination.offset === 'number'
            ? nextPagination.offset
            : offset,
        total:
          typeof nextPagination.total === 'number'
            ? nextPagination.total
            : nextLogs.length,
        hasMore:
          typeof nextPagination.hasMore === 'boolean'
            ? nextPagination.hasMore
            : false,
      })
    } catch (err: unknown) {
      if (requestId !== requestIdRef.current) return
      setLogs([])
      setPagination({
        limit,
        offset,
        total: 0,
        hasMore: false,
      })
      setError(err instanceof Error ? err.message : 'Failed to load audit logs')
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false)
      }
    }
  }, [appliedFilters, limit, offset])

  useEffect(() => {
    const initialLoad = window.setTimeout(() => {
      void loadLogs()
    }, 0)

    return () => {
      window.clearTimeout(initialLoad)
      requestIdRef.current += 1
    }
  }, [loadLogs])

  const eventTypeStats = useMemo(() => {
    const stats = logs.reduce<Record<string, number>>((acc, log) => {
      const type = resolveAction(log)
      acc[type] = (acc[type] ?? 0) + 1
      return acc
    }, {})
    return Object.entries(stats).map(([name, value]) => ({ name, value }))
  }, [logs])

  const handleFilterChange = (key: keyof AuditLogFilters, value: string) => {
    setDraftFilters((current) => ({ ...current, [key]: value }))
  }

  const handleApplyFilters = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAppliedFilters({ ...draftFilters })
    setOffset(0)
  }

  const handleResetFilters = () => {
    setDraftFilters(createEmptyFilters())
    setAppliedFilters(createEmptyFilters())
    setOffset(0)
  }

  const handlePageSizeChange = (nextLimit: number) => {
    setLimit(nextLimit)
    setOffset(0)
  }

  const handlePreviousPage = () => {
    setOffset((current) => Math.max(0, current - limit))
  }

  const handleNextPage = () => {
    setOffset((current) => Math.min(MAX_OFFSET, current + limit))
  }

  const total = pagination.total
  const pageOffset = pagination.offset
  const firstRow = total === 0 ? 0 : pageOffset + 1
  const lastRow = pageOffset + logs.length
  const currentPage = Math.floor(pageOffset / limit) + 1
  const totalPages = Math.max(1, Math.ceil(total / limit))

  return (
    <div className="space-y-4">
      {/* Filters */}
      <Card className="rounded-none border-border">
        <CardHeader>
          <CardTitle>Filters</CardTitle>
          <CardDescription>
            Filter audit logs by event, user, session, resource, status, or
            severity
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleApplyFilters} className="space-y-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
              <div className="space-y-1">
                <label
                  htmlFor="audit-event-type"
                  className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
                >
                  Event type
                </label>
                <Input
                  id="audit-event-type"
                  list="audit-event-type-options"
                  placeholder="e.g. AUTH_SUCCESS"
                  value={draftFilters.eventType}
                  onChange={(e) =>
                    handleFilterChange('eventType', e.target.value)
                  }
                  className="rounded-none"
                />
                <datalist id="audit-event-type-options">
                  {KNOWN_EVENT_TYPES.map((type) => (
                    <option key={type} value={type} />
                  ))}
                </datalist>
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="audit-user-id"
                  className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
                >
                  User ID
                </label>
                <Input
                  id="audit-user-id"
                  placeholder="User UUID"
                  value={draftFilters.userId}
                  onChange={(e) => handleFilterChange('userId', e.target.value)}
                  className="rounded-none"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="audit-session-id"
                  className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
                >
                  Session ID
                </label>
                <Input
                  id="audit-session-id"
                  placeholder="Session UUID"
                  value={draftFilters.sessionId}
                  onChange={(e) =>
                    handleFilterChange('sessionId', e.target.value)
                  }
                  className="rounded-none"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="audit-resource-type"
                  className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
                >
                  Resource type
                </label>
                <Input
                  id="audit-resource-type"
                  placeholder="e.g. sessions"
                  value={draftFilters.resourceType}
                  onChange={(e) =>
                    handleFilterChange('resourceType', e.target.value)
                  }
                  className="rounded-none"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="audit-status"
                  className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
                >
                  Status
                </label>
                <select
                  id="audit-status"
                  value={draftFilters.status}
                  onChange={(e) => handleFilterChange('status', e.target.value)}
                  className="flex h-10 w-full rounded-none border border-input bg-background px-3 py-2 text-sm text-foreground"
                >
                  <option value="">All statuses</option>
                  {STATUS_OPTIONS.map((status) => (
                    <option key={status} value={status}>
                      {status}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="audit-severity"
                  className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
                >
                  Severity
                </label>
                <select
                  id="audit-severity"
                  value={draftFilters.severity}
                  onChange={(e) =>
                    handleFilterChange('severity', e.target.value)
                  }
                  className="flex h-10 w-full rounded-none border border-input bg-background px-3 py-2 text-sm text-foreground"
                >
                  <option value="">All severities</option>
                  {SEVERITY_OPTIONS.map((severity) => (
                    <option key={severity} value={severity}>
                      {severity}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button id="audit-apply-filters" type="submit" disabled={loading}>
                Apply Filters
              </Button>
              <Button
                id="audit-reset-filters"
                type="button"
                variant="outline"
                onClick={handleResetFilters}
                disabled={loading}
              >
                Reset Filters
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {/* Statistics */}
      <Card className="rounded-none border-border">
        <CardHeader>
          <CardTitle>Event Distribution</CardTitle>
          <CardDescription>
            Distribution of audit events on the current page by type
          </CardDescription>
        </CardHeader>
        <CardContent>
          {eventTypeStats.length === 0 ? (
            <div className="py-4 text-sm text-muted-foreground">
              No events to chart on this page.
            </div>
          ) : (
            <div className="h-[300px]">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={eventTypeStats}>
                  <CartesianGrid
                    strokeDasharray="3 3"
                    stroke="var(--np-line)"
                  />
                  <XAxis
                    dataKey="name"
                    tick={{ fill: 'var(--np-muted)', fontSize: 11 }}
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={{ fill: 'var(--np-muted)', fontSize: 11 }}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: 'var(--np-elevated)',
                      border: '1px solid var(--np-line-strong)',
                      borderRadius: 0,
                      color: 'var(--np-text)',
                    }}
                  />
                  <Bar dataKey="value" fill="var(--np-text)" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Logs Table */}
      <Card className="rounded-none border-border">
        <CardHeader>
          <CardTitle>Audit Logs</CardTitle>
          <CardDescription>
            Workspace audit events, newest first
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div id="audit-logs-loading" className="py-4 text-center">
              Loading audit logs...
            </div>
          ) : error ? (
            <div
              id="audit-logs-error"
              role="alert"
              className="flex flex-col items-start gap-3 border border-ring bg-secondary p-4 text-sm text-foreground"
            >
              <p>{error}</p>
              <Button
                id="audit-logs-retry"
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void loadLogs()
                }}
              >
                Retry
              </Button>
            </div>
          ) : logs.length === 0 ? (
            <div
              id="audit-logs-empty"
              className="py-8 text-center text-muted-foreground"
            >
              No audit logs found.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table id="audit-logs-table" className="w-full text-sm">
                <TableHeader>
                  <TableRow>
                    <TableHead>Timestamp</TableHead>
                    <TableHead>Action</TableHead>
                    <TableHead>User ID</TableHead>
                    <TableHead>Resource Type</TableHead>
                    <TableHead>Resource ID</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Severity</TableHead>
                    <TableHead>Details</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {logs.map((log) => (
                    <TableRow key={log.id} id={`audit-log-row-${log.id}`}>
                      <TableCell className="whitespace-nowrap">
                        {formatTimestamp(log.timestamp)}
                      </TableCell>
                      <TableCell>{resolveAction(log)}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {log.userId ?? '—'}
                      </TableCell>
                      <TableCell>
                        {log.resource?.type ?? log.resourceType ?? '—'}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {log.resource?.id ?? log.resourceId ?? '—'}
                      </TableCell>
                      <TableCell>{log.status ?? '—'}</TableCell>
                      <TableCell>{log.severity ?? '—'}</TableCell>
                      <TableCell className="max-w-xs break-words font-mono text-xs">
                        {formatMetadata(log.metadata)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </table>
            </div>
          )}

          <div
            id="audit-pagination"
            className="mt-4 flex flex-col gap-3 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <label htmlFor="audit-page-size">Rows per page</label>
              <select
                id="audit-page-size"
                value={limit}
                onChange={(e) => handlePageSizeChange(Number(e.target.value))}
                className="rounded-none border border-input bg-background px-2 py-1 text-sm text-foreground"
              >
                {PAGE_SIZE_OPTIONS.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <span
                id="audit-pagination-summary"
                className="text-sm text-muted-foreground"
              >
                Showing {firstRow}–{lastRow} of {total} · Page {currentPage} of{' '}
                {totalPages}
              </span>
              <Button
                id="audit-prev-page"
                type="button"
                variant="outline"
                size="sm"
                onClick={handlePreviousPage}
                disabled={loading || offset <= 0}
              >
                Previous page
              </Button>
              <Button
                id="audit-next-page"
                type="button"
                variant="outline"
                size="sm"
                onClick={handleNextPage}
                disabled={loading || !pagination.hasMore}
              >
                Next page
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
