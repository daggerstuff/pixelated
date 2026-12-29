import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { loadScenarioCatalog } from '@/lib/training/catalog'
import {
  selectClientReply,
  type ClientReplyScriptLike,
} from '@/lib/training/client-reply'

const readSource = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')

const scenario = (id: string) => {
  const catalog = loadScenarioCatalog()
  expect(catalog.status).toBe('approved')
  if (catalog.status !== 'approved') throw new Error('catalog not approved')
  const match = catalog.scenarios.find((candidate) => candidate.id === id)
  if (!match) throw new Error(`missing scenario ${id}`)
  return match
}

const meeting = scenario('synthetic-meeting-discomfort')
const missedGoal = scenario('synthetic-missed-goal')
const askingHelp = scenario('synthetic-asking-help')

describe('selectClientReply — deterministic scripted client replies', () => {
  it('matches a turn-0 keyword rule and returns its rule id and reply', () => {
    const selection = selectClientReply(
      meeting.replyScript,
      0,
      'I can hear you feel nervous when the meeting starts.',
    )

    expect(selection).toEqual({
      content:
        'Honestly, my heart races. I worry that if I say the wrong thing, everyone will think I do not know what I am doing.',
      replyRuleId: 'meeting-discomfort-t0-feelings',
      source: 'rule',
      scenarioTurnIndex: 0,
      matchedKeyword: 'nervous',
    })
  })

  it('selects the rule for the requested trainee turn index, not an earlier turn', () => {
    const selection = selectClientReply(
      meeting.replyScript,
      1,
      'Maybe we could practice one small comment first.',
    )

    expect(selection.replyRuleId).toBe('meeting-discomfort-t1-practice')
    expect(selection.scenarioTurnIndex).toBe(1)
    expect(selection.source).toBe('rule')
  })

  it('matches case-insensitively and on word boundaries for phrases', () => {
    const upper = selectClientReply(
      meeting.replyScript,
      0,
      'WHAT happened when you tried to SPEAK?',
    )
    expect(upper.replyRuleId).toBe('meeting-discomfort-t0-meeting')

    const boundary = selectClientReply(
      askingHelp.replyScript,
      2,
      'I know I can say no.',
    )
    expect(boundary.replyRuleId).toBe('asking-help-t2-boundary')
  })

  it('does not match a keyword inside a longer word', () => {
    // "no" must not match "know" or "notice".
    const selection = selectClientReply(
      askingHelp.replyScript,
      2,
      'I know I need to notice things more.',
    )

    expect(selection.source).toBe('default')
    expect(selection.replyRuleId).toBeNull()
    expect(selection.content).toBe(
      'I want to try something, even if it feels awkward at first.',
    )
  })

  it('returns the turn default reply when a scripted turn has no keyword match', () => {
    const selection = selectClientReply(
      missedGoal.replyScript,
      0,
      'It sounds like that was really frustrating.',
    )

    expect(selection).toEqual({
      content:
        'I am not sure where to start with it. I just know I feel behind.',
      replyRuleId: null,
      source: 'default',
      scenarioTurnIndex: 0,
      matchedKeyword: null,
    })
  })

  it('returns the scenario fallback reply once the scripted turns are exhausted', () => {
    const selection = selectClientReply(
      missedGoal.replyScript,
      3,
      'What happened next?',
    )

    expect(selection).toEqual({
      content:
        'Could you say more about that? I want to make sure I am answering the right question.',
      replyRuleId: null,
      source: 'fallback',
      scenarioTurnIndex: 3,
      matchedKeyword: null,
    })
  })

  it('is deterministic: repeated calls with the same inputs return the same selection', () => {
    const input = [
      meeting.replyScript,
      2,
      'What support could your manager offer?',
    ] as const
    const first = selectClientReply(...input)
    const second = selectClientReply(...input)

    expect(second).toEqual(first)
    expect(first.source).toBe('rule')
    expect(first.replyRuleId).toBe('meeting-discomfort-t2-support')
  })

  it('falls back when the script has no turns at all', () => {
    const emptyScript: ClientReplyScriptLike = {
      turns: [],
      fallbackReply: 'I am not sure how to answer that yet.',
    }

    expect(selectClientReply(emptyScript, 0, 'Tell me more')).toEqual({
      content: 'I am not sure how to answer that yet.',
      replyRuleId: null,
      source: 'fallback',
      scenarioTurnIndex: 0,
      matchedKeyword: null,
    })
  })

  it('covers every approved scenario turn with a deterministic reply', () => {
    for (const approved of [meeting, missedGoal, askingHelp]) {
      for (const turn of approved.replyScript.turns) {
        const selection = selectClientReply(
          approved.replyScript,
          turn.turnIndex,
          'zzzz qqqq',
        )
        expect(selection.content).toBe(turn.defaultReply)
        expect(selection.source).toBe('default')
      }
      expect(
        selectClientReply(approved.replyScript, 99, 'zzzz qqqq').content,
      ).toBe(approved.replyScript.fallbackReply)
    }
  })

  it('stays local: the engine has no network or model call sites', () => {
    const source = readSource('../client-reply.ts')
    expect(source).not.toMatch(/\bfetch\s*\(/)
    expect(source).not.toMatch(/\bXMLHttpRequest\b/)
    expect(source).not.toMatch(/\baxios\b/)
    expect(source).not.toMatch(/\bWebSocket\b/)
    expect(source).not.toMatch(/\bMath\.random\b/)
    expect(source).not.toMatch(/openai|anthropic|model/i)
  })
})
