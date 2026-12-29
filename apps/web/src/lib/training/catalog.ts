/**
 * Catalog v2: the approved synthetic training-scenario catalog and its
 * fail-closed loader.
 *
 * The artifact lives at `apps/web/src/data/scenarios/catalog.v2.json`. It is
 * synthetic training content only (`contentClass: 'synthetic-training-only'`,
 * `clinicalClaim: false`) and carries its approval record. The legacy authored
 * list in `apps/web/src/data/scenarios.ts` is a separate simulator fixture and
 * is not read here.
 *
 * Every validation failure refuses the whole catalog (`not-approved` with an
 * empty scenario list): a half-valid artifact can never be rendered or selected
 * from as though it were approved.
 */
import catalogSource from '@/data/scenarios/catalog.v2.json'

type ScenarioDifficulty = 'beginner' | 'intermediate' | 'advanced'

interface ScenarioClientProfile {
  readonly name: string
  readonly age: number
  readonly gender: string
  readonly personalityType: string
  readonly presentingProblem: string
  readonly triggers: readonly string[]
  readonly strengths: readonly string[]
}

interface ScenarioOpeningTurn {
  readonly content: string
}

interface ScenarioReplyRule {
  readonly id: string
  readonly keywords: readonly string[]
  readonly reply: string
}

interface ScenarioTurnRules {
  readonly turnIndex: number
  readonly rules: readonly ScenarioReplyRule[]
  readonly defaultReply: string
}

interface ScenarioReplyScript {
  readonly turns: readonly ScenarioTurnRules[]
  readonly fallbackReply: string
}

interface ScenarioRubricDimension {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly maxScore: number
  readonly weight: number
  readonly indicators: readonly string[]
}

interface ScenarioRubric {
  readonly dimensions: readonly ScenarioRubricDimension[]
}

export interface ApprovedScenario {
  readonly id: string
  readonly title: string
  readonly difficulty: ScenarioDifficulty
  readonly description: string
  readonly tags: readonly string[]
  readonly disclaimer: string
  readonly profile: ScenarioClientProfile
  readonly openingClientTurn: ScenarioOpeningTurn
  readonly replyScript: ScenarioReplyScript
  readonly rubric: ScenarioRubric
}

interface ScenarioCatalogApproval {
  readonly version: string
  readonly rubricVersion: string
  readonly approvedBy: string
  readonly approvedAt: string
  readonly scope: string
}

type ScenarioCatalogRefusalReason =
  | 'source-not-object'
  | 'schema-version-unsupported'
  | 'content-class-invalid'
  | 'clinical-claim-invalid'
  | 'disclaimer-missing'
  | 'approval-missing'
  | 'scenarios-malformed'

export type ScenarioCatalogSnapshot =
  | {
      readonly status: 'not-approved'
      readonly reason: ScenarioCatalogRefusalReason
      readonly scenarios: readonly []
    }
  | {
      readonly status: 'approved'
      readonly schemaVersion: 2
      readonly contentClass: 'synthetic-training-only'
      readonly clinicalClaim: false
      readonly disclaimer: string
      readonly approval: ScenarioCatalogApproval
      readonly scenarios: readonly ApprovedScenario[]
    }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== ''

const readNonEmptyString = (value: unknown): string | null =>
  isNonEmptyString(value) ? value : null

const readNonEmptyStringArray = (value: unknown): readonly string[] | null => {
  if (!Array.isArray(value) || value.length === 0) return null
  if (!value.every(isNonEmptyString)) return null
  return [...value]
}

const readPositiveInteger = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : null

const isDifficulty = (value: unknown): value is ScenarioDifficulty =>
  value === 'beginner' || value === 'intermediate' || value === 'advanced'

const readApproval = (value: unknown): ScenarioCatalogApproval | null => {
  if (!isRecord(value)) return null
  const version = readNonEmptyString(value['version'])
  const rubricVersion = readNonEmptyString(value['rubricVersion'])
  const approvedBy = readNonEmptyString(value['approvedBy'])
  const approvedAt = readNonEmptyString(value['approvedAt'])
  const scope = readNonEmptyString(value['scope'])
  if (!version || !rubricVersion || !approvedBy || !approvedAt || !scope) {
    return null
  }
  if (Number.isNaN(Date.parse(approvedAt))) return null
  return { version, rubricVersion, approvedBy, approvedAt, scope }
}

