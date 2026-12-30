import { useEffect, useState } from 'react'
import { z } from 'zod'

const count = z.number().int().nonnegative()

const analyticsResponse = z.object({
  range: z.object({ startDate: z.string(), endDate: z.string() }),
  cohort: z.object({
    sessionCount: count,
    completedSessionCount: count,
    messageCount: count,
    feedbackCount: count,
    retryCount: count,
    daily: z.array(
      z.object({
        cohortDay: z.string(),
        sessionCount: count,
        completedSessionCount: count,
        messageCount: count,
        feedbackCount: count,
        retryCount: count,
      }),
    ),
  }),
  bias: z.object({ totalAnalyses: count, activeAlerts: count }),
})

const clinicalResponse = z.object({
  latestRun: z
    .object({
      status: z.enum(['queued', 'running', 'succeeded', 'failed']),
      sessionCount: count,
      scoredCount: count,
      failedCount: count,
      aggregate: z
        .object({
          meanValidityScore: z.number().min(0).max(1).nullable(),
          classificationCounts: z
            .object({
              accepted: count,
              annotation_needed: count,
              excluded: count,
            })
            .transform((counts) => ({
              accepted: counts.accepted,
              annotationNeeded: counts.annotation_needed,
              excluded: counts.excluded,
            })),
        })
        .nullable(),
    })
    .nullable(),
})

type LoadState<T> =
  | { state: 'loading' | 'unavailable' | 'unauthorized' | 'forbidden' }
  | { state: 'ready'; data: T }

function useWorkspaceMetrics<T>(endpoint: string, schema: z.ZodType<T>) {
  const [result, setResult] = useState<LoadState<T>>({ state: 'loading' })

  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(10_000),
    ])

    const load = async () => {
      try {
        const response = await fetch(endpoint, {
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
          signal,
        })
        if (response.status === 401 || response.status === 403) {
          setResult({
            state: response.status === 401 ? 'unauthorized' : 'forbidden',
          })
          return
        }
        if (!response.ok) {
          setResult({ state: 'unavailable' })
          return
        }
        const parsed = schema.safeParse(await response.json())
        setResult(
          parsed.success
            ? { state: 'ready', data: parsed.data }
            : { state: 'unavailable' },
        )
      } catch {
        if (!controller.signal.aborted) setResult({ state: 'unavailable' })
      }
    }

    void load()
    return () => controller.abort()
  }, [endpoint, schema])

  return result
}

function MetricStatus({
  state,
  label,
}: {
  state: Exclude<LoadState<never>['state'], 'ready'>
  label: string
}) {
  const messages = {
    loading: `Loading ${label.toLowerCase()}…`,
    unavailable: `${label} is temporarily unavailable.`,
    unauthorized: `Sign in again to view ${label.toLowerCase()}.`,
    forbidden: `You do not have access to ${label.toLowerCase()}.`,
  }

  return <p role="status">{messages[state]}</p>
}

function MetricList({ metrics }: { metrics: [string, number | string][] }) {
  return (
    <dl className="grid grid-cols-2 gap-3 md:grid-cols-3">
      {metrics.map(([label, value]) => (
        <div
          key={label}
          className="rounded-lg border border-border bg-card p-4"
        >
          <dt className="text-sm text-muted-foreground">{label}</dt>
          <dd className="mt-1 text-2xl font-semibold tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

export function WorkspaceAnalytics() {
  const result = useWorkspaceMetrics(
    '/api/analytics/dashboard',
    analyticsResponse,
  )
  if (result.state !== 'ready') {
    return <MetricStatus state={result.state} label="Analytics data" />
  }

  const { range, cohort, bias } = result.data
  const counts: [string, number][] = [
    ['Sessions', cohort.sessionCount],
    ['Completed sessions', cohort.completedSessionCount],
    ['Messages', cohort.messageCount],
    ['Feedback entries', cohort.feedbackCount],
    ['Retries', cohort.retryCount],
    ['Bias analyses', bias.totalAnalyses],
    ['Active bias alerts', bias.activeAlerts],
  ]
  const activity = cohort.daily.filter(
    (day) =>
      day.sessionCount ||
      day.completedSessionCount ||
      day.messageCount ||
      day.feedbackCount ||
      day.retryCount,
  )

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        <time dateTime={range.startDate}>{range.startDate}</time>
        {' to '}
        <time dateTime={range.endDate}>{range.endDate}</time>
      </p>
      <MetricList metrics={counts} />
      {!counts.some(([, value]) => value > 0) && (
        <p role="status">No analytics activity recorded for this period.</p>
      )}
      {activity.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <caption className="mb-2 text-left font-semibold">
              Daily training activity
            </caption>
            <thead>
              <tr className="border-b border-border">
                {[
                  'Date',
                  'Sessions',
                  'Completed',
                  'Messages',
                  'Feedback',
                  'Retries',
                ].map((column) => (
                  <th key={column} scope="col" className="px-2 py-2">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {activity.map((day) => (
                <tr
                  key={day.cohortDay}
                  className="border-b border-border tabular-nums"
                >
                  <th scope="row" className="whitespace-nowrap px-2 py-2">
                    <time dateTime={day.cohortDay}>{day.cohortDay}</time>
                  </th>
                  <td className="px-2 py-2">{day.sessionCount}</td>
                  <td className="px-2 py-2">{day.completedSessionCount}</td>
                  <td className="px-2 py-2">{day.messageCount}</td>
                  <td className="px-2 py-2">{day.feedbackCount}</td>
                  <td className="px-2 py-2">{day.retryCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

const runStatuses = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Completed',
  failed: 'Failed',
}

export function WorkspaceClinicalValidity() {
  const result = useWorkspaceMetrics(
    '/api/dashboard/clinical-validity',
    clinicalResponse,
  )
  if (result.state !== 'ready') {
    return <MetricStatus state={result.state} label="Clinical validity data" />
  }

  const { latestRun } = result.data
  if (latestRun === null) {
    return <p role="status">No clinical validity runs for this workspace.</p>
  }

  const metrics: [string, number | string][] = [
    ['Sessions in run', latestRun.sessionCount],
    ['Sessions scored', latestRun.scoredCount],
    ['Scoring errors', latestRun.failedCount],
  ]
  const aggregate = latestRun.aggregate
  if (aggregate) {
    if (aggregate.meanValidityScore !== null) {
      metrics.push(['Mean validity score (0–1)', aggregate.meanValidityScore])
    }
    const { accepted, annotationNeeded, excluded } =
      aggregate.classificationCounts
    metrics.push(
      ['Accepted', accepted],
      ['Needs annotation', annotationNeeded],
      ['Excluded', excluded],
    )
  }

  return (
    <div className="space-y-4">
      <p role="status">Run status: {runStatuses[latestRun.status]}</p>
      <MetricList metrics={metrics} />
    </div>
  )
}
