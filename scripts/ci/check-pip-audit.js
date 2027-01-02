#!/usr/bin/env node

/**
 * check-pip-audit.js
 *
 * Parses pip-audit --format json output from one or more project files and
 * enforces the Python dependency remediation policy.
 *
 * Policy (analogous to Trivy's ignore-unfixed):
 * - Real pip-audit v2 output has no severity. A finding with a fixed version
 *   available (`fix_versions` non-empty) in a blocking project fails the gate:
 *   it is actionable.
 * - A finding with no fix available is reported in the console, job summary,
 *   and warning annotations, but does not fail the gate.
 * - A project can be marked report-only for a pinned submodule the parent repo
 *   cannot edit (for example ai/uv.lock). Every finding in a report-only
 *   project is reported visibly and does not fail the gate, even when a fix
 *   exists upstream. The reason is printed with each finding and in the
 *   summary.
 * - Legacy top-level `{ "vulnerabilities": [...] }` records still honor
 *   `--fail-on` severity thresholds; unknown legacy severity fails closed.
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
 *
 * Dependencies pip-audit cannot audit (for example a local/cpu wheel that is
 * not on PyPI) appear with `skip_reason` and no `version`; those are accepted
 * and reported separately. Duplicate advisory records for the same
 * package/version/id are collapsed and their fix/alias metadata merged.
 *
 * Missing, unreadable, malformed, empty, or schema-invalid files fail closed.
 *
 * Usage:
 *   node check-pip-audit.js --fail-on high \
 *     --project 'bias:blocking:pip-audit-bias.json' \
 *     --project 'ai:report-only:pip-audit-ai.json:pinned ai submodule' \
 *     [file1.json ...]
 * Positional files are treated as blocking projects labeled by basename.
 */

import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SEVERITY_ORDER = ['info', 'low', 'moderate', 'high', 'critical'];
const PROJECT_MODES = new Set(['blocking', 'report-only']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseProjectSpec(spec) {
  const parts = spec.split(':');
  if (parts.length < 3) {
    throw new Error(
      `Invalid --project spec "${spec}". Expected label:blocking|report-only:path[:reason]`,
    );
  }
  const [label, mode, file, ...reasonParts] = parts;
  if (!label || !file) {
    throw new Error(
      `Invalid --project spec "${spec}". Label and path must be non-empty`,
    );
  }
  if (!PROJECT_MODES.has(mode)) {
    throw new Error(
      `Invalid --project mode "${mode}" in "${spec}". Expected "blocking" or "report-only"`,
    );
  }
  const reason =
    reasonParts.join(':') ||
    (mode === 'report-only' ? 'report-only scope' : '');
  return { label, mode, blocking: mode === 'blocking', file, reason };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let failOn = 'high';
  const projects = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--fail-on') {
      if (i + 1 >= args.length) {
        console.error('Error: --fail-on requires a severity value.');
        process.exit(1);
      }
      failOn = args[i + 1].toLowerCase();
      i++;
    } else if (args[i] === '--project') {
      if (i + 1 >= args.length) {
        console.error('Error: --project requires a spec value.');
        process.exit(1);
      }
      try {
        projects.push(parseProjectSpec(args[i + 1]));
      } catch (err) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
      i++;
    } else if (!args[i].startsWith('--')) {
      projects.push({
        label: basename(args[i]),
        mode: 'blocking',
        blocking: true,
        file: args[i],
        reason: '',
      });
    }
  }

  if (projects.length === 0) {
    console.error(
      'Usage: node check-pip-audit.js --fail-on <severity> [--project <label>:<blocking|report-only>:<file>[:<reason>]]... [file1.json ...]',
    );
    process.exit(1);
  }

  return { failOn, projects };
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
          if (!Array.isArray(vuln.fix_versions)) {
            return {
              valid: false,
              reason: `dependencies[${index}].vulns[${vulnIndex}] has no fix_versions array`,
            };
          }
          if (
            vuln.fix_versions.some((entry) => typeof entry !== 'string')
          ) {
            return {
              valid: false,
              reason: `dependencies[${index}].vulns[${vulnIndex}].fix_versions must contain only strings`,
            };
          }
          if (vuln.aliases !== undefined && !Array.isArray(vuln.aliases)) {
            return {
              valid: false,
              reason: `dependencies[${index}].vulns[${vulnIndex}].aliases must be an array when present`,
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
  existing.fixable = existing.fix_versions.length > 0;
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
          fixable: fixVersions.length > 0,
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
        fixable: fixVersions.length > 0,
        aliases,
        description:
          typeof v.description === 'string' ? v.description : 'No description',
      });
    }
  }

  return vulns;
}