const readProfile = (value: unknown): ScenarioClientProfile | null => {
  if (!isRecord(value)) return null
  const name = readNonEmptyString(value['name'])
  const age = readPositiveInteger(value['age'])
  const gender = readNonEmptyString(value['gender'])
  const personalityType = readNonEmptyString(value['personalityType'])
  const presentingProblem = readNonEmptyString(value['presentingProblem'])
  const triggers = readNonEmptyStringArray(value['triggers'])
  const strengths = readNonEmptyStringArray(value['strengths'])
  if (
    !name ||
    age === null ||
    !gender ||
    !personalityType ||
    !presentingProblem ||
    !triggers ||
    !strengths
  ) {
    return null
  }
  return {
    name,
    age,
    gender,
    personalityType,
    presentingProblem,
    triggers,
    strengths,
  }
}

const readOpeningClientTurn = (value: unknown): ScenarioOpeningTurn | null => {
  if (!isRecord(value)) return null
  const content = readNonEmptyString(value['content'])
  return content ? { content } : null
}

const readReplyRule = (
  value: unknown,
  seenRuleIds: Set<string>,
): ScenarioReplyRule | null => {
  if (!isRecord(value)) return null
  const id = readNonEmptyString(value['id'])
  const keywords = readNonEmptyStringArray(value['keywords'])
  const reply = readNonEmptyString(value['reply'])
  if (!id || !keywords || !reply || seenRuleIds.has(id)) return null
  seenRuleIds.add(id)
  return { id, keywords, reply }
}

const readTurnRules = (
  value: unknown,
  seenTurnIndices: Set<number>,
  seenRuleIds: Set<string>,
): ScenarioTurnRules | null => {
  if (!isRecord(value)) return null
  const turnIndex = value['turnIndex']
  if (
    typeof turnIndex !== 'number' ||
    !Number.isInteger(turnIndex) ||
    turnIndex < 0 ||
    seenTurnIndices.has(turnIndex)
  ) {
    return null
  }
  const rawRules = value['rules']
  if (!Array.isArray(rawRules) || rawRules.length === 0) return null
  const rules: ScenarioReplyRule[] = []
  for (const rawRule of rawRules) {
    const rule = readReplyRule(rawRule, seenRuleIds)
    if (!rule) return null
    rules.push(rule)
  }
  const defaultReply = readNonEmptyString(value['defaultReply'])
  if (!defaultReply) return null
  seenTurnIndices.add(turnIndex)
  return { turnIndex, rules, defaultReply }
}

const readReplyScript = (value: unknown): ScenarioReplyScript | null => {
  if (!isRecord(value)) return null
  const rawTurns = value['turns']
  if (!Array.isArray(rawTurns) || rawTurns.length === 0) return null
  const seenTurnIndices = new Set<number>()
  const seenRuleIds = new Set<string>()
  const turns: ScenarioTurnRules[] = []
  for (const rawTurn of rawTurns) {
    const turn = readTurnRules(rawTurn, seenTurnIndices, seenRuleIds)
    if (!turn) return null
    turns.push(turn)
  }
  const fallbackReply = readNonEmptyString(value['fallbackReply'])
  if (!fallbackReply) return null
  return { turns, fallbackReply }
}

const readRubricDimension = (
  value: unknown,
  seenIds: Set<string>,
): ScenarioRubricDimension | null => {
  if (!isRecord(value)) return null
  const id = readNonEmptyString(value['id'])
  const label = readNonEmptyString(value['label'])
  const description = readNonEmptyString(value['description'])
  const maxScore = readPositiveInteger(value['maxScore'])
  const weight = value['weight']
  const indicators = readNonEmptyStringArray(value['indicators'])
  if (
    !id ||
    !label ||
    !description ||
    maxScore === null ||
    !indicators ||
    seenIds.has(id)
  ) {
    return null
  }
  if (
    typeof weight !== 'number' ||
    !Number.isFinite(weight) ||
    weight <= 0 ||
    weight > 1
  ) {
    return null
  }
  seenIds.add(id)
  return { id, label, description, maxScore, weight, indicators }
}

