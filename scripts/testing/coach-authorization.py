"""Validate a founder's stage-specific authorization decision record."""

import argparse
import json
import re
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

EXPECTED_RELEASE = "215acb97b154c55ce7132a28c579a66f2b147faad38d7d44a32cc5e151f8dcf0"
EXPECTED_CANDIDATE = "interactive-v34-feedback"
STAGES = ("isolated_staff_rehearsal", "faculty_only_preview", "allowlisted_pilot_cohort", "expansion")
PILOT_WINDOW_START = date(2026, 12, 28)
PILOT_WINDOW_END = date(2027, 1, 25)
DECISIONS = ("approve", "reject", "defer")
FIELDS = (
    "schema",
    "decision_id",
    "date",
    "decider_name",
    "decider_role",
    "decision",
    "release",
    "candidate",
    "audience",
    "stage",
    "exposure_window",
    "disable_authority",
    "conditions",
    "acknowledged_open_gates",
    "written_decision",
    "signature",
)


def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    if len(dict(pairs)) != len(pairs):
        raise ValueError("duplicate JSON key")
    return dict(pairs)


IDENTITY = (
    "decision_id",
    "date",
    "decider_name",
    "decision",
    "audience",
    "stage",
    "written_decision",
    "signature",
)


def _complete(decision: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    window = decision.get("exposure_window")
    authority = decision.get("disable_authority")
    texts = tuple(decision.get(name) for name in IDENTITY)
    if any(not isinstance(value, str) or not value.strip() for value in texts):
        raise ValueError(
            "blank or incomplete decision record: fill every required field from the founder's written decision"
        )
    if not isinstance(window, dict) or any(
        not isinstance(window.get(name), str) or not window[name].strip() for name in ("start", "end")
    ):
        raise ValueError(
            "blank or incomplete decision record: fill every required field from the founder's written decision"
        )
    if not isinstance(authority, dict) or any(
        not isinstance(authority.get(name), str) or not authority[name].strip()
        for name in ("primary", "backup", "procedure")
    ):
        raise ValueError(
            "blank or incomplete decision record: fill every required field from the founder's written decision"
        )
    return window, authority


def _identity(decision: dict[str, Any]) -> None:
    if decision["schema"] != "pixelated-coach-authorization-v1":
        raise ValueError("unexpected authorization schema")
    role = decision["decider_role"]
    if not isinstance(role, str) or role.strip().lower() != "founder":
        raise ValueError("decision must be recorded by the founder")
    if decision["release"] != EXPECTED_RELEASE:
        raise ValueError("decision is for a different release")
    if decision["candidate"] != EXPECTED_CANDIDATE:
        raise ValueError("decision is for a different candidate")


def _names_decision(reference: Any, decision_id: str) -> bool:
    """Whether the ledger reference names this exact decision id.

    The reference is prose that names the id (`<id>: approve, ...`), so a plain
    substring test lets `auth-2026-12-27-0` match `auth-2026-12-27-01`; the id
    must appear as a whole token.
    """
    if not isinstance(reference, str):
        return False
    return re.search(rf"(?<![A-Za-z0-9._-]){re.escape(decision_id)}(?![A-Za-z0-9._-])", reference) is not None


def _stage(decision: dict[str, Any], ledger: dict[str, Any]) -> None:
    # The NO-GO latch prevents recording a NEW decision after activation.
    # A decision already transcribed into the ledger (decision_reference names
    # its decision_id) may be re-validated while the ledger is GO: the gate
    # aggregator must be able to confirm the closed state.
    gates = ledger.get("gates")
    authorization = gates.get("authorization") if isinstance(gates, dict) else None
    if not isinstance(authorization, dict):
        raise ValueError("ledger gates.authorization must be a JSON object")
    recorded = authorization.get("decision_reference", "")
    transcribed = _names_decision(recorded, decision["decision_id"])
    state = ledger.get("external_interactive")
    if state != "NO-GO" and not (state == "GO" and transcribed):
        raise ValueError("external interactive use must remain NO-GO until gates close")
    if decision["decision"] not in DECISIONS:
        raise ValueError("expected approve, reject, or defer")
    if decision["stage"] not in STAGES:
        raise ValueError("unexpected stage")


def _dates(decision: dict[str, Any], window: dict[str, Any]) -> None:
    dated = date.fromisoformat(decision["date"])
    if dated.isoformat() != decision["date"] or dated > datetime.now(UTC).date():
        raise ValueError("expected a non-future YYYY-MM-DD decision date")
    if window.get("timezone") != "UTC":
        raise ValueError("exposure window must be recorded in UTC")
    start = date.fromisoformat(window["start"])
    end = date.fromisoformat(window["end"])
    if start.isoformat() != window["start"] or end.isoformat() != window["end"] or end < start:
        raise ValueError("expected an ordered YYYY-MM-DD exposure window")
    if (start, end) != (PILOT_WINDOW_START, PILOT_WINDOW_END):
        raise ValueError(
            f"exposure window must be the authorized pilot window {PILOT_WINDOW_START} to {PILOT_WINDOW_END}"
        )


def _lists(decision: dict[str, Any], authority: dict[str, Any]) -> None:
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", decision["decision_id"]):
        raise ValueError("decision_id must be 1-64 safe characters")
    if not isinstance(decision["conditions"], list) or any(
        not isinstance(item, str) or not item.strip() for item in decision["conditions"]
    ):
        raise ValueError("conditions must be a list of non-empty strings")
    if not isinstance(decision["acknowledged_open_gates"], list) or any(
        not isinstance(item, str) or not item.strip() for item in decision["acknowledged_open_gates"]
    ):
        raise ValueError("acknowledged_open_gates must be a list of non-empty strings")
    if authority["primary"].strip() == authority["backup"].strip():
        raise ValueError("primary and backup disable authorities must be different people")


def validate(raw: bytes, ledger: dict[str, Any]) -> dict[str, Any]:
    decision = json.loads(raw, object_pairs_hook=unique)
    if not isinstance(decision, dict) or decision.keys() != set(FIELDS):
        raise ValueError("missing or invalid decision fields")
    window, authority = _complete(decision)
    _identity(decision)
    _stage(decision, ledger)
    _dates(decision, window)
    _lists(decision, authority)
    return decision


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--decision", type=Path, required=True)
    parser.add_argument("--ledger", type=Path, default=Path("docs/production-ready/release.json"))
    args = parser.parse_args()
    try:
        ledger = json.loads(args.ledger.read_bytes(), object_pairs_hook=unique)
        decision = validate(args.decision.read_bytes(), ledger)
    except (OSError, ValueError) as error:
        raise SystemExit(f"authorization record rejected: {error}") from error
    print(
        json.dumps(
            {
                "state": "authorization_record_valid",
                "decision_id": decision["decision_id"],
                "decision": decision["decision"],
                "release": decision["release"],
                "stage": decision["stage"],
                "audience": decision["audience"],
                "exposure_window": decision["exposure_window"],
                "disable_authority": {
                    "primary": decision["disable_authority"]["primary"],
                    "backup": decision["disable_authority"]["backup"],
                },
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
