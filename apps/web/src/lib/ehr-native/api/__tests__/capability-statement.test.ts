import { describe, expect, it } from 'vitest'

import { generateCapabilityStatement } from '../capability-statement'

interface ResourceEntry {
  type: string
  interaction: Array<{ code: string }>
}

function resourceEntries(statement: Record<string, unknown>): ResourceEntry[] {
  const rest = statement['rest'] as Array<{ resource: ResourceEntry[] }>
  return rest[0].resource
}

function interactionsFor(
  statement: Record<string, unknown>,
  type: string,
): string[] {
  const entry = resourceEntries(statement).find((r) => r.type === type)
  if (!entry) throw new Error(`No capability entry for ${type}`)
  return entry.interaction.map((i) => i.code)
}

describe('generateCapabilityStatement — update interactions', () => {
  const statement = generateCapabilityStatement()

  it('advertises versioned-update on the server', () => {
    expect(statement['versioning']).toBe('versioned-update')
  })

  it.each(['Patient', 'Encounter', 'Observation', 'Appointment'])(
    'declares the update interaction for %s',
    (type) => {
      expect(interactionsFor(statement, type)).toContain('update')
    },
  )

  it('keeps update off for resources with no update path', () => {
    for (const type of ['Claim', 'DocumentReference', 'Consent']) {
      expect(interactionsFor(statement, type)).not.toContain('update')
    }
  })

  it('documents the If-Match precondition contract', () => {
    const rest = statement['rest'] as Array<{ documentation: string }>
    expect(rest[0].documentation).toContain('If-Match')
    expect(rest[0].documentation).toContain('412')
    expect(rest[0].documentation).toContain('ETag')
  })
})
