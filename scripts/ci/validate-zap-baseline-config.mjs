#!/usr/bin/env node
/**
 * Validates a ZAP baseline scan config before the container runs.
 *
 * ZAP requires at least three tab-separated fields per active rule line
 * (rule id, action, comment). A two-token line such as `10010\tIGNORE` makes
 * zap-baseline.py exit 3 before the scan starts:
 *   Unexpected number of tokens on line - there should be at least 3
 *
 * Usage: node scripts/ci/validate-zap-baseline-config.mjs zap-baseline.conf
 */

import { readFileSync } from 'node:fs'

const file = process.argv[2] ?? 'zap-baseline.conf'
const allowedActions = new Set(['IGNORE', 'WARN', 'FAIL'])

let contents
try {
  contents = readFileSync(file, 'utf8')
} catch (error) {
  console.error(`::error::Unable to read ZAP baseline config ${file}: ${error.message}`)
  process.exit(1)
}

const errors = []
let activeLines = 0

for (const [index, line] of contents.split(/\r?\n/).entries()) {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('#')) continue
  activeLines += 1
  const lineNumber = index + 1
  const fields = line.split('\t')
  if (fields.length < 3) {
    errors.push(
      `${file}:${lineNumber}: expected at least 3 tab-separated fields (rule id, action, comment), found ${fields.length}: ${JSON.stringify(line)}`,
    )
    continue
  }
  const ruleId = fields[0].trim()
  const action = fields[1].trim()
  if (ruleId === '') {
    errors.push(`${file}:${lineNumber}: rule id is empty`)
  }
  if (action === '') {
    errors.push(`${file}:${lineNumber}: action is empty`)
  } else if (!allowedActions.has(action)) {
    errors.push(
      `${file}:${lineNumber}: unsupported action ${JSON.stringify(action)} (expected IGNORE, WARN or FAIL)`,
    )
  }
}

if (activeLines === 0) {
  errors.push(`${file}: no active rule lines found`)
}

if (errors.length > 0) {
  for (const error of errors) console.error(`::error::${error}`)
  process.exit(1)
}

console.log(`Validated ${activeLines} ZAP baseline rule lines in ${file}`)
