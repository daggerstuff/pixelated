#!/usr/bin/env node

/**
 * generate-vuln-comment.js
 *
 * Parses pnpm audit --json output and generates a markdown summary
 * suitable for posting as a GitHub PR comment.
 *
 * Uses the same extraction logic as check-pnpm-audit.js so the PR comment and
 * the enforcement gate agree on which advisories exist.
 *
 * Usage: node generate-vuln-comment.js <audit-results.json> > pr-comment.md
 */

import { readFileSync, existsSync } from 'node:fs';

import {
  SEVERITY_ORDER,
  extractVulnerabilities,
  hasValidAuditShape,
  isAtOrAboveThreshold,
  severityIndex,
} from '../utils/check-pnpm-audit.js';

const SEVERITY_EMOJI = {
  critical: '🔴',
  high: '🟠',
  moderate: '🟡',
  low: '🟢',
  info: '🔵',
};

function main() {
  const filePath = process.argv[2];
  if (!filePath || !existsSync(filePath)) {
    console.error('Usage: node generate-vuln-comment.js <audit-results.json>');
    process.exit(1);
  }

  let data;
  try {
    data = JSON.parse(readFileSync(filePath, 'utf8'));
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

  const vulnerabilities = extractVulnerabilities(data);
  const summary = {};
  for (const v of vulnerabilities) {
    summary[v.severity] = (summary[v.severity] || 0) + 1;
  }

  const highThreshold = severityIndex('high');
  const highPlus = vulnerabilities.filter((v) =>
    isAtOrAboveThreshold(v.severity, highThreshold),
  );
  const hasHighOrCritical = highPlus.length > 0;

  const lines = [];
  lines.push('## 🔒 Dependency Vulnerability Scan');
  lines.push('');
  lines.push(`**Total vulnerabilities:** ${vulnerabilities.length}`);
  lines.push('');

  if (vulnerabilities.length === 0) {
    lines.push('✅ No vulnerabilities detected.');
    lines.push('');
    console.log(lines.join('\n'));
    process.exit(0);
  }

  // Summary table
  lines.push('| Severity | Count |');
  lines.push('|----------|-------|');
  for (const sev of SEVERITY_ORDER) {
    if (summary[sev]) {
      lines.push(
        `| ${SEVERITY_EMOJI[sev] || ''} ${sev} | ${summary[sev]} |`,
      );
    }
  }
  if (summary.unknown) {
    lines.push(`| ${SEVERITY_EMOJI.unknown || ''} unknown | ${summary.unknown} |`);
  }
  lines.push('');

  if (hasHighOrCritical) {
    lines.push('⚠️ **High or critical vulnerabilities detected.** PR merge will be blocked until resolved.');
    lines.push('');
  }

  // List high+ vulnerabilities (unknown severity fails closed and is listed too)
  if (highPlus.length > 0) {
    lines.push('### High & Critical Vulnerabilities');
    lines.push('');
    lines.push('| Package | Severity | Title | CVE/URL |');
    lines.push('|---------|----------|-------|----------|');
    for (const v of highPlus.slice(0, 20)) {
      const pkg = v.module_name || 'unknown';
      const sev = v.severity || 'unknown';
      const title = (v.title || 'No title').substring(0, 60);
      const url = v.url || '';
      lines.push(`| \`${pkg}\` | ${SEVERITY_EMOJI[sev] || ''} ${sev} | ${title} | ${url} |`);
    }
    if (highPlus.length > 20) {
      lines.push(`| ... | | _${highPlus.length - 20} more_ | |`);
    }
    lines.push('');
  }

  // Suppression info
  lines.push('<details>');
  lines.push('<summary>Vulnerability suppression workflow</summary>');
  lines.push('');
  lines.push('To suppress a false positive or accepted risk:');
  lines.push('1. Add the CVE/advisory ID to `.github/security/trivy/trivy.yaml` under `ignore-unfixed` or `misconfig-scanner` skip rules');
  lines.push('2. Document the rationale in the PR description');
  lines.push('3. Reference `.github/security/vulnerability-suppression.md` for full workflow');
  lines.push('');
  lines.push('</details>');
  lines.push('');

  console.log(lines.join('\n'));
  process.exit(0);
}

main();
