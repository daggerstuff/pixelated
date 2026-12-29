import { useEffect, useMemo, useState } from 'react'

import type { SecurityLevel } from '../../hooks/useSecurity'
import type { Message } from '../../types/chat'

let fallbackAnalyticsId = 0

// Dynamic FHE imports
async function loadFHE() {
  const [fheService, fheAnalytics] = await Promise.all([
    import('../../lib/fhe').then((m) => m.fheService),
    import('../../lib/fhe/analytics').then((m) => ({
      AnalyticsType: m.AnalyticsType,
      fheAnalytics: m.fheAnalytics,
    })),
  ])
  return { fheService, ...fheAnalytics }
}

// Temporary type definition for AnalyticsType
enum AnalyticsType {
  SENTIMENT_TREND = 'sentiment_trend',
  TOPIC_CLUSTERING = 'topic_clustering',
  RISK_ASSESSMENT = 'risk_assessment',
  INTERVENTION_EFFECTIVENESS = 'intervention_effectiveness',
  EMOTIONAL_PATTERNS = 'emotional_patterns',
}
import React from 'react'

import {
  IconAlertTriangle,
  IconBarChart,
  IconLineChart,
  IconLock,
  IconPieChart,
  IconRefresh,
} from './icons'

enum EncryptionMode {
  NONE = 'none',
  STANDARD = 'standard',
  HIPAA = 'hipaa',
  FHE = 'fhe',
}

interface AnalyticsItem {
  type: AnalyticsType
  data: AnalyticsData
  isEncrypted?: boolean
}

interface AnalyticsData {
  sentimentData?: SentimentItem[]
  topicData?: TopicItem[]
  riskData?: RiskItem[]
  interventionData?: InterventionItem[]
  windowResults?: EmotionalPatternItem[]
  userMessageCount?: number
  messageCount?: number
  exchangeCount?: number
  processedCount?: number
  errorCount?: number
}

interface SentimentItem {
  messageIndex: number
  sentiment?: number
}

interface TopicItem {
  topic: string
  weight: number
}

interface RiskItem {
  type: string
  score: number
}

interface InterventionItem {
  type: string
  effectiveness: number
}

interface EmotionalPatternItem {
  emotion: string
  values: number[]
}

interface AnalyticsDashboardProps {
  messages: Message[]
  securityLevel: SecurityLevel
  encryptionEnabled: boolean
  scenario: string
}

// Bounded section 2.1 chart-mark palette for the emotional-patterns
// scatter: six categorical emotion series whose identity must read at
// a glance. Defined once; both the scatter points and the legend
// swatches reference it. Chart chrome stays on the neutral ramp.
const EMOTION_COLORS = {
  anger: 'bg-red-500',
  sadness: 'bg-blue-500',
  fear: 'bg-purple-500',
  joy: 'bg-green-500',
  surprise: 'bg-yellow-500',
  disgust: 'bg-orange-500',
} as const

