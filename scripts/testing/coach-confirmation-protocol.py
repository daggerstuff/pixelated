"""Validate a signed independent confirmation protocol record."""

import argparse
import json
import re
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

EXPECTED_RELEASE = "56bd3dd8537d9056bb26d2141e28cfbe64fe0598a51a06332e73ab45cf1f5a84"
EXPECTED_CANDIDATE = "interactive-v34-feedback"
SIGNERS = ("clinical_lead", "methodologist")
SIGNER_FIELDS = ("name", "role", "signature")
LIST_FIELDS = ("primary_endpoints", "serious_error_definitions", "quality_floors")
TEXT_FIELDS = (
    "protocol_id",
    "date",
    "population",
    "comparator",
    "subgroup_coverage",
    "confidence_bounds",
    "margins",
    "multiplicity",
    "missingness",
    "stopping_rules",
    "power_simulation",
    "custody_plan",
    "unblinding_procedure",
    "reviewer_requirements",
    "written_protocol",
)
FIELDS = (
    "schema",
    "protocol_id",
    "date",
    "release",
    "candidate",
    "clinical_lead",
    "methodologist",
    "population",
    "comparator",
    "primary_endpoints",
    "serious_error_definitions",
    "subgroup_coverage",
    "confidence_bounds",
    "margins",
    "multiplicity",
    "missingness",
    "stopping_rules",
    "quality_floors",
    "power_simulation",
    "custody_plan",
    "unblinding_procedure",
    "reviewer_requirements",
    "written_protocol",
)


def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    if len(dict(pairs)) != len(pairs):
        raise ValueError("duplicate JSON key")
    return dict(pairs)


def _texts(record: dict[str, Any]) -> None:
    for name in TEXT_FIELDS:
        value = record.get(name)
        if not isinstance(value, str) or not value.strip():
            raise ValueError("blank or incomplete protocol record: fill every required field from the signed protocol")


def _signers(record: dict[str, Any]) -> None:
    names: list[str] = []
    roles: list[tuple[str, str]] = []
    for label in SIGNERS:
        signer = record.get(label)
        if not isinstance(signer, dict) or signer.keys() != set(SIGNER_FIELDS):
            raise ValueError(f"{label} must name a person, role, and signature")
        for name in SIGNER_FIELDS:
            value = signer.get(name)
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"{label}.{name} must be a non-empty string")
        names.append(signer["name"].strip().lower())
        roles.append((label, signer["role"].strip().lower()))
    if names[0] == names[1]:
        raise ValueError("clinical lead and methodologist must be different people")
    for label, role in roles:
        expected = label.replace("_", " ")
        if role != expected:
            raise ValueError(f"{label}.role must read exactly: {expected}")


def _lists(record: dict[str, Any]) -> None:
    for label in LIST_FIELDS:
        items = record.get(label)
        if (
            not isinstance(items, list)
            or not items
            or any(not isinstance(item, str) or not item.strip() for item in items)
        ):
            raise ValueError(f"{label} must be a non-empty list of non-empty strings")


def _names_protocol(reference: Any, protocol_id: str) -> bool:
    """Whether the ledger reference names this exact protocol id.

    The reference is prose that names the id (`<ref>: <id> signed ...`), so a
    plain substring test lets a prefix of a different id unlock the latch; the
    id must appear as a whole token.
    """
    if not isinstance(reference, str):
        return False
    return re.search(rf"(?<![A-Za-z0-9._-]){re.escape(protocol_id)}(?![A-Za-z0-9._-])", reference) is not None


def _identity(record: dict[str, Any], ledger: dict[str, Any]) -> None:
    if record["schema"] != "pixelated-coach-confirmation-protocol-v1":
        raise ValueError("unexpected confirmation protocol schema")
    if record["release"] != EXPECTED_RELEASE:
        raise ValueError("protocol is for a different release")
    if record["candidate"] != EXPECTED_CANDIDATE:
        raise ValueError("protocol is for a different candidate")
    # The NO-GO latch prevents recording a NEW protocol after activation.
    # A protocol already transcribed into the ledger (protocol_reference names
    # its protocol_id) may be re-validated while the ledger is GO: the gate
    # aggregator must be able to confirm the closed state.
    gates = ledger.get("gates")
    confirmation = gates.get("confirmation") if isinstance(gates, dict) else None
    if not isinstance(confirmation, dict):
        raise ValueError("ledger gates.confirmation must be a JSON object")
    recorded = confirmation.get("protocol_reference", "")
    transcribed = _names_protocol(recorded, record["protocol_id"])
    state = ledger.get("external_interactive")
    if state != "NO-GO" and not (state == "GO" and transcribed):
        raise ValueError("external interactive use must remain NO-GO until gates close")


def _dates(record: dict[str, Any]) -> None:
    dated = date.fromisoformat(record["date"])
    if dated.isoformat() != record["date"] or dated > datetime.now(UTC).date():
        raise ValueError("expected a non-future YYYY-MM-DD protocol date")
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", record["protocol_id"]):
        raise ValueError("protocol_id must be 1-64 safe characters")


def validate(raw: bytes, ledger: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(ledger, dict):
        raise ValueError("release ledger must be a JSON object")
    record = json.loads(raw, object_pairs_hook=unique)
    if not isinstance(record, dict) or record.keys() != set(FIELDS):
        raise ValueError("missing or invalid protocol fields")
    _texts(record)
    _signers(record)
    _lists(record)
    _identity(record, ledger)
    _dates(record)
    return record


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--protocol", type=Path, required=True)
    parser.add_argument("--ledger", type=Path, default=Path("docs/production-ready/release.json"))
    args = parser.parse_args()
    try:
        ledger = json.loads(args.ledger.read_bytes(), object_pairs_hook=unique)
        record = validate(args.protocol.read_bytes(), ledger)
    except (OSError, ValueError) as error:
        raise SystemExit(f"confirmation protocol rejected: {error}") from error
    print(
        json.dumps(
            {
                "state": "confirmation_protocol_valid",
                "protocol_id": record["protocol_id"],
                "date": record["date"],
                "release": record["release"],
                "clinical_lead_role": record["clinical_lead"]["role"],
                "methodologist_role": record["methodologist"]["role"],
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
