"""Report and validate the three human gate records against the release ledger."""

import argparse
import json
import runpy
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
RECORDS = {
    "authorization": ("coach-authorization.py", True),
    "protocol": ("coach-confirmation-protocol.py", True),
    "attestation": ("coach-confirmation-self-attestation.py", False),
    "retention": ("coach-retention-approval.py", False),
    "owners": ("coach-operations-owners.py", False),
}
SUMMARIES = {
    "authorization": ("decision_id", "decision", "stage"),
    "protocol": ("protocol_id", "date"),
    "attestation": ("attestation_id", "date", "candidate"),
    "retention": ("decision_id", "decision", "retention_posture"),
    "owners": ("assignment_id", "date"),
}


def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    if len(dict(pairs)) != len(pairs):
        raise ValueError("duplicate JSON key")
    return dict(pairs)


def check(kind: str, path: Path | None, ledger: dict[str, Any]) -> dict[str, Any]:
    if path is None:
        return {"state": "missing"}
    filename, uses_ledger = RECORDS[kind]
    try:
        module = runpy.run_path(str(HERE / filename))
        raw = path.read_bytes()
        record = module["validate"](raw, ledger) if uses_ledger else module["validate"](raw)
    except (OSError, ValueError) as error:
        return {"state": "rejected", "path": str(path), "reason": str(error)}
    summary = {key: record[key] for key in SUMMARIES[kind]}
    return {"state": "valid", "path": str(path), **summary}


def privacy_gate(gates: dict[str, Any], records: dict[str, dict[str, Any]]) -> dict[str, Any]:
    flags = gates.get("rights_privacy", {})
    retention = records["retention"]
    owners = records["owners"]
    approved = retention["state"] == "valid" and retention.get("decision") == "approve"
    valid = approved and owners["state"] == "valid"
    ledger_state = flags.get("state", "unknown")
    closed = ledger_state == "pass" and valid
    steps = []
    if retention["state"] == "missing":
        steps.append("institutional privacy/security reviewer signs retention-approval.template.json")
    elif retention["state"] == "rejected":
        steps.append("fix and revalidate the retention approval record")
    if owners["state"] == "missing":
        steps.append(
            "founder or operations names alert recipient, incident owner, and backup in operations-owners.template.json"
        )
    elif owners["state"] == "rejected":
        steps.append("fix and revalidate the operations owners record")
    if valid and not closed:
        steps.append("record aggregate references in release.json rights_privacy flags and rerun")
    return {
        "ledger_state": ledger_state,
        "retention": retention,
        "operations_owners": owners,
        "records_valid": valid,
        "ledger_flags": {
            "retention_approved": bool(flags.get("retention_approved")),
            "alert_owner_assigned": bool(flags.get("alert_owner_assigned")),
            "deployed_verified": bool(flags.get("deployed_verified")),
        },
        "closed": closed,
        "next": steps,
    }


def confirmation_gate(gates: dict[str, Any], records: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Confirmation gate report.

    The gate is self-attested by the founder since the 2026-12-27 governance
    change: the self-attestation record is the closing evidence. The
    independent-protocol record remains accepted for releases that use the
    independent flow.
    """
    protocol = records["protocol"]
    attestation = records["attestation"]
    evidence = attestation if attestation["state"] != "missing" else protocol
    ledger_state = gates.get("confirmation", {}).get("state", "unknown")
    closed = ledger_state == "pass" and evidence["state"] == "valid"
    steps = []
    if closed:
        steps.append("gate closed by the recorded founder self-attestation")
    elif evidence["state"] == "missing":
        steps.append("founder records the written self-attestation from confirmation-self-attestation.template.json")
    elif evidence["state"] == "rejected":
        steps.append("fix and revalidate the signed confirmation self-attestation record")
    elif evidence["state"] == "valid" and evidence is attestation:
        steps.append("record aggregate references in release.json confirmation flags and rerun")
    elif evidence["state"] == "valid":
        steps.append(
            "custodian freezes fresh unseen families and runs two blinded reviewers plus a distinct adjudicator per CONFIRMATION.md"
        )
    return {
        "ledger_state": ledger_state,
        "protocol": protocol,
        "attestation": attestation,
        "packet_builder": "ai/inference/api/coach_confirmation_packet.py",
        "closed": closed,
        "next": steps,
    }


def authorization_gate(gates: dict[str, Any], records: dict[str, dict[str, Any]]) -> dict[str, Any]:
    record = records["authorization"]
    ledger_state = gates.get("authorization", {}).get("state", "unknown")
    closed = ledger_state == "pass" and record["state"] == "valid" and record.get("decision") == "approve"
    steps = []
    if record["state"] == "missing":
        steps.append("founder records written stage-specific decision from authorization-decision.template.json")
    elif record["state"] == "rejected":
        steps.append("fix and revalidate the authorization decision record")
    if record["state"] == "valid" and not closed:
        steps.append(
            "record aggregate decision reference in release.json and keep external_interactive NO-GO until every gate passes"
        )
    return {
        "ledger_state": ledger_state,
        "decision": record,
        "closed": closed,
        "next": steps,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger", type=Path, default=Path("docs/production-ready/release.json"))
    parser.add_argument("--authorization", type=Path)
    parser.add_argument("--protocol", type=Path)
    parser.add_argument("--attestation", type=Path)
    parser.add_argument("--retention", type=Path)
    parser.add_argument("--owners", type=Path)
    args = parser.parse_args()
    try:
        ledger = json.loads(args.ledger.read_bytes(), object_pairs_hook=unique)
    except (OSError, ValueError) as error:
        raise SystemExit(f"release ledger rejected: {error}") from error
    if not isinstance(ledger, dict):
        raise SystemExit("release ledger rejected: expected a JSON object")
    records = {
        "authorization": check("authorization", args.authorization, ledger),
        "protocol": check("protocol", args.protocol, ledger),
        "attestation": check("attestation", args.attestation, ledger),
        "retention": check("retention", args.retention, ledger),
        "owners": check("owners", args.owners, ledger),
    }
    gate_flags = ledger.get("gates")
    if not isinstance(gate_flags, dict):
        raise SystemExit("release ledger rejected: gates must be a JSON object")
    gates: dict[str, Any] = gate_flags
    gate_reports: dict[str, dict[str, Any]] = {
        "privacy": privacy_gate(gates, records),
        "confirmation": confirmation_gate(gates, records),
        "authorization": authorization_gate(gates, records),
    }
    report: dict[str, Any] = {
        "as_of": ledger.get("as_of"),
        "external_interactive": ledger.get("external_interactive"),
        "gates": gate_reports,
    }
    report["closed"] = [name for name, gate in gate_reports.items() if gate["closed"]]
    report["open"] = [name for name, gate in gate_reports.items() if not gate["closed"]]
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
