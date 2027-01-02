#!/usr/bin/env node

/**
 * check-pnpm-audit.js
 *
 * Parses pnpm audit --json output and exits with non-zero code
 * if vulnerabilities at or above a specified severity are found.
 *
 * Supports both audit JSON shapes pnpm has emitted:
 *   - pnpm 11: `vulnerabilities` (array or object keyed by package name)
 *   - pnpm 12: `advisories` (object keyed by advisory id)
 *
 * `metadata.vulnerabilities` is an aggregate count of the entries already
 * present in those fields and is deliberately never counted as a source.
 * An audit document that has neither field is rejected instead of being
 * treated as a clean run.
 *
 * Usage: node check-pnpm-audit.js --fail-on high audit-results.json
 */

import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SEVERITY_ORDER = ['info', 'low', 'moderate', 'high', 'critical'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let failOn = 'moderate';
  let filePath = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--fail-on' && i + 1 < args.length) {
      failOn = args[i + 1].toLowerCase();
      i++;
    } else if (!args[i].startsWith('--')) {
      filePath = args[i];
    }
  }

  if (!filePath) {
    console.error('Usage: node check-pnpm-audit.js --fail-on <severity> <audit-results.json>');
    process.exit(1);
  }

  return { failOn, filePath };
}

export function normalizeSeverity(severity) {
  if (typeof severity === 'string') {
    const normalized = severity.toLowerCase();
    if (SEVERITY_ORDER.includes(normalized)) {
      return normalized;
    }
  }
  return 'unknown';
}

export function severityIndex(severity) {
  return SEVERITY_ORDER.indexOf(normalizeSeverity(severity));
}

function normalizeText(value) {
  return typeof value === 'string' ? value : '';
}

function extractVulnerabilityEntries(source, vulnerabilities) {
  if (Array.isArray(source)) {
    for (const v of source) {
      if (!isPlainObject(v)) {
        vulnerabilities.push({
          id: 'unknown',
          severity: 'unknown',
          title: 'Malformed vulnerability entry',
          module_name: 'unknown',
          url: '',
          vulnerable_versions: '',
          patched_versions: '',
        });
        continue;
      }
      const moduleName = v.module_name || v.moduleName || v.name || v.package || 'unknown';
      const cves = Array.isArray(v.cves) ? v.cves : [];
      vulnerabilities.push({
        id: String(v.id || v.cve || cves[0] || 'unknown'),
        severity: normalizeSeverity(v.severity),
        title: v.title || v.name || moduleName || 'No title',
        module_name: moduleName,
        url: v.url || cves[0] || '',
        vulnerable_versions: normalizeText(v.vulnerable_versions || v.vulnerableVersions),
        patched_versions: normalizeText(v.patched_versions || v.patchedVersions),
      });
    }
    return;
  }

  if (!isPlainObject(source)) {
    return;
  }

  for (const [name, info] of Object.entries(source)) {
    if (!isPlainObject(info)) {
      vulnerabilities.push({
        id: name,
        severity: 'unknown',
        title: `Malformed vulnerability entry for ${name}`,
        module_name: name,
        url: '',
        vulnerable_versions: '',
        patched_versions: '',
      });
      continue;
    }

    let severity = info.severity;
    if (!severity && isPlainObject(info.severityCount)) {
      const counted = Object.entries(info.severityCount)
        .filter(([, count]) => Number(count) > 0)
        .map(([level]) => level)
        .sort((a, b) => severityIndex(b) - severityIndex(a));
      severity = counted[0];
    }

    const via = Array.isArray(info.via)
      ? info.via.find((entry) => isPlainObject(entry) && entry.url)
      : undefined;
    const cves = Array.isArray(info.cves) ? info.cves : [];
    vulnerabilities.push({
      id: String(info.id || cves[0] || name),
      severity: normalizeSeverity(severity),
      title: info.title || (via && via.title) || name,
      module_name: name,
      url: info.url || (via && via.url) || '',
      vulnerable_versions: normalizeText(info.vulnerable_versions || info.range),
      patched_versions: normalizeText(info.patched_versions),
    });
  }
}

function extractAdvisoryEntries(advisories, vulnerabilities) {
  if (!isPlainObject(advisories)) {
    return;
  }

  for (const [key, advisory] of Object.entries(advisories)) {
    if (!isPlainObject(advisory)) {
      vulnerabilities.push({
        id: key,
        severity: 'unknown',
        title: `Malformed advisory entry ${key}`,
        module_name: 'unknown',
        url: '',
        vulnerable_versions: '',
        patched_versions: '',
      });
      continue;
    }

    const moduleName = advisory.module_name || advisory.name || advisory.package || key;
    const findings = Array.isArray(advisory.findings)
      ? advisory.findings.filter((finding) => isPlainObject(finding))
      : [];
    const versions = [
      ...new Set(
        findings
          .map((finding) => finding.version)
          .filter((version) => typeof version === 'string'),
      ),
    ];
    const paths = [
      ...new Set(
        findings.flatMap((finding) =>
          Array.isArray(finding.paths)
            ? finding.paths.filter((entry) => typeof entry === 'string')
            : [],
        ),
      ),
    ];

    vulnerabilities.push({
      id: advisory.id != null ? String(advisory.id) : key,
      severity: normalizeSeverity(advisory.severity),
      title: advisory.title || moduleName || 'No title',
      module_name: moduleName,
      url:
        advisory.url ||
        (advisory.github_advisory_id
          ? `https://github.com/advisories/${advisory.github_advisory_id}`
          : ''),
      vulnerable_versions: normalizeText(advisory.vulnerable_versions),
      patched_versions: normalizeText(advisory.patched_versions),
      versions,
      paths,
    });
  }
}

