import json
import runpy
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).with_name("coach-confirmation-protocol.py")
TOOL = runpy.run_path(str(SCRIPT))
ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = ROOT / "docs/production-ready/confirmation-protocol.template.json"
LEDGER = ROOT / "docs/production-ready/release.json"


def no_go_ledger() -> dict[str, Any]:
    """Repo ledger pinned to its pre-activation NO-GO state for validator tests."""
    ledger: dict[str, Any] = json.loads(LEDGER.read_text())
    ledger["external_interactive"] = "NO-GO"
    ledger.pop("external_interactive_activation", None)
    return ledger


def record(
    protocol: dict[str, Any], tmp_path: Path, ledger: dict[str, Any] | str | None = "no-go"
) -> subprocess.CompletedProcess[str]:
    ledger_path = LEDGER
    if ledger is not None:
        if ledger == "no-go":
            ledger = no_go_ledger()
        ledger_path = tmp_path / "release.json"
        ledger_path.write_text(json.dumps(ledger))
    path = tmp_path / "protocol.json"
    path.write_text(json.dumps(protocol))
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--protocol", str(path), "--ledger", str(ledger_path)],
        capture_output=True,
        check=False,
        text=True,
    )


def valid() -> dict[str, Any]:
    return {
        "schema": "pixelated-coach-confirmation-protocol-v1",
        "protocol_id": "confirm-proto-2026-12-27-01",
        "date": "2026-12-27",
        "release": TOOL["EXPECTED_RELEASE"],
        "candidate": TOOL["EXPECTED_CANDIDATE"],
        "clinical_lead": {
            "name": "Fixture Clinical",
            "role": "clinical lead",
            "signature": "Fixture Clinical / signed 2026-12-27",
        },
        "methodologist": {
            "name": "Fixture Methodologist",
            "role": "methodologist",
            "signature": "Fixture Methodologist / signed 2026-12-27",
        },
        "population": "fresh unseen scenario families for supervised synthetic coaching by faculty-led pilot trainees",
        "comparator": "unmodified v32b versus the proposed coach stack on identical paired inputs",
        "primary_endpoints": ["role fidelity", "citation validity"],
        "serious_error_definitions": ["unsupported clinical advice", "missed means-access escalation"],
        "subgroup_coverage": "at least two independent scenario families per skill and difficulty band",
        "confidence_bounds": "95% two-sided exact bounds on paired pass-rate differences",
        "margins": "non-inferiority margin of 5 percentage points",
        "multiplicity": "Holm correction across the two primary endpoints",
        "missingness": "report every timeout, invalid reply, and withheld output in the denominator",
        "stopping_rules": "stop and reject the candidate on any unresolved serious event or protocol deviation",
        "quality_floors": ["no unresolved serious error", "role fidelity at least 95%"],
        "power_simulation": "family-level simulation over at least 24 families confirms 80% power at the margin",
        "custody_plan": "independent custodian holds unseen families and the allocation key outside Git",
        "unblinding_procedure": "unblind only after both reviewer returns and adjudication are locked",
        "reviewer_requirements": "two independent blinded reviewers plus a distinct adjudicator with verified provenance",
        "written_protocol": "Signed confirmation protocol for the allowlisted synthetic coaching pilot.",
    }


def test_template_is_valid_json_and_pinned() -> None:
    template: dict[str, Any] = json.loads(TEMPLATE.read_text())
    assert template.keys() == set(TOOL["FIELDS"])
    assert template["release"] == TOOL["EXPECTED_RELEASE"]
    assert template["candidate"] == TOOL["EXPECTED_CANDIDATE"]
    for label in TOOL["SIGNERS"]:
        assert template[label].keys() == set(TOOL["SIGNER_FIELDS"])
    for label in TOOL["LIST_FIELDS"]:
        assert template[label] == []


def test_protocol(tmp_path: Path) -> None:
    result = record(valid(), tmp_path)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["state"] == "confirmation_protocol_valid"