const readRubric = (value: unknown): ScenarioRubric | null => {
  if (!isRecord(value)) return null
  const rawDimensions = value['dimensions']
  if (!Array.isArray(rawDimensions) || rawDimensions.length === 0) return null
  const seenIds = new Set<string>()
  const dimensions: ScenarioRubricDimension[] = []
  let totalWeight = 0
  for (const rawDimension of rawDimensions) {
    const dimension = readRubricDimension(rawDimension, seenIds)
    if (!dimension) return null
    totalWeight += dimension.weight
    dimensions.push(dimension)
  }
  if (Math.abs(totalWeight - 1) > 1e-6) return null
  return { dimensions }
}

const readScenario = (
  value: unknown,
  seenScenarioIds: Set<string>,
): ApprovedScenario | null => {
  if (!isRecord(value)) return null
  const id = readNonEmptyString(value['id'])
  if (!id || seenScenarioIds.has(id)) return null
  const title = readNonEmptyString(value['title'])
  const difficulty = value['difficulty']
  const description = readNonEmptyString(value['description'])
  const tags = readNonEmptyStringArray(value['tags'])
  const disclaimer = readNonEmptyString(value['disclaimer'])
  const profile = readProfile(value['profile'])
  const openingClientTurn = readOpeningClientTurn(value['openingClientTurn'])
  const replyScript = readReplyScript(value['replyScript'])
  const rubric = readRubric(value['rubric'])
  if (
    !title ||
    !isDifficulty(difficulty) ||
    !description ||
    !tags ||
    !disclaimer ||
    !profile ||
    !openingClientTurn ||
    !replyScript ||
    !rubric
  ) {
    return null
  }
  seenScenarioIds.add(id)
  return {
    id,
    title,
    difficulty,
    description,
    tags,
    disclaimer,
    profile,
    openingClientTurn,
    replyScript,
    rubric,
  }
}

const refused = (
  reason: ScenarioCatalogRefusalReason,
): ScenarioCatalogSnapshot => ({
  status: 'not-approved',
  reason,
  scenarios: [],
})

/**
 * Validate and load the catalog. `source` is injectable so fail-closed rules
 * can be exercised directly; callers default to the shipped artifact.
 */
export const loadScenarioCatalog = (
  source: unknown = catalogSource,
): ScenarioCatalogSnapshot => {
  if (!isRecord(source)) return refused('source-not-object')
  if (source['schemaVersion'] !== 2) {
    return refused('schema-version-unsupported')
  }
  if (source['contentClass'] !== 'synthetic-training-only') {
    return refused('content-class-invalid')
  }
  if (source['clinicalClaim'] !== false) {
    return refused('clinical-claim-invalid')
  }
  const disclaimer = readNonEmptyString(source['disclaimer'])
  if (!disclaimer) return refused('disclaimer-missing')
  const approval = readApproval(source['approval'])
  if (!approval) return refused('approval-missing')
  const rawScenarios = source['scenarios']
  if (!Array.isArray(rawScenarios) || rawScenarios.length === 0) {
    return refused('scenarios-malformed')
  }
  const seenScenarioIds = new Set<string>()
  const scenarios: ApprovedScenario[] = []
  for (const rawScenario of rawScenarios) {
    const scenario = readScenario(rawScenario, seenScenarioIds)
    if (!scenario) return refused('scenarios-malformed')
    scenarios.push(scenario)
  }
  return {
    status: 'approved',
    schemaVersion: 2,
    contentClass: 'synthetic-training-only',
    clinicalClaim: false,
    disclaimer,
    approval,
    scenarios,
  }
}

/** Select an approved scenario by id; refuses unknown ids and unapproved catalogs. */
export const selectScenario = (
  catalog: ScenarioCatalogSnapshot,
  scenarioId: string | null | undefined,
): ApprovedScenario | null => {
  if (catalog.status !== 'approved' || !scenarioId) return null
  return (
    catalog.scenarios.find((scenario) => scenario.id === scenarioId) ?? null
  )
}

/** Load a catalog source (shipped by default) and select one scenario by id. */
export const getScenarioById = (
  scenarioId: string | null | undefined,
  source: unknown = catalogSource,
): ApprovedScenario | null =>
  selectScenario(loadScenarioCatalog(source), scenarioId)
