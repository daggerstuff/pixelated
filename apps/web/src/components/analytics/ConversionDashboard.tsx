import { useState, useEffect, useMemo, useCallback } from 'react'

import { Button } from '@/components/ui/button/index'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card/index'
import { IconRefresh, IconDownload, IconFilter } from '@/components/ui/icons'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AnalyticsEventType, AnalyticsService } from '@/lib/analytics'

// Types
interface ConversionEvent {
  conversionId: string
  value?: number
  timestamp: number
  path?: string
  source?: string
  // Additional optional properties for conversion events
  category?: string
  userId?: string
  metadata?: Record<string, string | number | boolean>
  tags?: string[]
  deviceInfo?: {
    type: string
    browser: string
    os: string
  }
}

export function ConversionDashboard() {
  const [period, setPeriod] = useState<'daily' | 'weekly' | 'monthly'>('weekly')
  const [filter, setFilter] = useState<string>('all')
  const [isLoading, setIsLoading] = useState(true)
  const [conversionEvents, setConversionEvents] = useState<ConversionEvent[]>(
    [],
  )
  const [activeTab, setActiveTab] = useState('overview')
  const [now] = useState(() => Date.now())

  const analytics = AnalyticsService.getInstance()

  // Define loadConversionData function
  const loadConversionData = useCallback(async () => {
    setIsLoading(true)
    try {
      // In a real implementation, this would fetch from an API
      // Here we're getting data from the AnalyticsService
      const events = analytics
        .getEvents()
        .filter(
          (event) => event.eventType === AnalyticsEventType.CONVERSION_EVENT,
        )

      // Transform to our expected format
      const conversions = events.map((event) => ({
        conversionId: event.data['conversionId'],
        value: event.data['value'],
        timestamp: event.timestamp,
        path: event.data['path'],
        source: event.data['source'],
        ...event.data,
      }))

      // Apply filter if needed
      const filtered =
        filter === 'all'
          ? conversions
          : conversions.filter((c) => {
              const val = c.conversionId
              const strVal =
                typeof val === 'string' ||
                typeof val === 'number' ||
                typeof val === 'boolean'
                  ? String(val)
                  : ''
              return strVal === filter
            })

      setConversionEvents(filtered as ConversionEvent[])
    } catch (error: unknown) {
      console.error('Failed to load conversion data', error)
    } finally {
      setIsLoading(false)
    }
  }, [analytics, filter])

  // Load conversion data
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadConversionData()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [loadConversionData])

  // Calculate summary metrics
  const summaryData = useMemo(() => {
    // Group by conversion ID
    const conversionTypes = {} as Record<string, ConversionEvent[]>
    conversionEvents.forEach((event) => {
      conversionTypes[event.conversionId] ??= []
      conversionTypes[event.conversionId].push(event)
    })

    // Generate summary for each conversion type
    return Object.entries(conversionTypes).map(([id, events]) => {
      const totalValue = events.reduce(
        (sum, event) => sum + (event.value ?? 0),
        0,
      )

      // Calculate trend (last 7 days)
      const oneDay = 24 * 60 * 60 * 1000
      const trend = Array(7)
        .fill(0)
        .map((_, i) => {
          const dayStart = now - (6 - i) * oneDay
          const dayEnd = dayStart + oneDay
          return events.filter(
            (e) => e.timestamp >= dayStart && e.timestamp < dayEnd,
          ).length
        })

      return {
        id,
        count: events.length,
        totalValue,
        trend,
      }
    })
  }, [conversionEvents, now])

  // Calculate sources breakdown
  const sourceData = useMemo(() => {
    const sources = {} as Record<string, { count: number; value: number }>

    conversionEvents.forEach((event) => {
      const source = event.source ?? 'direct'
      sources[source] ??= { count: 0, value: 0 }
      sources[source].count++
      sources[source].value += event.value ?? 0
    })

    const totalCount = conversionEvents.length

    return Object.entries(sources).map(([source, data]) => ({
      source,
      count: data.count,
      value: data.value,
      percentage: (data.count / totalCount) * 100,
    }))
  }, [conversionEvents])

  // Calculate pages breakdown
  const pageData = useMemo(() => {
    const pages = {} as Record<string, { count: number; value: number }>

    conversionEvents.forEach((event) => {
      const path = event.path ?? '(not set)'
      pages[path] ??= { count: 0, value: 0 }
      pages[path].count++
      pages[path].value += event.value ?? 0
    })

    return Object.entries(pages).map(([path, data]) => ({
      path,
      count: data.count,
      value: data.value,
    }))
  }, [conversionEvents])

  // Aggregate real recorded events into the selected period buckets.
  const timeChartData = useMemo(() => {
    const buckets: Array<{ label: string; start: number; end: number }> = []
    const nowDate = new Date(now)

    if (period === 'daily') {
      for (let i = 0; i < 7; i++) {
        const date = new Date(now)
        date.setDate(nowDate.getDate() - (6 - i))
        date.setHours(0, 0, 0, 0)
        const start = date.getTime()
        buckets.push({
          label: date.toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
          }),
          start,
          end: start + 24 * 60 * 60 * 1000,
        })
      }
    } else if (period === 'weekly') {
      for (let i = 0; i < 6; i++) {
        const date = new Date(now)
        date.setDate(nowDate.getDate() - (5 - i) * 7)
        date.setHours(0, 0, 0, 0)
        const start = date.getTime()
        buckets.push({
          label: `Week ${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`,
          start,
          end: start + 7 * 24 * 60 * 60 * 1000,
        })
      }
    } else {
      for (let i = 0; i < 6; i++) {
        const date = new Date(now)
        date.setMonth(nowDate.getMonth() - (5 - i))
        date.setDate(1)
        date.setHours(0, 0, 0, 0)
        const start = date.getTime()
        const next = new Date(date)
        next.setMonth(date.getMonth() + 1)
        buckets.push({
          label: date.toLocaleDateString('en-US', { month: 'short' }),
          start,
          end: next.getTime(),
        })
      }
    }

    return {
      labels: buckets.map((bucket) => bucket.label),
      counts: buckets.map(
        (bucket) =>
          conversionEvents.filter(
            (event) =>
              event.timestamp >= bucket.start && event.timestamp < bucket.end,
          ).length,
      ),
    }
  }, [conversionEvents, now, period])

  // Export data as CSV
  const exportToCsv = () => {
    if (conversionEvents.length === 0) {
      return
    }

    // Create CSV content
    const headers = ['Conversion ID', 'Value', 'Timestamp', 'Source', 'Path']
    const csvRows = [
      headers.join(','),
      ...conversionEvents.map((event) =>
        [
          event.conversionId,
          event.value ?? 0,
          new Date(event.timestamp).toISOString(),
          event.source ?? 'direct',
          event.path ?? '(not set)',
        ].join(','),
      ),
    ]

    // Create and download file
    const csvContent = csvRows.join('\n')
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.setAttribute('href', url)
    link.setAttribute('download', `conversions-${new Date().toISOString()}.csv`)
    link.click()
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <div>
            <CardTitle className="text-xl font-bold">
              Conversion Tracking
            </CardTitle>
            <CardDescription>
              Track and analyze conversion events across your application
            </CardDescription>
          </div>
          <div className="flex space-x-2">
            <Button
              variant="outline"
              size="sm"
              onClick={loadConversionData}
              disabled={isLoading}
            >
              <IconRefresh className="mr-2 h-4 w-4" />
              Refresh
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={exportToCsv}
              disabled={isLoading || conversionEvents.length === 0}
            >
              <IconDownload className="mr-2 h-4 w-4" />
              Export
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <div className="mb-6 flex flex-col justify-between gap-4 md:flex-row">
            <div className="flex items-center space-x-4">
              <div className="flex items-center space-x-2">
                <IconFilter className="h-4 w-4 text-muted-foreground" />

                <span className="text-sm text-muted-foreground">Filter:</span>
              </div>
              <Select value={filter} onValueChange={setFilter}>
                <SelectTrigger className="w-[180px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Conversions</SelectItem>
                  <SelectItem value="signup">Signup</SelectItem>
                  <SelectItem value="purchase">Purchase</SelectItem>
                  <SelectItem value="download">Download</SelectItem>
                  <SelectItem value="contact">Contact</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex space-x-2">
              <Button
                variant={period === 'daily' ? 'default' : 'outline'}
                size="sm"
                onClick={() => setPeriod('daily')}
              >
                Daily
              </Button>
              <Button
                variant={period === 'weekly' ? 'default' : 'outline'}
                size="sm"
                onClick={() => setPeriod('weekly')}
              >
                Weekly
              </Button>
              <Button
                variant={period === 'monthly' ? 'default' : 'outline'}
                size="sm"
                onClick={() => setPeriod('monthly')}
              >
                Monthly
              </Button>
            </div>
          </div>

          {isLoading ? (
            <div className="flex h-64 items-center justify-center">
              <div className="h-12 w-12 animate-spin rounded-full border-b-2 border-t-2 border-primary"></div>
            </div>
          ) : (
            <Tabs
              defaultValue="overview"
              value={activeTab}
              onValueChange={setActiveTab}
            >
              <TabsList className="mb-6">
                <TabsTrigger value="overview">Overview</TabsTrigger>
                <TabsTrigger value="sources">Traffic Sources</TabsTrigger>
                <TabsTrigger value="pages">Pages</TabsTrigger>
                <TabsTrigger value="events">Event Log</TabsTrigger>
              </TabsList>

              <TabsContent value="overview" className="space-y-4">
                <div className="mb-8 grid grid-cols-1 gap-4 md:grid-cols-3">
                  {summaryData.length > 0 ? (
                    summaryData.map((summary) => (
                      <Card key={summary.id}>
                        <CardHeader className="pb-2">
                          <CardTitle className="text-lg capitalize">
                            {summary.id}
                          </CardTitle>
                        </CardHeader>
                        <CardContent>
                          <div className="space-y-2">
                            <div className="flex justify-between">
                              <span className="text-sm text-muted-foreground">
                                Count:
                              </span>
                              <span className="font-semibold">
                                {summary.count}
                              </span>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-sm text-muted-foreground">
                                Value:
                              </span>
                              <span className="font-semibold">
                                ${summary.totalValue.toFixed(2)}
                              </span>
                            </div>
                            <div className="mt-2">
                              <div className="mb-1 text-sm text-muted-foreground">
                                Last 7 days:
                              </div>
                              <div className="flex h-8 items-end space-x-1">
                                {summary.trend.map((value, i) => (
                                  <div
                                    key={`trend-${summary.id}-${i}-${value}`}
                                    className="w-full rounded-none bg-primary"
                                    style={{
                                      height: `${Math.max(20, (value / Math.max(...summary.trend)) * 100)}%`,
                                      minHeight: '4px',
                                    }}
                                  ></div>
                                ))}
                              </div>
                            </div>
                          </div>
                        </CardContent>
                      </Card>
                    ))
                  ) : (
                    <Card className="col-span-3">
                      <CardContent className="py-6">
                        <p className="text-center text-muted-foreground">
                          No conversion data available for the selected filters.
                        </p>
                      </CardContent>
                    </Card>
                  )}
                </div>

                <Card>
                  <CardHeader>
                    <CardTitle>Conversions Over Time</CardTitle>
                  </CardHeader>
                  <CardContent>
                    {conversionEvents.length === 0 ? (
                      <p
                        id="conversion-time-series-empty"
                        className="py-8 text-center text-muted-foreground"
                      >
                        No conversion time series data available for the
                        selected period.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {timeChartData.labels.map((label, index) => {
                          const count = timeChartData.counts[index] ?? 0
                          const maxCount = Math.max(1, ...timeChartData.counts)
                          return (
                            <div
                              key={`${label}-${index}`}
                              className="flex items-center gap-3 text-sm"
                            >
                              <span className="w-28 shrink-0 text-muted-foreground">
                                {label}
                              </span>
                              <div className="h-2.5 flex-1 rounded-none bg-secondary">
                                <div
                                  className="h-2.5 rounded-none bg-primary"
                                  style={{
                                    width: `${(count / maxCount) * 100}%`,
                                  }}
                                ></div>
                              </div>
                              <span className="w-8 text-right font-medium text-foreground">
                                {count}
                              </span>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle>Conversion Types Distribution</CardTitle>
                  </CardHeader>
                  <CardContent>
                    {summaryData.length === 0 ? (
                      <p
                        id="conversion-types-empty"
                        className="py-8 text-center text-muted-foreground"
                      >
                        No conversion types available for the selected filters.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {summaryData.map((item) => (
                          <div
                            key={item.id}
                            className="flex items-center justify-between text-sm"
                          >
                            <span className="capitalize text-foreground">
                              {item.id}
                            </span>
                            <span className="font-medium text-foreground">
                              {item.count}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>
              </TabsContent>

              <TabsContent value="sources" className="space-y-4">
                <Card>
                  <CardHeader>
                    <CardTitle>Traffic Sources</CardTitle>
                    <CardDescription>
                      Conversion breakdown by traffic source
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {sourceData.length > 0 ? (
                      <div className="relative overflow-x-auto">
                        <table className="w-full text-left text-sm text-muted-foreground">
                          <thead className="bg-secondary text-xs uppercase text-foreground">
                            <tr>
                              <th scope="col" className="px-6 py-3">
                                Source
                              </th>
                              <th scope="col" className="px-6 py-3">
                                Conversions
                              </th>
                              <th scope="col" className="px-6 py-3">
                                Value
                              </th>
                              <th scope="col" className="px-6 py-3">
                                Percentage
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {sourceData.map((source) => (
                              <tr
                                key={source.source}
                                className="border-b border-border bg-card"
                              >
                                <td className="whitespace-nowrap px-6 py-4 font-medium text-foreground">
                                  {source.source}
                                </td>
                                <td className="px-6 py-4">{source.count}</td>
                                <td className="px-6 py-4">
                                  ${source.value.toFixed(2)}
                                </td>
                                <td className="px-6 py-4">
                                  <div className="flex items-center">
                                    <span className="mr-2">
                                      {source.percentage.toFixed(1)}%
                                    </span>
                                    <div className="h-2.5 w-full rounded-none bg-secondary">
                                      <div
                                        className="h-2.5 rounded-none bg-primary"
                                        style={{
                                          width: `${source.percentage}%`,
                                        }}
                                      ></div>
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="py-4 text-center text-muted-foreground">
                        No source data available for the selected filters.
                      </p>
                    )}
                  </CardContent>
                </Card>
              </TabsContent>

              <TabsContent value="pages" className="space-y-4">
                <Card>
                  <CardHeader>
                    <CardTitle>Page Performance</CardTitle>
                    <CardDescription>
                      Conversion metrics by page
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {pageData.length > 0 ? (
                      <div className="relative overflow-x-auto">
                        <table className="w-full text-left text-sm text-muted-foreground">
                          <thead className="bg-secondary text-xs uppercase text-foreground">
                            <tr>
                              <th scope="col" className="px-6 py-3">
                                Page
                              </th>
                              <th scope="col" className="px-6 py-3">
                                Conversions
                              </th>
                              <th scope="col" className="px-6 py-3">
                                Value
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {pageData.map((page) => (
                              <tr
                                key={page.path}
                                className="border-b border-border bg-card"
                              >
                                <td className="whitespace-nowrap px-6 py-4 font-medium text-foreground">
                                  {page.path}
                                </td>
                                <td className="px-6 py-4">{page.count}</td>
                                <td className="px-6 py-4">
                                  ${page.value.toFixed(2)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="py-4 text-center text-muted-foreground">
                        No page data available for the selected filters.
                      </p>
                    )}
                  </CardContent>
                </Card>
              </TabsContent>

              <TabsContent value="events" className="space-y-4">
                <Card>
                  <CardHeader>
                    <CardTitle>Event Log</CardTitle>
                    <CardDescription>
                      Detailed log of conversion events
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {conversionEvents.length > 0 ? (
                      <div className="relative overflow-x-auto">
                        <table className="w-full text-left text-sm text-muted-foreground">
                          <thead className="bg-secondary text-xs uppercase text-foreground">
                            <tr>
                              <th scope="col" className="px-6 py-3">
                                Timestamp
                              </th>
                              <th scope="col" className="px-6 py-3">
                                Type
                              </th>
                              <th scope="col" className="px-6 py-3">
                                Value
                              </th>
                              <th scope="col" className="px-6 py-3">
                                Source
                              </th>
                              <th scope="col" className="px-6 py-3">
                                Page
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {conversionEvents.map((event) => (
                              <tr
                                key={`event-${event.conversionId}-${event.timestamp}`}
                                className="border-b border-border bg-card"
                              >
                                <td className="px-6 py-4">
                                  {new Date(event.timestamp).toLocaleString()}
                                </td>
                                <td className="px-6 py-4 font-medium text-foreground">
                                  {event.conversionId}
                                </td>
                                <td className="px-6 py-4">
                                  {event.value
                                    ? `$${event.value.toFixed(2)}`
                                    : '-'}
                                </td>
                                <td className="px-6 py-4">
                                  {event.source ?? 'direct'}
                                </td>
                                <td className="px-6 py-4">
                                  {event.path ?? '(not set)'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="py-4 text-center text-muted-foreground">
                        No events available for the selected filters.
                      </p>
                    )}
                  </CardContent>
                </Card>
              </TabsContent>
            </Tabs>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
