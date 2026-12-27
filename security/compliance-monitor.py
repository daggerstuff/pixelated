#!/usr/bin/env python3
"""
Compliance Monitoring System
===========================
Reports SOC2, GDPR and HIPAA control status from the signals this process can
actually read.

A check returns ``True`` when its signal is present and passing, ``False`` when
a signal is present and failing, and ``None`` when nothing in this process can
verify the control. ``None`` is reported as ``unverified`` and never folded into
a pass: a report that claims compliance it cannot see is worse than one that
names the gap.
"""

import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

CheckResult = bool | None


class ComplianceMonitor:
    """
    Monitors system state against SOC2, GDPR, and HIPAA compliance requirements.
    """

    def __init__(self) -> None:
        self.compliance_frameworks = ["SOC2", "GDPR", "HIPAA"]
        self.monitoring_enabled = True

    @staticmethod
    def _report(framework: str, checks: dict[str, CheckResult]) -> dict[str, Any]:
        failed = sorted(name for name, value in checks.items() if value is False)
        unverified = sorted(name for name, value in checks.items() if value is None)
        passed = len(checks) - len(failed) - len(unverified)
        if failed:
            status = "non_compliant"
        elif unverified:
            status = "unverified"
        else:
            status = "compliant"
        return {
            "framework": framework,
            "compliance_score": 100.0 * passed / len(checks),
            "checks": checks,
            "status": status,
            "failed": failed,
            "unverified": unverified,
        }

    def monitor_soc2_compliance(self) -> dict[str, Any]:
        """Monitor SOC2 compliance requirements"""
        return self._report(
            "SOC2",
            {
                "access_controls": self.check_access_controls(),
                "system_monitoring": self.check_system_monitoring(),
                "data_encryption": self.check_data_encryption(),
                "backup_procedures": self.check_backup_procedures(),
                "incident_response": self.check_incident_response(),
            },
        )

    def monitor_gdpr_compliance(self) -> dict[str, Any]:
        """Monitor GDPR compliance requirements"""
        return self._report(
            "GDPR",
            {
                "data_protection": self.check_data_protection(),
                "consent_management": self.check_consent_management(),
                "data_portability": self.check_data_portability(),
                "right_to_erasure": self.check_right_to_erasure(),
                "privacy_by_design": self.check_privacy_by_design(),
            },
        )

    def monitor_hipaa_compliance(self) -> dict[str, Any]:
        """Monitor HIPAA compliance requirements"""
        return self._report(
            "HIPAA",
            {
                "administrative_safeguards": self.check_administrative_safeguards(),
                "physical_safeguards": self.check_physical_safeguards(),
                "technical_safeguards": self.check_technical_safeguards(),
                "breach_notification": self.check_breach_notification(),
                "business_associate_agreements": self.check_baa(),
            },
        )

    def check_access_controls(self) -> CheckResult:
        """Access control configuration: both JWT_SECRET and ENCRYPTION_KEY set."""
        return bool(os.environ.get("JWT_SECRET")) and bool(os.environ.get("ENCRYPTION_KEY"))

    def check_system_monitoring(self) -> CheckResult:
        """Error tracking configured: SENTRY_DSN present."""
        return bool(os.environ.get("SENTRY_DSN"))

    def check_data_encryption(self) -> CheckResult:
        """Encryption at rest and in transit.

        `FORCE_SSL` only asks for a redirect and says nothing about whether the
        data store or the transport actually encrypts, so this control has no
        in-process signal and is reported unverified.
        """
        return None

    def check_backup_procedures(self) -> CheckResult:
        """Backup schedule configured: BACKUP_SCHEDULE present."""
        return bool(os.environ.get("BACKUP_SCHEDULE"))

    def check_incident_response(self) -> CheckResult:
        """Incident notification target configured: INCIDENT_NOTIFICATION_URL present."""
        return bool(os.environ.get("INCIDENT_NOTIFICATION_URL"))

    def check_data_protection(self) -> CheckResult:
        """GDPR data protection: no in-process signal is wired for this control."""
        return None

    def check_consent_management(self) -> CheckResult:
        """GDPR consent management: no in-process signal is wired for this control."""
        return None

    def check_data_portability(self) -> CheckResult:
        """GDPR data portability: no in-process signal is wired for this control."""
        return None

    def check_right_to_erasure(self) -> CheckResult:
        """GDPR right to erasure: no in-process signal is wired for this control."""
        return None

    def check_privacy_by_design(self) -> CheckResult:
        """GDPR privacy by design: no in-process signal is wired for this control."""
        return None

    def check_administrative_safeguards(self) -> CheckResult:
        """HIPAA administrative safeguards: no in-process signal is wired for this control."""
        return None

    def check_physical_safeguards(self) -> CheckResult:
        """HIPAA physical safeguards: no in-process signal is wired for this control."""
        return None

    def check_technical_safeguards(self) -> CheckResult:
        """HIPAA technical safeguards: no in-process signal is wired for this control."""
        return None

    def check_breach_notification(self) -> CheckResult:
        """HIPAA breach notification: no in-process signal is wired for this control."""
        return None

    def check_baa(self) -> CheckResult:
        """HIPAA business associate agreements: no in-process signal is wired for this control."""
        return None

    def generate_compliance_report(self) -> dict[str, Any]:
        """Generate comprehensive compliance report"""
        report = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "compliance_monitoring": {
                "soc2": self.monitor_soc2_compliance(),
                "gdpr": self.monitor_gdpr_compliance(),
                "hipaa": self.monitor_hipaa_compliance(),
            },
        }
        frameworks = report["compliance_monitoring"].values()
        scores = [item["compliance_score"] for item in frameworks]
        report["overall_compliance_score"] = sum(scores) / len(scores)
        return report


def write_report(report: dict[str, Any], directory: Path | None = None) -> Path:
    """Write the report to a private directory, never following a planted path."""
    target_dir = directory or Path(tempfile.mkdtemp(prefix="compliance-report-"))
    target_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    path = target_dir / f"compliance-report-{stamp}.json"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
    return path


if __name__ == "__main__":
    monitor = ComplianceMonitor()
    report = monitor.generate_compliance_report()
    try:
        written = write_report(report)
    except OSError as error:
        print(f"compliance report could not be written: {error}", file=sys.stderr)
        raise SystemExit(1) from error
    statuses = ", ".join(f"{name}={item['status']}" for name, item in report["compliance_monitoring"].items())
    print(f"compliance report written to {written} ({statuses})")
