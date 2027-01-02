#!/usr/bin/env node
/// <reference types="node" />
// Local test runner that respects VITEST_SUITE and SKIP_TESTS env vars.
//
// VITEST_SUITE values:
//   - "advisory": Run tests that don't need external services (Redis, Auth0, etc.)
//   - "blocking": Run specific critical blocking tests
//   - (unset): Run all tests normally
//
// If SKIP_TESTS is set to "true" (case-insensitive) or "1", the script exits 0 without running tests.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {import('node:child_process').ChildProcess} LocalChildProcess
 * @typedef {import('node:child_process').SpawnOptions} LocalSpawnOptions
 */

/** @type {string} */
const scriptDir = resolve(process.cwd(), "scripts", "testing");
/** Test files only: these are what the config can route to one project. */
const TEST_FILE_PATTERN = /\.(test|spec)\.(js|mjs|cjs|ts|mts|cts|jsx|tsx)$/;

/**
 * Bucket definitions for advisory sharding. Each bucket targets a disjoint set
 * of test paths so CI matrices can run them in parallel without overlap.
 *
 * Globs are relative to repo root and use forward-slash paths.
 * @type {Record<string, string[]>}
 */
// Advisory buckets split the test corpus into disjoint top-level directories
// so CI matrices can run them in parallel with no overlap. Each bucket owns
// specific top-level dirs; vitest's --include is additive across flags so we
// must pin disjoint segments (no overlapping dir may appear in two buckets).
export const ADVISORY_BUCKET_DIRS = {
  // Bucket 1: api/simulator + small/medium lib dirs (~64 files)
  core: [
    "apps/web/src/lib/api",
    "apps/web/src/lib/auth",
    "apps/web/src/lib/server",
    "apps/web/src/lib/stores",
    "apps/web/src/lib/utils",
    "apps/web/src/lib/governance",
    "apps/web/src/lib/__tests__",
    "apps/web/src/lib/audit",
    "apps/web/src/lib/browser",
    "apps/web/src/api",
    "apps/web/src/simulator",
    "apps/web/src/test",
    // tests/api intentionally excluded — Playwright specs, not Vitest (run via `pnpm dlx playwright test tests/api`)
    "tests/unit",
    // singletons
    "apps/web/src/lib/agent-note-collab",
    "apps/web/src/lib/db",
    "apps/web/src/lib/evidence-assistant",
    "apps/web/src/lib/logging",
    "apps/web/src/lib/mental-health",
    "apps/web/src/lib/rate-limit",
    // src/lib/providers intentionally excluded — React component tests need jsdom env + setup.ts (jest-dom, matchMedia), but /lib/ heuristic routes to node project
    "apps/web/src/lib/sentry",
    "apps/web/src/lib/crypto",
  ],
  // Bucket 2: the former ~248-file `lib` bucket, split into four balanced
  // sub-buckets (~60 files each) so no single advisory process runs 15+
  // minutes; wall time is bounded by the largest sub-bucket, not the sum.
  "lib-ai": [
    "apps/web/src/lib/ai",
  ],
  "lib-ehr": [
    "apps/web/src/lib/ehr-native",
  ],
  "lib-services": [
    "apps/web/src/lib/services",
    "apps/web/src/lib/fhe",
  ],
  "lib-security-hooks": [
    "apps/web/src/lib/security",
    "apps/web/src/lib/hooks",
    "apps/web/src/lib/memory",
    "tests/memory",
    // tests/usability intentionally excluded — Playwright specs, not Vitest
    // (importing @playwright/test at collection time hangs the vitest process
    // for ~15 minutes with 0 tests collected; same reason as tests/api). They
    // are not covered by any suite until wired into playwright.config.ts.
  ],
  // Accuracy benchmarks (bias/crisis detection ML accuracy): a single
  // ~15-minute accuracy-tests file that cannot be parallelized. Removed from
  // the per-push advisory gate; runs nightly via the accuracy-gate workflow
  // (same precedent as the CPU-bound load/performance excludes).
  accuracy: ["tests/bias-detection", "tests/crisis-detection"],
  // Bucket 3: frontend split into sub-buckets to reduce per-process memory pressure.
  // src/components (React/JSX) is the heaviest and gets its own bucket.
  // src/hooks is moderate but has many small files that benefit from isolation.
  // Everything else (utils, tests, middleware, workers, pages) is lightweight.
  "frontend-components": [
    "apps/web/src/components",
  ],
  "frontend-hooks": [
    "apps/web/src/hooks",
  ],
  "frontend-utils": [
    "apps/web/src/pages",
    "apps/web/src/workers",
    "apps/web/src/middleware",
    "apps/web/src/utils",
    "apps/web/src/tests",
  ],
  // Bucket 4: agents (~17 files)
  agents: ["agents"],
};

