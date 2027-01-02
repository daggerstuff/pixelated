#!/usr/bin/env node
/// <reference types="node" />
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

/** @typedef {import('child_process').SpawnSyncReturns<string>} SpawnSyncTextResult */

/**
 * oxfmt's scope — including which files it must not touch — is defined in
 * `.oxfmtrc.jsonc` (`ignorePatterns`) plus `.gitignore`, and nowhere else.
 *
 * Do not reintroduce a per-file exclusion list here. The pre-commit hook runs
 * oxfmt over staged files with the same flags, so a list that only existed in
 * this script made the hook format files CI never checked.
 */
const OXFMT_ARGS = ["--ignore-path", ".gitignore"];

// Mirrors the oxfmt glob in `.lintstagedrc.json` exactly, so every extension
// the hook formats is also checked here.
const OXFMT_APPLICABLE_EXTENSIONS = new Set([
  ".js",
  ".ts",
  ".jsx",
  ".tsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".astro",
  // oxfmt also owns Markdown, JSON, YAML and HTML (see `pnpm format`, which
  // formats the whole tree). Leaving them out here is why committed files in
  // those types drifted while CI stayed green.
  ".md",
  ".mdx",
  ".json",
  ".jsonc",
  ".yml",
  ".yaml",
  ".html",
]);

/** Session dump markdown files are local artifacts and are not formatted. */
const SESSION_DUMP_PATTERN = /^session-ses_[^/]+\.md$/;

/** @param {string[]} files */
function dedupeAndFilterExisting(files) {
  const seen = new Set();
  /** @type {string[]} */
  const results = [];

  for (const filePath of files) {
    if (
      typeof filePath !== "string" ||
      !filePath ||
      SESSION_DUMP_PATTERN.test(filePath)
    ) {
      continue;
    }
    if (!existsSync(filePath)) {
      continue;
    }
    const stats = lstatSync(filePath);
    // Submodule pointers show up as directories; their contents are
    // formatted by the submodule's own repo/CI, not by this check.
    if (stats.isSymbolicLink() || !stats.isFile()) {
      continue;
    }
    if (seen.has(filePath)) {
      continue;
    }

    seen.add(filePath);
    results.push(filePath);
  }

  return results;
}

/** @param {string} command @param {string[]} args */
function runCommand(command, args) {
  /** @type {SpawnSyncTextResult} */
  const result = spawnSync("pnpm", ["--silent", command, ...args], {
    stdio: "inherit",
  });
  if (result.error) {
    console.error(`Failed to run pnpm ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (typeof result.status !== "number") {
    console.error(`pnpm ${command} terminated without an exit code.`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status);
  }
}

/** @param {string} filePath @returns {string[]} */
function readFilesFromPath(filePath) {
  if (!existsSync(filePath)) {
    console.error(`Changed-files list not found: ${filePath}`);
    process.exit(1);
  }

  try {
    const fileContents = readFileSync(filePath, "utf8");
    return fileContents
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch (error) {
    console.error(`Failed to read changed-files list ${filePath}: ${error}`);
    process.exit(1);
  }
}

/** @returns {string[]} */
function readChangedFilesFromGit() {
  /** @type {SpawnSyncTextResult} */
  const result = spawnSync("git", ["diff", "--name-only", "--diff-filter=ACMRTUXB", "--"], {
    encoding: "utf8",
  });

  if (result.error) {
    console.error(`Failed to read changed files from git: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0 || typeof result.stdout !== "string") {
    console.error(
      `Failed to read changed files from git${result.stderr ? `: ${result.stderr.trim()}` : ""}`,
    );
    process.exit(typeof result.status === "number" && result.status !== 0 ? result.status : 1);
  }

  return result.stdout
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

const explicitFileListPath = process.argv.find(
  (arg, index) => index > 1 && !arg.startsWith("--"),
);
const writeMode = process.argv.includes("--write");
const rawChangedFiles =
  typeof explicitFileListPath === "string"
    ? readFilesFromPath(explicitFileListPath)
    : readChangedFilesFromGit();
const changedFiles = dedupeAndFilterExisting(rawChangedFiles);

if (changedFiles.length === 0) {
  if (rawChangedFiles.length === 0) {
    console.log(writeMode ? "No files to format." : "No files to format-check.");
  } else {
    console.log(
      `Changed ${rawChangedFiles.length} file(s), but none are existing regular files; skipping format check.`,
    );
  }
  process.exit(0);
}

// oxfmt is the sole formatter for every file this repo owns, `.astro`
// included: `.oxfmtrc.jsonc` sets `astro: true`, which makes oxfmt parse
// `.astro` with `@astrojs/compiler-rs`. The compiler is not bundled with
// oxfmt, so it is a direct devDependency here (astro and
// astro-eslint-parser also request it). Prettier is retired as the `.astro`
// formatter; running it here again would just fight oxfmt's output.
const oxfmtFiles = changedFiles.filter((filePath) => {
  const extension = filePath.slice(filePath.lastIndexOf("."));
  return OXFMT_APPLICABLE_EXTENSIONS.has(extension);
});

if (oxfmtFiles.length > 0) {
  runCommand("oxfmt", [
    writeMode ? "--write" : "--check",
    ...OXFMT_ARGS,
    "--no-error-on-unmatched-pattern",
    ...oxfmtFiles,
  ]);
} else {
  console.log(
    `Checked ${changedFiles.length} changed file(s), but none match oxfmt's extensions; skipping format check.`,
  );
}
