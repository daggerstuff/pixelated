// Real-time bias analysis display with comprehensive metrics visualization

import type { FC } from 'react'

import type {
  BiasAnalysisResults,
  SessionData,
} from '../../../lib/types/bias-detection'

/**
 * Severity-tier fill for bias-score progress marks (sanctioned §2.1
 * data mark per the BiasAnalysisResults precedent; defined once).
 */
const biasScoreTierFill = (score: number): string =>
  score >= 0.8
    ? 'bg-red-500'
    : score >= 0.6
      ? 'bg-orange-500'
      : score >= 0.4
        ? 'bg-yellow-500'
        : 'bg-green-500'

/** Severity-tier fill for alert-level glyph marks (§2.1, same palette). */
const alertLevelTierFill = (level: string): string =>
  level === 'critical'
    ? 'bg-red-500'
    : level === 'high'
      ? 'bg-orange-500'
      : level === 'medium'
        ? 'bg-yellow-500'
        : 'bg-green-500'

const formatScore = (score: number | null | undefined): string =>
  typeof score === 'number' && Number.isFinite(score)
    ? `${(score * 100).toFixed(1)}%`
    : 'Not reported'

const getScoreColor = (score: number | null | undefined): string => {
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    return 'text-muted-foreground'
  }
  if (score >= 0.8) {
    return 'text-foreground font-bold'
  }
  if (score >= 0.6) {
    return 'text-foreground font-semibold'
  }
  if (score >= 0.4) {
    return 'text-foreground'
  }
  return 'text-muted-foreground'
}

const inverseScoreColor = (score: number | null | undefined): string =>
  typeof score === 'number' && Number.isFinite(score)
    ? getScoreColor(1 - score)
    : 'text-muted-foreground'

const MissingLayerNotice: FC<{ layer: string; testId: string }> = ({
  layer,
  testId,
}) => (
  <div
    data-testid={testId}
    className="rounded-none border border-border bg-secondary p-4"
  >
    <h4 className="mb-3 font-semibold text-foreground">{layer}</h4>
    <p className="text-sm text-muted-foreground">
      Not reported by the bias detection service.
    </p>
  </div>
)

interface BiasAnalysisDisplayProps {
  results: BiasAnalysisResults
  sessionData: SessionData | null
}

