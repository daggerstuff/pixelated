import { describe, it, expect } from 'vitest'

import {
  classifyDeadFlags,
  countReferences,
  parseRegistryFlagNames,
} from '../../../scripts/ci/flag-audit.mjs'

const REGISTRY_SOURCE = [
  'export const FEATURE_FLAG_REGISTRY = {',
  '  alphaFlag: {',
  "    description: 'first',",
  '  },',
  '  beta_flag: {',
  "    description: 'not a valid key shape',",
  '  },',
  '  gammaFlag: {',
  "    description: 'second',",
  '  },',
  '}',
].join('\n')

describe('parseRegistryFlagNames', () => {
  it('extracts camelCase registry keys in source order', () => {
    expect(parseRegistryFlagNames(REGISTRY_SOURCE)).toEqual([
      'alphaFlag',
      'gammaFlag',
    ])
  })

  it('returns an empty list for an empty registry', () => {
    expect(
      parseRegistryFlagNames('export const FEATURE_FLAG_REGISTRY = {\n}\n'),
    ).toEqual([])
  })

  it('throws when the registry declaration is missing', () => {
    expect(() => parseRegistryFlagNames('export const OTHER = {}')).toThrow(
      /FEATURE_FLAG_REGISTRY not found/,
    )
  })
})

describe('countReferences', () => {
  it('counts each source file once even with several reference forms', () => {
    const sources = [
      "if (isFeatureEnabled('alphaFlag')) { run() }\nif (features.alphaFlag) { run() }",
      "const flag = resolveFeatureFlag('alphaFlag', 'off')",
      'const unrelated = true',
    ]

    expect(countReferences('alphaFlag', sources)).toBe(2)
  })

  it('matches double-quoted direct calls', () => {
    expect(
      countReferences('alphaFlag', ['isFeatureEnabled("alphaFlag")']),
    ).toBe(1)
  })

  it('does not match a different flag with the same prefix', () => {
    const sources = ["isFeatureEnabled('alphaFlagV2')", 'features.alphaFlagV2']

    expect(countReferences('alphaFlag', sources)).toBe(0)
  })
})

describe('classifyDeadFlags', () => {
  it('flags a newly registered flag with zero references as born dead', () => {
    const result = classifyDeadFlags({
      names: ['newFlag'],
      current: { newFlag: { references: 0 } },
      baseline: {},
    })

    expect(result.dead).toEqual([
      'newFlag: added to the registry with no references (born dead).',
    ])
    expect(result.vacuous).toBe(false)
  })

  it('flags a flag that was live at baseline and lost its references', () => {
    const result = classifyDeadFlags({
      names: ['liveFlag'],
      current: { liveFlag: { references: 0 } },
      baseline: { liveFlag: { references: 3 } },
    })

    expect(result.dead).toEqual([
      'liveFlag: was live at baseline, now has zero references.',
    ])
  })

  it('keeps a staged baseline flag and a referenced flag alive', () => {
    const result = classifyDeadFlags({
      names: ['stagedFlag', 'wiredFlag'],
      current: {
        stagedFlag: { references: 0 },
        wiredFlag: { references: 2 },
      },
      baseline: {
        stagedFlag: { references: 0 },
        wiredFlag: { references: 1 },
      },
    })

    expect(result.dead).toEqual([])
  })

  it('reports retired flags that remain in the baseline', () => {
    const result = classifyDeadFlags({
      names: ['currentFlag'],
      current: { currentFlag: { references: 1 } },
      baseline: { currentFlag: { references: 1 }, oldFlag: { references: 2 } },
    })

    expect(result.retired).toEqual(['oldFlag'])
  })

  it('marks an empty registry as a vacuous audit', () => {
    const result = classifyDeadFlags({
      names: [],
      current: {},
      baseline: {},
    })

    expect(result).toEqual({ dead: [], retired: [], vacuous: true })
  })
})
