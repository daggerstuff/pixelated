"""Local packet preparation and intake of an operator-verified faculty decision."""

import argparse
import hashlib
import io
import json
import os
import stat
import tempfile
import zipfile
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

FILES = ("REVIEW.md", "inference.json", "walkthrough.webm")
MANIFEST = "SHA256SUMS"


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    if len(dict(pairs)) != len(pairs):
        raise ValueError("duplicate JSON key")
    return dict(pairs)


def packet(root: Path) -> dict[str, bytes]:
    data: dict[str, bytes] = {}
    for name in (*FILES, MANIFEST):
        path = root / name
        if path.is_symlink() or not path.is_file() or stat.S_IMODE(path.stat().st_mode) != 0o400:
            raise ValueError(f"{name} must be a read-only private regular file (0400)")
        data[name] = path.read_bytes()
    expected = {f"{digest(data[name])}  {name}" for name in FILES}
    lines = data[MANIFEST].decode().splitlines()
    if len(lines) != len(FILES) or set(lines) != expected:
        raise ValueError("packet manifest mismatch")
    return data


def pins(data: dict[str, bytes]) -> dict[str, str]:
    return {"manifest_sha256": digest(data[MANIFEST]), "video_sha256": digest(data["walkthrough.webm"])}


def validate(raw: bytes, expected: dict[str, str]) -> dict[str, Any]:
    decision = json.loads(raw, object_pairs_hook=unique)
    fields = {"reviewer", "date", "decision", "written_decision", *expected}
    identity = ("reviewer", "date", "decision", "written_decision")
    if (
        isinstance(decision, dict)
        and decision.keys() == fields
        and all(isinstance(decision.get(name), str) and not decision[name].strip() for name in identity)
    ):
        raise ValueError(
            "missing or invalid decision fields: this is a blank decision template; "
            "fill reviewer, date, decision, and written_decision from the faculty lead's written decision"
        )
    if (
        not isinstance(decision, dict)
        or decision.keys() != fields
        or any(not isinstance(value, str) or not value.strip() for value in decision.values())
    ):
        raise ValueError("missing or invalid decision fields")
    dated = date.fromisoformat(decision["date"])
    if dated.isoformat() != decision["date"] or dated > datetime.now(UTC).date():
        raise ValueError("expected a non-future YYYY-MM-DD decision date")
    if decision["decision"] not in ("approve", "change", "reject"):
        raise ValueError("expected approve, change, or reject")
    if any(decision[key] != value for key, value in expected.items()):
        raise ValueError("decision is for different packet bytes")
    return decision


def bundle_bytes(data: dict[str, bytes]) -> bytes:
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in data.items():
            entry = zipfile.ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = 0o100400 << 16
            archive.writestr(entry, content, compress_type=zipfile.ZIP_DEFLATED)
    return stream.getvalue()


def verify_archive(path: Path | None, data: dict[str, bytes], pinned: str) -> str:
    if path is None:
        raise ValueError("exact pinned archive is required")
    payload = path.read_bytes()
    actual = digest(payload)
    if actual != pinned:
        raise ValueError("exact pinned archive is required")
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        if sorted(archive.namelist()) != sorted(data) or any(
            archive.getinfo(name).file_size != len(blob) or archive.read(name) != blob for name, blob in data.items()
        ):
            raise ValueError("archive contents do not match the frozen packet")
    return actual


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packet", type=Path)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("--archive", type=Path, help="Exact private ZIP referenced by the decision")
    actions = parser.add_mutually_exclusive_group(required=True)
    actions.add_argument("--bundle", type=Path)
    actions.add_argument("--verify-only", action="store_true")
    actions.add_argument(
        "--record-verified-decision",
        type=Path,
        help="Record the faculty lead's named, dated written decision on this exact packet",
    )
    actions.add_argument(
        "--activate-revision",
        action="store_true",
        help="Activate a separately frozen revision after addressing a change request",
    )
    actions.add_argument("--replace-undelivered", action="store_true", help="Replace an undelivered, undecided packet")
    return parser.parse_args()


ACTIVATION_FIELDS = (
    "date",
    "stage",
    "window_start_utc",
    "window_end_utc",
    "basis",
    "scope",
    "serving_release",
    "serving_candidate",
)


def validate_activation(activation: Any) -> None:
    """A GO ledger must carry a complete activation record, not any truthy value."""
    if not isinstance(activation, dict):
        raise ValueError("GO requires a recorded external_interactive_activation")
    for name in ACTIVATION_FIELDS:
        value = activation.get(name)
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"external_interactive_activation.{name} must be a non-empty string")


def check_revision(args: argparse.Namespace, demo: dict[str, Any], expected: dict[str, str]) -> None:
    if args.replace_undelivered:
        if demo["state"] != "not_approved" or "review" in demo or demo.get("delivery") != "unsent":
            raise ValueError("replacement requires an explicitly unsent, undecided packet")
        if demo["manifest_sha256"] == expected["manifest_sha256"]:
            raise ValueError("replacement requires a new manifest")
    elif demo["state"] != "changes_requested" or any(demo[key] == value for key, value in expected.items()):
        raise ValueError("revision requires a change request and new manifest and video hashes")


def main() -> None:
    args = parse_args()
    data = packet(args.packet)
    expected = pins(data)
    ledger = json.loads(args.ledger.read_bytes(), object_pairs_hook=unique)
    if ledger["external_interactive"] not in ("NO-GO", "GO"):
        raise ValueError("unexpected external_interactive state")
    if ledger["external_interactive"] == "GO":
        validate_activation(ledger.get("external_interactive_activation"))
    demo = ledger["recorded_demo"]
    if args.activate_revision or args.replace_undelivered:
        check_revision(args, demo, expected)
        ledger["recorded_demo"] = {
            **expected,
            "state": "not_approved",
            "delivery": "unsent",
            "archive_sha256": digest(bundle_bytes(data)),
            "previous": demo,
        }
    else:
        if any(demo[key] != value for key, value in expected.items()):
            raise ValueError("packet is not the current ledger revision")
        if args.bundle:
            payload = bundle_bytes(data)
            if digest(payload) != demo["archive_sha256"]:
                raise ValueError("rebuilt ZIP does not match the ledger pin")
            with args.bundle.open("xb") as stream:
                stream.write(payload)
            print(digest(payload), args.bundle)
            return
        expected["archive_sha256"] = verify_archive(args.archive, data, demo["archive_sha256"])
        if args.verify_only:
            print(json.dumps({"verified_pins": expected, "external_interactive": ledger["external_interactive"]}))
            return
        if demo["state"] != "not_approved":
            raise ValueError("a decision has already been recorded for this revision")
        raw = args.record_verified_decision.read_bytes()
        decision = validate(raw, expected)
        demo["state"] = {"approve": "approved", "change": "changes_requested", "reject": "rejected"}[
            decision["decision"]
        ]
        demo["review"] = {**decision, "source_sha256": digest(raw)}
    with tempfile.NamedTemporaryFile(mode="w", dir=args.ledger.parent, delete=False) as stream:
        staged = Path(stream.name)
        try:
            json.dump(ledger, stream, indent=2, ensure_ascii=False)
            stream.write("\n")
            stream.flush()
            os.replace(staged, args.ledger)
        finally:
            staged.unlink(missing_ok=True)


if __name__ == "__main__":
    os.umask(0o077)
    main()
