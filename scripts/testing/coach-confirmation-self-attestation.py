"""Validate a founder's confirmation self-attestation record."""

import argparse
import json
import re
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

EXPECTED_RELEASE = "7b62ede92d6f26ffec5f54045723ea9645105039769db1b0c83d9784c3bcb0cd"
EXPECTED_CANDIDATE = "interactive-v33-freeform"
CANONICAL_SCOPE = (
    "allowlisted pilot cohort: training transcripts only, 5-10 trainees, "
    "3-5 practice scenarios over 2-4 weeks; no patient records"
)
FIELDS = (
    "schema",
    "attestation_id",
    "date",
    "attestor_name",
    "attestor_role",
    "release",
    "candidate",
    "scope",
    "basis",
    "no_independent_confirmation_performed",
    "written_attestation",
    "signature",
)
TEXT_FIELDS = (
    "attestation_id",
    "date",
    "attestor_name",
    "attestor_role",
    "scope",
    "basis",
    "no_independent_confirmation_performed",
    "written_attestation",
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
                "blank or incomplete self-attestation: fill every required field from the founder's written attestation"
            )


def _identity(record: dict[str, Any]) -> None:
    if record["schema"] != "pixelated-coach-confirmation-self-attestation-v1":
        raise ValueError("unexpected self-attestation schema")
    if record["attestor_role"].strip().lower() != "founder":
        raise ValueError("attestation must be recorded by the founder")
    if record["release"] != EXPECTED_RELEASE:
        raise ValueError("attestation is for a different release")
    if record["candidate"] != EXPECTED_CANDIDATE:
        raise ValueError("attestation is for a different candidate")
    scope = " ".join(record["scope"].split()).lower()
    if scope != CANONICAL_SCOPE:
        raise ValueError("scope must be exactly the allowlisted pilot scope from the self-attestation template")
    if record["no_independent_confirmation_performed"].strip().lower() != "true":
        raise ValueError("self-attestation must record that no independent confirmation was performed")


def _dates(record: dict[str, Any]) -> None:
    dated = date.fromisoformat(record["date"])
    if dated.isoformat() != record["date"] or dated > datetime.now(UTC).date():
        raise ValueError("expected a non-future YYYY-MM-DD attestation date")
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", record["attestation_id"]):
        raise ValueError("attestation_id must be 1-64 safe characters")


def validate(raw: bytes) -> dict[str, Any]:
    record = json.loads(raw, object_pairs_hook=unique)
    if not isinstance(record, dict) or record.keys() != set(FIELDS):
        raise ValueError("missing or invalid self-attestation fields")
    _texts(record)
    _identity(record)
    _dates(record)
    return record


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--attestation", type=Path, required=True)
    args = parser.parse_args()
    try:
        record = validate(args.attestation.read_bytes())
    except (OSError, ValueError) as error:
        raise SystemExit(f"self-attestation rejected: {error}") from error
    print(
        json.dumps(
            {
                "state": "confirmation_self_attestation_valid",
                "attestation_id": record["attestation_id"],
                "date": record["date"],
                "release": record["release"],
                "candidate": record["candidate"],
                "attestor_role": record["attestor_role"],
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