/**
 * Legacy severity fallback: no severity data means the vulnerability cannot be
 * proven below the threshold, so it fails closed regardless of --fail-on.
 */
export function isFailingVulnerability(vulnerability, thresholdIndex) {
  const index = severityIndex(vulnerability.severity);
  return index === -1 || index >= thresholdIndex;
}

export function evaluatePipAudit(data, failOn, options = {}) {
  const {
    project = 'audit',
    blocking = true,
    reason = '',
  } = options;
  const threshold = normalizeSeverity(failOn);
  if (threshold === 'unknown') {
    throw new Error(`Invalid severity threshold: ${failOn}`);
  }

  const isLegacy =
    Array.isArray(data.vulnerabilities) && !Array.isArray(data.dependencies);
  const scopeReason = blocking ? '' : reason || 'report-only scope';
  const vulnerabilities = extractVulnerabilities(data).map((vulnerability) => ({
    ...vulnerability,
    project,
    blockingScope: blocking,
    scopeReason,
  }));
  const thresholdIndex = severityIndex(threshold);

  let failing = [];
  if (!blocking) {
    failing = [];
  } else if (isLegacy) {
    failing = vulnerabilities.filter((vulnerability) =>
      isFailingVulnerability(vulnerability, thresholdIndex),
    );
  } else {
    failing = vulnerabilities.filter((vulnerability) => vulnerability.fixable);
  }

  const unfixed = isLegacy
    ? []
    : vulnerabilities.filter((vulnerability) => !vulnerability.fixable);
  const reportOnly = blocking ? [] : vulnerabilities;

  const summary = {
    info: 0,
    low: 0,
    moderate: 0,
    high: 0,
    critical: 0,
    unknown: 0,
  };
  for (const vulnerability of vulnerabilities) {
    summary[vulnerability.severity] =
      (summary[vulnerability.severity] || 0) + 1;
  }

  return {
    threshold,
    project,
    blocking,
    reason: scopeReason,
    shape: isLegacy ? 'legacy' : 'dependencies',
    vulnerabilities,
    failing,
    unfixed,
    reportOnly,
    summary,
    skipped: extractSkippedDependencies(data),
  };
}

export function evaluatePipAuditProjects(projects, failOn) {
  const evaluations = projects.map((project) => {
    const evaluation = evaluatePipAudit(project.data, failOn, {
      project: project.label,
      blocking: project.blocking,
      reason: project.reason,
    });
    return {
      ...evaluation,
      label: project.label,
      mode: project.mode,
    };
  });

  return {
    threshold: normalizeSeverity(failOn),
    evaluations,
    vulnerabilities: evaluations.flatMap((e) => e.vulnerabilities),
    failing: evaluations.flatMap((e) => e.failing),
    unfixed: evaluations.flatMap((e) => e.unfixed),
    reportOnly: evaluations.flatMap((e) => e.reportOnly),
    skipped: evaluations.flatMap((e) =>
      e.skipped.map((dependency) => ({
        ...dependency,
        project: e.project,
        blockingScope: e.blocking,
        scopeReason: e.reason,
      })),
    ),
  };
}

function scopeLabel(project) {
  return project.blocking
    ? 'blocking'
    : `report-only: ${project.reason || 'report-only scope'}`;
}

