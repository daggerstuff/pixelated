"""Validate an alert recipient and incident owner assignment record."""

import argparse
import json
import re
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

EXPECTED_RELEASE = "56bd3dd8537d9056bb26d2141e28cfbe64fe0598a51a06332e73ab45cf1f5a84"
EXPECTED_CANDIDATE = "interactive-v34-feedback"
PEOPLE = ("alert_recipient", "incident_owner", "backup")
PERSON_FIELDS = ("name", "role", "contact_route")
FIELDS = (
    "schema",
    "assignment_id",
    "date",
    "assigned_by",
    "assigned_by_role",
    "release",
    "candidate",
    "scope",
    "alert_recipient",
    "incident_owner",
    "backup",
    "escalation",
    "written_decision",
    "signature",
)
TEXT_FIELDS = (
    "assignment_id",
    "date",
    "assigned_by",
    "assigned_by_role",
    "scope",
    "escalation",
    "written_decision",
    "signature",
)


OWNERS_SCOPE = "allowlisted pilot cohort: training transcripts only; no patient records"
ASSIGNING_ROLES = ("founder", "operations", "platform operator")


def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    if len(dict(pairs)) != len(pairs):
        raise ValueError("duplicate JSON key")
    return dict(pairs)


def _texts(record: dict[str, Any]) -> None:
    for name in TEXT_FIELDS:
        value = record.get(name)
        if not isinstance(value, str) or not value.strip():
            raise ValueError("blank or incomplete operations record: fill every required field from the assignment")


def _people(record: dict[str, Any]) -> None:
    names: dict[str, str] = {}
    for label in PEOPLE:
        person = record.get(label)
        if not isinstance(person, dict) or person.keys() != set(PERSON_FIELDS):
            raise ValueError(f"{label} must name a person, role, and contact route")
        for name in PERSON_FIELDS:
            value = person.get(name)
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"{label}.{name} must be a non-empty string")
        names[label] = person["name"].strip().lower()
    if names["backup"] in (names["alert_recipient"], names["incident_owner"]):
        raise ValueError("backup must be a different person from the alert recipient and incident owner")


def _identity(record: dict[str, Any]) -> None:
    if record["schema"] != "pixelated-coach-operations-owners-v1":
        raise ValueError("unexpected operations owners schema")
    if record["release"] != EXPECTED_RELEASE:
        raise ValueError("operations record is for a different release")
    if record["candidate"] != EXPECTED_CANDIDATE:
        raise ValueError("operations record is for a different candidate")
    if record["scope"].strip().lower() != OWNERS_SCOPE:
        raise ValueError(f"scope must read exactly: {OWNERS_SCOPE}")
    if record["assigned_by_role"].strip().lower() not in ASSIGNING_ROLES:
        raise ValueError(f"assigned_by_role must be one of: {', '.join(ASSIGNING_ROLES)}")


def _dates(record: dict[str, Any]) -> None:
    dated = date.fromisoformat(record["date"])
    if dated.isoformat() != record["date"] or dated > datetime.now(UTC).date():
        raise ValueError("expected a non-future YYYY-MM-DD assignment date")
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", record["assignment_id"]):
        raise ValueError("assignment_id must be 1-64 safe characters")


def validate(raw: bytes) -> dict[str, Any]:
    record = json.loads(raw, object_pairs_hook=unique)
    if not isinstance(record, dict) or record.keys() != set(FIELDS):
        raise ValueError("missing or invalid operations record fields")
    _texts(record)
    _people(record)
    _identity(record)
    _dates(record)
    return record


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--record", type=Path, required=True)
    args = parser.parse_args()
    try:
        record = validate(args.record.read_bytes())
    except (OSError, ValueError) as error:
        raise SystemExit(f"operations owners record rejected: {error}") from error
    print(
        json.dumps(
            {
                "state": "operations_owners_record_valid",
                "assignment_id": record["assignment_id"],
                "date": record["date"],
                "release": record["release"],
                "scope": record["scope"],
                "alert_recipient_role": record["alert_recipient"]["role"],
                "incident_owner_role": record["incident_owner"]["role"],
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
