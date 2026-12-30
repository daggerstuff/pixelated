import json
import runpy
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).with_name("coach-confirmation-self-attestation.py")
TOOL = runpy.run_path(str(SCRIPT))
ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = ROOT / "docs/production-ready/confirmation-self-attestation.template.json"


def record(attestation: dict[str, Any], tmp_path: Path) -> subprocess.CompletedProcess[str]:
    path = tmp_path / "attestation.json"
    path.write_text(json.dumps(attestation))
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--attestation", str(path)],
        capture_output=True,
        check=False,
        text=True,
    )


def valid() -> dict[str, Any]:
    return {
        "schema": "pixelated-coach-confirmation-self-attestation-v1",
        "attestation_id": "self-attestation-2026-12-29-01",
        "date": "2026-12-29",
        "attestor_name": "Fixture Founder",
        "attestor_role": "founder",
        "release": TOOL["EXPECTED_RELEASE"],
        "candidate": TOOL["EXPECTED_CANDIDATE"],
        "scope": TOOL["CANONICAL_SCOPE"],
        "basis": "Local controls passed; no independent confirmation was performed.",
        "no_independent_confirmation_performed": "true",
        "written_attestation": "I accept the candidate for the allowlisted training pilot scope without independent confirmation.",
        "signature": "Fixture Founder / signed 2026-12-29",
    }


def test_template_is_valid_json_and_pinned() -> None:
    template = json.loads(TEMPLATE.read_text())
    assert template.keys() == set(TOOL["FIELDS"])
    assert template["release"] == TOOL["EXPECTED_RELEASE"]
    assert template["candidate"] == TOOL["EXPECTED_CANDIDATE"]
    assert template["scope"] == TOOL["CANONICAL_SCOPE"]


def test_attestation(tmp_path: Path) -> None:
    result = record(valid(), tmp_path)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["state"] == "confirmation_self_attestation_valid"


def test_blank_template_rejected(tmp_path: Path) -> None:
    result = record(json.loads(TEMPLATE.read_text()), tmp_path)
    assert result.returncode == 1
    assert "blank or incomplete self-attestation" in result.stderr


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("schema", "wrong"),
        ("attestor_role", "therapist"),
        ("release", "0" * 64),
        ("candidate", "other"),
        ("date", "9999-01-01"),
        ("attestation_id", "bad id"),
        ("scope", "production patient care"),
        ("scope", "allowlisted pilot cohort"),
        ("scope", "production patient care; pilot training transcripts"),
        (
            "scope",
            "allowlisted pilot cohort: training transcripts only, 5-10 trainees, 3-5 practice scenarios over 2-4 weeks",
        ),
        ("no_independent_confirmation_performed", "false"),
    ],
)
def test_invalid_field(tmp_path: Path, field: str, value: str) -> None:
    result = record({**valid(), field: value}, tmp_path)
    assert result.returncode == 1


def test_duplicate_key() -> None:
    raw = json.dumps(valid())
    raw = raw[:-1] + ', "attestor_role": "founder"}'
    with pytest.raises(ValueError, match="duplicate JSON key"):
        TOOL["validate"](raw)