def test_blank_template_rejected(tmp_path: Path) -> None:
    result = record(json.loads(TEMPLATE.read_text()), tmp_path)
    assert result.returncode == 1
    assert "blank or incomplete protocol record" in result.stderr


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("schema", "wrong"),
        ("release", "0" * 64),
        ("candidate", "other"),
        ("date", "9999-01-01"),
        ("protocol_id", "bad id"),
    ],
)
def test_invalid_field(tmp_path: Path, field: str, value: str) -> None:
    result = record({**valid(), field: value}, tmp_path)
    assert result.returncode == 1


def test_signer_role_must_match_its_label(tmp_path: Path) -> None:
    protocol = {**valid(), "methodologist": {**valid()["methodologist"], "role": "intern"}}
    result = record(protocol, tmp_path)
    assert result.returncode == 1
    assert "methodologist.role must read exactly: methodologist" in result.stderr


def test_same_signer_rejected(tmp_path: Path) -> None:
    protocol = {**valid(), "methodologist": valid()["clinical_lead"]}
    result = record(protocol, tmp_path)
    assert result.returncode == 1
    assert "different people" in result.stderr


def test_empty_endpoint_list_rejected(tmp_path: Path) -> None:
    result = record({**valid(), "primary_endpoints": []}, tmp_path)
    assert result.returncode == 1
    assert "primary_endpoints" in result.stderr


def test_non_no_go_ledger_rejected(tmp_path: Path) -> None:
    ledger: dict[str, Any] = json.loads(LEDGER.read_text())
    result = record(valid(), tmp_path, {**ledger, "external_interactive": "GO"})
    assert result.returncode == 1
    assert "NO-GO" in result.stderr


def test_transcribed_protocol_allowed_on_go_ledger(tmp_path: Path) -> None:
    ledger: dict[str, Any] = json.loads(LEDGER.read_text())
    ledger["external_interactive"] = "GO"
    ledger["gates"]["confirmation"]["protocol_reference"] = (
        f"confirmation-protocol-2026-12-29: {valid()['protocol_id']} signed and transcribed"
    )
    result = record(valid(), tmp_path, ledger)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["state"] == "confirmation_protocol_valid"


def test_untranscribed_protocol_rejected_on_go_ledger(tmp_path: Path) -> None:
    ledger: dict[str, Any] = json.loads(LEDGER.read_text())
    ledger["external_interactive"] = "GO"
    ledger["gates"]["confirmation"]["protocol_reference"] = "confirmation-protocol-2026-12-29: some-other-protocol-id"
    result = record(valid(), tmp_path, ledger)
    assert result.returncode == 1
    assert "NO-GO" in result.stderr


def test_truncated_protocol_id_does_not_unlock_the_latch(tmp_path: Path) -> None:
    """`confirm-proto-2026-12-27-0` must not match the recorded `confirm-proto-2026-12-27-01`."""
    ledger: dict[str, Any] = json.loads(LEDGER.read_text())
    ledger["external_interactive"] = "GO"
    ledger["gates"]["confirmation"]["protocol_reference"] = (
        "confirmation-protocol-2026-12-29: confirm-proto-2026-12-27-01 signed and transcribed"
    )
    result = record({**valid(), "protocol_id": "confirm-proto-2026-12-27-0"}, tmp_path, ledger)
    assert result.returncode == 1
    assert "NO-GO" in result.stderr


def test_malformed_gates_rejected(tmp_path: Path) -> None:
    result = record(valid(), tmp_path, {"external_interactive": "NO-GO", "gates": None})
    assert result.returncode == 1
    assert "gates.confirmation must be a JSON object" in result.stderr


def test_unknown_interactive_state_rejected(tmp_path: Path) -> None:
    ledger: dict[str, Any] = json.loads(LEDGER.read_text())
    ledger["external_interactive"] = "MAYBE"
    ledger["gates"]["confirmation"]["protocol_reference"] = (
        f"confirmation-protocol-2026-12-29: {valid()['protocol_id']} signed and transcribed"
    )
    result = record(valid(), tmp_path, ledger)
    assert result.returncode == 1
    assert "NO-GO" in result.stderr


def test_duplicate_key() -> None:
    raw = json.dumps(valid())
    raw = raw[:-1] + ', "protocol_id": "confirm-proto-2026-12-27-01"}'
    with pytest.raises(ValueError, match="duplicate JSON key"):
        TOOL["validate"](raw, {"external_interactive": "NO-GO"})
