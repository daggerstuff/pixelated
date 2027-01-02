#!/usr/bin/env node
/**
 * Check internal href/src links in the built site output.
 *
 * Scans HTML files under the built client directory and verifies that every
 * internal link resolves to either:
 *   - a file (or directory index.html) in the built output, or
 *   - a route declared by the app's page tree / content collections.
 *
 * SSR routes are not materialized as HTML, so the source route table is the
 * fallback for those. Links to missing files, missing routes, and missing docs
 * or blog content entries fail the check.
 *
 * Usage:
 *   node scripts/ci/check-internal-links.mjs [dist-dir] [options]
 *
 * Options:
 *   --pages-dir <dir>          Astro pages directory (default: apps/web/src/pages)
 *   --content-docs-dir <dir>   Docs collection directory (default: apps/web/src/content-store/docs)
 *   --content-blog-dir <dir>   Blog collection directory (default: apps/web/src/content-store/blog)
 *   --content-changelog-dir <dir> Changelog collection directory (default: apps/web/src/content-store/changelog)
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const options = {
  distDir: "dist",
  pagesDir: "apps/web/src/pages",
  docsDir: "apps/web/src/content-store/docs",
  blogDir: "apps/web/src/content-store/blog",
  changelogDir: "apps/web/src/content-store/changelog",
};

const positional = [];
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  const next = args[index + 1];
  if (arg === "--pages-dir" && next) {
    options.pagesDir = next;
    index += 1;
  } else if (arg === "--content-docs-dir" && next) {
    options.docsDir = next;
    index += 1;
  } else if (arg === "--content-blog-dir" && next) {
    options.blogDir = next;
    index += 1;
  } else if (arg === "--content-changelog-dir" && next) {
    options.changelogDir = next;
    index += 1;
  } else if (arg.startsWith("--")) {
    console.error(`Unknown option: ${arg}`);
    process.exit(2);
  } else {
    positional.push(arg);
  }
}
if (positional.length > 0) {
  options.distDir = positional[0];
}

const distDir = path.resolve(options.distDir);
if (!existsSync(distDir)) {
  console.error(`Built output directory not found: ${distDir}`);
  process.exit(1);
}

const clientDir = path.join(distDir, "client");
const webRoot = existsSync(clientDir) && statSync(clientDir).isDirectory() ? clientDir : distDir;

/** @param {string} directory @returns {string[]} */
function walk(directory, predicate, results = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(fullPath, predicate, results);
    } else if (entry.isFile() && predicate(fullPath, entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

/** @param {string} value @returns {string} */
function toPosix(value) {
  return value.split(path.sep).join("/");
}

const htmlFiles = walk(webRoot, (_fullPath, name) => name.endsWith(".html")).sort();
if (htmlFiles.length === 0) {
  console.error(`No HTML files found under ${webRoot}; the build output looks incomplete`);
  process.exit(1);
}

const builtFiles = new Set(
  walk(webRoot, () => true).map((file) => `/${toPosix(path.relative(webRoot, file))}`),
);

/** @param {string} directory @returns {string[]} */
function listContentEntries(directory) {
  if (!existsSync(directory)) return [];
  const entries = [];
  for (const file of walk(directory, (_fullPath, name) => name.endsWith(".md") || name.endsWith(".mdx"))) {
    const relative = toPosix(path.relative(directory, file)).replace(/\.(md|mdx)$/, "");
    const raw = readFileSync(file, "utf8");
    const frontmatterMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const slugMatch = frontmatterMatch?.[1]?.match(/^slug:\s*['"]?([^'"\r\n]+)['"]?\s*$/m);
    entries.push(slugMatch ? slugMatch[1].trim() : relative);
  }
  return entries;
}

const exactRoutes = new Set();
const dynamicRoutes = [];

/** @param {string} pagesDirectory */
function collectPageRoutes(pagesDirectory) {
  if (!existsSync(pagesDirectory)) return;

  const files = walk(pagesDirectory, (_fullPath, name) => {
    if (name.startsWith("_") || name.startsWith(".")) return false;
    return /\.(astro|md|mdx|html|ts|tsx|js|jsx|mjs)$/.test(name);
  });

  for (const file of files) {
    const relative = toPosix(path.relative(pagesDirectory, file));
    if (relative.split("/").some((segment) => segment.startsWith("_") || segment === "__tests__")) {
      continue;
    }
    const withoutExtension = relative.replace(/\.(astro|md|mdx|html|ts|tsx|js|jsx|mjs)$/, "");
    const route =
      withoutExtension === "index"
        ? "/"
        : withoutExtension.endsWith("/index")
          ? `/${withoutExtension.slice(0, -"/index".length)}`
          : `/${withoutExtension}`;

    if (!route.includes("[")) {
      exactRoutes.add(route);
      continue;
    }

    // Astro catch-alls for content collections are validated against the
    // collection entries below instead of accepting every path under the
    // prefix. Other dynamic routes match any single segment.
    if (route === "/docs/[...slug]" || route === "/blog/[...slug]") {
      continue;
    }

    const pattern = route
      .split("/")
      .map((segment) => {
        if (segment === "") return "";
        if (segment.startsWith("[...") && segment.endsWith("]")) {
          return "/.+";
        }
        if (segment.startsWith("[") && segment.endsWith("]")) {
          return "/[^/]+";
        }
        return `/${segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
      })
      .join("");
    dynamicRoutes.push(new RegExp(`^${pattern}/?$`));
  }
}

collectPageRoutes(path.resolve(options.pagesDir));

for (const slug of listContentEntries(path.resolve(options.docsDir))) {
  exactRoutes.add(`/docs/${slug}`);
}
for (const slug of listContentEntries(path.resolve(options.blogDir))) {
  exactRoutes.add(`/blog/${slug}`);
}
for (const slug of listContentEntries(path.resolve(options.changelogDir))) {
  exactRoutes.add(`/changelog/${slug}`);
}

/** @param {string} route @returns {boolean} */
function isKnownRoute(route) {
  if (exactRoutes.has(route)) return true;
  return dynamicRoutes.some((pattern) => pattern.test(route));
}

/** @param {string} rawPath @returns {string | null} */
function decodePath(rawPath) {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

/** @param {string} targetPath @returns {boolean} */
function isBuiltFile(targetPath) {
  const normalized = targetPath === "/" ? "/index.html" : targetPath;
  const candidates = new Set([
    normalized,
    `${normalized.replace(/\/$/, "")}/index.html`,
    `${normalized}.html`,
  ]);
  if (!path.posix.extname(normalized)) {
    candidates.add(`${normalized.replace(/\/$/, "")}/index.html`);
  }
  for (const candidate of candidates) {
    if (builtFiles.has(candidate)) return true;
  }
  return false;
}

/** @param {string} htmlFile @returns {string} */
function pagePathForFile(htmlFile) {
  const relative = `/${toPosix(path.relative(webRoot, htmlFile))}`;
  if (relative === "/index.html") return "/";
  if (relative.endsWith("/index.html")) return relative.slice(0, -"index.html".length);
  return relative.replace(/\.html$/, "");
}

const ATTRIBUTE_PATTERN = /\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const IGNORED_SCHEMES = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const broken = [];
let checked = 0;

for (const htmlFile of htmlFiles) {
  const html = readFileSync(htmlFile, "utf8");
  const pagePath = pagePathForFile(htmlFile);
  const baseDirectory = pagePath.endsWith("/") ? pagePath : path.posix.dirname(pagePath);
  const sourceRelative = toPosix(path.relative(webRoot, htmlFile));

  for (const match of html.matchAll(ATTRIBUTE_PATTERN)) {
    const rawValue = (match[1] ?? match[2] ?? "").trim();
    if (!rawValue) continue;
    if (rawValue.startsWith("#") || rawValue.startsWith("?")) continue;
    if (IGNORED_SCHEMES.test(rawValue)) continue;
    if (rawValue.includes("{{") || rawValue.includes("${")) continue;

    const decoded = decodePath(rawValue.replace(/&amp;/g, "&"));
    const withoutFragmentAndQuery = decoded.split(/[?#]/, 1)[0];
    if (!withoutFragmentAndQuery) continue;

    const resolved = withoutFragmentAndQuery.startsWith("/")
      ? path.posix.normalize(withoutFragmentAndQuery)
      : path.posix.normalize(path.posix.join(baseDirectory, withoutFragmentAndQuery));

    if (!resolved.startsWith("/")) {
      broken.push(`${sourceRelative}: ${rawValue} escapes the site root`);
      continue;
    }

    checked += 1;
    const route = resolved.length > 1 ? resolved.replace(/\/$/, "") : "/";
    if (isBuiltFile(resolved) || isKnownRoute(route)) continue;

    broken.push(`${sourceRelative}: ${rawValue} -> ${resolved} (no built file or route)`);
  }
}

if (broken.length > 0) {
  console.error(`Found ${broken.length} broken internal link(s):`);
  for (const issue of broken) {
    console.error(`  ${issue}`);
  }
  process.exit(1);
}

console.log(`Checked ${checked} internal link(s) across ${htmlFiles.length} HTML file(s); all resolved.`);
