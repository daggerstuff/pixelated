import json
import runpy
import subprocess
import sys
from pathlib import Path

SCRIPT = Path(__file__).with_name("coach-open-gates.py")
ROOT = Path(__file__).resolve().parents[2]
LEDGER = ROOT / "docs/production-ready/release.json"


def fixture_valid(name):
    module = runpy.run_path(str(Path(__file__).with_name(name)))
    return module["valid"]()


def run(tmp_path, ledger=None, **records):
    ledger_path = LEDGER
    if ledger is not None:
        ledger_path = tmp_path / "release.json"
        ledger_path.write_text(json.dumps(ledger))
    args = [sys.executable, str(SCRIPT), "--ledger", str(ledger_path)]
    for kind, value in records.items():
        path = tmp_path / f"{kind}.json"
        path.write_text(json.dumps(value))
        args += [f"--{kind}", str(path)]
    result = subprocess.run(args, capture_output=True, check=False, text=True)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def open_gates_ledger():
    """Baseline ledger with all three human gates unknown and interactive use
    still NO-GO, for aggregator flow tests."""
    ledger = json.loads(LEDGER.read_text())
    ledger["external_interactive"] = "NO-GO"
    ledger.pop("external_interactive_activation", None)
    for gate in ("rights_privacy", "confirmation", "authorization"):
        ledger["gates"][gate]["state"] = "unknown"
    return ledger


def test_missing_records_report_actions(tmp_path):
    report = run(tmp_path, ledger=open_gates_ledger())
    assert report["external_interactive"] == "NO-GO"
    assert report["closed"] == []
    assert set(report["open"]) == {"privacy", "confirmation", "authorization"}
    gates = report["gates"]
    assert gates["privacy"]["retention"]["state"] == "missing"
    assert gates["privacy"]["operations_owners"]["state"] == "missing"
    assert gates["confirmation"]["protocol"]["state"] == "missing"
    assert gates["authorization"]["decision"]["state"] == "missing"
    assert gates["privacy"]["next"]
    assert gates["confirmation"]["next"]
    assert gates["authorization"]["next"]


def test_valid_records_without_ledger_update(tmp_path):
    report = run(
        tmp_path,
        ledger=open_gates_ledger(),
        authorization=fixture_valid("test_coach_authorization.py"),
        protocol=fixture_valid("test_coach_confirmation_protocol.py"),
        retention=fixture_valid("test_coach_retention_approval.py"),
        owners=fixture_valid("test_coach_operations_owners.py"),
    )
    gates = report["gates"]
    assert gates["privacy"]["retention"]["state"] == "valid"
    assert gates["privacy"]["operations_owners"]["state"] == "valid"
    assert gates["privacy"]["records_valid"] is True
    assert gates["privacy"]["closed"] is False
    assert gates["confirmation"]["protocol"]["state"] == "valid"
    assert gates["confirmation"]["closed"] is False
    assert gates["authorization"]["decision"]["state"] == "valid"
    assert gates["authorization"]["closed"] is False
    assert report["closed"] == []


def test_rejected_record_reason(tmp_path):
    blank = json.loads((ROOT / "docs/production-ready/authorization-decision.template.json").read_text())
    report = run(tmp_path, authorization=blank)
    decision = report["gates"]["authorization"]["decision"]
    assert decision["state"] == "rejected"
    assert "blank or incomplete" in decision["reason"]


def test_closed_ledger_reports_closed(tmp_path):
    ledger = json.loads(LEDGER.read_text())
    ledger["gates"]["rights_privacy"]["state"] = "pass"
    ledger["gates"]["confirmation"]["state"] = "pass"
    ledger["gates"]["authorization"]["state"] = "pass"
    report = run(
        tmp_path,
        ledger=ledger,
        authorization=fixture_valid("test_coach_authorization.py"),
        protocol=fixture_valid("test_coach_confirmation_protocol.py"),
        retention=fixture_valid("test_coach_retention_approval.py"),
        owners=fixture_valid("test_coach_operations_owners.py"),
    )
    assert set(report["closed"]) == {"privacy", "confirmation", "authorization"}
    assert report["open"] == []
