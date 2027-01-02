#!/usr/bin/env node
/// <reference types="node" />

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** @typedef {import('node:child_process').SpawnSyncReturns<string>} SpawnSyncTextResult */

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const GET_CHANGED_FILES = resolve(SCRIPT_DIR, "get-changed-files.sh");

const ALLOWED_EXTENSIONS_BY_MODE = {
  standard: new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".astro"]),
  markdown: new Set([".md", ".mdx"]),
  imports: new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]),
  "unused-exports": new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]),
};

const args = process.argv.slice(2);
const isTypeAware = args.includes("--type-aware");
const isMarkdown = args.includes("--markdown");
const isImports = args.includes("--imports");
const isUnusedExports = args.includes("--unused-exports");

const conflictingFlags =
  [isTypeAware, isMarkdown, isImports, isUnusedExports].filter(Boolean).length > 1;
if (conflictingFlags) {
  console.error(
    "Error: --type-aware, --markdown, --imports, and --unused-exports are mutually exclusive.",
  );
  process.exit(2);
}

const mode = isUnusedExports
  ? "unused-exports"
  : isImports
    ? "imports"
    : isMarkdown
      ? "markdown"
      : "standard";
const allowedExtensions = ALLOWED_EXTENSIONS_BY_MODE[mode];

/**
 * Resolve a tool to a direct executable so the runner never has to go through
 * pnpm, which reconciles the workspace as a side effect and rewrites
 * pnpm-lock.yaml when submodules are not initialized.
 *
 * @param {string} tool
 * @returns {{ command: string, prefix: string[] }}
 */
function resolveTool(tool) {
  const binPath = resolve("node_modules/.bin", tool);
  if (existsSync(binPath)) {
    return { command: binPath, prefix: [] };
  }
  return { command: "pnpm", prefix: ["exec", tool] };
}

/** @param {string[]} files */
/** @returns {{ command: string, args: string[] }} */
function getToolInvocation(files) {
  if (mode === "markdown") {
    const { command, prefix } = resolveTool("markdownlint");
    return {
      command,
      args: [...prefix, "--config", ".markdownlint.json", ...files.map(String)],
    };
  }

  const { command, prefix } = resolveTool("oxlint");
  return {
    command,
    args: [
      ...prefix,
      "-c",
      ".oxlintrc.json",
      ...(isTypeAware ? ["--type-aware", "--type-check"] : []),
      ...files.map(String),
    ],
  };
}

/** @returns {string} */
function logMode() {
  if (mode === "markdown") return `markdownlint on ${changedFiles.length} changed files`;
  if (mode === "imports") return `import check on ${changedFiles.length} changed files`;
  if (mode === "unused-exports")
    return `unused-export check on ${changedFiles.length} changed files`;
  const lintMode = isTypeAware ? "type-aware, type-check" : "standard";
  return `oxlint (${lintMode}) on ${changedFiles.length} changed files`;
}

