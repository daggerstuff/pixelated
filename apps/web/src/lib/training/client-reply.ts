/**
 * Pure deterministic scripted-client reply selection for approved training
 * scenarios. No network, storage, clock, or randomness: the same script, turn
 * index, and trainee text always produce the same reply.
 *
 * Resolution chain: trainee turn index -> keyword rule -> turn default ->
 * scenario fallback.
 */

export interface ClientReplyRuleLike {
  readonly id: string
  readonly keywords: readonly string[]
  readonly reply: string
}

export interface ClientReplyTurnLike {
  readonly turnIndex: number
  readonly rules: readonly ClientReplyRuleLike[]
  readonly defaultReply: string
}

export interface ClientReplyScriptLike {
  readonly turns: readonly ClientReplyTurnLike[]
  readonly fallbackReply: string
}

export type ClientReplySource = 'rule' | 'default' | 'fallback'

export interface ClientReplySelection {
  readonly content: string
  readonly replyRuleId: string | null
  readonly source: ClientReplySource
  readonly scenarioTurnIndex: number
  readonly matchedKeyword: string | null
}

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const normalizeText = (value: string): string =>
  value.toLowerCase().replace(/\s+/g, ' ').trim()

const keywordPattern = (keyword: string): RegExp =>
  new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(keyword)}(?:$|[^a-z0-9])`)

const matchRuleKeyword = (
  normalizedContent: string,
  rule: ClientReplyRuleLike,
): string | null => {
  let best: string | null = null
  let bestLength = -1
  for (const keyword of rule.keywords) {
    const normalizedKeyword = normalizeText(keyword)
    if (normalizedKeyword.length === 0) continue
    if (!keywordPattern(normalizedKeyword).test(normalizedContent)) continue
    if (normalizedKeyword.length > bestLength) {
      best = keyword
      bestLength = normalizedKeyword.length
    }
  }
  return best
}

export const selectClientReply = (
  script: ClientReplyScriptLike,
  traineeTurnIndex: number,
  traineeContent: string,
): ClientReplySelection => {
  const safeTurnIndex =
    Number.isInteger(traineeTurnIndex) && traineeTurnIndex >= 0
      ? traineeTurnIndex
      : 0
  const turn = script.turns.find(
    (candidate) => candidate.turnIndex === safeTurnIndex,
  )

  if (!turn) {
    return {
      content: script.fallbackReply,
      replyRuleId: null,
      source: 'fallback',
      scenarioTurnIndex: safeTurnIndex,
      matchedKeyword: null,
    }
  }

  const normalizedContent = normalizeText(traineeContent)
  for (const rule of turn.rules) {
    const matchedKeyword = matchRuleKeyword(normalizedContent, rule)
    if (matchedKeyword === null) continue
    return {
      content: rule.reply,
      replyRuleId: rule.id,
      source: 'rule',
      scenarioTurnIndex: safeTurnIndex,
      matchedKeyword,
    }
  }

  return {
    content: turn.defaultReply,
    replyRuleId: null,
    source: 'default',
    scenarioTurnIndex: safeTurnIndex,
    matchedKeyword: null,
  }
}