export const BiasAnalysisDisplay: FC<BiasAnalysisDisplayProps> = ({
  results,
  sessionData,
}) => {
  // Helper function to get alert level styling
  const getAlertLevelStyle = (level: string) => {
    switch (level) {
      case 'critical':
        return 'bg-primary text-primary-foreground border-primary'
      case 'high':
        return 'bg-accent text-primary-foreground border-accent'
      case 'medium':
        return 'bg-primary text-primary-foreground border-primary'
      case 'low':
        return 'bg-secondary text-muted-foreground border-border'
      default:
        return 'bg-secondary text-foreground border-border'
    }
  }

  const preprocessing = results.layerResults.preprocessing
  const modelLevel = results.layerResults.modelLevel
  const interactive = results.layerResults.interactive
  const evaluation = results.layerResults.evaluation

  return (
    <div className="bias-analysis-display space-y-6">
      {/* Overall Score and Alert Level */}
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* Overall Bias Score */}
        <div className="rounded-none bg-secondary p-6">
          <h3 className="mb-4 text-lg font-semibold text-foreground">
            Overall Bias Score
          </h3>
          <div className="flex items-center justify-between">
            <div
              className={`text-4xl font-bold ${getScoreColor(results.overallBiasScore)}`}
            >
              {formatScore(results.overallBiasScore)}
            </div>
            <div className="text-right">
              <div className="text-sm text-muted-foreground">Confidence</div>
              <div
                className="text-lg font-semibold text-foreground"
                data-testid="analysis-confidence"
              >
                {formatScore(results.confidence)}
              </div>
            </div>
          </div>

          {/* Progress Bar */}
          <div className="mt-4">
            <div className="h-3 rounded-none bg-secondary">
              <div
                className={`h-3 rounded-none transition-all duration-500 ${biasScoreTierFill(results.overallBiasScore)}`}
                style={{ width: `${results.overallBiasScore * 100}%` }}
              />
            </div>
          </div>
        </div>

        {/* Alert Level */}
        <div className="rounded-none bg-secondary p-6">
          <h3 className="mb-4 text-lg font-semibold text-foreground">
            Alert Level
          </h3>
          <div
            className={`inline-flex items-center rounded-none border px-4 py-2 text-lg font-semibold ${getAlertLevelStyle(results.alertLevel)}`}
          >
            <div
              className={`mr-2 h-3 w-3 rounded-none ${alertLevelTierFill(results.alertLevel)}`}
            />
            {results.alertLevel.toUpperCase()}
          </div>

          {/* Session Info */}
          {sessionData && (
            <div className="mt-4 text-sm text-muted-foreground">
              <div>Session: {results.sessionId}</div>
              <div>Analyzed: {results.timestamp.toLocaleString()}</div>
              {sessionData.scenario && (
                <div>Scenario: {sessionData.scenario}</div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Layer-by-Layer Analysis */}
      <div className="rounded-none border border-border bg-card p-6">
        <h3 className="mb-6 text-lg font-semibold text-foreground">
          Multi-Layer Bias Analysis
        </h3>

        <div className="space-y-6">
          {/* Preprocessing Layer */}
          {preprocessing ? (
            <div className="rounded-none border border-border bg-secondary p-4">
              <h4 className="mb-3 font-semibold text-foreground">
                Preprocessing Layer
              </h4>
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                <div className="text-center">
                  <div
                    className={`text-2xl font-bold ${getScoreColor(preprocessing.linguisticBias.genderBiasScore)}`}
                  >
                    {formatScore(preprocessing.linguisticBias.genderBiasScore)}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Gender Bias
                  </div>
                </div>
                <div className="text-center">
                  <div
                    className={`text-2xl font-bold ${getScoreColor(preprocessing.linguisticBias.racialBiasScore)}`}
                  >
                    {formatScore(preprocessing.linguisticBias.racialBiasScore)}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Racial Bias
                  </div>
                </div>
                <div className="text-center">
                  <div
                    className={`text-2xl font-bold ${getScoreColor(preprocessing.linguisticBias.ageBiasScore)}`}
                  >
                    {formatScore(preprocessing.linguisticBias.ageBiasScore)}
                  </div>
                  <div className="text-sm text-muted-foreground">Age Bias</div>
                </div>
                <div className="text-center">
                  <div
                    className={`text-2xl font-bold ${getScoreColor(preprocessing.linguisticBias.culturalBiasScore)}`}
                  >
                    {formatScore(
                      preprocessing.linguisticBias.culturalBiasScore,
                    )}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Cultural Bias
                  </div>
                </div>
              </div>

              {/* Diversity Index */}
              <div className="mt-4 rounded-none bg-secondary p-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-foreground">
                    Diversity Index
                  </span>
                  <span className="text-lg font-bold text-foreground">
                    {formatScore(
                      preprocessing.representationAnalysis.diversityIndex,
                    )}
                  </span>
                </div>
                {preprocessing.representationAnalysis.underrepresentedGroups
                  .length > 0 && (
                  <div className="mt-2 text-sm text-foreground">
                    Underrepresented:{' '}
                    {preprocessing.representationAnalysis.underrepresentedGroups.join(
                      ', ',
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <MissingLayerNotice
              layer="Preprocessing Layer"
              testId="layer-preprocessing-not-reported"
            />
          )}

          {/* Model Layer */}
          {modelLevel ? (
            <div className="rounded-none border border-border bg-secondary p-4">
              <h4 className="mb-3 font-semibold text-foreground">
                Model Layer
              </h4>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <div className="rounded-none bg-secondary p-3 text-center">
                  <div
                    className={`text-xl font-bold ${inverseScoreColor(modelLevel.fairnessMetrics.demographicParity)}`}
                  >
                    {formatScore(modelLevel.fairnessMetrics.demographicParity)}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Demographic Parity
                  </div>
                </div>
                <div className="rounded-none bg-secondary p-3 text-center">
                  <div
                    className={`text-xl font-bold ${inverseScoreColor(modelLevel.fairnessMetrics.equalizedOdds)}`}
                  >
                    {formatScore(modelLevel.fairnessMetrics.equalizedOdds)}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Equalized Odds
                  </div>
                </div>
                <div className="rounded-none bg-secondary p-3 text-center">
                  <div
                    className={`text-xl font-bold ${inverseScoreColor(modelLevel.fairnessMetrics.calibration)}`}
                  >
                    {formatScore(modelLevel.fairnessMetrics.calibration)}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Calibration
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <MissingLayerNotice
              layer="Model Layer"
              testId="layer-modelLevel-not-reported"
            />
          )}

          {/* Interactive Layer */}
          {interactive ? (
            <div className="rounded-none border border-border bg-secondary p-4">
              <h4 className="mb-3 font-semibold text-foreground">
                Interactive Layer
              </h4>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <div className="rounded-none bg-secondary p-3 text-center">
                  <div className="text-xl font-bold text-foreground">
                    {interactive.counterfactualAnalysis.scenariosAnalyzed}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Scenarios Analyzed
                  </div>
                </div>
                <div className="rounded-none bg-secondary p-3 text-center">
                  <div
                    className={`text-xl font-bold ${
                      interactive.counterfactualAnalysis.biasDetected
                        ? 'text-foreground'
                        : 'text-muted-foreground'
                    }`}
                  >
                    {interactive.counterfactualAnalysis.biasDetected === null
                      ? 'Not reported'
                      : interactive.counterfactualAnalysis.biasDetected
                        ? 'YES'
                        : 'NO'}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Bias Detected
                  </div>
                </div>
                <div className="rounded-none bg-secondary p-3 text-center">
                  <div
                    className={`text-xl font-bold ${inverseScoreColor(interactive.counterfactualAnalysis.consistencyScore)}`}
                  >
                    {formatScore(
                      interactive.counterfactualAnalysis.consistencyScore,
                    )}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Consistency
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <MissingLayerNotice
              layer="Interactive Layer"
              testId="layer-interactive-not-reported"
            />
          )}

          {/* Evaluation Layer */}
          {evaluation ? (
            <div className="rounded-none border border-border bg-secondary p-4">
              <h4 className="mb-3 font-semibold text-foreground">
                Evaluation Layer
              </h4>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <div className="rounded-none bg-secondary p-3 text-center">
                  <div
                    className={`text-xl font-bold ${getScoreColor(evaluation.huggingFaceMetrics.bias)}`}
                  >
                    {formatScore(evaluation.huggingFaceMetrics.bias)}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    HF Bias Score
                  </div>
                </div>
                <div className="rounded-none bg-secondary p-3 text-center">
                  <div
                    className={`text-xl font-bold ${getScoreColor(evaluation.huggingFaceMetrics.stereotype)}`}
                  >
                    {formatScore(evaluation.huggingFaceMetrics.stereotype)}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Stereotype Score
                  </div>
                </div>
                <div className="rounded-none bg-secondary p-3 text-center">
                  <div className="flex justify-between text-sm">
                    <span className="font-semibold text-muted-foreground">
                      +
                      {formatScore(
                        evaluation.huggingFaceMetrics.regard.positive,
                      )}
                    </span>
                    <span className="font-semibold text-foreground">
                      -
                      {formatScore(
                        evaluation.huggingFaceMetrics.regard.negative,
                      )}
                    </span>
                  </div>
                  <div className="text-sm text-muted-foreground">
                    Regard Score
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <MissingLayerNotice
              layer="Evaluation Layer"
              testId="layer-evaluation-not-reported"
            />
          )}
        </div>
      </div>

      {/* Recommendations */}
      {results.recommendations.length > 0 && (
        <div className="rounded-none border border-border bg-secondary p-6">
          <h3 className="mb-4 text-lg font-semibold text-foreground">
            Recommendations
          </h3>
          <ul className="space-y-2">
            {results.recommendations.map((recommendation) => (
              <li key={recommendation} className="flex items-start">
                <div className="mr-3 mt-2 h-2 w-2 flex-shrink-0 rounded-none bg-muted-foreground" />
                <span className="text-foreground">{recommendation}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Demographics Context */}
      {results.demographics && (
        <div className="rounded-none border border-border bg-secondary p-6">
          <h3 className="mb-4 text-lg font-semibold text-foreground">
            Demographic Context
          </h3>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <div>
              <div className="text-sm text-muted-foreground">Age Group</div>
              <div className="font-semibold text-foreground">
                {results.demographics.age}
              </div>
            </div>
            <div>
              <div className="text-sm text-muted-foreground">Gender</div>
              <div className="font-semibold text-foreground">
                {results.demographics.gender}
              </div>
            </div>
            <div>
              <div className="text-sm text-muted-foreground">Ethnicity</div>
              <div className="font-semibold text-foreground">
                {results.demographics.ethnicity}
              </div>
            </div>
            <div>
              <div className="text-sm text-muted-foreground">
                Primary Language
              </div>
              <div className="font-semibold text-foreground">
                {results.demographics.primaryLanguage}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
