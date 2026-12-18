import { describe, expect, it } from 'vitest'

import { generateCapabilityStatement } from '../capability-statement'

interface ResourceEntry {
  type: string
  interaction: Array<{ code: string }>
  versioning?: string
}

function resourceEntries(statement: Record<string, unknown>): ResourceEntry[] {
  const rest = statement['rest'] as Array<{ resource: ResourceEntry[] }>
  return rest[0].resource
}

function entryFor(
  statement: Record<string, unknown>,
  type: string,
): ResourceEntry {
  const entry = resourceEntries(statement).find((r) => r.type === type)
  if (!entry) throw new Error(`No capability entry for ${type}`)
  return entry
}

function interactionsFor(
  statement: Record<string, unknown>,
  type: string,
): string[] {
  return entryFor(statement, type).interaction.map((i) => i.code)
}

describe('generateCapabilityStatement — update interactions', () => {
  const statement = generateCapabilityStatement()

  it('places versioning on the versioned resources, per FHIR R4', () => {
    expect(statement['versioning']).toBeUndefined()
    for (const type of ['Patient', 'Encounter', 'Observation', 'Appointment']) {
      expect(entryFor(statement, type).versioning).toBe('versioned')
    }
    for (const type of ['Claim', 'DocumentReference', 'Consent']) {
      expect(entryFor(statement, type).versioning).toBeUndefined()
    }
  })

  it.each(['Patient', 'Encounter', 'Observation', 'Appointment'])(
    'declares the patch interaction for %s',
    (type) => {
      expect(interactionsFor(statement, type)).toContain('patch')
      expect(interactionsFor(statement, type)).not.toContain('update')
    },
  )

  it('keeps update off for resources with no update path', () => {
    for (const type of ['Claim', 'DocumentReference', 'Consent']) {
      expect(interactionsFor(statement, type)).not.toContain('update')
    }
  })
})