/**
 * Recursively list test files under a configured bucket directory.
 * Returns null when the directory does not exist so callers can distinguish a
 * missing path from a path that exists but contains no tests.
 * @param {string} root
 * @param {string} dir
 * @returns {string[] | null}
 */
export function findTestFilesInDir(root, dir) {
  const abs = resolve(root, dir);
  if (!existsSync(abs)) return null;
  /** @type {string[]} */
  const files = [];
  /** @param {string} current */
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) {
        files.push(relative(root, full).split(sep).join("/"));
      }
    }
  };
  walk(abs);
  return files.sort();
}

/**
 * Validate that every configured directory exists and contains at least one
 * test file. A bucket with a typo or an emptied directory must fail loudly
 * instead of letting Vitest report "no tests found" as a green run.
 * @param {string[]} dirs
 * @param {string} [root]
 * @returns {{ missingDirs: string[], emptyDirs: string[], matchedFiles: string[] }}
 */
export function validateBucketDirs(dirs, root = process.cwd()) {
  /** @type {string[]} */
  const missingDirs = [];
  /** @type {string[]} */
  const emptyDirs = [];
  /** @type {string[]} */
  const matchedFiles = [];
  for (const dir of dirs) {
    const files = findTestFilesInDir(root, dir);
    if (files === null) {
      missingDirs.push(dir);
    } else if (files.length === 0) {
      emptyDirs.push(dir);
    } else {
      matchedFiles.push(...files);
    }
  }
  return { missingDirs, emptyDirs, matchedFiles };
}

/**
 * Resolve an advisory bucket to its Vitest target globs, refusing to proceed
 * when the bucket is unknown or does not resolve to at least one test file.
 * @param {string} bucket
 * @param {string} [root]
 * @returns {{ dirs?: string[], patterns?: string[], matchedFiles?: string[], error?: string }}
 */
export function buildAdvisoryTargets(bucket, root = process.cwd()) {
  const dirs = ADVISORY_BUCKET_DIRS[bucket];
  if (!dirs || dirs.length === 0) {
    return {
      error: `Unknown VITEST_BUCKET="${bucket}". Known buckets: ${Object.keys(ADVISORY_BUCKET_DIRS).join(", ")}`,
    };
  }
  const { missingDirs, emptyDirs, matchedFiles } = validateBucketDirs(dirs, root);
  const problems = [];
  if (missingDirs.length > 0) {
    problems.push(`missing directories: ${missingDirs.join(", ")}`);
  }
  if (emptyDirs.length > 0) {
    problems.push(`directories with no test files: ${emptyDirs.join(", ")}`);
  }
  if (matchedFiles.length === 0) {
    problems.push("bucket matched zero test files");
  }
  if (problems.length > 0) {
    return {
      error: `Advisory bucket "${bucket}" is misconfigured: ${problems.join("; ")}`,
    };
  }
  return {
    dirs,
    patterns: dirs.map(
      (dir) => `${dir}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}`,
    ),
    matchedFiles,
  };
}

/**
 * Build vitest arguments based on VITEST_SUITE.
 * @param {string | undefined} suite
 * @param {string[]} passedArgs - args passed directly to the script
 * @returns {string[]}
 */
