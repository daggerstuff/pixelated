#!/usr/bin/env python3
"""Deployed coach canary checks against the isolated Cloudflare Worker.

Talks to the canary Worker over HTTPS with real Auth0 sign-ins and the pinned
v32b listener behind the authenticated upstream. Writes a JSON receipt.

Usage:
  python3 scripts/testing/coach-canary-deployed.py journey \
      --worker URL --users /tmp/coach-auth0-users.json \
      --session 00000000-0000-4000-8000-000000000011 \
      --out /tmp/canary-journey.json

Phases:
  journey    sign in as trainee/faculty/unrelated, exercise auth/isolation,
             save the reviewed trainee turn and request real coach feedback.
  disabled   verify coach route is gone while saved data stays readable.
  restored   verify saved feedback is returned without inference and a fresh
             session produces a new real-model answer.
"""

from __future__ import annotations

import argparse
import email.utils
import hashlib
import http.cookiejar
import json
import math
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

REVIEWED_TRAINEE_TEXT = "It sounds like you felt like you didn\u2019t belong there."
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


class Client:
    def __init__(self, worker: str, client_ip: str | None = None) -> None:
        parsed = urllib.parse.urlsplit(worker)
        loopback = parsed.hostname in ("127.0.0.1", "localhost")
        if not ((parsed.scheme == "https" and parsed.hostname) or (parsed.scheme == "http" and loopback)):
            raise ValueError("--worker must be an https URL; plain http is allowed on loopback only")
        self.worker = worker.rstrip("/")
        self.client_ip = client_ip
        self.retry_after: str | None = None
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def request(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout: float = 30.0,
    ) -> tuple[int, dict[str, Any] | str, float]:
        url = self.worker + path
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("User-Agent", USER_AGENT)
        req.add_header("Accept", "application/json")
        req.add_header("Origin", self.worker)
        if body is not None:
            req.add_header("Content-Type", "application/json")
        if self.client_ip:
            req.add_header("X-Forwarded-For", self.client_ip)
        for key, value in (headers or {}).items():
            req.add_header(key, value)
        started = time.monotonic()
        try:
            with self.opener.open(req, timeout=timeout) as response:
                status = response.status
                raw = response.read().decode(errors="replace")
        except urllib.error.HTTPError as exc:
            status = exc.code
            self.retry_after = exc.headers.get("Retry-After") if exc.headers else None
            raw = exc.read().decode(errors="replace")
        except urllib.error.URLError as exc:
            # A DNS, TLS or timeout failure is a failed check, not an aborted
            # phase: status 0 is recorded and the receipt is still written.
            status = 0
            raw = f"transport failure: {type(exc.reason).__name__}"
        except OSError as exc:
            # A reset or timeout while reading the body is the same kind of
            # failure as a refused connection; URLError is one, this is the rest.
            status = 0
            raw = f"transport failure: {type(exc).__name__}"
        elapsed = time.monotonic() - started
        try:
            payload: dict[str, Any] | str = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            payload = raw
        return status, payload, elapsed

    def signin(self, email: str, password: str) -> int:
        status, csrf, _ = self.request("GET", "/api/auth/csrf")
        if status != 200 or not isinstance(csrf, dict) or "csrfToken" not in csrf:
            raise RuntimeError(f"csrf failed: {status} {csrf}")
        status, _, _ = self.request(
            "POST",
            "/api/auth/signin",
            {"email": email, "password": password},
            {"X-CSRF-Token": csrf["csrfToken"]},
        )
        if status != 200:
            raise RuntimeError(f"signin failed: {status}")
        return status


UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)


def hashed_identifiers(node: Any) -> Any:
    """Replace every session/message UUID with a stable digest for stdout."""
    if isinstance(node, str):
        return UUID.sub(lambda match: hashlib.sha256(match.group(0).lower().encode()).hexdigest()[:12], node)
    if isinstance(node, dict):
        return {key: hashed_identifiers(value) for key, value in node.items()}
    if isinstance(node, list):
        return [hashed_identifiers(value) for value in node]
    return node


def retry_delay(value: str | None, fallback: float) -> float:
    """Seconds to wait from a Retry-After header: delta-seconds or an HTTP-date."""
    if not value:
        return fallback
    text = value.strip()
    try:
        seconds = float(text)
    except ValueError:
        try:
            seconds = (email.utils.parsedate_to_datetime(text) - datetime.now(UTC)).total_seconds()
        except TypeError, ValueError:
            return fallback
    if not math.isfinite(seconds) or seconds < 0:
        return fallback
    return min(seconds, 10.0)


