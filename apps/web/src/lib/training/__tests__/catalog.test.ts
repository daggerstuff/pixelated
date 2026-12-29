/** @vitest-environment node */

/**
 * Catalog v2 loader behavior (VAL-CATALOG-003).
 *
 * The loader reads the authored synthetic catalog and fails closed: a missing
 * approval field, a clinical claim that is not explicitly `false`, or a
 * malformed rule/rubric entry yields `not-approved` with no partial scenario
 * list. The shipped artifact loads as approved, and selection by id returns
 * only an approved scenario.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  getScenarioById,
  loadScenarioCatalog,
  selectScenario,
} from '@/lib/training/catalog'

const readJson = (relativePath: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8'),
  ) as Record<string, unknown>

const shippedCatalog = readJson('../../../data/scenarios/catalog.v2.json')

const clone = (): Record<string, unknown> => structuredClone(shippedCatalog)

type MutableRecord = Record<string, unknown>

const scenarioAt = (source: MutableRecord, index: number): MutableRecord => {
  const scenarios = source['scenarios']
  if (!Array.isArray(scenarios)) throw new Error('expected scenarios array')
  return scenarios[index] as MutableRecord
}

const replyScriptAt = (source: MutableRecord, index = 0): MutableRecord => {
  const scenario = scenarioAt(source, index)
  return scenario['replyScript'] as MutableRecord
}

const rubricAt = (source: MutableRecord, index = 0): MutableRecord => {
  const scenario = scenarioAt(source, index)
  return scenario['rubric'] as MutableRecord
}

const firstTurn = (source: MutableRecord): MutableRecord => {
  const turns = replyScriptAt(source)['turns']
  if (!Array.isArray(turns)) throw new Error('expected turns array')
  return turns[0] as MutableRecord
}

const firstRule = (source: MutableRecord): MutableRecord => {
  const rules = firstTurn(source)['rules']
  if (!Array.isArray(rules)) throw new Error('expected rules array')
  return rules[0] as MutableRecord
}

const firstDimension = (source: MutableRecord): MutableRecord => {
  const dimensions = rubricAt(source)['dimensions']
  if (!Array.isArray(dimensions)) throw new Error('expected dimensions array')
  return dimensions[0] as MutableRecord
}

const expectRefused = (source: unknown): void => {
  const snapshot = loadScenarioCatalog(source)

  expect(snapshot.status).toBe('not-approved')
  expect(snapshot.scenarios).toEqual([])
}

describe('the shipped catalog loads as approved', () => {
  it('returns approved status with the synthetic-only content class and no clinical claim', () => {
    const snapshot = loadScenarioCatalog()

    expect(snapshot.status).toBe('approved')
    if (snapshot.status !== 'approved') return

    expect(snapshot.schemaVersion).toBe(2)
    expect(snapshot.contentClass).toBe('synthetic-training-only')
    expect(snapshot.clinicalClaim).toBe(false)
    expect(snapshot.disclaimer).toMatch(/synthetic/i)
    expect(snapshot.approval.version).toBe('2.0.0')
    expect(snapshot.approval.rubricVersion).toBe('2026.12.1')
    expect(snapshot.approval.approvedBy.trim()).not.toBe('')
    expect(snapshot.approval.scope.trim()).not.toBe('')
    expect(Number.isNaN(Date.parse(snapshot.approval.approvedAt))).toBe(false)
  })

  it('returns exactly the three authored scenarios with metadata, opening, rules, rubric, and disclaimer', () => {
    const snapshot = loadScenarioCatalog()

    expect(snapshot.status).toBe('approved')
    if (snapshot.status !== 'approved') return

    expect(snapshot.scenarios.map((scenario) => scenario.id)).toEqual([
      'synthetic-meeting-discomfort',
      'synthetic-missed-goal',
      'synthetic-asking-help',
    ])

    for (const scenario of snapshot.scenarios) {
      expect(scenario.title.trim()).not.toBe('')
      expect(scenario.description.trim()).not.toBe('')
      expect(scenario.disclaimer).toMatch(/synthetic/i)
      expect(scenario.profile.name.trim()).not.toBe('')
      expect(scenario.profile.age).toBeGreaterThan(0)
      expect(scenario.profile.gender.trim()).not.toBe('')
      expect(scenario.profile.personalityType.trim()).not.toBe('')
      expect(scenario.profile.presentingProblem.trim()).not.toBe('')
      expect(scenario.openingClientTurn.content.trim()).not.toBe('')
      expect(scenario.replyScript.turns.length).toBeGreaterThan(0)
      expect(scenario.replyScript.fallbackReply.trim()).not.toBe('')
      expect(scenario.rubric.dimensions.length).toBeGreaterThan(0)
    }
  })

  it('maps the three scenarios to beginner, intermediate, and advanced', () => {
    const snapshot = loadScenarioCatalog()

    expect(snapshot.status).toBe('approved')
    if (snapshot.status !== 'approved') return

    expect(
      snapshot.scenarios.map((scenario) => [scenario.id, scenario.difficulty]),
    ).toEqual([
      ['synthetic-meeting-discomfort', 'beginner'],
      ['synthetic-missed-goal', 'intermediate'],
      ['synthetic-asking-help', 'advanced'],
    ])
  })
})

describe('the catalog loader fails closed', () => {
  it('refuses a source that is not an object', () => {
    expectRefused(null)
    expectRefused([])
    expectRefused('approved')
    expectRefused(42)
  })

  it('refuses a missing or wrong schema version', () => {
    const missing = clone()
    delete missing['schemaVersion']
    expectRefused(missing)

    const wrong = clone()
    wrong['schemaVersion'] = 1
    expectRefused(wrong)
  })

  it('refuses a missing or wrong content class', () => {
    const missing = clone()
    delete missing['contentClass']
    expectRefused(missing)

    const wrong = clone()
    wrong['contentClass'] = 'clinical-training'
    expectRefused(wrong)
  })

  it('refuses any clinicalClaim other than the boolean false', () => {
    const claimed = clone()
    claimed['clinicalClaim'] = true
    expectRefused(claimed)

    const stringly = clone()
    stringly['clinicalClaim'] = 'false'
    expectRefused(stringly)

    const missing = clone()
    delete missing['clinicalClaim']
    expectRefused(missing)
  })

  it('refuses missing or malformed approval metadata', () => {
    const approval = shippedCatalog['approval'] as MutableRecord
    for (const field of [
      'version',
      'rubricVersion',
      'approvedBy',
      'approvedAt',
      'scope',
    ]) {
      const missing = clone()
      const nextApproval = { ...approval }
      delete nextApproval[field]
      missing['approval'] = nextApproval
      expectRefused(missing)

      const empty = clone()
      empty['approval'] = { ...approval, [field]: '' }
      expectRefused(empty)
    }

    const missingApproval = clone()
    delete missingApproval['approval']
    expectRefused(missingApproval)

    const badDate = clone()
    badDate['approval'] = {
      ...approval,
      approvedAt: 'not-a-date',
    }
    expectRefused(badDate)
  })

  it('refuses a missing or empty catalog disclaimer', () => {
    const missing = clone()
    delete missing['disclaimer']
    expectRefused(missing)

    const empty = clone()
    empty['disclaimer'] = '   '
    expectRefused(empty)
  })

  it('refuses missing, empty, or malformed scenarios', () => {
    const missing = clone()
    delete missing['scenarios']
    expectRefused(missing)

    const notArray = clone()
    notArray['scenarios'] = {}
    expectRefused(notArray)

    const empty = clone()
    empty['scenarios'] = []
    expectRefused(empty)

    const duplicate = clone()
    const second = scenarioAt(duplicate, 1)
    second['id'] = scenarioAt(duplicate, 0)['id']
    expectRefused(duplicate)
  })

  it('refuses malformed per-scenario metadata, profile, opening turn, or disclaimer', () => {
    const cases: Array<(source: MutableRecord) => void> = [
      (source) => {
        delete scenarioAt(source, 0)['title']
      },
      (source) => {
        scenarioAt(source, 0)['difficulty'] = 'expert'
      },
      (source) => {
        delete scenarioAt(source, 0)['description']
      },
      (source) => {
        delete scenarioAt(source, 0)['disclaimer']
      },
      (source) => {
        delete scenarioAt(source, 0)['profile']
      },
      (source) => {
        const profile = scenarioAt(source, 0)['profile'] as MutableRecord
        delete profile['name']
      },
      (source) => {
        const profile = scenarioAt(source, 0)['profile'] as MutableRecord
        profile['age'] = 0
      },
      (source) => {
        const profile = scenarioAt(source, 0)['profile'] as MutableRecord
        profile['presentingProblem'] = ''
      },
      (source) => {
        delete scenarioAt(source, 0)['openingClientTurn']
      },
      (source) => {
        const opening = scenarioAt(source, 0)[
          'openingClientTurn'
        ] as MutableRecord
        opening['content'] = ' '
      },
    ]

    for (const mutate of cases) {
      const source = clone()
      mutate(source)
      expectRefused(source)
    }
  })

  it('refuses malformed turn-keyed reply rules and fallback', () => {
    const cases: Array<(source: MutableRecord) => void> = [
      (source) => {
        delete scenarioAt(source, 0)['replyScript']
      },
      (source) => {
        replyScriptAt(source)['turns'] = []
      },
      (source) => {
        delete replyScriptAt(source)['fallbackReply']
      },
      (source) => {
        replyScriptAt(source)['fallbackReply'] = '  '
      },
      (source) => {
        firstTurn(source)['turnIndex'] = -1
      },
      (source) => {
        firstTurn(source)['turnIndex'] = 0.5
      },
      (source) => {
        const turns = replyScriptAt(source)['turns']
        if (!Array.isArray(turns)) throw new Error('expected turns')
        const second = turns[1] as MutableRecord
        second['turnIndex'] = (turns[0] as MutableRecord)['turnIndex']
      },
      (source) => {
        firstTurn(source)['rules'] = []
      },
      (source) => {
        delete firstRule(source)['id']
      },
      (source) => {
        const rules = firstTurn(source)['rules']
        if (!Array.isArray(rules)) throw new Error('expected rules')
        const second = rules[1] as MutableRecord
        second['id'] = (rules[0] as MutableRecord)['id']
      },
      (source) => {
        firstRule(source)['keywords'] = []
      },
      (source) => {
        firstRule(source)['keywords'] = ['nervous', '']
      },
      (source) => {
        firstRule(source)['reply'] = ''
      },
      (source) => {
        firstTurn(source)['defaultReply'] = ''
      },
    ]

    for (const mutate of cases) {
      const source = clone()
      mutate(source)
      expectRefused(source)
    }
  })

  it('refuses malformed deterministic rubric dimensions', () => {
    const cases: Array<(source: MutableRecord) => void> = [
      (source) => {
        delete scenarioAt(source, 0)['rubric']
      },
      (source) => {
        rubricAt(source)['dimensions'] = []
      },
      (source) => {
        delete firstDimension(source)['id']
      },
      (source) => {
        delete firstDimension(source)['label']
      },
      (source) => {
        delete firstDimension(source)['description']
      },
      (source) => {
        firstDimension(source)['maxScore'] = 0
      },
      (source) => {
        firstDimension(source)['maxScore'] = 1.5
      },
      (source) => {
        firstDimension(source)['weight'] = 0
      },
      (source) => {
        firstDimension(source)['indicators'] = []
      },
      (source) => {
        firstDimension(source)['indicators'] = ['how', 3]
      },
      (source) => {
        const dimensions = rubricAt(source)['dimensions']
        if (!Array.isArray(dimensions)) throw new Error('expected dimensions')
        const second = dimensions[1] as MutableRecord
        second['id'] = (dimensions[0] as MutableRecord)['id']
      },
      (source) => {
        const dimensions = rubricAt(source)['dimensions']
        if (!Array.isArray(dimensions)) throw new Error('expected dimensions')
        for (const dimension of dimensions) {
          ;(dimension as MutableRecord)['weight'] = 0.2
        }
      },
    ]

    for (const mutate of cases) {
      const source = clone()
      mutate(source)
      expectRefused(source)
    }
  })

  it('returns no partial catalog when a later scenario is malformed', () => {
    const source = clone()
    delete scenarioAt(source, 2)['rubric']

    const snapshot = loadScenarioCatalog(source)

    expect(snapshot.status).toBe('not-approved')
    expect(snapshot.scenarios).toEqual([])
  })

  it('accepts an approved catalog with well-formed entries', () => {
    const snapshot = loadScenarioCatalog(clone())

    expect(snapshot.status).toBe('approved')
    if (snapshot.status !== 'approved') return
    expect(snapshot.scenarios).toHaveLength(3)
  })
})

describe('selection by scenario id', () => {
  it('selects an approved scenario by id', () => {
    const catalog = loadScenarioCatalog()

    const scenario = selectScenario(catalog, 'synthetic-missed-goal')

    expect(scenario).not.toBeNull()
    expect(scenario?.id).toBe('synthetic-missed-goal')
    expect(scenario?.difficulty).toBe('intermediate')
    expect(scenario?.openingClientTurn.content.trim()).not.toBe('')
    expect(scenario?.replyScript.fallbackReply.trim()).not.toBe('')
    expect(scenario?.rubric.dimensions.length).toBeGreaterThan(0)
    expect(scenario?.disclaimer).toMatch(/synthetic/i)
  })

  it('returns null for an unknown, empty, or missing id', () => {
    const catalog = loadScenarioCatalog()

    expect(selectScenario(catalog, 'not-a-scenario')).toBeNull()
    expect(selectScenario(catalog, '')).toBeNull()
    expect(selectScenario(catalog, null)).toBeNull()
    expect(selectScenario(catalog, undefined)).toBeNull()
  })

  it('returns null when the catalog is not approved', () => {
    const refused = loadScenarioCatalog(null)

    expect(selectScenario(refused, 'synthetic-meeting-discomfort')).toBeNull()
  })

  it('getScenarioById selects from the shipped artifact and refuses malformed sources', () => {
    expect(getScenarioById('synthetic-asking-help')?.difficulty).toBe(
      'advanced',
    )
    expect(getScenarioById('not-a-scenario')).toBeNull()
    expect(getScenarioById('synthetic-asking-help', null)).toBeNull()
    expect(
      getScenarioById('synthetic-asking-help', { clinicalClaim: true }),
    ).toBeNull()
  })
})
