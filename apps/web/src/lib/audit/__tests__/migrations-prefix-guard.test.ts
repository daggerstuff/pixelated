// @vitest-environment node
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'db/migrations')

// These two duplicate prefixes predate the guard. Their files are already
// applied and tracked by filename, so renaming them would orphan
// schema_migrations rows. Only these exact pairs are grandfathered; any
// additional file reusing 011 or 021 is a new duplicate and must fail.
const GRANDFATHERED_DUPLICATE_PAIRS: Readonly<
  Record<string, readonly string[]>
> = {
  '011': [
    '011_add_workspace_id_to_users.sql',
    '011_create_audit_logs_table.sql',
  ],
  '021': ['021_ehr_app_role.sql', '021_ehr_document_type_backfill.sql'],
}

const MIGRATION_FILE_PATTERN = /^(\d{3})_.+\.sql$/

interface DuplicatePrefix {
  prefix: string
  files: string[]
}

function findDuplicateMigrationPrefixes(
  directory: string,
  grandfathered: Readonly<
    Record<string, readonly string[]>
  > = GRANDFATHERED_DUPLICATE_PAIRS,
): DuplicatePrefix[] {
  const groups = new Map<string, string[]>()
  for (const file of readdirSync(directory)) {
    if (file.endsWith('.rollback.sql')) continue
    const match = MIGRATION_FILE_PATTERN.exec(file)
    if (!match) continue
    const prefix = match[1] ?? ''
    const group = groups.get(prefix) ?? []
    group.push(file)
    groups.set(prefix, group)
  }

  const duplicates: DuplicatePrefix[] = []
  for (const [prefix, group] of groups) {
    if (group.length < 2) continue
    const sorted = [...group].sort()
    const allowed = grandfathered[prefix]
    const allowedSorted = allowed ? [...allowed].sort() : []
    const isGrandfathered =
      allowedSorted.length === sorted.length &&
      sorted.every((file, index) => file === allowedSorted[index])
    if (!isGrandfathered) duplicates.push({ prefix, files: sorted })
  }
  return duplicates
}

function assertUniqueMigrationPrefixes(directory: string): void {
  const duplicates = findDuplicateMigrationPrefixes(directory)
  if (duplicates.length > 0) {
    throw new Error(
      `Duplicate migration prefix(es): ${duplicates
        .map(({ prefix, files }) => `${prefix} (${files.join(', ')})`)
        .join('; ')}`,
    )
  }
}

const tempDirs: string[] = []

function makeFixtureDir(files: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'migration-prefix-guard-'))
  tempDirs.push(dir)
  for (const file of files) {
    writeFileSync(path.join(dir, file), '-- fixture\n')
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('db/migrations duplicate-prefix guard', () => {
  it('passes on the current migrations directory with only 011 and 021 grandfathered', () => {
    expect(findDuplicateMigrationPrefixes(MIGRATIONS_DIR)).toEqual([])
    expect(() => assertUniqueMigrationPrefixes(MIGRATIONS_DIR)).not.toThrow()

    const files = readdirSync(MIGRATIONS_DIR)
    for (const pair of Object.values(GRANDFATHERED_DUPLICATE_PAIRS)) {
      for (const file of pair) expect(files).toContain(file)
    }
  })

  it('fails when a new duplicate numeric prefix is injected in the fixture', () => {
    const dir = makeFixtureDir([
      '010_create_workspaces_table.sql',
      '010_create_workspaces_table.rollback.sql',
      '011_add_workspace_id_to_users.sql',
      '011_create_audit_logs_table.sql',
      '029_audit_logs_workspace.sql',
      '029_duplicate_injected.sql',
    ])

    expect(findDuplicateMigrationPrefixes(dir)).toEqual([
      {
        prefix: '029',
        files: ['029_audit_logs_workspace.sql', '029_duplicate_injected.sql'],
      },
    ])
    expect(() => assertUniqueMigrationPrefixes(dir)).toThrow(
      /Duplicate migration prefix.*029/,
    )
  })

  it('rejects a third file reusing the grandfathered 011 or 021 prefix', () => {
    const dir = makeFixtureDir([
      '011_add_workspace_id_to_users.sql',
      '011_create_audit_logs_table.sql',
      '011_injected_third.sql',
    ])

    expect(findDuplicateMigrationPrefixes(dir)).toEqual([
      {
        prefix: '011',
        files: [
          '011_add_workspace_id_to_users.sql',
          '011_create_audit_logs_table.sql',
          '011_injected_third.sql',
        ],
      },
    ])
  })

  it('ignores rollback files and non-numbered bootstrap SQL', () => {
    const dir = makeFixtureDir([
      '001_create_initial_tables.sql',
      '001_create_initial_tables.rollback.sql',
      '002_other.rollback.sql',
      'create_contacts.sql',
      'create_documents.sql',
    ])

    expect(findDuplicateMigrationPrefixes(dir)).toEqual([])
  })
})
