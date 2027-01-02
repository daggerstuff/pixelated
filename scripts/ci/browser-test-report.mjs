#!/usr/bin/env node
/**
 * Consolidates Playwright JSON results from the browser-tests workflow into a
 * single HTML report, and fails when the artifacts contain no evidence that
 * tests actually ran.
 *
 * Playwright's JSON reporter (v2) reports totals under `stats`:
 * `expected`, `unexpected`, `flaky` and `skipped`. The old workflow parsed
 * Mocha-style `passes`/`failures` arrays that Playwright never writes, so an
 * empty download produced 0/0 and was reported as a pass.
 *
 * Usage:
 *   node scripts/ci/browser-test-report.mjs \
 *     --results-dir all-test-results \
 *     --output report.html \
 *     --notification notification.txt
 *
 * Exit codes: 0 only when at least one test executed and none failed.
 */

import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

function parseArgs(argv) {
  const args = {
    resultsDir: 'all-test-results',
    output: 'report.html',
    notification: 'notification.txt',
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (flag === '--results-dir' && value) {
      args.resultsDir = value
      index += 1
    } else if (flag === '--output' && value) {
      args.output = value
      index += 1
    } else if (flag === '--notification' && value) {
      args.notification = value
      index += 1
    } else {
      throw new Error(`Unknown or incomplete argument: ${flag}`)
    }
  }
  return args
}

function findResultFiles(directory) {
  if (!existsSync(directory)) return []
  const files = []
  const pending = [directory]
  while (pending.length > 0) {
    const current = pending.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) pending.push(fullPath)
      else if (entry.isFile() && entry.name === 'results.json') {
        files.push(fullPath)
      }
    }
  }
  return files.sort()
}

function readPlaywrightReport(file) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  const stats = parsed?.stats
  if (!stats || typeof stats !== 'object') {
    throw new Error('missing Playwright `stats` object')
  }
  const readCount = (key) => {
    const value = Number(stats[key] ?? 0)
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`invalid stats.${key}: ${JSON.stringify(stats[key])}`)
    }
    return value
  }
  return {
    file,
    expected: readCount('expected'),
    skipped: readCount('skipped'),
    unexpected: readCount('unexpected'),
    flaky: readCount('flaky'),
    errors: Array.isArray(parsed.errors) ? parsed.errors : [],
    failures: collectFailedTests(parsed.suites),
  }
}

function collectFailedTests(suites, failures = []) {
  for (const suite of suites ?? []) {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        if (test.status === 'unexpected') {
          failures.push({
            project: test.projectName ?? 'unknown',
            file: spec.file ?? suite.file ?? 'unknown',
            title: spec.title ?? 'unknown',
          })
        }
      }
    }
    collectFailedTests(suite.suites, failures)
  }
  return failures
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function formatError(error) {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    if (typeof error.message === 'string') return error.message
    try {
      return JSON.stringify(error)
    } catch {
      return String(error)
    }
  }
  return String(error)
}

