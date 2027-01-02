/**
 * Monthly Bias Audit Runner Script
 *
 * Usage: pnpm tsx scripts/bias-audit/run-monthly-audit.ts [YYYY-MM]
 *
 * Reads real bias analysis records for the requested month from the configured
 * database, redacts PII, runs the statistical audit, and writes the report to
 * ai/data/reports/bias-audit-YYYY-MM.json. Fails non-zero when the database
 * credentials or data are unavailable instead of substituting synthetic data.
 * Sets GitHub Actions outputs for downstream workflow steps.
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'

import { getBiasAuditRunner } from '../../apps/web/src/lib/ai/bias-detection/audit-runner'
import { loadBiasAuditSessions } from './load-sessions'

const month = process.argv[2] ?? new Date().toISOString().slice(0, 7)

async function main() {
  console.log(`Starting bias audit for ${month}...`)

  const loaded = await loadBiasAuditSessions({
    month,
    databaseUrl: process.env['DATABASE_URL'],
  })

  console.log(
    `Loaded ${loaded.sessions.length} auditable sessions from ${loaded.totalRows} bias analyses` +
      ` (skipped ${loaded.skippedNoDemographics} without demographics, ` +
      `${loaded.skippedNoConfidence} without usable confidence).`,
  )

  const runner = getBiasAuditRunner()
  const report = await runner.runAudit(loaded.sessions, { month })

  if (report.segments.length === 0) {
    throw new Error(
      `Bias audit produced no demographic segments for ${month}. Refusing to emit an empty report.`,
    )
  }

  const reportPath = runner.getReportPath(report.month)
  mkdirSync(path.dirname(reportPath), { recursive: true })

  writeFileSync(reportPath, runner.serializeReport(report))

  console.log(`Report written to: ${reportPath}`)
  console.log(`Summary: ${report.summary}`)
  console.log(`Alert level: ${report.alertLevel}`)
  console.log(`Threshold exceeded: ${report.thresholdExceeded}`)
  console.log(`Segments analyzed: ${report.segments.length}`)
  console.log(`Total sessions: ${report.totalSessions}`)

  // Set GitHub Actions outputs
  const ghaOutput = process.env['GITHUB_OUTPUT']
  if (ghaOutput) {
    const fs = await import('node:fs')
    const lines = [
      `alert-level=${report.alertLevel}`,
      `threshold-exceeded=${report.thresholdExceeded}`,
      `report-path=${reportPath}`,
      `month=${report.month}`,
    ]
    fs.appendFileSync(ghaOutput, lines.join('\n') + '\n')
  }
}

main().catch((err) => {
  console.error('Bias audit failed:', err)
  process.exit(1)
})
