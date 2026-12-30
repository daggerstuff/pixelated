/**
 * Inventory sweep reconciliation for the L05 truth check.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

import {
  inventoryRegistryPath,
  repoRoot,
  sweepScriptPath,
} from './reconcile-l05-common.mjs'

function runInventorySweep(ctx) {
  const expectedSurfaceCount = JSON.parse(
    readFileSync(inventoryRegistryPath, 'utf8'),
  ).surfaces.length
  console.log(`\n== Inventory sweep (${expectedSurfaceCount} surfaces) ==`)
  const { options, check } = ctx
  if (options.skipSweep) {
    check(false, 'sweep.skipped', '--skip-sweep was passed')
    return
  }

  const result = spawnSync(
    process.execPath,
    [
      sweepScriptPath,
      '--base-url',
      options.baseUrl,
      '--fixture-tokens',
      options.fixtureTokens,
      '--client-id',
      options.clientId,
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        SWEEP_ADMIN_TOKEN: '',
        SWEEP_TRAINEE_TOKEN: '',
      },
    },
  )
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  process.stdout.write(output.endsWith('\n') || output.length === 0 ? output : `${output}\n`)

  check(
    result.status === 0,
    'sweep.exit-code',
    `exit=${result.status}`,
  )
  const lines = output
    .split('\n')
    .filter((line) => /^\[\d+\] (PASS|FAIL) /.test(line))
  check(
    lines.length === expectedSurfaceCount,
    'sweep.surface-count',
    `${lines.length} classified lines`,
  )
  const failLines = lines.filter((line) => /^\[\d+\] FAIL /.test(line))
  const passLines = lines.filter((line) => /^\[\d+\] PASS /.test(line))
  check(
    failLines.length === 0 && passLines.length === expectedSurfaceCount,
    'sweep.all-pass',
    `PASS=${passLines.length} FAIL=${failLines.length}`,
  )

  const observed = passLines
    .map((line) => line.match(/^\[\d+\] PASS (\S+)/)?.[1])
    .filter(Boolean)
  const allowed = new Set(['real', 'removed', 'honest-empty'])
  const counts = {}
  for (const disposition of observed) {
    counts[disposition] = (counts[disposition] ?? 0) + 1
  }
  check(
    observed.every((disposition) => allowed.has(disposition)) &&
      (counts.gated ?? 0) === 0,
    'sweep.dispositions',
    `real=${counts.real ?? 0} gated=${counts.gated ?? 0} removed=${counts.removed ?? 0} honest-empty=${counts['honest-empty'] ?? 0}`,
  )
  const summaryLine = output
    .split('\n')
    .find((line) => line.startsWith('Summary:'))
  const failedMatch = summaryLine?.match(/failed=(\d+)/)
  check(
    failedMatch?.[1] === '0',
    'sweep.summary',
    summaryLine ?? 'missing summary line',
  )
  const gatedMatch = summaryLine?.match(/gated=(\d+)/)
  check(
    gatedMatch?.[1] === '0',
    'sweep.gated-zero',
    summaryLine ?? 'missing summary line',
  )
  check(
    !/\b410\b/.test(lines.join('\n')),
    'sweep.no-410',
    'no surface observed HTTP 410',
  )
  check(
    !/fabricated/i.test(lines.join('\n')),
    'sweep.no-fabricated',
    'no surface classified as fabricated',
  )
}

export { runInventorySweep }
