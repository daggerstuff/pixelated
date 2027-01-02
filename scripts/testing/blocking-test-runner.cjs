#!/usr/bin/env node

const { spawn } = require('child_process')
const path = require('path')

const localRunner = path.resolve(__dirname, './local-test-runner.cjs')

/**
 * Blocking buckets. Each bucket is a disjoint set of critical-path test files
 * so CI can run them in parallel without running the same files twice.
 * `pnpm test:blocking` without VITEST_BUCKET runs the union of all buckets.
 */
const BLOCKING_BUCKETS = {
  core: [
    'apps/web/src/lib/ai/bias-detection/__tests__/BiasDetectionEngine.test.ts',
    'apps/web/src/components/admin/bias-detection/BiasDashboard.test.tsx',
    'apps/web/src/tests/admin/system-health.test.ts',
  ],
  security: [
    'apps/web/src/lib/auth/__tests__/middleware.test.ts',
    'apps/web/src/lib/auth/__tests__/multi-role-auth.test.ts',
    'tests/integration/auth0/auth0-integration.test.ts',
  ],
}

const ALL_BLOCKING_TESTS = Object.values(BLOCKING_BUCKETS).flat()

/**
 * @param {string | undefined} bucket
 * @returns {string[]}
 */
function resolveBlockingTests(bucket) {
  if (!bucket) return [...ALL_BLOCKING_TESTS]
  const files = BLOCKING_BUCKETS[bucket]
  if (!files) {
    const error = new Error(
      `Unknown VITEST_BUCKET="${bucket}" for blocking suite. Known buckets: ${Object.keys(
        BLOCKING_BUCKETS,
      ).join(', ')}`,
    )
    error.code = 'UNKNOWN_BUCKET'
    throw error
  }
  return [...files]
}

function main() {
  let blockingTests
  try {
    blockingTests = resolveBlockingTests(process.env.VITEST_BUCKET)
  } catch (error) {
    console.error(error.message)
    process.exit(2)
  }

  // Bucket selection is resolved to explicit test paths here; clear the
  // variable so the local runner does not warn that positional paths bypass it.
  const env = {
    ...process.env,
    VITEST_SUITE: process.env.VITEST_SUITE ?? 'blocking',
  }
  delete env.VITEST_BUCKET

  const child = spawn(process.execPath, [localRunner, ...blockingTests], {
    stdio: 'inherit',
    env,
  })

  child.on('exit', (code) => process.exit(code ?? 1))
  child.on('error', (err) => {
    console.error('Failed to run blocking test suite:', err)
    process.exit(1)
  })
}

if (require.main === module) {
  main()
}

module.exports = { BLOCKING_BUCKETS, ALL_BLOCKING_TESTS, resolveBlockingTests }