function renderReport({ status, reason, reports, parseErrors, totals }) {
  const generatedAt = new Date().toISOString()
  const repository = process.env.GITHUB_REPOSITORY ?? 'unknown'
  const branch = process.env.GITHUB_REF_NAME ?? 'unknown'
  const commit = process.env.GITHUB_SHA ?? 'unknown'
  const serverUrl = process.env.GITHUB_SERVER_URL ?? 'https://github.com'
  const runId = process.env.GITHUB_RUN_ID ?? 'unknown'
  const workflowUrl = `${serverUrl}/${repository}/actions/runs/${runId}`

  const parts = []
  parts.push('<!DOCTYPE html>')
  parts.push('<html lang="en">')
  parts.push('<head>')
  parts.push('<meta charset="utf-8">')
  parts.push('<title>Browser Compatibility Test Report</title>')
  parts.push('<style>')
  parts.push('body { font-family: Arial, sans-serif; margin: 20px; }')
  parts.push('.header { background: #f5f5f5; padding: 20px; }')
  parts.push('.summary { background: #e8f4fd; padding: 15px; margin: 10px 0; }')
  parts.push('.issues { background: #fff2f2; padding: 15px; margin: 10px 0; }')
  parts.push('.success { background: #f0f8f0; padding: 15px; margin: 10px 0; }')
  parts.push('pre { background: #f8f8f8; padding: 10px; overflow-x: auto; }')
  parts.push(
    '.issue-item { margin: 5px 0; padding: 5px; background: #ffebee; border-left: 3px solid #f44336; }',
  )
  parts.push('</style>')
  parts.push('</head>')
  parts.push('<body>')
  parts.push('<div class="header">')
  parts.push('<h1>Browser Compatibility Test Results</h1>')
  parts.push(`<p><strong>Generated:</strong> ${escapeHtml(generatedAt)}</p>`)
  parts.push(`<p><strong>Repository:</strong> ${escapeHtml(repository)}</p>`)
  parts.push(`<p><strong>Branch:</strong> ${escapeHtml(branch)}</p>`)
  parts.push(`<p><strong>Commit:</strong> ${escapeHtml(commit)}</p>`)
  parts.push(
    `<p><strong>Workflow Run:</strong> <a href="${escapeHtml(workflowUrl)}">${escapeHtml(runId)}</a></p>`,
  )
  parts.push(`<p><strong>Status:</strong> ${escapeHtml(status)}</p>`)
  parts.push('</div>')

  if (reports.length > 0) {
    parts.push('<div class="summary">')
    parts.push('<h2>Test Summary</h2>')
    parts.push(`<p><strong>Total Tests:</strong> ${totals.total}</p>`)
    parts.push(`<p><strong>Executed:</strong> ${totals.executed}</p>`)
    parts.push(`<p><strong>Passed:</strong> ${totals.passed}</p>`)
    parts.push(`<p><strong>Failed:</strong> ${totals.failed}</p>`)
    parts.push(`<p><strong>Flaky:</strong> ${totals.flaky}</p>`)
    parts.push(`<p><strong>Skipped:</strong> ${totals.skipped}</p>`)
    parts.push('</div>')
  } else {
    parts.push('<div class="summary">')
    parts.push('<h2>No Test Results Found</h2>')
    parts.push(
      '<p>No Playwright <code>results.json</code> file was found in the downloaded artifacts.</p>',
    )
    parts.push('</div>')
  }

  if (status === 'ok') {
    parts.push('<div class="success">')
    parts.push('<h2>All Tests Passed</h2>')
    parts.push(
      `<p>Executed ${totals.executed} tests with 0 failures.</p>`,
    )
    parts.push('</div>')
  } else {
    parts.push('<div class="issues">')
    parts.push('<h2>Test Run Not Clean</h2>')
    parts.push(`<p>${escapeHtml(reason)}</p>`)
    parts.push('</div>')
  }

  const failures = reports.flatMap((report) => report.failures)
  if (failures.length > 0) {
    parts.push('<div class="issues">')
    parts.push(`<h2>Failed Tests (${failures.length})</h2>`)
    for (const failure of failures.slice(0, 100)) {
      parts.push(
        `<div class="issue-item">[${escapeHtml(failure.project)}] ${escapeHtml(failure.file)}: ${escapeHtml(failure.title)}</div>`,
      )
    }
    if (failures.length > 100) {
      parts.push(`<p>...and ${failures.length - 100} more.</p>`)
    }
    parts.push('</div>')
  }

  const allErrors = [
    ...parseErrors,
    ...reports.flatMap((report) =>
      report.errors.map((error) => `${report.file}: ${formatError(error)}`),
    ),
  ]
  if (allErrors.length > 0) {
    parts.push('<div class="issues">')
    parts.push('<h2>Report Errors</h2>')
    parts.push('<pre>')
    parts.push(escapeHtml(allErrors.join('\n')))
    parts.push('</pre>')
    parts.push('</div>')
  }

  parts.push('<div class="summary">')
  parts.push('<h2>Artifacts</h2>')
  parts.push(
    '<p>Download the <code>browser-test-results</code> artifact for the Playwright HTML report, JSON/JUnit results, screenshots and traces.</p>',
  )
  parts.push('</div>')

  parts.push('</body>')
  parts.push('</html>')
  parts.push('')
  return parts.join('\n')
}