/** @param {string} stdout */
function parseLines(stdout) {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Run git and fail loudly on any error. A silent empty list on a git failure
 * is what let CI skip every changed-file gate on merge commits.
 *
 * @param {string[]} gitArgs
 * @returns {string[]}
 */
function runGit(gitArgs) {
  /** @type {SpawnSyncTextResult} */
  const result = spawnSync("git", gitArgs, { encoding: "utf8" });
  if (result.error) {
    console.error(`Failed to run git ${gitArgs.join(" ")}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0 || typeof result.stdout !== "string") {
    const detail = result.stderr ? `: ${result.stderr.trim()}` : "";
    console.error(`git ${gitArgs.join(" ")} failed${detail}`);
    process.exit(typeof result.status === "number" && result.status !== 0 ? result.status : 1);
  }
  return parseLines(result.stdout);
}

/** @returns {string[]} */
function getChangedFilesFromHelper() {
  const tempDir = mkdtempSync(join(tmpdir(), "lint-changed-"));
  const listPath = join(tempDir, "changed_files.txt");
  try {
    /** @type {SpawnSyncTextResult} */
    const result = spawnSync("bash", [GET_CHANGED_FILES, listPath], {
      encoding: "utf8",
      env: process.env,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) {
      console.error(`Failed to run ${GET_CHANGED_FILES}: ${result.error.message}`);
      process.exit(1);
    }
    if (result.status !== 0) {
      console.error(
        `Failed to determine changed files from the GitHub event (helper exit ${result.status ?? "unknown"}).`,
      );
      process.exit(typeof result.status === "number" && result.status !== 0 ? result.status : 1);
    }
    if (!existsSync(listPath)) {
      console.error(`Changed-files helper succeeded but did not write ${listPath}.`);
      process.exit(1);
    }
    return parseLines(readFileSync(listPath, "utf8"));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** @returns {string[]} */
function getChangedFilesLocally() {
  const headCheck = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { encoding: "utf8" });
  if (headCheck.error) {
    console.error(`Failed to inspect git HEAD: ${headCheck.error.message}`);
    process.exit(1);
  }
  if (headCheck.status !== 0) {
    console.error(
      `Failed to resolve HEAD${headCheck.stderr ? `: ${headCheck.stderr.trim()}` : ""}`,
    );
    process.exit(1);
  }

  const parentCheck = spawnSync("git", ["rev-parse", "--verify", "HEAD^1"], { encoding: "utf8" });
  if (parentCheck.error) {
    console.error(`Failed to inspect HEAD^1: ${parentCheck.error.message}`);
    process.exit(1);
  }
  if (parentCheck.status === 0) {
    const parentDiff = runGit([
      "diff",
      "--name-only",
      "--diff-filter=ACMRTUXB",
      "HEAD^1",
      "HEAD",
      "--",
    ]);
    if (parentDiff.length > 0) return parentDiff;
  }

  const staged = runGit(["diff", "--cached", "--name-only", "--diff-filter=ACMRTUXB", "--"]);
  if (staged.length > 0) return staged;

  return runGit(["diff", "--name-only", "--diff-filter=ACMRTUXB", "--"]);
}

/** @returns {string[]} */
function getRawChangedFiles() {
  if (process.env.GITHUB_EVENT_NAME || process.env.GITHUB_ACTIONS === "true") {
    return getChangedFilesFromHelper();
  }
  return getChangedFilesLocally();
}

/** @param {string} filePath */
/** @returns {boolean} */
function isLintableFile(filePath) {
  const value = String(filePath);
  return existsSync(value) && allowedExtensions.has(value.slice(value.lastIndexOf(".")));
}

/**
 * @param {string[]} files
 * @returns {boolean} true when every selected file is excluded by oxlint's
 * ignorePatterns (so "No files found to lint" is legitimate, not a crash).
 */
function allFilesIgnoredByOxlint(files) {
  const { command, prefix } = resolveTool("oxlint");
  /** @type {SpawnSyncTextResult} */
  const result = spawnSync(
    command,
    [...prefix, "-c", ".oxlintrc.json", "--debug=files", ...files.map(String)],
    { encoding: "utf8" },
  );
  if (result.error) {
    console.error(`Failed to verify oxlint ignore patterns: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    const detail = result.stderr ? `: ${result.stderr.trim()}` : "";
    console.error(`oxlint --debug=files failed${detail}`);
    process.exit(result.status ?? 1);
  }
  return parseLines(result.stdout ?? "").length === 0;
}

/** @param {string[]} files */
function runLint(files) {
  if (mode === "imports" || mode === "unused-exports") {
    const script =
      mode === "imports"
        ? "scripts/ci/check-unresolved-imports.mjs"
        : "scripts/ci/check-unused-exports.mjs";
    /** @type {SpawnSyncTextResult} */
    const result = spawnSync(process.execPath, [script, ...files], {
      stdio: "inherit",
    });
    if (result.error) {
      console.error(`Failed to run ${script}: ${result.error.message}`);
      process.exit(1);
    }
    if (typeof result.status !== "number") {
      console.error(`${script} terminated without an exit code.`);
      process.exit(1);
    }
    if (result.status !== 0) process.exit(result.status);
    return;
  }

  const { command, args } = getToolInvocation(files);

  /** @type {SpawnSyncTextResult} */
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: "pipe",
  });
  if (result.error) {
    console.error(`Failed to run ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (typeof result.status !== "number") {
    console.error(`${command} terminated without an exit code.`);
    process.exit(1);
  }
  const { status, stdout, stderr } = result;
  const output = `${stdout ?? ""}${stderr ?? ""}`;

  // Write captured output so it still appears in CI logs.
  process.stdout.write(stdout ?? "");
  process.stderr.write(stderr ?? "");

  if (status !== 0) {
    // Oxlint exits 1 with a "No files found" message when every supplied file
    // is excluded by ignorePatterns. That is only acceptable if every selected
    // file is genuinely ignored by the config — verify instead of assuming.
    if (
      mode === "standard" &&
      output.includes("No files found to lint") &&
      output.includes("Please check your paths and ignore patterns")
    ) {
      if (allFilesIgnoredByOxlint(files)) {
        console.log(
          `All ${files.length} selected file(s) are excluded by oxlint's ignorePatterns; nothing to lint.`,
        );
        process.exit(0);
      }
      console.error(
        `oxlint found no lintable targets among ${files.length} selected file(s), but they are not all ignored by .oxlintrc.json; refusing to pass.`,
      );
      process.exit(status);
    }
    process.exit(status);
  }
}

