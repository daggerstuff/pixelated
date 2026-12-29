"""Measure loopback inference capacity, not full trainee-journey capacity."""

import argparse
import hashlib
import json
import os
import secrets
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from math import ceil
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.request import Request, urlopen

BUDGET_SECONDS = 15
MIN_MATCH_RATIO = 0.99
EXPECTED = {"turn": "t0", "skill": "reflect"}


def measure(
    release: str, turns: Any, key: str, receipt: dict[str, Any], checkpoint: Callable[[], None]
) -> dict[str, Any]:
    body = json.dumps({"release": release, "turns": turns}).encode()

    def request(_: int | None = None) -> dict[str, Any]:
        req = Request(
            "http://127.0.0.1:18732/coach",
            body,
            {"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        )
        start = time.monotonic()
        status: int | None = None
        answer: dict[str, str] | None = None
        error: str | None = None
        try:
            with urlopen(req, timeout=15) as response:
                status = response.status
                if response.headers.get("X-Coach-Release") == release and json.loads(response.read(1024)) == EXPECTED:
                    answer = EXPECTED
        except HTTPError as exc:
            status = exc.code
            exc.close()
        except (OSError, ValueError) as exc:
            error = type(exc).__name__
        elapsed = time.monotonic() - start
        return {
            "status": status,
            "answer": answer,
            "error": error,
            "feedback_seconds": elapsed,
            "state": "matched" if status == 200 and answer == EXPECTED and elapsed <= BUDGET_SECONDS else "failed",
        }

    screen = request()
    receipt.update(screen)
    if screen["state"] == "matched":
        receipt["state"] = "load_pending"
    checkpoint()
    if screen["state"] == "matched":
        for concurrency in (1, 5, 10):
            with ThreadPoolExecutor(max_workers=concurrency) as pool:
                rows = list(pool.map(request, range(180)))
            durations = sorted(row["feedback_seconds"] for row in rows)
            receipt["load"].append(
                {
                    "concurrency": concurrency,
                    "requests": len(rows),
                    "matched": sum(row["state"] == "matched" for row in rows),
                    "statuses": dict(Counter(str(row["status"]) for row in rows)),
                    "errors": dict(Counter(row["error"] for row in rows if row["error"])),
                    "p95_seconds": durations[ceil(0.95 * len(rows)) - 1],
                    "p99_seconds": durations[ceil(0.99 * len(rows)) - 1],
                }
            )
            checkpoint()
    return receipt


def wait_ready(release: str, key: str, child: subprocess.Popen[bytes] | None, start: float) -> None:
    ready = Request("http://127.0.0.1:18732/ready", headers={"Authorization": f"Bearer {key}"})
    while True:
        if (child is not None and child.poll() is not None) or time.monotonic() - start > 2400:
            raise RuntimeError("coach did not become ready")
        try:
            with urlopen(ready, timeout=1) as response:
                if response.headers.get("X-Coach-Release") != release:
                    raise RuntimeError("served release mismatch")
            break
        except OSError:
            if child is None:
                raise
            time.sleep(1)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("turns", type=Path)
    parser.add_argument("receipt", type=Path)
    parser.add_argument("--fixture", action="store_true", help="Label evidence from a fixture server")
    args = parser.parse_args()
    release = os.environ["COACH_RELEASE"]
    if len(release) != 64 or any(c not in "0123456789abcdef" for c in release):
        parser.error("COACH_RELEASE must be an independently pinned manifest SHA-256")
    turns = json.loads(args.turns.read_bytes())
    key = os.environ["COACH_LOCAL_KEY"] if args.fixture else secrets.token_hex(32)
    manifest = None if args.fixture else Path(os.environ["COACH_ROOT"]) / "manifest.json"
    if manifest is not None and hashlib.sha256(manifest.read_bytes()).hexdigest() != release:
        parser.error("bundle manifest does not match COACH_RELEASE")
    receipt: dict[str, Any] = {
        "release": release,
        "fixture": args.fixture,
        "state": "starting",
        "status": None,
        "answer": None,
        "rejection_reason": None,
        "startup_seconds": None,
        "load": [],
    }
    with args.receipt.open("x") as stream:
        json.dump(receipt, stream)

    def checkpoint() -> None:
        temp = args.receipt.with_suffix(args.receipt.suffix + ".tmp")
        with temp.open("x") as stream:
            json.dump(receipt, stream, indent=2)
            stream.write("\n")
        temp.replace(args.receipt)

    child: subprocess.Popen[bytes] | None = None
    try:
        start = time.monotonic()
        if not args.fixture:
            ai_root = Path(__file__).resolve().parents[2] / "ai"
            child = subprocess.Popen(
                [sys.executable, "-m", "inference.api.coach_local"],
                cwd=ai_root,
                env=dict(
                    os.environ,
                    COACH_LOCAL_KEY=key,
                    HF_HUB_OFFLINE="1",
                    WANDB_MODE="offline",
                    PYTHONPATH=str(ai_root),
                ),
            )
        if child is not None:
            wait_ready(release, key, child, start)
        if child is not None:
            receipt["startup_seconds"] = time.monotonic() - start
        receipt["state"] = "ready"
        checkpoint()
        measure(release, turns, key, receipt, checkpoint)
        passed = bool(receipt["load"]) and all(
            row["matched"] / row["requests"] >= MIN_MATCH_RATIO and row["p95_seconds"] <= BUDGET_SECONDS
            for row in receipt["load"]
        )
        receipt.update(state="matched" if passed else "failed", capacity_passed=passed)
        checkpoint()
        return int(not passed)
    except OSError, RuntimeError:
        receipt.update(state="failed", capacity_passed=False)
        checkpoint()
        return 1
    finally:
        if child is not None and child.poll() is None:
            child.kill()
            child.wait()


if __name__ == "__main__":
    raise SystemExit(main())
