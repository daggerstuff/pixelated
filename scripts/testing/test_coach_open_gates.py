import json
import runpy
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

SCRIPT = Path(__file__).with_name("coach-open-gates.py")
ROOT = Path(__file__).resolve().parents[2]
LEDGER = ROOT / "docs/production-ready/release.json"


def fixture_valid(name: str) -> dict[str, Any]:
    module = runpy.run_path(str(Path(__file__).with_name(name)))
    valid_fn: Callable[[], dict[str, Any]] = module["valid"]
    return valid_fn()


def run(tmp_path: Path, ledger: dict[str, Any] | None = None, **records: Any) -> dict[str, Any]:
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
    report: dict[str, Any] = json.loads(result.stdout)
    return report


def open_gates_ledger() -> dict[str, Any]:
    """Baseline ledger with all three human gates unknown and interactive use
    still NO-GO, for aggregator flow tests."""
    ledger: dict[str, Any] = json.loads(LEDGER.read_text())
    ledger["external_interactive"] = "NO-GO"
    ledger.pop("external_interactive_activation", None)
    for gate in ("rights_privacy", "confirmation", "authorization"):
        ledger["gates"][gate]["state"] = "unknown"
    return ledger


def test_missing_records_report_actions(tmp_path: Path) -> None:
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


def test_valid_records_without_ledger_update(tmp_path: Path) -> None:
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


def test_rejected_record_reason(tmp_path: Path) -> None:
    blank: dict[str, Any] = json.loads(
        (ROOT / "docs/production-ready/authorization-decision.template.json").read_text()
    )
    report = run(tmp_path, authorization=blank)
    decision = report["gates"]["authorization"]["decision"]
    assert decision["state"] == "rejected"
    assert "blank or incomplete" in decision["reason"]


def test_closed_ledger_reports_closed(tmp_path: Path) -> None:
    ledger: dict[str, Any] = open_gates_ledger()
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


def test_rejected_decisions_do_not_close_their_gates(tmp_path: Path) -> None:
    ledger: dict[str, Any] = open_gates_ledger()
    ledger["gates"]["rights_privacy"]["state"] = "pass"
    ledger["gates"]["confirmation"]["state"] = "pass"
    ledger["gates"]["authorization"]["state"] = "pass"
    authorization = {**fixture_valid("test_coach_authorization.py"), "decision": "reject"}
    retention = {**fixture_valid("test_coach_retention_approval.py"), "decision": "reject"}
    report = run(
        tmp_path,
        ledger=ledger,
        authorization=authorization,
        protocol=fixture_valid("test_coach_confirmation_protocol.py"),
        retention=retention,
        owners=fixture_valid("test_coach_operations_owners.py"),
    )
    assert report["closed"] == ["confirmation"]
    assert set(report["open"]) == {"privacy", "authorization"}


def test_pass_state_with_rejected_records_is_not_closed(tmp_path: Path) -> None:
    ledger: dict[str, Any] = open_gates_ledger()
    ledger["external_interactive"] = "GO"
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
    # The pass flags alone must not close a gate whose record is rejected.
    assert report["closed"] == ["privacy"]
    assert set(report["open"]) == {"confirmation", "authorization"}
