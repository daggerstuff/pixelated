#!/usr/bin/env node

/**
 * check-pip-audit.js
 *
 * Parses pip-audit --format json output from one or more files and exits
 * non-zero when vulnerabilities at or above the configured threshold are found.
 *
 * Real pip-audit output (v2.x) is:
 *   {
 *     "dependencies": [
 *       { "name": "pkg", "version": "1.0", "vulns": [
 *         { "id": "PYSEC-...", "fix_versions": ["1.1"], "aliases": [...], "description": "..." }
 *       ] }
 *     ],
 *     "fixes": [...]
 *   }
 * The legacy top-level `{ "vulnerabilities": [...] }` shape is still accepted.
 *
 * pip-audit does not report severity. A vulnerability without severity cannot
 * be shown to be below the threshold, so it always fails the gate (fail
 * closed). The --fail-on flag remains for CLI compatibility and still applies
 * to legacy records that do carry a severity.
 *
 * Dependencies pip-audit cannot audit (for example a local/cpu wheel that is
 * not on PyPI) appear with `skip_reason` and no `version`; those are accepted
 * and reported separately. Duplicate advisory records for the same
 * package/version/id are collapsed and their fix/alias metadata merged.
 *
 * Missing, unreadable, malformed, or schema-invalid files fail the gate.
 *
 * Usage: node check-pip-audit.js --fail-on high <file1.json> [file2.json ...]
 */

import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SEVERITY_ORDER = ['info', 'low', 'moderate', 'high', 'critical'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let failOn = 'high';
  const files = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--fail-on' && i + 1 < args.length) {
      failOn = args[i + 1].toLowerCase();
      i++;
    } else if (!args[i].startsWith('--')) {
      files.push(args[i]);
    }
  }

  if (files.length === 0) {
    console.error(
      'Usage: node check-pip-audit.js --fail-on <severity> <file1.json> [file2.json ...]',
    );
    process.exit(1);
  }

  return { failOn, files };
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

/**
 * Validate the document before extraction so an empty object, an error body,
 * or the old fabricated `{ "dependencies": [], "vulnerabilities": [] }`
 * fallback cannot be mistaken for a clean audit.
 */
export function validateAuditDocument(data) {
  if (!isPlainObject(data)) {
    return { valid: false, reason: 'top-level JSON value is not an object' };
  }

  if (data.dependencies !== undefined) {
    if (!Array.isArray(data.dependencies)) {
      return { valid: false, reason: '"dependencies" must be an array' };
    }
    if (data.dependencies.length === 0) {
      return {
        valid: false,
        reason: '"dependencies" is empty; pip-audit produced no audited packages',
      };
    }
    for (const [index, dependency] of data.dependencies.entries()) {
      if (!isPlainObject(dependency)) {
        return {
          valid: false,
          reason: `dependencies[${index}] is not an object`,
        };
      }
      if (typeof dependency.name !== 'string' || dependency.name.length === 0) {
        return {
          valid: false,
          reason: `dependencies[${index}] has no package name`,
        };
      }
      const hasVersion =
        typeof dependency.version === 'string' && dependency.version.length > 0;
      const hasSkipReason =
        typeof dependency.skip_reason === 'string' &&
        dependency.skip_reason.length > 0;
      if (!hasVersion && !hasSkipReason) {
        return {
          valid: false,
          reason: `dependencies[${index}] (${dependency.name}) has no version and no skip_reason`,
        };
      }
      if (dependency.vulns !== undefined) {
        if (!Array.isArray(dependency.vulns)) {
          return {
            valid: false,
            reason: `dependencies[${index}].vulns must be an array`,
          };
        }
        for (const [vulnIndex, vuln] of dependency.vulns.entries()) {
          if (!isPlainObject(vuln)) {
            return {
              valid: false,
              reason: `dependencies[${index}].vulns[${vulnIndex}] is not an object`,
            };
          }
          if (typeof vuln.id !== 'string' || vuln.id.length === 0) {
            return {
              valid: false,
              reason: `dependencies[${index}].vulns[${vulnIndex}] has no id`,
            };
          }
        }
      }
    }
    if (data.fixes !== undefined && !Array.isArray(data.fixes)) {
      return { valid: false, reason: '"fixes" must be an array when present' };
    }
    return { valid: true, shape: 'dependencies' };
  }

  if (data.vulnerabilities !== undefined) {
    if (!Array.isArray(data.vulnerabilities)) {
      return { valid: false, reason: '"vulnerabilities" must be an array' };
    }
    for (const [index, vuln] of data.vulnerabilities.entries()) {
      if (!isPlainObject(vuln)) {
        return {
          valid: false,
          reason: `vulnerabilities[${index}] is not an object`,
        };
      }
    }
    return { valid: true, shape: 'legacy' };
  }

  return {
    valid: false,
    reason:
      'expected a non-empty "dependencies" array (pip-audit v2) or a legacy "vulnerabilities" array',
  };
}

