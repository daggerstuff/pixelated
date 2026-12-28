import json
import runpy
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("coach-authorization.py")
TOOL = runpy.run_path(str(SCRIPT))
ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = ROOT / "docs/production-ready/authorization-decision.template.json"
LEDGER = ROOT / "docs/production-ready/release.json"


def no_go_ledger():
    """Repo ledger pinned to its pre-activation NO-GO state for validator tests."""
    ledger = json.loads(LEDGER.read_text())
    ledger["external_interactive"] = "NO-GO"
    ledger.pop("external_interactive_activation", None)
    return ledger


def record(decision, tmp_path, ledger="no-go"):
    ledger_path = LEDGER
    if ledger is not None:
        if ledger == "no-go":
            ledger = no_go_ledger()
        ledger_path = tmp_path / "release.json"
        ledger_path.write_text(json.dumps(ledger))
    path = tmp_path / "decision.json"
    path.write_text(json.dumps(decision))
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--decision", str(path), "--ledger", str(ledger_path)],
        capture_output=True,
        check=False,
        text=True,
    )


def valid():
    return {
        "schema": "pixelated-coach-authorization-v1",
        "decision_id": "auth-2026-12-27-01",
        "date": "2026-12-27",
        "decider_name": "Fixture Founder",
        "decider_role": "founder",
        "decision": "approve",
        "release": TOOL["EXPECTED_RELEASE"],
        "candidate": TOOL["EXPECTED_CANDIDATE"],
        "audience": "one faculty-led training program, 5-10 trainees, 3-5 fictional scenarios over 2-4 weeks",
        "stage": "allowlisted_pilot_cohort",
        "exposure_window": {
            "proposed": "2-4 weeks from authorized activation",
            "start": "2027-01-04",
            "end": "2027-01-29",
            "timezone": "UTC",
        },
        "disable_authority": {
            "primary": "Fixture Primary",
            "backup": "Fixture Backup",
            "role": "platform operator named by the founder",
            "procedure": "Rollback or disable the coach route per docs/production-ready/RUNBOOK.md; preserve saved messages; notify the incident owner.",
        },
        "conditions": ["close all open gates before activation"],
        "acknowledged_open_gates": ["fresh independent confirmation"],
        "written_decision": "Approve the allowlisted pilot cohort on the pinned release after all gates close.",
        "signature": "Fixture Founder / signed 2026-12-27",
    }


def test_template_is_valid_json_and_pinned():
    template = json.loads(TEMPLATE.read_text())
    assert template.keys() == set(TOOL["FIELDS"])
    assert template["release"] == TOOL["EXPECTED_RELEASE"]
    assert template["candidate"] == TOOL["EXPECTED_CANDIDATE"]
    assert template["audience"]
    assert template["stage"] in TOOL["STAGES"]
    assert template["exposure_window"]["proposed"]
    assert template["disable_authority"]["procedure"]


@pytest.mark.parametrize("decision", ["approve", "reject", "defer"])
def test_decision(tmp_path, decision):
    result = record({**valid(), "decision": decision}, tmp_path)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["state"] == "authorization_record_valid"


def test_blank_template_rejected(tmp_path):
    result = record(json.loads(TEMPLATE.read_text()), tmp_path)
    assert result.returncode == 1
    assert "blank or incomplete decision record" in result.stderr


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("schema", "wrong"),
        ("decider_role", "faculty"),
        ("decision", "yes"),
        ("stage", "public"),
        ("release", "0" * 64),
        ("candidate", "other"),
        ("date", "9999-01-01"),
        ("decision_id", "bad id"),
    ],
)
def test_invalid_field(tmp_path, field, value):
    result = record({**valid(), field: value}, tmp_path)
    assert result.returncode == 1


@pytest.mark.parametrize(
    ("window", "message"),
    [
        ({"start": "2027-01-29", "end": "2027-01-04", "timezone": "UTC"}, "ordered"),
        ({"start": "2027-01-04", "end": "2027-01-29", "timezone": "America/New_York"}, "UTC"),
        ({"start": "", "end": "2027-01-29", "timezone": "UTC"}, "blank or incomplete"),
    ],
)
def test_invalid_window(tmp_path, window, message):
    decision = {**valid(), "exposure_window": window}
    result = record(decision, tmp_path)
    assert result.returncode == 1
    assert message in result.stderr


def test_duplicate_authority_rejected(tmp_path):
    decision = {**valid(), "disable_authority": {**valid()["disable_authority"], "backup": "Fixture Primary"}}
    result = record(decision, tmp_path)
    assert result.returncode == 1
    assert "different people" in result.stderr


def test_non_no_go_ledger_rejected(tmp_path):
    ledger = json.loads(LEDGER.read_text())
    result = record(valid(), tmp_path, {**ledger, "external_interactive": "GO"})
    assert result.returncode == 1
    assert "NO-GO" in result.stderr


def test_duplicate_key():
    raw = json.dumps(valid())
    raw = raw[:-1] + ', "decision": "approve"}'
    with pytest.raises(ValueError, match="duplicate JSON key"):
        TOOL["validate"](raw, {"external_interactive": "NO-GO"})
