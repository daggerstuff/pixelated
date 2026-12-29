/** @vitest-environment node */

/**
 * Catalog v2 content invariants.
 *
 * The three authored scenarios are synthetic training material only. The
 * legacy authored list in `apps/web/src/data/scenarios.ts` is not promoted or
 * reproduced, every scenario carries a profile, opening client turn, turn-keyed
 * reply rules with a fallback, deterministic rubric dimensions, and a
 * disclaimer.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { loadScenarioCatalog } from '@/lib/training/catalog'

const readFile = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')

const catalogSource = readFile('../../../data/scenarios/catalog.v2.json')
const loaderSource = readFile('../catalog.ts')
const legacyScenarios = readFile('../../../data/scenarios.ts')

describe('catalog v2 content', () => {
  it('is synthetic training content with no clinical claim', () => {
    const parsed = JSON.parse(catalogSource) as Record<string, unknown>

    expect(parsed['contentClass']).toBe('synthetic-training-only')
    expect(parsed['clinicalClaim']).toBe(false)
    expect(parsed['disclaimer']).toMatch(/synthetic/i)
    expect(parsed['disclaimer']).toMatch(/not clinical care/i)
  })

  it('authors exactly the three required scenarios', () => {
    const snapshot = loadScenarioCatalog()

    expect(snapshot.status).toBe('approved')
    if (snapshot.status !== 'approved') return

    expect(snapshot.scenarios.map((scenario) => scenario.id)).toEqual([
      'synthetic-meeting-discomfort',
      'synthetic-missed-goal',
      'synthetic-asking-help',
    ])
    expect(snapshot.scenarios.map((scenario) => scenario.difficulty)).toEqual([
      'beginner',
      'intermediate',
      'advanced',
    ])
  })

  it('gives each scenario turn-keyed rules, a per-turn default, and a fallback', () => {
    const snapshot = loadScenarioCatalog()

    expect(snapshot.status).toBe('approved')
    if (snapshot.status !== 'approved') return

    for (const scenario of snapshot.scenarios) {
      expect(scenario.replyScript.turns.map((turn) => turn.turnIndex)).toEqual([
        0, 1, 2,
      ])
      for (const turn of scenario.replyScript.turns) {
        expect(turn.rules.length).toBeGreaterThan(0)
        expect(turn.defaultReply.trim()).not.toBe('')
        for (const rule of turn.rules) {
          expect(rule.id.trim()).not.toBe('')
          expect(rule.keywords.length).toBeGreaterThan(0)
          expect(rule.reply.trim()).not.toBe('')
        }
      }
      expect(scenario.replyScript.fallbackReply.trim()).not.toBe('')
    }
  })

  it('gives each scenario deterministic rubric dimensions with weights summing to one', () => {
    const snapshot = loadScenarioCatalog()

    expect(snapshot.status).toBe('approved')
    if (snapshot.status !== 'approved') return

    for (const scenario of snapshot.scenarios) {
      const { dimensions } = scenario.rubric
      expect(dimensions.length).toBeGreaterThanOrEqual(3)
      const weightTotal = dimensions.reduce(
        (total, dimension) => total + dimension.weight,
        0,
      )
      expect(weightTotal).toBeCloseTo(1, 6)
      for (const dimension of dimensions) {
        expect(dimension.maxScore).toBeGreaterThan(0)
        expect(dimension.indicators.length).toBeGreaterThan(0)
      }
    }
  })

  it('does not silently promote or reproduce the legacy authored scenario list', () => {
    const legacyNames = [...legacyScenarios.matchAll(/name:\s*'([^']+)'/g)].map(
      (match) => match[1],
    )
    expect(legacyNames.length).toBeGreaterThan(0)

    for (const name of legacyNames) {
      expect(catalogSource).not.toContain(name)
    }
    expect(loaderSource).not.toMatch(/from\s+['"][^'"]*data\/scenarios['"]/)
    expect(loaderSource).not.toMatch(/\bclientScenarios\b/)
    expect(catalogSource).not.toMatch(/\bclientScenarios\b/)
  })
})