export function extractSkippedDependencies(data) {
  if (!isPlainObject(data) || !Array.isArray(data.dependencies)) {
    return [];
  }
  return data.dependencies
    .filter(
      (dependency) =>
        isPlainObject(dependency) &&
        typeof dependency.skip_reason === 'string' &&
        dependency.skip_reason.length > 0,
    )
    .map((dependency) => ({
      name:
        typeof dependency.name === 'string' ? dependency.name : 'unknown',
      skip_reason: dependency.skip_reason,
    }));
}

function addUniqueVulnerability(vulns, byKey, entry) {
  const key = `${entry.id}|${entry.package}|${entry.version}`;
  const existing = byKey.get(key);
  if (!existing) {
    const stored = {
      ...entry,
      fix_versions: [...entry.fix_versions],
      aliases: [...entry.aliases],
    };
    byKey.set(key, stored);
    vulns.push(stored);
    return;
  }

  existing.fix_versions = [
    ...new Set([...existing.fix_versions, ...entry.fix_versions]),
  ];
  existing.aliases = [...new Set([...existing.aliases, ...entry.aliases])];
  if (entry.description.length > existing.description.length) {
    existing.description = entry.description;
  }
  if (existing.severity === 'unknown' && entry.severity !== 'unknown') {
    existing.severity = entry.severity;
  }
}

export function extractVulnerabilities(data) {
  const vulns = [];
  const byKey = new Map();

  if (Array.isArray(data.dependencies)) {
    for (const dependency of data.dependencies) {
      const packageName = dependency.name || 'unknown';
      const version = dependency.version || '';
      const dependencyVulns = Array.isArray(dependency.vulns)
        ? dependency.vulns
        : [];
      for (const v of dependencyVulns) {
        const fixVersions = Array.isArray(v.fix_versions)
          ? v.fix_versions.filter((entry) => typeof entry === 'string')
          : [];
        const aliases = Array.isArray(v.aliases)
          ? v.aliases.filter((entry) => typeof entry === 'string')
          : [];
        addUniqueVulnerability(vulns, byKey, {
          id: String(v.id || v.cve || 'unknown'),
          severity: normalizeSeverity(v.severity),
          package: packageName,
          version,
          fix_versions: fixVersions,
          aliases,
          description:
            typeof v.description === 'string' ? v.description : 'No description',
        });
      }
    }
    return vulns;
  }

  if (Array.isArray(data.vulnerabilities)) {
    for (const v of data.vulnerabilities) {
      const fixVersions = Array.isArray(v.fix_versions)
        ? v.fix_versions.filter((entry) => typeof entry === 'string')
        : [];
      const aliases = Array.isArray(v.aliases)
        ? v.aliases.filter((entry) => typeof entry === 'string')
        : [];
      addUniqueVulnerability(vulns, byKey, {
        id: String(v.id || v.cve || 'unknown'),
        severity: normalizeSeverity(v.severity),
        package: v.package || v.name || 'unknown',
        version: v.version || '',
        fix_versions: fixVersions,
        aliases,
        description:
          typeof v.description === 'string' ? v.description : 'No description',
      });
    }
  }

  return vulns;
}

/**
 * No severity data means the vulnerability cannot be proven below the
 * threshold, so it fails closed regardless of the --fail-on value.
 */
