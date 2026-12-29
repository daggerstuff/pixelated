import json
import runpy
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).with_name("coach-retention-approval.py")
TOOL = runpy.run_path(str(SCRIPT))
ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = ROOT / "docs/production-ready/retention-approval.template.json"


def record(decision: dict[str, Any], tmp_path: Path) -> subprocess.CompletedProcess[str]:
    path = tmp_path / "decision.json"
    path.write_text(json.dumps(decision))
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--decision", str(path)],
        capture_output=True,
        check=False,
        text=True,
    )


def valid() -> dict[str, Any]:
    return {
        "schema": "pixelated-coach-retention-approval-v1",
        "decision_id": "retention-2026-12-27-01",
        "date": "2026-12-27",
        "reviewer_name": "Fixture Reviewer",
        "reviewer_role": "Privacy Officer",
        "institution": "Fixture Institution",
        "release": TOOL["EXPECTED_RELEASE"],
        "candidate": TOOL["EXPECTED_CANDIDATE"],
        "decision": "approve",
        "retention_posture": "accept_6h_pitr_no_scheduled_backups",
        "scope": TOOL["RETENTION_SCOPE"],
        "conditions": [],
        "deletion_handling": (
            "Deleted rows remain in point-in-time history for at most six hours; "
            "restore access is restricted to the incident owner."
        ),
        "acknowledged_evidence": list(TOOL["EVIDENCE"]),
        "written_decision": "Approve the measured six-hour PITR posture for the allowlisted training pilot.",
        "signature": "Fixture Reviewer / signed 2026-12-27",
    }


def test_negated_scope_rejected(tmp_path: Path) -> None:
    candidate = {**valid(), "scope": "non-pilot, non-training production transcripts"}
    result = record(candidate, tmp_path)
    assert result.returncode == 1
    assert "scope must read exactly" in result.stderr


def test_template_is_valid_json_and_pinned() -> None:
    template: dict[str, Any] = json.loads(TEMPLATE.read_text())
    assert template.keys() == set(TOOL["FIELDS"])
    assert template["release"] == TOOL["EXPECTED_RELEASE"]
    assert template["candidate"] == TOOL["EXPECTED_CANDIDATE"]
    assert template["acknowledged_evidence"] == list(TOOL["EVIDENCE"])
    assert template["scope"] == TOOL["RETENTION_SCOPE"]


@pytest.mark.parametrize(
    ("decision", "posture", "conditions"),
    [
        ("approve", "accept_6h_pitr_no_scheduled_backups", []),
        ("conditional", "require_plan_upgrade", ["upgrade to a longer-retention plan before activation"]),
        ("reject", "other", []),
    ],
)
def test_decision(tmp_path: Path, decision: str, posture: str, conditions: list[str]) -> None:
    result = record({**valid(), "decision": decision, "retention_posture": posture, "conditions": conditions}, tmp_path)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["state"] == "retention_approval_record_valid"


def test_blank_template_rejected(tmp_path: Path) -> None:
    result = record(json.loads(TEMPLATE.read_text()), tmp_path)
    assert result.returncode == 1
    assert "blank or incomplete retention record" in result.stderr


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("schema", "wrong"),
        ("decision", "yes"),
        ("retention_posture", "forever"),
        ("release", "0" * 64),
        ("candidate", "other"),
        ("date", "9999-01-01"),
        ("decision_id", "bad id"),
        ("scope", "production patient care"),
        ("scope", "allowlisted pilot cohort"),
        (
            "scope",
            "allowlisted pilot cohort: training transcripts only, 5-10 trainees, 3-5 practice scenarios over 2-4 weeks",
        ),
    ],
)
def test_invalid_field(tmp_path: Path, field: str, value: str) -> None:
    result = record({**valid(), field: value}, tmp_path)
    assert result.returncode == 1


def test_approval_requires_measured_posture(tmp_path: Path) -> None:
    decision = {**valid(), "retention_posture": "require_plan_upgrade"}
    result = record(decision, tmp_path)
    assert result.returncode == 1
    assert "approval must accept" in result.stderr


def test_conditional_requires_conditions(tmp_path: Path) -> None:
    decision = {**valid(), "decision": "conditional", "retention_posture": "require_plan_upgrade"}
    result = record(decision, tmp_path)
    assert result.returncode == 1
    assert "conditional approval requires" in result.stderr


def test_missing_evidence_rejected(tmp_path: Path) -> None:
    decision = {**valid(), "acknowledged_evidence": [TOOL["EVIDENCE"][0]]}
    result = record(decision, tmp_path)
    assert result.returncode == 1
    assert "must acknowledge evidence" in result.stderr


def test_duplicate_key() -> None:
    raw = json.dumps(valid())
    raw = raw[:-1] + ', "decision": "approve"}'
    with pytest.raises(ValueError, match="duplicate JSON key"):
        TOOL["validate"](raw)
