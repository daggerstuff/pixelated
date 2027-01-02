import { spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  UNPAIRED_ROLLBACK_ALLOWLIST,
  classifyMigrations,
  droppedTables,
  inspectMigrations,
} from '../../../scripts/ci/migration-validation.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const SCRIPT = resolve(REPO_ROOT, 'scripts/ci/migration-validation.mjs')
const MIGRATIONS_DIR = resolve(REPO_ROOT, 'db/migrations')

const tempRoots: string[] = []

function makeFixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'migration-validation-'))
  tempRoots.push(root)
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(root, name), content)
  }
  return root
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

describe('droppedTables', () => {
  it('extracts table names from DROP TABLE statements with schema prefixes', () => {
    const sql = [
      'DROP TABLE IF EXISTS public.training_deletion_ledger;',
      'drop table "widgets";',
      'DROP TABLE other;',
    ].join('\n')

    expect(droppedTables(sql)).toEqual([
      'training_deletion_ledger',
      'widgets',
      'other',
    ])
  })

  it('ignores DROP TABLE text inside SQL comments', () => {
    const sql = [
      '-- Preserve history; do not DROP TABLE users;',
      '/* DROP TABLE sessions; */',
      'DROP TABLE IF EXISTS audit_logs;',
    ].join('\n')

    expect(droppedTables(sql)).toEqual(['audit_logs'])
  })
})

describe('classifyMigrations', () => {
  it('reports missing, allowlisted, orphan, and paired migrations', () => {
    const result = classifyMigrations(
      [
        '001_init.sql',
        '001_init.rollback.sql',
        '002_unpaired.sql',
        'create_documents.sql',
        '099_orphan.rollback.sql',
      ],
      new Set(['create_documents.sql']),
    )

    expect(result.forward).toEqual([
      '001_init.sql',
      '002_unpaired.sql',
      'create_documents.sql',
    ])
    expect(result.missing).toEqual(['002_unpaired.sql'])
    expect(result.allowlisted).toEqual(['create_documents.sql'])
    expect(result.orphanRollbacks).toEqual(['099_orphan.rollback.sql'])
    expect(result.staleAllowlist).toEqual([])
  })

  it('reports allowlist entries that now have a rollback', () => {
    const result = classifyMigrations(
      ['001_init.sql', '001_init.rollback.sql'],
      new Set(['001_init.sql']),
    )

    expect(result.allowlisted).toEqual([])
    expect(result.staleAllowlist).toEqual(['001_init.sql'])
  })
})

describe('inspectMigrations', () => {
  it('orders rollbacks newest-first and collects declared drops', () => {
    const dir = makeFixture({
      '001_init.sql': 'CREATE TABLE IF NOT EXISTS first_table (id int);',
      '001_init.rollback.sql': 'DROP TABLE IF EXISTS first_table;',
      '002_more.sql': 'CREATE TABLE IF NOT EXISTS second_table (id int);',
      '002_more.rollback.sql': 'DROP TABLE IF EXISTS second_table;',
    })
    const files = readdirSync(dir)

    const result = inspectMigrations(files, dir)

    expect(result.rollbackPlan).toEqual([
      '002_more.rollback.sql',
      '001_init.rollback.sql',
    ])
    expect(result.expectedDroppedTables).toEqual([
      'first_table',
      'second_table',
    ])
  })

  it('fails pairing on an unpaired forward migration', () => {
    const dir = makeFixture({
      '001_init.sql': 'CREATE TABLE IF NOT EXISTS first_table (id int);',
      '001_init.rollback.sql': 'DROP TABLE IF EXISTS first_table;',
      '002_new.sql': 'CREATE TABLE IF NOT EXISTS second_table (id int);',
    })
    const files = readdirSync(dir)

    const result = inspectMigrations(files, dir)

    expect(result.missing).toEqual(['002_new.sql'])
  })
})

describe('migration-validation CLI', () => {
  it('writes the rollback plan and drop expectations for a valid directory', () => {
    const dir = makeFixture({
      '001_init.sql': 'CREATE TABLE IF NOT EXISTS widgets (id int);',
      '001_init.rollback.sql': 'DROP TABLE IF EXISTS widgets;',
      'create_documents.sql': 'CREATE TABLE IF NOT EXISTS documents (id int);',
    })
    const plan = join(dir, 'plan.txt')
    const dropped = join(dir, 'dropped.txt')

    const result = runCli([
      '--dir',
      dir,
      '--plan',
      plan,
      '--dropped-tables',
      dropped,
    ])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain(
      '::warning title=Unpaired migration::create_documents.sql',
    )
    expect(readFileSync(plan, 'utf8').trim()).toBe('001_init.rollback.sql')
    expect(readFileSync(dropped, 'utf8').trim()).toBe('widgets')
  })

  it('fails with an error annotation for a new unpaired migration', () => {
    const dir = makeFixture({
      '001_init.sql': 'CREATE TABLE IF NOT EXISTS widgets (id int);',
      '001_init.rollback.sql': 'DROP TABLE IF EXISTS widgets;',
      '002_new.sql': 'CREATE TABLE IF NOT EXISTS things (id int);',
    })

    const result = runCli(['--dir', dir])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      '::error title=Migration rollback pairing::Missing rollback for 002_new.sql',
    )
  })

  it('fails for an orphan rollback with no forward migration', () => {
    const dir = makeFixture({
      '001_init.sql': 'CREATE TABLE IF NOT EXISTS widgets (id int);',
      '001_init.rollback.sql': 'DROP TABLE IF EXISTS widgets;',
      '002_gone.rollback.sql': 'DROP TABLE IF EXISTS gone;',
    })

    const result = runCli(['--dir', dir])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      '::error title=Migration rollback pairing::Orphan rollback 002_gone.rollback.sql',
    )
  })

  it('fails instead of vacuously passing when no rollbacks exist', () => {
    const dir = makeFixture({
      'create_documents.sql': 'CREATE TABLE IF NOT EXISTS documents (id int);',
    })

    const result = runCli(['--dir', dir])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('rollback test would be vacuous')
  })

  it('keeps the real migrations directory paired except the documented allowlist', () => {
    const files = readdirSync(MIGRATIONS_DIR)
    const result = inspectMigrations(files, MIGRATIONS_DIR)

    expect(result.missing).toEqual([])
    expect(result.orphanRollbacks).toEqual([])
    expect([...result.allowlisted].sort((a, b) => a.localeCompare(b))).toEqual(
      [...UNPAIRED_ROLLBACK_ALLOWLIST].sort((a, b) => a.localeCompare(b)),
    )
    expect(result.rollbackPlan).toContain(
      '001_create_initial_tables.rollback.sql',
    )
    expect(result.rollbackPlan).toContain(
      '021_ehr_document_type_backfill.rollback.sql',
    )
    expect(result.expectedDroppedTables).toContain('users')
    expect(result.expectedDroppedTables).toContain('bias_analyses')
  })
})
