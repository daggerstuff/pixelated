import hashlib
import json
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]


def test_rc4_historical_receipt() -> None:
    release: dict[str, Any] = json.loads((ROOT / "docs/production-ready/release.json").read_text())
    rc4 = release["interactive_readiness"]["rc4"]
    expected = {
        "release": "0ca19711be730faa3be8987e91e4416c935fe1e2d685b2438516c0bebf8c9008",
        "status": 200,
        "answer": {"turn": "t0", "skill": "reflect"},
        "rejection_reason": None,
        "state": "matched",
        "startup_seconds": 350.22912297199946,
        "feedback_seconds": 3556.339436522103,
    }
    assert {key: rc4[key] for key in expected} == expected
    receipt = ROOT / rc4["receipt"]
    if receipt.is_file():
        assert hashlib.sha256(receipt.read_bytes()).hexdigest() == rc4["receipt_sha256"]
        assert json.loads(receipt.read_bytes()) == expected
