#!/usr/bin/env node
/**
 * Validate a Spectral JSON report and fail on error-severity findings, a
 * missing/empty report, invalid JSON, or a non-zero Spectral exit code that
 * produced no error diagnostics (a crash or ruleset load failure).
 *
 * Usage:
 *   node scripts/ci/check-spectral-results.mjs <results.json> [spectral-exit-code]
 */

import { existsSync, readFileSync } from "node:fs";

const [, , resultsPath, exitCodeArg] = process.argv;

if (!resultsPath) {
  console.error(
    "Usage: node scripts/ci/check-spectral-results.mjs <results.json> [spectral-exit-code]",
  );
  process.exit(2);
}

if (!existsSync(resultsPath)) {
  console.error(`Spectral produced no results file at ${resultsPath}`);
  process.exit(1);
}

const raw = readFileSync(resultsPath, "utf8").trim();
if (!raw) {
  console.error(`Spectral produced an empty results file at ${resultsPath}`);
  process.exit(1);
}

let parsed;
try {
  parsed = JSON.parse(raw);
} catch (error) {
  console.error(
    `Spectral output at ${resultsPath} is not valid JSON: ${error.message}`,
  );
  process.exit(1);
}

const diagnostics = Array.isArray(parsed) ? parsed : [parsed];
const errors = diagnostics.filter(
  (diagnostic) => diagnostic && diagnostic.severity === 0,
);
const warnings = diagnostics.filter(
  (diagnostic) => diagnostic && diagnostic.severity === 1,
);

for (const diagnostic of errors) {
  const line = diagnostic.range?.start?.line ?? "?";
  const column = diagnostic.range?.start?.character ?? "?";
  const code = diagnostic.code ?? "unknown";
  const message = diagnostic.message ?? "";
  console.error(`ERROR [${line}:${column}] ${code}: ${message}`);
}

if (errors.length > 0) {
  console.error(`${errors.length} error(s) found in ${resultsPath}`);
  process.exit(1);
}

const spectralExitCode =
  exitCodeArg === undefined ? 0 : Number.parseInt(exitCodeArg, 10);
if (!Number.isInteger(spectralExitCode)) {
  console.error(`Invalid Spectral exit code: ${exitCodeArg}`);
  process.exit(1);
}

if (spectralExitCode !== 0) {
  console.error(
    `Spectral exited with code ${spectralExitCode} without reporting error-severity findings`,
  );
  process.exit(1);
}

console.log(
  `OpenAPI validation passed: 0 error(s), ${warnings.length} warning(s), ${diagnostics.length} total diagnostic(s)`,
);