function buildVitestArgs(suite, passedArgs) {
  // If specific test files/dirs are passed as positional args, use those directly
  const positionalArgs = passedArgs.filter((arg) => !arg.startsWith("-"));
  if (positionalArgs.length > 0) {
    // When specific paths are passed, don't filter by suite - run those files
    console.log(`Running specific test files: ${positionalArgs.join(", ")}`);
    if (process.env.VITEST_BUCKET) {
      // Positional paths override bucket selection entirely. This warning
      // exists because a bare vitest subcommand (`run`) passed as a
      // positional once silently turned the nightly flaky-detect runs into
      // full-suite runs for weeks.
      console.warn(
        `⚠ VITEST_BUCKET="${process.env.VITEST_BUCKET}" is set but positional test paths were passed — bucket selection is bypassed.`,
      );
    }
    // vitest 5 runs a file named on the command line in every project whose
    // exclude does not match, so a jsdom test can run a second time under the
    // node project and fail on `window`. The config already routes a file list
    // through VITEST_TARGET_TESTS; use the same channel for explicit paths.
    //
    // Only real test files may travel that channel: it turns each entry into a
    // project include glob, so a directory filter, a substring filter or an
    // option value (`--reporter json` makes `json` positional) would become a
    // pattern that matches nothing. Anything else stays a positional argument
    // and keeps vitest's own path filtering.
    const isTargetEntry = (arg) =>
      /[*?{]/.test(arg) ||
      (TEST_FILE_PATTERN.test(arg) && existsSync(resolve(process.cwd(), arg)));
    if (positionalArgs.every(isTargetEntry)) {
      process.env["VITEST_TARGET_TESTS"] = positionalArgs.join(";");
    }
    return passedArgs;
  }

  if (!suite) {
    // No suite specified - run all tests
    return passedArgs;
  }

  if (suite === "advisory") {
    console.log(
      "Running advisory test suite (unit tests only, excluding integration tests needing external services)",
    );
    const bucket = process.env.VITEST_BUCKET;
    if (bucket) {
      const target = buildAdvisoryTargets(bucket);
      if (target.error) throw new Error(target.error);
      const dirs = target.dirs ?? [];
      console.log(
        `Advisory bucket: ${bucket} (${dirs.length} ${dirs.length === 1 ? "dir" : "dirs"}, ${target.matchedFiles?.length ?? 0} test files)`,
      );
      // Vitest 4 lacks --include/exclude CLI flags at the top level; bucket
      // selection is communicated via VITEST_TARGET_TESTS env (read by the
      // project's vitest.config.ts) which sets include under the hood.
      // Each entry must be a glob; bare dirs don't expand.
      process.env["VITEST_TARGET_TESTS"] = (target.patterns ?? []).join(";");
    }
    return passedArgs;
  }

  if (suite === "blocking") {
    console.log("Running blocking test suite (critical path tests only)");
    // Blocking tests are defined in blocking-test-runner.cjs
    // Those tests should be passed as positional args to this script
    // If we get here without positional args, something is wrong
    return passedArgs;
  }

  // Unknown suite - run as normal
  console.warn(`Unknown VITEST_SUITE: ${suite}. Running all tests.`);
  return passedArgs;
}

function main() {
  /** @type {string} */
  const skip = (process.env.SKIP_TESTS ?? "").toLowerCase();
  if (skip === "true" || skip === "1") {
    console.log("SKIP_TESTS is set - skipping tests (local only)");
    process.exit(0);
  }

  const vitestBin = `${scriptDir}/../../node_modules/.bin/${process.platform === "win32" ? "vitest.cmd" : "vitest"}`;
  /** @type {string[]} */
  const forwardedArgs = process.argv.slice(2);
  const hasPositionalArg = forwardedArgs.some((arg) => !arg.startsWith("-"));
  if (hasPositionalArg && !process.env.VITEST_COVERAGE_ENABLED) {
    process.env.VITEST_COVERAGE_ENABLED = "false";
  }

  // Build vitest args based on VITEST_SUITE
  const suite = process.env.VITEST_SUITE;
  /** @type {string[]} */
  let vitestArgs;
  try {
    vitestArgs = buildVitestArgs(suite, forwardedArgs);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  const args = ["--config", `${scriptDir}/../../vitest.config.ts`, ...vitestArgs];

  /** @type {LocalChildProcess} */
  const child = spawn(vitestBin, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      NODE_ENV:
        process.env.NODE_ENV && process.env.NODE_ENV !== "production"
          ? process.env.NODE_ENV
          : "test",
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --max-old-space-size=8192`.trim(),
    },
  });

  child.on("exit", (code) => process.exit(code ?? 0));
  child.on("error", (err) => {
    console.error("Failed to run vitest:", err);
    process.exit(1);
  });
}

function isDirectInvocation() {
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  main();
}