function writeNotification(file, { status, reason, totals }) {
  const repository = process.env.GITHUB_REPOSITORY ?? 'unknown'
  const branch = process.env.GITHUB_REF_NAME ?? 'unknown'
  const commit = process.env.GITHUB_SHA ?? 'unknown'
  const serverUrl = process.env.GITHUB_SERVER_URL ?? 'https://github.com'
  const runId = process.env.GITHUB_RUN_ID ?? 'unknown'
  const workflowUrl = `${serverUrl}/${repository}/actions/runs/${runId}`

  const heading =
    status === 'failed'
      ? 'Browser Compatibility Test Failures Detected'
      : 'Browser Compatibility Test Report Invalid'
  const text = [
    heading,
    '',
    `Repository: ${repository}`,
    `Branch: ${branch}`,
    `Commit: ${commit}`,
    `Status: ${status}`,
    `Reason: ${reason}`,
    '',
    'Test Results:',
    `- Total Tests: ${totals.total}`,
    `- Executed: ${totals.executed}`,
    `- Passed: ${totals.passed}`,
    `- Failed: ${totals.failed}`,
    `- Skipped: ${totals.skipped}`,
    `- Workflow: ${workflowUrl}`,
    '',
    'Please review the test results and address any compatibility issues.',
    '',
  ].join('\n')
  writeFileSync(file, text)
}

function writeGithubValues({ status, totals }) {
  const notify = status === 'ok' ? 'false' : 'true'
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        `issue_count=${totals.failed}`,
        `total_tests=${totals.total}`,
        `passed_tests=${totals.passed}`,
        `failed_tests=${totals.failed}`,
        `skipped_tests=${totals.skipped}`,
        `executed_tests=${totals.executed}`,
        `report_status=${status}`,
        `notify=${notify}`,
        '',
      ].join('\n'),
    )
  }
  if (process.env.GITHUB_ENV) {
    appendFileSync(
      process.env.GITHUB_ENV,
      [
        `ISSUE_COUNT=${totals.failed}`,
        `TOTAL_TESTS=${totals.total}`,
        `EXECUTED_TESTS=${totals.executed}`,
        `REPORT_STATUS=${status}`,
        '',
      ].join('\n'),
    )
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const resultFiles = findResultFiles(args.resultsDir)
  const reports = []
  const parseErrors = []

  for (const file of resultFiles) {
    try {
      reports.push(readPlaywrightReport(file))
    } catch (error) {
      parseErrors.push(`${file}: ${formatError(error)}`)
    }
  }

  const totals = {
    expected: 0,
    skipped: 0,
    unexpected: 0,
    flaky: 0,
  }
  for (const report of reports) {
    totals.expected += report.expected
    totals.skipped += report.skipped
    totals.unexpected += report.unexpected
    totals.flaky += report.flaky
  }
  const total =
    totals.expected + totals.unexpected + totals.flaky + totals.skipped
  const executed = totals.expected + totals.unexpected + totals.flaky
  const passed = totals.expected + totals.flaky
  const failed = totals.unexpected
  const summary = {
    total,
    executed,
    passed,
    failed,
    skipped: totals.skipped,
    flaky: totals.flaky,
  }

  const reportErrors = reports.flatMap((report) => report.errors)
  let status = 'ok'
  let reason = 'All executed tests passed.'

  if (resultFiles.length === 0) {
    status = 'empty'
    reason =
      'No Playwright results.json files were downloaded, so no browser tests can be verified.'
  } else if (parseErrors.length > 0) {
    status = 'error'
    reason = `Failed to parse ${parseErrors.length} Playwright result file(s).`
  } else if (total === 0 || executed === 0) {
    status = 'empty'
    reason =
      total === 0
        ? 'Playwright reported 0 tests; no browser tests were executed.'
        : `Playwright reported ${total} tests but 0 were executed (all skipped).`
  } else if (failed > 0) {
    status = 'failed'
    reason = `${failed} browser test(s) failed.`
  } else if (reportErrors.length > 0) {
    status = 'error'
    reason = `Playwright reported ${reportErrors.length} global error(s).`
  }

  writeFileSync(
    args.output,
    renderReport({ status, reason, reports, parseErrors, totals: summary }),
  )
  if (status !== 'ok') {
    writeNotification(args.notification, { status, reason, totals: summary })
  }
  writeGithubValues({ status, totals: summary })

  console.log(
    `Browser test report status=${status} total=${summary.total} executed=${summary.executed} passed=${summary.passed} failed=${summary.failed} skipped=${summary.skipped}`,
  )
  console.log(`Reason: ${reason}`)

  if (status !== 'ok') process.exitCode = 1
}

main()
