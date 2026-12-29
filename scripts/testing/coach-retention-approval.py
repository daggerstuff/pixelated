"""Validate an institutional privacy and retention approval record."""

import argparse
import json
import re
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

EXPECTED_RELEASE = "65b19c3653679e6ee7ed6cf5a879efb0db2cb4991bde22a9d9ed6469bd9990bf"
EXPECTED_CANDIDATE = "interactive-v34-feedback"
RETENTION_SCOPE = (
    "allowlisted pilot cohort: training transcripts only, 5-10 trainees, "
    "3-5 practice scenarios over 2-4 weeks; no patient records"
)
DECISIONS = ("approve", "conditional", "reject")
POSTURES = ("accept_6h_pitr_no_scheduled_backups", "require_plan_upgrade", "other")
EVIDENCE = (
    "docs/production-ready/evidence/neon-retention-2026-12-27.json",
    "docs/production-ready/evidence/privacy-deployed-coach-2026-12-27.json",
)
FIELDS = (
    "schema",
    "decision_id",
    "date",
    "reviewer_name",
    "reviewer_role",
    "institution",
    "release",
    "candidate",
    "decision",
    "retention_posture",
    "scope",
    "conditions",
    "deletion_handling",
    "acknowledged_evidence",
    "written_decision",
    "signature",
)
TEXT_FIELDS = (
    "decision_id",
    "date",
    "reviewer_name",
    "reviewer_role",
    "institution",
    "decision",
    "retention_posture",
    "scope",
    "deletion_handling",
    "written_decision",
    "signature",
)


def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    if len(dict(pairs)) != len(pairs):
        raise ValueError("duplicate JSON key")
    return dict(pairs)


def _texts(record: dict[str, Any]) -> None:
    for name in TEXT_FIELDS:
        value = record.get(name)
        if not isinstance(value, str) or not value.strip():
            raise ValueError(
                "blank or incomplete retention record: fill every required field from the institutional decision"
            )


def _lists(record: dict[str, Any]) -> None:
    conditions = record.get("conditions")
    if not isinstance(conditions, list) or any(not isinstance(item, str) or not item.strip() for item in conditions):
        raise ValueError("conditions must be a list of non-empty strings")
    if record["decision"] == "conditional" and not conditions:
        raise ValueError("conditional approval requires at least one condition")
    evidence = record.get("acknowledged_evidence")
    if not isinstance(evidence, list) or any(not isinstance(item, str) or not item.strip() for item in evidence):
        raise ValueError("acknowledged_evidence must be a list of non-empty strings")
    missing = [path for path in EVIDENCE if path not in evidence]
    if missing:
        raise ValueError(f"retention record must acknowledge evidence: {', '.join(missing)}")


def _identity(record: dict[str, Any]) -> None:
    if record["schema"] != "pixelated-coach-retention-approval-v1":
        raise ValueError("unexpected retention approval schema")
    if record["release"] != EXPECTED_RELEASE:
        raise ValueError("retention record is for a different release")
    if record["candidate"] != EXPECTED_CANDIDATE:
        raise ValueError("retention record is for a different candidate")
    if record["decision"] not in DECISIONS:
        raise ValueError("expected approve, conditional, or reject")
    if record["retention_posture"] not in POSTURES:
        raise ValueError("unexpected retention posture")
    if record["decision"] == "approve" and record["retention_posture"] != "accept_6h_pitr_no_scheduled_backups":
        raise ValueError("approval must accept the measured 6-hour PITR posture or be conditional on an upgrade")
    if record["scope"].strip().lower() != RETENTION_SCOPE:
        raise ValueError(f"scope must read exactly: {RETENTION_SCOPE}")


def _dates(record: dict[str, Any]) -> None:
    dated = date.fromisoformat(record["date"])
    if dated.isoformat() != record["date"] or dated > datetime.now(UTC).date():
        raise ValueError("expected a non-future YYYY-MM-DD decision date")
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", record["decision_id"]):
        raise ValueError("decision_id must be 1-64 safe characters")


def validate(raw: bytes) -> dict[str, Any]:
    record = json.loads(raw, object_pairs_hook=unique)
    if not isinstance(record, dict) or record.keys() != set(FIELDS):
        raise ValueError("missing or invalid retention record fields")
    _texts(record)
    _lists(record)
    _identity(record)
    _dates(record)
    return record


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--decision", type=Path, required=True)
    args = parser.parse_args()
    try:
        record = validate(args.decision.read_bytes())
    except (OSError, ValueError) as error:
        raise SystemExit(f"retention approval record rejected: {error}") from error
    print(
        json.dumps(
            {
                "state": "retention_approval_record_valid",
                "decision_id": record["decision_id"],
                "decision": record["decision"],
                "retention_posture": record["retention_posture"],
                "release": record["release"],
                "scope": record["scope"],
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