function formatFinding(vulnerability) {
  const fix =
    vulnerability.fix_versions.length > 0
      ? `fix: ${vulnerability.fix_versions.join(', ')}`
      : 'no fix available';
  const scope = vulnerability.blockingScope
    ? ''
    : `; report-only: ${vulnerability.scopeReason}`;
  return `[${vulnerability.project}] ${vulnerability.package}@${vulnerability.version}: ${vulnerability.id} (${fix}${scope})`;
}

function emitAnnotation(level, message) {
  if (process.env.GITHUB_ACTIONS === 'true') {
    const singleLine = message.replace(/\r?\n/g, ' ');
    console.log(`::${level}::${singleLine}`);
  }
}

export function buildMarkdownSummary(result) {
  const lines = [];
  lines.push('## Python Dependency Audit');
  lines.push('');
  lines.push(
    'Policy (analogous to Trivy `ignore-unfixed`): fixable findings in blocking projects fail the gate; unfixed findings and report-only scopes are reported but do not fail.',
  );
  lines.push('');
  lines.push(`- Projects scanned: ${result.evaluations.length}`);
  lines.push(`- Total findings: ${result.vulnerabilities.length}`);
  lines.push(`- Blocking fixable findings: ${result.failing.length}`);
  lines.push(`- Unfixed findings (no fix available): ${result.unfixed.length}`);
  lines.push(`- Report-only findings: ${result.reportOnly.length}`);
  lines.push(`- Skipped dependencies: ${result.skipped.length}`);
  lines.push('');
  lines.push('| Project | Scope | Findings | Fixable | Unfixed |');
  lines.push('|---------|-------|----------|---------|---------|');
  for (const evaluation of result.evaluations) {
    const fixable = evaluation.vulnerabilities.filter((v) => v.fixable).length;
    const unfixed = evaluation.vulnerabilities.filter((v) => !v.fixable).length;
    lines.push(
      `| ${evaluation.project} | ${scopeLabel(evaluation)} | ${evaluation.vulnerabilities.length} | ${fixable} | ${unfixed} |`,
    );
  }
  lines.push('');
  lines.push('### Blocking fixable findings');
  if (result.failing.length === 0) {
    lines.push('None.');
  } else {
    for (const vulnerability of result.failing) {
      lines.push(`- ${formatFinding(vulnerability)}`);
    }
  }
  lines.push('');
  lines.push('### Unfixed findings (reported, not blocking)');
  if (result.unfixed.length === 0) {
    lines.push('None.');
  } else {
    for (const vulnerability of result.unfixed) {
      lines.push(`- ${formatFinding(vulnerability)}`);
    }
  }
  lines.push('');
  lines.push('### Report-only findings with fixes available');
  const reportOnlyFixable = result.reportOnly.filter((v) => v.fixable);
  if (reportOnlyFixable.length === 0) {
    lines.push('None.');
  } else {
    for (const vulnerability of reportOnlyFixable) {
      lines.push(`- ${formatFinding(vulnerability)}`);
    }
  }
  lines.push('');
  lines.push('### Skipped dependencies');
  if (result.skipped.length === 0) {
    lines.push('None.');
  } else {
    for (const dependency of result.skipped) {
      lines.push(
        `- [${dependency.project}] ${dependency.name}: ${dependency.skip_reason}`,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

function main() {
  const { failOn, projects } = parseArgs(process.argv);

  if (normalizeSeverity(failOn) === 'unknown') {
    console.error(
      `Error: Invalid --fail-on severity "${failOn}". Expected one of: ${SEVERITY_ORDER.join(', ')}.`,
    );
    process.exit(1);
  }

  const documents = [];
  const errors = [];

  for (const project of projects) {
    const { file, label } = project;
    if (!existsSync(file)) {
      errors.push(`File not found for ${label}: ${file}`);
      continue;
    }

    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      errors.push(`Error reading ${file} for ${label}: ${err.message}`);
      continue;
    }

    if (raw.trim().length === 0) {
      errors.push(`Empty audit file for ${label}: ${file}`);
      continue;
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      errors.push(`Error parsing JSON in ${file} for ${label}: ${err.message}`);
      continue;
    }

    const validation = validateAuditDocument(data);
    if (!validation.valid) {
      errors.push(
        `Invalid pip-audit schema in ${file} for ${label}: ${validation.reason}`,
      );
      continue;
    }

    documents.push({ ...project, data });
  }

  if (errors.length > 0) {
    console.error('=== pip-audit summary ===');
    for (const error of errors) {
      console.error(`Error: ${error}`);
    }
    console.error(
      '\n❌ Python dependency audit failed: one or more audit files are missing or invalid.',
    );
    process.exit(1);
  }

  const result = evaluatePipAuditProjects(documents, failOn);
  const markdown = buildMarkdownSummary(result);

  console.log('=== pip-audit summary ===');
  console.log(`Projects scanned: ${result.evaluations.length}`);
  console.log(`Total vulnerabilities: ${result.vulnerabilities.length}`);
  for (const evaluation of result.evaluations) {
    const fixable = evaluation.vulnerabilities.filter((v) => v.fixable).length;
    const unfixed = evaluation.vulnerabilities.filter((v) => !v.fixable).length;
    console.log(
      `  ${evaluation.project} [${scopeLabel(evaluation)}]: ${evaluation.vulnerabilities.length} findings (fixable: ${fixable}, unfixed: ${unfixed})`,
    );
  }
  if (result.skipped.length > 0) {
    console.log(
      `Skipped dependencies: ${result.skipped.length} (pip-audit could not audit them)`,
    );
    for (const dependency of result.skipped) {
      console.log(
        `  - [${dependency.project}] ${dependency.name}: ${dependency.skip_reason}`,
      );
    }
  }
  console.log(
    `Threshold: ${result.threshold} (legacy severity fallback; real pip-audit findings use fixability policy)`,
  );
  console.log(
    'Policy: fixable findings in blocking projects fail; unfixed findings and report-only scopes are reported but do not fail.',
  );

  if (result.failing.length > 0) {
    console.error(
      `\n❌ ${result.failing.length} blocking vulnerability(ies) found.`,
    );
    for (const vulnerability of result.failing.slice(0, 20)) {
      const line = formatFinding(vulnerability);
      console.error(`   - ${line}`);
      emitAnnotation('error', `Blocking vulnerability ${line}`);
    }
    if (result.failing.length > 20) {
      console.error(`   ... and ${result.failing.length - 20} more`);
    }
  }

  if (result.unfixed.length > 0) {
    console.log(
      `\nUnfixed findings (no fix available; reported, not blocking): ${result.unfixed.length}`,
    );
    for (const vulnerability of result.unfixed.slice(0, 50)) {
      const line = formatFinding(vulnerability);
      console.log(`   - ${line}`);
      emitAnnotation(
        'warning',
        `Unfixed vulnerability (no fix available) ${line}`,
      );
    }
    if (result.unfixed.length > 50) {
      console.log(`   ... and ${result.unfixed.length - 50} more`);
    }
  }

  const reportOnlyFixable = result.reportOnly.filter((v) => v.fixable);
  if (reportOnlyFixable.length > 0) {
    console.log(
      `\nReport-only findings with fixes available (non-blocking scope): ${reportOnlyFixable.length}`,
    );
    for (const vulnerability of reportOnlyFixable) {
      const line = formatFinding(vulnerability);
      console.log(`   - ${line}`);
      emitAnnotation('warning', `Report-only vulnerability ${line}`);
    }
  }

  for (const dependency of result.skipped) {
    emitAnnotation(
      'warning',
      `Skipped dependency [${dependency.project}] ${dependency.name}: ${dependency.skip_reason}`,
    );
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
    } catch (err) {
      console.error(`Warning: could not write job summary: ${err.message}`);
    }
  }

  if (result.failing.length > 0) {
    process.exit(1);
  }

  if (result.vulnerabilities.length === 0) {
    console.log('\n✅ No vulnerabilities found.');
  } else {
    console.log('\n✅ No fixable vulnerabilities in blocking projects.');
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
