// TypeScript types for bias detection demo data structures

export interface Demographics {
  age: string
  gender: string
  ethnicity: string
  primaryLanguage: string
}

export interface SessionData {
  sessionId: string
  scenario: string
  demographics: Demographics
  content: string
  timestamp: Date
}

export interface BiasFactors {
  overall: number
  linguistic: number
  gender: number
  racial: number
  age: number
  cultural: number
  model: number
  interactive: number
  evaluation: number
}

interface LinguisticBias {
  genderBiasScore: number | null
  racialBiasScore: number | null
  ageBiasScore: number | null
  culturalBiasScore: number | null
}

interface RepresentationAnalysis {
  diversityIndex: number | null
  underrepresentedGroups: string[]
}

interface FairnessMetrics {
  demographicParity: number | null
  equalizedOdds: number | null
  calibration: number | null
}

interface CounterfactualAnalysis {
  scenariosAnalyzed: number
  biasDetected: boolean | null
  consistencyScore: number | null
}

interface HuggingFaceMetrics {
  bias: number | null
  stereotype: number | null
  regard: {
    positive: number | null
    negative: number | null
  }
}

export interface LayerResults {
  preprocessing: {
    biasScore: number | null
    linguisticBias: LinguisticBias
    representationAnalysis: RepresentationAnalysis
  } | null
  modelLevel: {
    biasScore: number | null
    fairnessMetrics: FairnessMetrics
  } | null
  interactive: {
    biasScore: number | null
    counterfactualAnalysis: CounterfactualAnalysis
  } | null
  evaluation: {
    biasScore: number | null
    huggingFaceMetrics: HuggingFaceMetrics
  } | null
}

export interface BiasAnalysisResults {
  sessionId: string
  timestamp: Date
  overallBiasScore: number
  alertLevel: 'low' | 'medium' | 'high' | 'critical'
  confidence: number | null
  layerResults: LayerResults
  recommendations: string[]
  demographics: Demographics
}

export interface PresetScenario {
  [x: string]: unknown
  id: string
  name: string
  description: string
  riskLevel: 'low' | 'medium' | 'high' | 'critical'
  category: 'cultural' | 'gender' | 'age' | 'linguistic' | 'intersectional'
  scenario: string
  demographics: Demographics
  content: string
  expectedBiasScore: number
  learningObjectives: string[]
}

export interface CounterfactualScenario {
  id: string
  change: string
  impact: string
  likelihood: 'low' | 'medium' | 'high'
  biasScoreChange: number
  confidence: number
}

export interface HistoricalComparison {
  thirtyDayAverage: number
  sevenDayTrend: 'improving' | 'stable' | 'worsening'
  percentileRank: number
  comparisonToAverage: number
  trendDirection: string
}

export interface ExportData {
  timestamp: string
  sessionId: string
  analysis: BiasAnalysisResults
  counterfactualScenarios: CounterfactualScenario[]
  historicalComparison: HistoricalComparison
  metadata: {
    exportedBy: string
    version: string
    demoType: string
  }
}