export default function AnalyticsDashboard({
  messages,
  securityLevel,
  encryptionEnabled,
  scenario,
}: AnalyticsDashboardProps) {
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [analyticsData, setAnalyticsData] = useState<AnalyticsItem[]>([])
  const [activeTab, setActiveTab] = useState<AnalyticsType>(
    AnalyticsType.SENTIMENT_TREND,
  )
  const [refreshInterval] = useState<number | null>(30000)
  const [fheInitialized, setFheInitialized] = useState(false)

  const showPrivacyWarning = useMemo(() => {
    return !encryptionEnabled || securityLevel === 'standard'
  }, [encryptionEnabled, securityLevel])

  useEffect(() => {
    if (messages.length === 0) {
      return
    }

    const initFHE = async () => {
      try {
        // Dynamically load FHE services
        const { fheService, fheAnalytics } = await loadFHE()

        const encryptionMode =
          securityLevel === 'maximum'
            ? EncryptionMode.FHE
            : securityLevel === 'hipaa'
              ? EncryptionMode.HIPAA
              : EncryptionMode.STANDARD

        await fheService.initialize({
          mode: encryptionEnabled ? encryptionMode : EncryptionMode.NONE,
          keySize: 2048,
          securityLevel: 'tc128',
        })

        await fheAnalytics.initialize()

        setFheInitialized(true)
      } catch (error: unknown) {
        setError('Failed to initialize FHE system')
        console.error('FHE initialization error:', error)
      }
    }

    void initFHE()
  }, [securityLevel, encryptionEnabled, messages.length])

  const generateId = () => {
    return `id-${++fallbackAnalyticsId}`
  }

  // Load analytics data
  const loadAnalytics = React.useCallback(async () => {
    if (!fheInitialized || messages.length === 0) {
      return
    }

    setIsLoading(true)
    setError(null)

    try {
      // Dynamically load FHE analytics
      const { fheAnalytics } = await loadFHE()

      // Create configuration based on security level
      const config = {
        encryptResults: securityLevel === 'maximum', // Keep results encrypted for maximum security
        timeWindow: {
          startTime: 0,
          endTime: Date.now(),
        },
      }

      // Get analytics data
      const results = await fheAnalytics.createAnalyticsDashboard(
        messages.map((msg) => ({
          id: generateId(),
          role: msg.role,
          content: msg.content,
          timestamp: msg.timestamp
            ? new Date(msg.timestamp).getTime()
            : Date.now(),
        })),
        config,
      )

      // Decrypt results if needed
      const processedResults = await Promise.all(
        results.map(async (result) => {
          if (result.isEncrypted && typeof result.data === 'string') {
            const parsedData = JSON.parse(result.data) as AnalyticsData
            return {
              ...result,
              data: parsedData,
              isEncrypted: false,
            }
          }
          return result
        }),
      )

      setAnalyticsData(processedResults)
    } catch (error: unknown) {
      console.error('Analytics error:', error)
      setError('Failed to generate analytics')
    } finally {
      setIsLoading(false)
    }
  }, [fheInitialized, messages, securityLevel])

  // Load analytics when messages or FHE initialization changes
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (fheInitialized && messages.length > 0) {
        void loadAnalytics()
      }
    }, 0)
    return () => window.clearTimeout(timer)
  }, [messages, fheInitialized, loadAnalytics])

  // Set up refresh interval
  useEffect(() => {
    if (!refreshInterval) {
      return
    }

    const intervalId = setInterval(() => {
      if (messages.length > 0 && fheInitialized) {
        void loadAnalytics()
      }
    }, refreshInterval)

    return () => {
      clearInterval(intervalId)
    }
  }, [refreshInterval, messages, fheInitialized, loadAnalytics])

  // Get the current analytics data based on active tab
  const currentAnalytics = useMemo(() => {
    return analyticsData.find((data) => data.type === activeTab)
  }, [analyticsData, activeTab])

  const renderSentimentTrend = (data: AnalyticsData) => {
    if (!data || !data.sentimentData || data.sentimentData.length === 0) {
      return (
        <div className="p-4 text-center text-muted-foreground">
          No sentiment data available
        </div>
      )
    }

    const scoredItems = data.sentimentData.filter(
      (item): item is SentimentItem & { sentiment: number } =>
        typeof item.sentiment === 'number' && Number.isFinite(item.sentiment),
    )

    if (scoredItems.length === 0) {
      return (
        <div className="p-4 text-center text-muted-foreground">
          Sentiment values unavailable
        </div>
      )
    }

    const processedTotal = (data.processedCount ?? 0) + (data.errorCount ?? 0)

    return (
      <div className="p-4">
        <h3 className="mb-2 text-lg font-medium">Sentiment Analysis</h3>
        <div className="rounded-none bg-secondary p-4">
          <div className="mb-4 flex justify-between">
            <div>
              <span className="text-sm text-muted-foreground">
                Messages Analyzed:
              </span>
              <span className="ml-2 font-medium">{data.userMessageCount}</span>
            </div>
            <div>
              <span className="text-sm text-muted-foreground">
                Processing Success Rate:
              </span>
              <span
                className={`ml-2 font-medium ${(data.errorCount ?? 0) > 0 ? 'font-medium text-foreground' : 'text-muted-foreground'}`}
              >
                {processedTotal > 0
                  ? `${Math.round(((data.processedCount ?? 0) / processedTotal) * 100)}%`
                  : '—'}
              </span>
            </div>
          </div>

          <div className="flex h-40 items-end space-x-1 rounded-none bg-card p-2">
            {scoredItems.map((item) => {
              const sentimentValue = Math.min(1, Math.max(0, item.sentiment))
              const height = `${Math.max(10, Math.round(sentimentValue * 100))}%`
              const color =
                sentimentValue > 0.7
                  ? 'bg-foreground'
                  : sentimentValue > 0.4
                    ? 'bg-primary'
                    : 'bg-muted-foreground'

              return (
                <div
                  key={`sentiment-${item.messageIndex}`}
                  className="flex-1"
                  title={`Message ${item.messageIndex + 1}`}
                >
                  <div
                    className={`${color} w-full rounded-t-sm`}
                    style={{ height }}
                  ></div>
                </div>
              )
            })}
          </div>

          <div className="mt-4 text-sm text-muted-foreground">
            <p>
              Sentiment analysis shows emotional valence across the conversation
              timeline.
            </p>
            {securityLevel === 'maximum' && (
              <p className="mt-1 flex items-center font-medium text-foreground">
                <IconLock className="mr-1 h-3 w-3" />
                Analysis performed with FHE, maintaining complete privacy
              </p>
            )}
          </div>
        </div>
      </div>
    )
  }

  const renderTopicClusters = (data: AnalyticsData) => {
    if (!data || !data.topicData || data.topicData.length === 0) {
      return (
        <div className="p-4 text-center text-muted-foreground">
          No topic data available
        </div>
      )
    }

    const sortedTopics = [...data.topicData]
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 5)

    return (
      <div className="p-4">
        <h3 className="mb-2 text-lg font-medium">Topic Distribution</h3>
        <div className="rounded-none bg-secondary p-4">
          <div className="mb-4">
            <span className="text-sm text-muted-foreground">
              Messages Analyzed:
            </span>
            <span className="ml-2 font-medium">{data.messageCount}</span>
          </div>

          <div className="space-y-2">
            {sortedTopics.map((topic) => {
              const percent = Math.round(topic.weight * 100)
              return (
                <div key={topic.topic} className="w-full">
                  <div className="mb-1 flex justify-between">
                    <span className="text-sm capitalize">{topic.topic}</span>
                    <span className="text-sm text-muted-foreground">
                      {percent}%
                    </span>
                  </div>
                  <div className="h-2.5 w-full rounded-none bg-card">
                    <div
                      className="h-2.5 rounded-none bg-primary"
                      style={{ width: `${percent}%` }}
                    ></div>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="mt-4 text-sm text-muted-foreground">
            <p>Topic analysis identifies key themes in the conversation.</p>
            {securityLevel === 'maximum' && (
              <p className="mt-1 flex items-center font-medium text-foreground">
                <IconLock className="mr-1 h-3 w-3" />
                Topic extraction performed with FHE, maintaining complete
                privacy
              </p>
            )}
          </div>
        </div>
      </div>
    )
  }

  const renderRiskAssessment = (data: AnalyticsData) => {
    if (!data || !data.riskData || data.riskData.length === 0) {
      return (
        <div className="p-4 text-center text-muted-foreground">
          No risk data available
        </div>
      )
    }

    const riskScore = Math.max(
      ...data.riskData.map((item) =>
        Number.isFinite(item.score) ? item.score : 0,
      ),
    )
    const riskLevel =
      riskScore > 0.7 ? 'High' : riskScore > 0.3 ? 'Medium' : 'Low'
    const riskColor =
      riskScore > 0.7
        ? 'text-foreground font-semibold'
        : riskScore > 0.3
          ? 'text-foreground font-medium'
          : 'text-muted-foreground'

    return (
      <div className="p-4">
        <h3 className="mb-2 text-lg font-medium">Risk Assessment</h3>
        <div className="rounded-none bg-secondary p-4">
          <div className="mb-4">
            <span className="text-sm text-muted-foreground">
              Messages Analyzed:
            </span>
            <span className="ml-2 font-medium">{data.messageCount}</span>
          </div>

          <div className="my-4 flex justify-center">
            <div className="text-center">
              <div className={`text-2xl font-bold ${riskColor}`}>
                {riskLevel}
              </div>
              <div className="mt-1 text-sm text-muted-foreground">
                Risk Level
              </div>
            </div>
          </div>

          <div className="relative mt-4 h-8 overflow-hidden rounded-none bg-card">
            <div
              className={
                riskScore > 0.7
                  ? 'bg-primary'
                  : riskScore > 0.3
                    ? 'border border-ring bg-secondary'
                    : 'border border-input bg-secondary'
              }
              style={{
                width: `${Math.round(Math.min(1, Math.max(0, riskScore)) * 100)}%`,
                height: '100%',
              }}
            ></div>
            <div
              className="absolute left-1/3 top-0 h-full w-px bg-border"
              title="Low Risk Threshold"
            ></div>
            <div
              className="absolute left-2/3 top-0 h-full w-px bg-border"
              title="Medium Risk Threshold"
            ></div>
          </div>

          <div className="mt-1 flex justify-between text-xs text-muted-foreground">
            <span>Low</span>
            <span>Medium</span>
            <span>High</span>
          </div>

          <div className="mt-4 space-y-1 text-sm">
            {data.riskData.map((item) => (
              <div key={item.type} className="flex justify-between">
                <span className="text-muted-foreground">{item.type}</span>
                <span className="font-medium text-foreground">
                  {Math.round(item.score * 100)}%
                </span>
              </div>
            ))}
          </div>

          <div className="mt-4 text-sm text-muted-foreground">
            <p>
              Risk assessment identifies potential safety concerns while
              maintaining privacy.
            </p>
            {securityLevel === 'maximum' && (
              <p className="mt-1 flex items-center font-medium text-foreground">
                <IconLock className="mr-1 h-3 w-3" />
                Assessment performed with FHE, maintaining complete privacy
              </p>
            )}
          </div>
        </div>
      </div>
    )
  }

  const renderInterventionEffectiveness = (data: AnalyticsData) => {
    if (!data || !data.interventionData || data.interventionData.length === 0) {
      return (
        <div className="p-4 text-center text-muted-foreground">
          No intervention data available
        </div>
      )
    }

    return (
      <div className="p-4">
        <h3 className="mb-2 text-lg font-medium">Intervention Effectiveness</h3>
        <div className="rounded-none bg-secondary p-4">
          <div className="mb-4">
            <span className="text-sm text-muted-foreground">
              Exchanges Analyzed:
            </span>
            <span className="ml-2 font-medium">{data.exchangeCount}</span>
          </div>

          <div className="space-y-3">
            {data.interventionData.map((intervention) => {
              const percent = Math.round(intervention.effectiveness * 100)
              return (
                <div key={intervention.type} className="w-full">
                  <div className="mb-1 flex justify-between">
                    <span className="text-sm capitalize">
                      {intervention.type}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {percent}% effective
                    </span>
                  </div>
                  <div className="h-2.5 w-full rounded-none bg-card">
                    <div
                      className={`h-2.5 rounded-none ${
                        intervention.effectiveness > 0.7
                          ? 'bg-foreground'
                          : intervention.effectiveness > 0.4
                            ? 'bg-primary'
                            : 'bg-muted-foreground'
                      }`}
                      style={{
                        width: `${percent}%`,
                      }}
                    ></div>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="mt-4 text-sm text-muted-foreground">
            <p>
              Intervention analysis shows which therapeutic approaches are most
              effective with this client.
            </p>
            {securityLevel === 'maximum' && (
              <p className="mt-1 flex items-center font-medium text-foreground">
                <IconLock className="mr-1 h-3 w-3" />
                Analysis performed with FHE, maintaining complete privacy
              </p>
            )}
          </div>
        </div>
      </div>
    )
  }

  const renderEmotionalPatterns = (data: AnalyticsData) => {
    if (!data || !data.windowResults || data.windowResults.length === 0) {
      return (
        <div className="p-4 text-center text-muted-foreground">
          No emotional pattern data available
        </div>
      )
    }

    const patterns = data.windowResults
    const emotionColor = (emotion: string) =>
      EMOTION_COLORS[emotion as keyof typeof EMOTION_COLORS] ??
      'bg-muted-foreground'

    return (
      <div className="p-4">
        <h3 className="mb-2 text-lg font-medium">Emotional Patterns</h3>
        <div className="rounded-none bg-secondary p-4">
          <div className="mb-4">
            <span className="text-sm text-muted-foreground">
              Messages Analyzed:
            </span>
            <span className="ml-2 font-medium">{data.messageCount}</span>
          </div>

          <div className="relative h-40 rounded-none border border-border bg-card p-2">
            {patterns.map((item) => (
              <div key={item.emotion} className="absolute">
                {item.values.map((value, index) => {
                  const denominator = Math.max(1, item.values.length - 1)
                  const x = `${(index / denominator) * 100}%`
                  const y = `${(1 - Math.min(1, Math.max(0, value))) * 100}%`

                  return (
                    <div
                      key={`${item.emotion}-${index}`}
                      className={`absolute ${emotionColor(item.emotion)} h-2 w-2 rounded-none`}
                      style={{ left: x, top: y }}
                      title={`${item.emotion}: ${Math.round(value * 100)}%`}
                    ></div>
                  )
                })}
              </div>
            ))}
          </div>

          <div className="mt-3 flex flex-wrap gap-3">
            {patterns.map((item) => (
              <div key={item.emotion} className="flex items-center">
                <div
                  className={`${emotionColor(item.emotion)} mr-1 h-2 w-2 rounded-none`}
                ></div>
                <span className="text-xs capitalize">{item.emotion}</span>
              </div>
            ))}
          </div>

          <div className="mt-4 text-sm text-muted-foreground">
            <p>Emotional patterns show changes in client emotions over time.</p>
            {securityLevel === 'maximum' && (
              <p className="mt-1 flex items-center font-medium text-foreground">
                <IconLock className="mr-1 h-3 w-3" />
                Analysis performed with FHE, maintaining complete privacy
              </p>
            )}
          </div>
        </div>
      </div>
    )
  }

  // Render the analytics content based on active tab
  const renderAnalyticsContent = () => {
    if (!fheInitialized) {
      return (
        <div className="p-8 text-center">
          <div className="mb-4 font-medium text-foreground">
            Initializing FHE analytics...
          </div>
          <div className="text-sm text-muted-foreground">
            This may take a moment as we set up secure homomorphic encryption.
          </div>
        </div>
      )
    }

    if (error) {
      return (
        <div className="p-8 text-center">
          <div className="mb-4 font-semibold text-foreground">{error}</div>
          <button
            onClick={loadAnalytics}
            className="rounded-none bg-primary px-4 py-2 text-primary-foreground hover:bg-accent"
          >
            Try Again
          </button>
        </div>
      )
    }

    if (isLoading) {
      return (
        <div className="p-8 text-center">
          <div className="mb-4 font-medium text-foreground">
            Generating secure analytics...
          </div>
          <div className="text-sm text-muted-foreground">
            {securityLevel === 'maximum'
              ? 'Performing homomorphic operations on encrypted data'
              : 'Processing analytics data securely'}
          </div>
        </div>
      )
    }

    if (!currentAnalytics) {
      return (
        <div className="p-8 text-center text-muted-foreground">
          No analytics data available
        </div>
      )
    }

    switch (activeTab) {
      case AnalyticsType.SENTIMENT_TREND:
        return renderSentimentTrend(currentAnalytics.data)
      case AnalyticsType.TOPIC_CLUSTERING:
        return renderTopicClusters(currentAnalytics.data)
      case AnalyticsType.RISK_ASSESSMENT:
        return renderRiskAssessment(currentAnalytics.data)
      case AnalyticsType.INTERVENTION_EFFECTIVENESS:
        return renderInterventionEffectiveness(currentAnalytics.data)
      case AnalyticsType.EMOTIONAL_PATTERNS:
        return renderEmotionalPatterns(currentAnalytics.data)
      default:
        return (
          <div className="p-4 text-muted-foreground">
            Select an analytics view
          </div>
        )
    }
  }

  if (messages.length === 0) {
    return (
      <div
        className="overflow-hidden rounded-none border border-border bg-background text-foreground"
        id="analytics-dashboard-empty"
      >
        <div className="flex items-center justify-between border-b border-border bg-secondary p-3">
          <h2 className="text-lg font-medium">Therapy Analytics</h2>
        </div>
        <div className="p-8 text-center">
          <div className="mb-2 font-medium text-foreground">
            Analytics data unavailable
          </div>
          <p className="text-sm text-muted-foreground">
            No session messages are available to analyze. Analytics will appear
            here once there is a transcript to evaluate.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="overflow-hidden rounded-none border border-border bg-background text-foreground">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border bg-secondary p-3">
        <h2 className="text-lg font-medium">Therapy Analytics</h2>
        <div className="flex items-center space-x-2">
          {securityLevel === 'maximum' && (
            <span className="flex items-center rounded-none border border-border bg-secondary px-2 py-1 text-xs font-medium text-foreground">
              <IconLock className="mr-1 h-3 w-3" />
              FHE Secured
            </span>
          )}
          <button
            onClick={loadAnalytics}
            className="rounded-none p-1 transition-colors hover:bg-accent"
            title="Refresh Analytics"
          >
            <IconRefresh className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Privacy warning */}
      {showPrivacyWarning && (
        <div className="flex items-start rounded-none border-l-4 border-ring bg-secondary px-3 py-2 text-sm font-medium text-foreground">
          <IconAlertTriangle className="mr-2 mt-0.5 h-4 w-4 flex-shrink-0" />

          <div>
            <strong>Privacy Notice:</strong> Analytics are not fully encrypted.
            Consider enabling maximum security level for complete privacy
            protection.
          </div>
        </div>
      )}

      {/* Analytics tabs */}
      <div className="border-b border-border bg-secondary">
        <div className="flex overflow-x-auto">
          <button
            className={`px-4 py-2 text-sm font-medium ${
              activeTab === AnalyticsType.SENTIMENT_TREND
                ? 'border-b-2 border-foreground text-foreground'
                : 'text-muted-foreground transition-colors hover:text-foreground'
            }`}
            onClick={() => setActiveTab(AnalyticsType.SENTIMENT_TREND)}
          >
            <span className="flex items-center">
              <IconLineChart className="mr-1 h-4 w-4" />
              Sentiment Trend
            </span>
          </button>

          <button
            className={`px-4 py-2 text-sm font-medium ${
              activeTab === AnalyticsType.TOPIC_CLUSTERING
                ? 'border-b-2 border-foreground text-foreground'
                : 'text-muted-foreground transition-colors hover:text-foreground'
            }`}
            onClick={() => setActiveTab(AnalyticsType.TOPIC_CLUSTERING)}
          >
            <span className="flex items-center">
              <IconPieChart className="mr-1 h-4 w-4" />
              Topic Clustering
            </span>
          </button>

          <button
            className={`px-4 py-2 text-sm font-medium ${
              activeTab === AnalyticsType.EMOTIONAL_PATTERNS
                ? 'border-b-2 border-foreground text-foreground'
                : 'text-muted-foreground transition-colors hover:text-foreground'
            }`}
            onClick={() => setActiveTab(AnalyticsType.EMOTIONAL_PATTERNS)}
          >
            <span className="flex items-center">
              <IconLineChart className="mr-1 h-4 w-4" />
              Emotional Patterns
            </span>
          </button>

          <button
            className={`px-4 py-2 text-sm font-medium ${
              activeTab === AnalyticsType.INTERVENTION_EFFECTIVENESS
                ? 'border-b-2 border-foreground text-foreground'
                : 'text-muted-foreground transition-colors hover:text-foreground'
            }`}
            onClick={() =>
              setActiveTab(AnalyticsType.INTERVENTION_EFFECTIVENESS)
            }
          >
            <span className="flex items-center">
              <IconBarChart className="mr-1 h-4 w-4" />
              Intervention Effectiveness
            </span>
          </button>

          <button
            className={`px-4 py-2 text-sm font-medium ${
              activeTab === AnalyticsType.RISK_ASSESSMENT
                ? 'border-b-2 border-foreground text-foreground'
                : 'text-muted-foreground transition-colors hover:text-foreground'
            }`}
            onClick={() => setActiveTab(AnalyticsType.RISK_ASSESSMENT)}
          >
            <span className="flex items-center">
              <IconAlertTriangle className="mr-1 h-4 w-4" />
              Risk Assessmen
            </span>
          </button>
        </div>
      </div>

      {/* Analytics content */}
      <div className="min-h-[300px]">{renderAnalyticsContent()}</div>

      {/* Footer */}
      <div className="flex justify-between border-t border-border bg-secondary p-2 text-xs text-muted-foreground">
        <div>
          {scenario ? `Analysis for ${scenario} scenario` : 'All client data'}
        </div>
        <div>
          {messages.length > 0
            ? `${messages.filter((m) => m.role === 'user').length} client messages analyzed`
            : 'No messages available'}
        </div>
      </div>
    </div>
  )
}
