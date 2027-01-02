#!/usr/bin/env tsx
/**
 * Consent expiry check script for CI.
 * Runs the expiry check and outputs results.
 */
import { getConsentExpiryService, resetConsentExpiryService } from "../../apps/web/src/lib/consent";
import type { ExpiryReminder } from "../../apps/web/src/lib/consent/ConsentExpiryService";
import { initializeDatabase } from "../../apps/web/src/lib/db";
import { parseDatabaseUrl } from "../../apps/web/src/lib/db/parse-database-url";
import { formatExpiryCheckOutputs } from "./expiry-check-output";

async function main() {
  // Initialize the connection pool so the consent queries run against a real
  // database. CI sets DATABASE_URL from secrets; a blank/missing secret must
  // fail with a clear message instead of silently falling back to localhost.
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is not set. Configure the DATABASE_URL secret for the Consent Expiry Check workflow.",
    );
  }
  initializeDatabase(parseDatabaseUrl(databaseUrl));

  const service = getConsentExpiryService();
  const result = await service.checkExpiries();

  console.log("=== Consent Expiry Check Results ===");
  console.log(`Checked at: ${result.checkedAt}`);
  console.log(`Total checked: ${result.totalChecked}`);
  console.log(`Expiring soon (≤30 days): ${result.summary.expiringSoon}`);
  console.log(`Expiring critical (≤7 days): ${result.summary.expiringCritical}`);
  console.log(`Expired: ${result.summary.expired}`);

  const reminders: ExpiryReminder[] = result.reminders;
  if (reminders.length > 0) {
    console.log("\nReminders:");
    for (const reminder of reminders) {
      console.log(`  [${reminder.reminderType}] ${reminder.clientId}: ${reminder.message}`);
    }
  }

  // GitHub Actions outputs
  if (process.env.GITHUB_OUTPUT) {
    const fs = await import("node:fs");
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      formatExpiryCheckOutputs(result.summary),
    );
  }

  resetConsentExpiryService();
}

main().catch((error) => {
  console.error("Expiry check failed:", error);
  process.exit(1);
});