def save(out: str, data: dict[str, Any]) -> None:
    receipt = Path(out)
    if receipt.is_symlink():
        raise ValueError(f"refusing to write the receipt through a symlink: {receipt}")
    handle = os.open(receipt, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(handle, "w") as stream:
        stream.write(json.dumps(data, indent=2))
    print(json.dumps(hashed_identifiers(data), indent=2))


def post_message(client: Client, sid: str, text: str) -> tuple[int, dict[str, Any] | str, float]:
    """POST a trainee turn, retrying the route's retryable 503s."""
    delay = 1.0
    status: int = 0
    payload: dict[str, Any] | str = {}
    elapsed = 0.0
    for attempt in range(3):
        status, payload, elapsed = client.request("POST", f"/api/training/sessions/{sid}/messages", {"content": text})
        if status != 503:
            return status, payload, elapsed
        delay = retry_delay(client.retry_after, delay)
        if attempt < 2:
            time.sleep(delay)
            delay = min(delay * 2, 10.0)
    return status, payload, elapsed


def load_users(path: str) -> dict[str, Any]:
    data: dict[str, Any] = json.loads(Path(path).read_text())
    entries = data.get("users")
    if isinstance(entries, list):
        for entry in entries:
            data[entry["role"]] = entry
    return data


def unauth_checks(worker: str, sid: str, receipt: dict[str, Any]) -> None:
    anon = Client(worker)
    probes = (
        ("unauth_session_get", "GET", f"/api/training/sessions/{sid}"),
        ("unauth_coach_get", "GET", f"/api/training/sessions/{sid}/coach"),
        ("unauth_coach_post", "POST", f"/api/training/sessions/{sid}/coach"),
    )
    for name, method, path in probes:
        status, payload, _ = anon.request(method, path)
        receipt["checks"][name] = {
            "status": status,
            "error": payload.get("error") if isinstance(payload, dict) else None,
        }


def isolation_checks(
    trainee: Client,
    faculty: Client,
    unrelated: Client,
    sid: str,
    receipt: dict[str, Any],
) -> None:
    status, payload, _ = faculty.request("GET", f"/api/training/sessions/{sid}/coach")
    receipt["checks"]["faculty_coach_get"] = {
        "status": status,
        "turn_id": payload.get("turn_id") if isinstance(payload, dict) else None,
        "skill": payload.get("skill") if isinstance(payload, dict) else None,
    }
    status, _, _ = faculty.request("POST", f"/api/training/sessions/{sid}/coach")
    receipt["checks"]["faculty_coach_post"] = {"status": status}
    status, _, _ = unrelated.request("GET", f"/api/training/sessions/{sid}/coach")
    receipt["checks"]["unrelated_coach_get"] = {"status": status}
    status, _, _ = unrelated.request("POST", f"/api/training/sessions/{sid}/coach")
    receipt["checks"]["unrelated_coach_post"] = {"status": status}
    status, _, _ = unrelated.request("GET", f"/api/training/sessions/{sid}")
    receipt["checks"]["unrelated_session_get"] = {"status": status}
    status, _, _ = unrelated.request("POST", f"/api/training/sessions/{sid}/messages", {"content": "unrelated probe"})
    receipt["checks"]["unrelated_message_post"] = {"status": status}
    status, payload, _ = trainee.request("GET", f"/api/training/sessions/{sid}")
    messages = payload.get("messages", []) if isinstance(payload, dict) else []
    receipt["checks"]["reload_session_get"] = {
        "status": status,
        "message_count": len(messages),
        "message_ids": [m.get("id") for m in messages],
    }


def journey(args: argparse.Namespace) -> int:
    users = load_users(args.users)
    worker = args.worker
    sid = args.session
    receipt: dict[str, Any] = {
        "phase": "journey",
        "worker": worker,
        "session_id": sid,
        "checks": {},
        "timings": {},
        "limitations": [
            "isolated canary Worker and disposable Neon database",
            "single loopback-scale run; not load, not confirmation, not authorization",
        ],
    }
    unauth_checks(worker, sid, receipt)

    trainee = Client(worker, "198.51.100.11")
    faculty = Client(worker, "198.51.100.12")
    unrelated = Client(worker, "198.51.100.13")
    try:
        trainee.signin(users["trainee"]["email"], users["password"])
        faculty.signin(users["faculty"]["email"], users["password"])
        unrelated.signin(users["unrelated"]["email"], users["password"])
    except RuntimeError as error:
        receipt["checks"]["signin"] = {"error": str(error)}
        save(args.out, receipt)
        return 1
    receipt["checks"]["signin"] = {"trainee": 200, "faculty": 200, "unrelated": 200}

    status, payload, _ = trainee.request("GET", f"/api/training/sessions/{sid}")
    receipt["checks"]["trainee_session_get"] = {
        "status": status,
        "message_count": len(payload.get("messages", [])) if isinstance(payload, dict) else None,
    }

    status, payload, elapsed = post_message(trainee, sid, REVIEWED_TRAINEE_TEXT)
    message = payload if isinstance(payload, dict) else {}
    receipt["checks"]["trainee_message_post"] = {
        "status": status,
        "message_id": message.get("id"),
        "content_matches_reviewed": message.get("content") == REVIEWED_TRAINEE_TEXT,
    }
    receipt["timings"]["message_post_ms"] = round(elapsed * 1000, 1)
    message_id = message.get("id")
    if status != 201 or not message_id:
        save(args.out, receipt)
        return 1

    status, payload, elapsed = trainee.request("POST", f"/api/training/sessions/{sid}/coach")
    feedback = payload if isinstance(payload, dict) else {}
    receipt["checks"]["trainee_coach_post"] = {
        "status": status,
        "turn_id": feedback.get("turn_id"),
        "skill": feedback.get("skill"),
        "cites_saved_turn": feedback.get("turn_id") == message_id,
    }
    receipt["timings"]["coach_post_ms"] = round(elapsed * 1000, 1)

    status, payload, elapsed = trainee.request("GET", f"/api/training/sessions/{sid}/coach")
    receipt["checks"]["trainee_coach_get"] = {
        "status": status,
        "turn_id": payload.get("turn_id") if isinstance(payload, dict) else None,
        "skill": payload.get("skill") if isinstance(payload, dict) else None,
    }

    isolation_checks(trainee, faculty, unrelated, sid, receipt)

    expected = {
        "unauth_session_get": 401,
        "unauth_coach_get": 401,
        "unauth_coach_post": 401,
        "trainee_session_get": 200,
        "trainee_message_post": 201,
        "trainee_coach_post": 200,
        "trainee_coach_get": 200,
        "faculty_coach_get": 200,
        "faculty_coach_post": 404,
        "unrelated_coach_get": 404,
        "unrelated_coach_post": 404,
        "unrelated_session_get": 404,
        "unrelated_message_post": 404,
        "reload_session_get": 200,
    }
    passed = (
        all(receipt["checks"].get(name, {}).get("status") == want for name, want in expected.items())
        and receipt["checks"]["trainee_coach_post"]["cites_saved_turn"] is True
        and receipt["checks"]["trainee_coach_post"]["skill"] in ("reflect", "clarify")
        and receipt["checks"]["trainee_message_post"]["content_matches_reviewed"] is True
        and receipt["checks"]["reload_session_get"]["message_ids"] == [message_id]
    )
    receipt["passed"] = bool(passed)
    receipt["message_id"] = message_id
    receipt["feedback"] = feedback
    save(args.out, receipt)
    return 0 if passed else 1


def disabled(args: argparse.Namespace) -> int:
    users = load_users(args.users)
    worker = args.worker
    sid = args.session
    receipt: dict[str, Any] = {"phase": "disabled", "worker": worker, "session_id": sid, "checks": {}}
    anon = Client(worker)
    status, payload, _ = anon.request("GET", f"/api/training/sessions/{sid}/coach")
    receipt["checks"]["unauth_coach_get"] = {"status": status}
    trainee = Client(worker, "198.51.100.11")
    try:
        trainee.signin(users["trainee"]["email"], users["password"])
    except RuntimeError as error:
        receipt["checks"]["signin"] = {"error": str(error)}
        save(args.out, receipt)
        return 1
    status, payload, _ = trainee.request("GET", f"/api/training/sessions/{sid}/coach")
    receipt["checks"]["trainee_coach_get"] = {"status": status}
    status, payload, _ = trainee.request("POST", f"/api/training/sessions/{sid}/coach")
    receipt["checks"]["trainee_coach_post"] = {"status": status}
    status, payload, _ = trainee.request("GET", f"/api/training/sessions/{sid}")
    messages = payload.get("messages", []) if isinstance(payload, dict) else []
    receipt["checks"]["trainee_session_get"] = {
        "status": status,
        "message_count": len(messages),
        "message_ids": [m.get("id") for m in messages],
    }
    expected = {
        "unauth_coach_get": 404,
        "trainee_coach_get": 404,
        "trainee_coach_post": 404,
        "trainee_session_get": 200,
    }
    receipt["passed"] = (
        all(receipt["checks"].get(name, {}).get("status") == want for name, want in expected.items())
        and receipt["checks"]["trainee_session_get"]["message_count"] >= 1
    )
    save(args.out, receipt)
    return 0 if receipt["passed"] else 1


def restored(args: argparse.Namespace) -> int:
    users = load_users(args.users)
    worker = args.worker
    sid = args.session
    second = args.second_session
    receipt: dict[str, Any] = {
        "phase": "restored",
        "worker": worker,
        "session_id": sid,
        "second_session_id": second,
        "checks": {},
        "timings": {},
    }
    trainee = Client(worker, "198.51.100.11")
    try:
        trainee.signin(users["trainee"]["email"], users["password"])
    except RuntimeError as error:
        receipt["checks"]["signin"] = {"error": str(error)}
        save(args.out, receipt)
        return 1
    status, payload, elapsed = trainee.request("GET", f"/api/training/sessions/{sid}/coach")
    saved = payload if isinstance(payload, dict) else {}
    receipt["checks"]["saved_coach_get"] = {
        "status": status,
        "turn_id": saved.get("turn_id"),
        "skill": saved.get("skill"),
    }
    receipt["timings"]["saved_coach_get_ms"] = round(elapsed * 1000, 1)
    status, payload, _ = trainee.request("GET", f"/api/training/sessions/{sid}")
    messages = payload.get("messages", []) if isinstance(payload, dict) else []
    receipt["checks"]["saved_session_get"] = {
        "status": status,
        "message_count": len(messages),
        "message_ids": [m.get("id") for m in messages],
    }

    status, payload, elapsed = post_message(trainee, second, REVIEWED_TRAINEE_TEXT)
    message = payload if isinstance(payload, dict) else {}
    receipt["checks"]["second_message_post"] = {
        "status": status,
        "message_id": message.get("id"),
        "content_matches_reviewed": message.get("content") == REVIEWED_TRAINEE_TEXT,
    }
    receipt["timings"]["second_message_post_ms"] = round(elapsed * 1000, 1)
    second_message_id = message.get("id")
    status, payload, elapsed = trainee.request("POST", f"/api/training/sessions/{second}/coach")
    fresh = payload if isinstance(payload, dict) else {}
    receipt["checks"]["second_coach_post"] = {
        "status": status,
        "turn_id": fresh.get("turn_id"),
        "skill": fresh.get("skill"),
        "cites_new_turn": fresh.get("turn_id") == second_message_id,
    }
    receipt["timings"]["second_coach_post_ms"] = round(elapsed * 1000, 1)
    expected = {
        "saved_coach_get": 200,
        "saved_session_get": 200,
        "second_message_post": 201,
        "second_coach_post": 200,
    }
    receipt["passed"] = (
        all(receipt["checks"].get(name, {}).get("status") == want for name, want in expected.items())
        and receipt["checks"]["second_coach_post"]["cites_new_turn"] is True
        and receipt["checks"]["second_coach_post"]["skill"] in ("reflect", "clarify")
    )
    save(args.out, receipt)
    return 0 if receipt["passed"] else 1


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("phase", choices=("journey", "disabled", "restored"))
    parser.add_argument("--worker", required=True)
    parser.add_argument("--users", required=True)
    parser.add_argument("--session", required=True)
    parser.add_argument("--second-session")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    if args.phase == "journey":
        return journey(args)
    if args.phase == "disabled":
        return disabled(args)
    if not args.second_session:
        parser.error("--second-session is required for restored")
    return restored(args)


if __name__ == "__main__":
    raise SystemExit(main())