export function hasValidAuditShape(data) {
  if (!isPlainObject(data)) {
    return false;
  }
  const hasVulnerabilities =
    Array.isArray(data.vulnerabilities) || isPlainObject(data.vulnerabilities);
  const hasAdvisories = isPlainObject(data.advisories);
  return hasVulnerabilities || hasAdvisories;
}

export function extractVulnerabilities(data) {
  const vulnerabilities = [];

  if (data.vulnerabilities !== undefined) {
    extractVulnerabilityEntries(data.vulnerabilities, vulnerabilities);
  }
  if (data.advisories !== undefined) {
    extractAdvisoryEntries(data.advisories, vulnerabilities);
  }

  const seen = new Set();
  return vulnerabilities.filter((vulnerability) => {
    const key = `${vulnerability.id}|${vulnerability.module_name}|${vulnerability.title}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/**
 * Unknown severities fail closed: an advisory whose severity cannot be read is
 * never assumed to be below the configured threshold.
 */
export function isAtOrAboveThreshold(severity, thresholdIndex) {
  const index = severityIndex(severity);
  return index === -1 || index >= thresholdIndex;
}

export function evaluateAudit(data, failOn) {
  const threshold = normalizeSeverity(failOn);
  if (threshold === 'unknown') {
    throw new Error(`Invalid severity threshold: ${failOn}`);
  }

  const vulnerabilities = extractVulnerabilities(data);
  const thresholdIndex = severityIndex(threshold);
  const failing = vulnerabilities.filter((vulnerability) =>
    isAtOrAboveThreshold(vulnerability.severity, thresholdIndex),
  );

  const summary = {};
  for (const vulnerability of vulnerabilities) {
    summary[vulnerability.severity] = (summary[vulnerability.severity] || 0) + 1;
  }

  return { threshold, vulnerabilities, failing, summary };
}

function main() {
  const { failOn, filePath } = parseArgs(process.argv);

  if (normalizeSeverity(failOn) === 'unknown') {
    console.error(
      `Error: Invalid --fail-on severity "${failOn}". Expected one of: ${SEVERITY_ORDER.join(', ')}.`,
    );
    process.exit(1);
  }

  if (!existsSync(filePath)) {
    console.error(`Error: File not found: ${filePath}`);
    process.exit(1);
  }

  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    console.error(`Error reading file: ${err.message}`);
    process.exit(1);
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    console.error(`Error parsing JSON: ${err.message}`);
    process.exit(1);
  }

  if (!hasValidAuditShape(data)) {
    console.error(
      `Error: Unrecognized pnpm audit JSON schema in ${filePath}. Expected "advisories" (pnpm 12) or "vulnerabilities" (pnpm 11).`,
    );
    process.exit(1);
  }

  const { threshold, vulnerabilities, failing, summary } = evaluateAudit(
    data,
    failOn,
  );

  console.log('=== pnpm audit summary ===');
  for (const sev of SEVERITY_ORDER) {
    if (summary[sev]) {
      console.log(`  ${sev}: ${summary[sev]}`);
    }
  }
  if (summary.unknown) {
    console.log(`  unknown: ${summary.unknown}`);
  }
  console.log(`Total vulnerabilities: ${vulnerabilities.length}`);
  console.log(`Threshold: ${threshold} (failing if >= ${threshold})`);

  if (failing.length > 0) {
    console.error(`\n❌ ${failing.length} vulnerability(ies) at or above "${threshold}" severity found.`);
    for (const v of failing.slice(0, 20)) {
      const patched = v.patched_versions ? ` (patched: ${v.patched_versions})` : '';
      console.error(`   - [${v.severity}] ${v.module_name}: ${v.title} (${v.url})${patched}`);
    }
    if (failing.length > 20) {
      console.error(`   ... and ${failing.length - 20} more`);
    }
    process.exit(1);
  }

  if (vulnerabilities.length === 0) {
    console.log('\n✅ No vulnerabilities found.');
  } else {
    console.log('\n✅ No vulnerabilities at or above the threshold.');
  }
  process.exit(0);
}

function isDirectInvocation() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  main();
}