function runFullLint() {
  const modeLabel = isMarkdown ? "markdown" : isTypeAware ? "type-aware" : "standard";
  console.log(
    `No changed files detected; falling back to full lint:ci baseline check (${modeLabel}).`,
  );

  /** @param {string} command @param {string[]} commandArgs */
  const run = (command, commandArgs) => {
    /** @type {SpawnSyncTextResult} */
    const result = spawnSync(command, commandArgs, { stdio: "inherit" });
    if (result.error) {
      console.error(`Failed to run ${command}: ${result.error.message}`);
      process.exit(1);
    }
    if (typeof result.status !== "number") {
      console.error(`${command} terminated without an exit code.`);
      process.exit(1);
    }
    if (result.status !== 0) process.exit(result.status);
  };

  if (mode === "markdown") {
    const { command, prefix } = resolveTool("markdownlint");
    run(command, [
      ...prefix,
      "--config",
      ".markdownlint.json",
      "--ignore",
      "node_modules",
      "--ignore",
      "**/node_modules/**",
      "**/*.md",
      "**/*.mdx",
    ]);
    return;
  }

  if (mode === "imports") {
    run(process.execPath, ["scripts/ci/check-unresolved-imports.mjs"]);
    return;
  }

  if (mode === "unused-exports") {
    run(process.execPath, ["scripts/ci/check-unused-exports.mjs"]);
    return;
  }

  run("bash", ["scripts/ci/lint-chunked.sh"]);
  run("bash", ["scripts/ci/check-no-suppressions.sh"]);
}

const rawChangedFiles = getRawChangedFiles();
const changedFiles = rawChangedFiles.map((filePath) => filePath.trim()).filter(isLintableFile);

if (changedFiles.length === 0) {
  const modeLabel = isMarkdown ? "markdown" : isTypeAware ? "type-aware" : "standard";
  if (rawChangedFiles.length === 0) {
    if (process.env.GITHUB_EVENT_NAME || process.env.GITHUB_ACTIONS === "true") {
      console.log(
        `Changed-file diff is empty for lint:ci (${modeLabel}); nothing to lint.`,
      );
      process.exit(0);
    }
    runFullLint();
    process.exit(0);
  }
  const sample = rawChangedFiles.slice(0, 5).join(", ");
  console.log(
    `Changed ${rawChangedFiles.length} file(s) (${sample}${rawChangedFiles.length > 5 ? ", …" : ""}), ` +
      `none of which are existing ${modeLabel} lint targets; skipping.`,
  );
  process.exit(0);
}

console.log(`Running ${logMode()}`);
runLint(changedFiles);
