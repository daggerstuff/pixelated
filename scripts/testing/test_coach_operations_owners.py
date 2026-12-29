import json
import runpy
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).with_name("coach-operations-owners.py")
TOOL = runpy.run_path(str(SCRIPT))
ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = ROOT / "docs/production-ready/operations-owners.template.json"


def record(assignment: dict[str, Any], tmp_path: Path) -> subprocess.CompletedProcess[str]:
    path = tmp_path / "record.json"
    path.write_text(json.dumps(assignment))
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--record", str(path)],
        capture_output=True,
        check=False,
        text=True,
    )


def valid() -> dict[str, Any]:
    return {
        "schema": "pixelated-coach-operations-owners-v1",
        "assignment_id": "ops-2026-12-27-01",
        "date": "2026-12-27",
        "assigned_by": "Fixture Founder",
        "assigned_by_role": "founder",
        "release": TOOL["EXPECTED_RELEASE"],
        "candidate": TOOL["EXPECTED_CANDIDATE"],
        "scope": "allowlisted pilot cohort: synthetic transcripts only",
        "alert_recipient": {
            "name": "Fixture Alert",
            "role": "platform on-call",
            "contact_route": "pager: fixture-alert",
        },
        "incident_owner": {
            "name": "Fixture Owner",
            "role": "SRE lead",
            "contact_route": "pager: fixture-owner",
        },
        "backup": {
            "name": "Fixture Backup",
            "role": "platform operator",
            "contact_route": "pager: fixture-backup",
        },
        "escalation": "Escalate from alert recipient to incident owner within 15 minutes; backup takes over if primary is unreachable.",
        "written_decision": "Assign the named alert recipient, incident owner, and backup for the allowlisted synthetic pilot.",
        "signature": "Fixture Founder / signed 2026-12-27",
    }


def test_negated_scope_rejected(tmp_path: Path) -> None:
    candidate = {**valid(), "scope": "non-pilot, non-synthetic production transcripts"}
    result = record(candidate, tmp_path)
    assert result.returncode == 1
    assert "scope must read exactly" in result.stderr


def test_unapproved_assigning_role_rejected(tmp_path: Path) -> None:
    candidate = {**valid(), "assigned_by_role": "intern"}
    result = record(candidate, tmp_path)
    assert result.returncode == 1
    assert "assigned_by_role must be one of" in result.stderr


def test_template_is_valid_json_and_pinned() -> None:
    template: dict[str, Any] = json.loads(TEMPLATE.read_text())
    assert template.keys() == set(TOOL["FIELDS"])
    assert template["release"] == TOOL["EXPECTED_RELEASE"]
    assert template["candidate"] == TOOL["EXPECTED_CANDIDATE"]
    assert "pilot" in template["scope"].lower()
    assert "synthetic" in template["scope"].lower()
    for label in TOOL["PEOPLE"]:
        assert template[label].keys() == set(TOOL["PERSON_FIELDS"])


def test_assignment(tmp_path: Path) -> None:
    result = record(valid(), tmp_path)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["state"] == "operations_owners_record_valid"


def test_blank_template_rejected(tmp_path: Path) -> None:
    result = record(json.loads(TEMPLATE.read_text()), tmp_path)
    assert result.returncode == 1
    assert "blank or incomplete operations record" in result.stderr


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("schema", "wrong"),
        ("release", "0" * 64),
        ("candidate", "other"),
        ("date", "9999-01-01"),
        ("assignment_id", "bad id"),
        ("scope", "production patient care"),
        ("scope", "allowlisted pilot cohort"),
    ],
)
def test_invalid_field(tmp_path: Path, field: str, value: str) -> None:
    result = record({**valid(), field: value}, tmp_path)
    assert result.returncode == 1


def test_backup_must_be_different(tmp_path: Path) -> None:
    assignment = {**valid(), "backup": {**valid()["backup"], "name": "Fixture Alert"}}
    result = record(assignment, tmp_path)
    assert result.returncode == 1
    assert "different person" in result.stderr


def test_contact_route_required(tmp_path: Path) -> None:
    assignment = {**valid(), "alert_recipient": {**valid()["alert_recipient"], "contact_route": ""}}
    result = record(assignment, tmp_path)
    assert result.returncode == 1
    assert "alert_recipient.contact_route" in result.stderr


def test_duplicate_key() -> None:
    raw = json.dumps(valid())
    raw = raw[:-1] + ', "assignment_id": "ops-2026-12-27-01"}'
    with pytest.raises(ValueError, match="duplicate JSON key"):
        TOOL["validate"](raw)