export function isFailingVulnerability(vulnerability, thresholdIndex) {
  const index = severityIndex(vulnerability.severity);
  return index === -1 || index >= thresholdIndex;
}

export function evaluatePipAudit(data, failOn) {
  const threshold = normalizeSeverity(failOn);
  if (threshold === 'unknown') {
    throw new Error(`Invalid severity threshold: ${failOn}`);
  }

  const vulnerabilities = extractVulnerabilities(data);
  const thresholdIndex = severityIndex(threshold);
  const failing = vulnerabilities.filter((vulnerability) =>
    isFailingVulnerability(vulnerability, thresholdIndex),
  );

  const summary = {};
  for (const vulnerability of vulnerabilities) {
    summary[vulnerability.severity] =
      (summary[vulnerability.severity] || 0) + 1;
  }

  return { threshold, vulnerabilities, failing, summary };
}

function main() {
  const { failOn, files } = parseArgs(process.argv);

  if (normalizeSeverity(failOn) === 'unknown') {
    console.error(
      `Error: Invalid --fail-on severity "${failOn}". Expected one of: ${SEVERITY_ORDER.join(', ')}.`,
    );
    process.exit(1);
  }

  const allVulns = [];
  const skipped = [];
  const errors = [];

  for (const file of files) {
    if (!existsSync(file)) {
      errors.push(`File not found: ${file}`);
      continue;
    }

    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      errors.push(`Error reading ${file}: ${err.message}`);
      continue;
    }

    if (raw.trim().length === 0) {
      errors.push(`Empty audit file: ${file}`);
      continue;
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      errors.push(`Error parsing JSON in ${file}: ${err.message}`);
      continue;
    }

    const validation = validateAuditDocument(data);
    if (!validation.valid) {
      errors.push(`Invalid pip-audit schema in ${file}: ${validation.reason}`);
      continue;
    }

    allVulns.push(...extractVulnerabilities(data));
    skipped.push(...extractSkippedDependencies(data));
  }

  if (errors.length > 0) {
    console.error('=== pip-audit summary ===');
    for (const error of errors) {
      console.error(`Error: ${error}`);
    }
    console.error('\n❌ Python dependency audit failed: one or more audit files are missing or invalid.');
    process.exit(1);
  }

  const thresholdIndex = severityIndex(failOn);
  const summary = {};
  for (const v of allVulns) {
    summary[v.severity] = (summary[v.severity] || 0) + 1;
  }

  console.log('=== pip-audit summary ===');
  console.log(`Files scanned: ${files.length}`);
  console.log(`Total vulnerabilities: ${allVulns.length}`);
  if (skipped.length > 0) {
    console.log(
      `Skipped dependencies: ${skipped.length} (pip-audit could not audit them)`,
    );
    for (const dependency of skipped.slice(0, 10)) {
      console.log(`  - ${dependency.name}: ${dependency.skip_reason}`);
    }
    if (skipped.length > 10) {
      console.log(`  ... and ${skipped.length - 10} more`);
    }
  }

  for (const sev of SEVERITY_ORDER) {
    if (summary[sev]) {
      console.log(`  ${sev}: ${summary[sev]}`);
    }
  }
  if (summary.unknown) {
    console.log(
      `  unknown: ${summary.unknown} (no severity reported; treated as failing)`,
    );
  }
  console.log(
    `Threshold: ${failOn} (failing if >= ${failOn}; vulnerabilities without severity always fail)`,
  );

  const failing = allVulns.filter((v) =>
    isFailingVulnerability(v, thresholdIndex),
  );

  if (failing.length > 0) {
    console.error(`\n❌ ${failing.length} vulnerability(ies) at or above "${failOn}" severity found.`);
    for (const v of failing.slice(0, 20)) {
      const fixInfo = v.fix_versions.length > 0 ? ` (fix: ${v.fix_versions.join(', ')})` : '';
      console.error(`   - [${v.severity}] ${v.package}@${v.version}: ${v.id}${fixInfo}`);
    }
    if (failing.length > 20) {
      console.error(`   ... and ${failing.length - 20} more`);
    }
    process.exit(1);
  }

  if (allVulns.length === 0) {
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
