import { useState, useEffect, useMemo, useCallback } from 'react'
import type { FC } from 'react'

// Performance optimization: Extract static mapping to module level to avoid recreation
const EMOTION_COLORS: Record<string, string> = {
  joy: '#FFC107',
  anxiety: '#F44336',
  calm: '#4CAF50',
  excitement: '#FF9800',
  sadness: '#2196F3',
  anger: '#F44336',
}

const getEmotionColor = (emotion: string): string => {
  return EMOTION_COLORS[emotion] ?? '#9E9E9E'
}

interface EmotionPoint {
  id: string
  timestamp: string
  valence: number
  arousal: number
  dominance: number
  emotion: string
  confidence: number | null
}

interface DimensionalEmotionsApiResponse {
  data?: Array<{
    timestamp: number
    dimensions: {
      valence: number
      arousal: number
      dominance: number
    }
    mappedEmotion?: string
  }>
  meta?: {
    available?: boolean
  }
}

interface EmotionDimensionalAnalysisProps {
  userId: string
  className?: string
}

const EmotionDimensionalAnalysis: FC<EmotionDimensionalAnalysisProps> = ({
  userId,
  className,
}) => {
  const [emotionData, setEmotionData] = useState<EmotionPoint[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [unavailable, setUnavailable] = useState(false)
  const [selectedDimensions, setSelectedDimensions] = useState({
    valence: true,
    arousal: true,
    dominance: false,
  })

  useEffect(() => {
    const controller = new AbortController()

    const loadEmotionData = async () => {
      setIsLoading(true)
      setUnavailable(false)

      try {
        const params = new URLSearchParams({ clientId: userId, limit: '100' })
        const response = await fetch(
          `/api/emotions/dimensional?${params.toString()}`,
          {
            signal: controller.signal,
            headers: { Accept: 'application/json' },
          },
        )

        if (!response.ok) {
          setEmotionData([])
          setUnavailable(true)
          return
        }

        const payload =
          (await response.json()) as DimensionalEmotionsApiResponse

        if (payload.meta?.available === false) {
          setEmotionData([])
          setUnavailable(true)
          return
        }

        const points: EmotionPoint[] = (payload.data ?? []).map(
          (item, index) => ({
            id: `${item.timestamp}-${index}`,
            timestamp: new Date(item.timestamp).toISOString(),
            valence: item.dimensions.valence,
            arousal: item.dimensions.arousal,
            dominance: item.dimensions.dominance,
            emotion:
              item.mappedEmotion ??
              (item.dimensions.valence >= 0 ? 'positive' : 'negative'),
            confidence: null,
          }),
        )

        setEmotionData(points)
      } catch {
        if (controller.signal.aborted) {
          return
        }
        setEmotionData([])
        setUnavailable(true)
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false)
        }
      }
    }

    void loadEmotionData()

    return () => {
      controller.abort()
    }
  }, [userId])

  // Performance optimization: Memoize toggle handler to provide stable reference to child inputs
  const handleDimensionToggle = useCallback(
    (dimension: keyof typeof selectedDimensions) => {
      setSelectedDimensions((prev) => ({
        ...prev,
        [dimension]: !prev[dimension],
      }))
    },
    [],
  )

  // Performance optimization: Pre-compute formatted date strings to avoid O(N) Date object creations during render map iterations
  const formattedEmotionData = useMemo(() => {
    return emotionData.map((point) => {
      const date = new Date(point.timestamp)
      return {
        ...point,
        timeString: date.toLocaleTimeString(),
        localeString: date.toLocaleString(),
      }
    })
  }, [emotionData])

  // Memoize the calculation of averages to avoid O(N) recalculations on checkbox toggles
  const averages = useMemo(() => {
    if (emotionData.length === 0) {
      return { valence: 0, arousal: 0, dominance: 0 }
    }
    const sum = emotionData.reduce(
      (acc, p) => {
        acc.valence += p.valence
        acc.arousal += p.arousal
        acc.dominance += p.dominance
        return acc
      },
      { valence: 0, arousal: 0, dominance: 0 },
    )
    return {
      valence: sum.valence / emotionData.length,
      arousal: sum.arousal / emotionData.length,
      dominance: sum.dominance / emotionData.length,
    }
  }, [emotionData])

  if (isLoading) {
    return (
      <div className={`emotion-dimensional-analysis ${className ?? ''}`}>
        <div className="flex h-64 items-center justify-center">
          <div className="text-lg text-muted-foreground">
            Loading emotion analysis...
          </div>
        </div>
      </div>
    )
  }

  if (unavailable) {
    return (
      <div className={`emotion-dimensional-analysis ${className ?? ''}`}>
        <div
          id="dimensional-analysis-unavailable"
          role="status"
          className="rounded-none border border-border bg-card p-6"
        >
          <h3 className="mb-2 text-xl font-semibold">
            Dimensional emotion data unavailable
          </h3>
          <p className="text-muted-foreground">
            The emotions service is not available right now. No placeholder
            points are shown.
          </p>
        </div>
      </div>
    )
  }

  if (formattedEmotionData.length === 0) {
    return (
      <div className={`emotion-dimensional-analysis ${className ?? ''}`}>
        <div
          id="dimensional-analysis-empty"
          role="status"
          className="rounded-none border border-border bg-card p-6"
        >
          <h3 className="mb-2 text-xl font-semibold">
            No dimensional emotion data available
          </h3>
          <p className="text-muted-foreground">
            No emotion records have been recorded for this account yet. Data
            will appear here once real emotion analysis is stored.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div
      className={`emotion-dimensional-analysis ${className ?? ''} space-y-6`}
    >
      <div className="rounded-none border border-border bg-card p-6">
        <h3 className="mb-4 text-xl font-semibold">Dimensional Controls</h3>
        <div className="space-y-3">
          {Object.entries(selectedDimensions).map(([dimension, isSelected]) => (
            <label key={dimension} className="flex items-center space-x-2">
              <input
                type="checkbox"
                checked={isSelected}
                onChange={() =>
                  handleDimensionToggle(
                    dimension as keyof typeof selectedDimensions,
                  )
                }
                className="form-checkbox h-4 w-4 accent-primary"
                aria-describedby={`desc-${dimension}`}
              />
              <span className="font-medium capitalize">{dimension}</span>
              <span
                id={`desc-${dimension}`}
                className="text-sm text-muted-foreground"
              >
                {dimension === 'valence' && '(Positive/Negative)'}
                {dimension === 'arousal' && '(Energized/Calm)'}
                {dimension === 'dominance' && '(Control/Submissive)'}
              </span>
            </label>
          ))}
        </div>
      </div>

      <div className="rounded-none border border-border bg-card p-6">
        <h3 className="mb-4 text-xl font-semibold">Emotion Plot</h3>
        <div
          className="relative rounded-none bg-secondary p-4"
          style={{ height: '400px' }}
        >
          <svg width="100%" height="100%" viewBox="0 0 400 300">
            {/* Axes */}
            <line
              x1="50"
              y1="250"
              x2="350"
              y2="250"
              stroke="#666"
              strokeWidth="2"
            />
            <line
              x1="50"
              y1="250"
              x2="50"
              y2="50"
              stroke="#666"
              strokeWidth="2"
            />

            {/* Labels */}
            <text
              x="200"
              y="280"
              textAnchor="middle"
              className="fill-gray-600 text-sm"
            >
              {selectedDimensions.valence
                ? 'Valence'
                : selectedDimensions.arousal
                  ? 'Arousal'
                  : 'Dominance'}
            </text>
            <text
              x="30"
              y="150"
              textAnchor="middle"
              className="fill-gray-600 text-sm"
              transform="rotate(-90, 30, 150)"
            >
              {selectedDimensions.arousal && selectedDimensions.valence
                ? 'Arousal'
                : selectedDimensions.dominance
                  ? 'Dominance'
                  : 'Arousal'}
            </text>

            {/* Data points */}
            {formattedEmotionData.map((point) => {
              let x = 50,
                y = 250

              if (selectedDimensions.valence && selectedDimensions.arousal) {
                x = 50 + (point.valence + 1) * 150 // Scale from -1,1 to 50,350
                y = 250 - point.arousal * 200 // Scale from 0,1 to 250,50
              } else if (
                selectedDimensions.valence &&
                selectedDimensions.dominance
              ) {
                x = 50 + (point.valence + 1) * 150
                y = 250 - point.dominance * 200
              } else if (
                selectedDimensions.arousal &&
                selectedDimensions.dominance
              ) {
                x = 50 + point.arousal * 300
                y = 250 - point.dominance * 200
              }

              return (
                <circle
                  key={point.id}
                  cx={x}
                  cy={y}
                  r="6"
                  fill={getEmotionColor(point.emotion)}
                  stroke="#fff"
                  strokeWidth="2"
                  opacity={point.confidence ?? 1}
                >
                  <title>{`${point.emotion} (${point.timeString})`}</title>
                </circle>
              )
            })}
          </svg>
        </div>
      </div>

      <div className="rounded-none border border-border bg-card p-6">
        <h3 className="mb-4 text-xl font-semibold">Emotion Timeline</h3>
        <div className="space-y-3">
          {formattedEmotionData.map((point) => (
            <div
              key={point.id}
              className="flex items-center justify-between rounded-none bg-secondary p-3"
            >
              <div className="flex items-center space-x-3">
                <div
                  className="h-4 w-4 rounded-none"
                  style={{ backgroundColor: getEmotionColor(point.emotion) }}
                />
                <span className="font-medium capitalize">{point.emotion}</span>
                <span className="text-sm text-muted-foreground">
                  {point.localeString}
                </span>
              </div>
              <div className="text-right">
                <div className="text-sm text-muted-foreground">
                  V: {point.valence.toFixed(2)} | A: {point.arousal.toFixed(2)}{' '}
                  | D: {point.dominance.toFixed(2)}
                </div>
                <div className="text-xs text-muted-foreground">
                  Confidence:{' '}
                  {point.confidence !== null
                    ? `${(point.confidence * 100).toFixed(1)}%`
                    : '—'}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-none border border-border bg-card p-6">
        <h3 className="mb-4 text-xl font-semibold">Statistics</h3>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <div className="rounded-none bg-secondary p-4 text-center">
            <div className="text-2xl font-bold text-foreground">
              {averages.valence.toFixed(2)}
            </div>
            <div className="text-sm text-muted-foreground">Average Valence</div>
          </div>
          <div className="rounded-none bg-secondary p-4 text-center">
            <div className="text-2xl font-bold text-foreground">
              {averages.arousal.toFixed(2)}
            </div>
            <div className="text-sm text-muted-foreground">Average Arousal</div>
          </div>
          <div className="rounded-none bg-secondary p-4 text-center">
            <div className="text-2xl font-bold text-foreground">
              {averages.dominance.toFixed(2)}
            </div>
            <div className="text-sm text-muted-foreground">
              Average Dominance
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export default EmotionDimensionalAnalysis
