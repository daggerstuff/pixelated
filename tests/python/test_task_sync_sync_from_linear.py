from __future__ import annotations

import json
import sys
from typing import Any

from scripts.task_sync import sync_from_linear
from scripts.task_sync.sync_from_linear import can_reclaim_target, is_orphan_target, linear_team_key

LIVE_ID = "3f0c1f8e-0000-4000-8000-000000000001"
STALE_ID = "3f0c1f8e-0000-4000-8000-000000000002"
LINEAR_BY_ID: dict[str, dict[str, Any]] = {LIVE_ID: {"id": LIVE_ID}}


def _target(
    *,
    linear: str | None,
    identifier: str | None = None,
    state: str = "open",
    target_id: str = "PIX-1",
) -> dict[str, Any]:
    metadata: dict[str, str] = {}
    if linear:
        metadata["linear"] = linear
    if identifier:
        metadata["linear-id"] = identifier
    return {
        "target_id": target_id,
        "title": "A synced issue",
        "body": "",
        "state": state,
        "metadata": metadata,
    }


def test_linear_team_key_reads_the_identifier_prefix() -> None:
    assert linear_team_key("PIX-5314") == "PIX"
    assert linear_team_key("pix-12") == "PIX"
    assert linear_team_key(None) == ""
    assert linear_team_key("") == ""


def test_target_with_a_live_linear_id_is_not_an_orphan() -> None:
    target = _target(linear=LIVE_ID)

    assert not is_orphan_target("jira", target, linear_by_id=LINEAR_BY_ID, reclaimed_targets=set())


def test_target_with_a_deleted_linear_id_is_an_orphan() -> None:
    target = _target(linear=STALE_ID)

    assert is_orphan_target("jira", target, linear_by_id=LINEAR_BY_ID, reclaimed_targets=set())


def test_already_closed_target_is_not_reclosed() -> None:
    target = _target(linear=STALE_ID, state="Closed")

    assert not is_orphan_target("jira", target, linear_by_id=LINEAR_BY_ID, reclaimed_targets=set())


def test_reclaimed_target_is_not_an_orphan() -> None:
    target = _target(linear=STALE_ID, target_id="PIX-9")

    assert not is_orphan_target(
        "jira",
        target,
        linear_by_id=LINEAR_BY_ID,
        reclaimed_targets={("jira", "PIX-9")},
    )


def test_team_scoped_run_skips_another_teams_target() -> None:
    target = _target(linear=STALE_ID, identifier="ABC-7")

    assert not is_orphan_target(
        "jira",
        target,
        linear_by_id=LINEAR_BY_ID,
        reclaimed_targets=set(),
        team_scope="PIX",
    )


def test_team_scoped_run_closes_its_own_team_target() -> None:
    target = _target(linear=STALE_ID, identifier="PIX-7")

    assert is_orphan_target(
        "jira",
        target,
        linear_by_id=LINEAR_BY_ID,
        reclaimed_targets=set(),
        team_scope="PIX",
    )


def test_team_scoped_run_skips_target_without_team_attribution() -> None:
    target = _target(linear=STALE_ID)

    assert not is_orphan_target(
        "jira",
        target,
        linear_by_id=LINEAR_BY_ID,
        reclaimed_targets=set(),
        team_scope="PIX",
    )


def test_can_reclaim_target_requires_matching_team_attribution() -> None:
    assert can_reclaim_target(_target(linear=STALE_ID, identifier="ABC-7"))
    assert can_reclaim_target(_target(linear=STALE_ID, identifier="PIX-7"), team_scope="PIX")
    assert not can_reclaim_target(_target(linear=STALE_ID, identifier="ABC-7"), team_scope="PIX")
    assert not can_reclaim_target(_target(linear=STALE_ID), team_scope="PIX")


def _linear_issue(issue_id: str, identifier: str, title: str) -> dict[str, Any]:
    return {
        "id": issue_id,
        "identifier": identifier,
        "title": title,
        "description": "body",
        "priority": 2,
        "url": f"https://linear.app/pix/{identifier}",
        "labels": {"nodes": []},
        "state": {"name": "Todo"},
    }


def _jira_issue(key: str, summary: str, marker: str) -> dict[str, Any]:
    return {
        "key": key,
        "fields": {
            "summary": summary,
            "description": (
                "body\n\n<!-- pixelated-sync\nkey: k\nstatus: open\n"
                f"source-provider: linear\nsource-id: OLD\nlinear-url: u\n{marker}\n-->"
            ),
            "status": {"name": "To Do"},
        },
    }


def _run_plan(
    monkeypatch,
    tmp_path,
    *,
    linear: list[dict[str, Any]],
    jira: list[dict[str, Any]],
    team: str = "",
) -> list[dict[str, Any]]:
    monkeypatch.setattr(sync_from_linear, "SYNC_LINEAR_TEAM", team)
    monkeypatch.setattr(sync_from_linear, "SYNC_PROVIDERS", {"jira"})
    monkeypatch.setattr(sync_from_linear, "LINEAR_TOKEN", "test-token")
    monkeypatch.setattr(sync_from_linear, "fetch_all_linear_issues", lambda: linear)
    monkeypatch.setattr(sync_from_linear, "export_jira_issues", lambda: jira)
    monkeypatch.setenv("GITHUB_OWNER", "owner")
    monkeypatch.setenv("GITHUB_REPO", "repo")
    monkeypatch.setattr(sys, "argv", ["sync_from_linear.py", "--dump-plan"])
    monkeypatch.chdir(tmp_path)

    sync_from_linear.main()

    return json.loads((tmp_path / "sync-plan.json").read_text(encoding="utf-8"))


def test_team_scoped_plan_does_not_reclaim_another_teams_target(monkeypatch, tmp_path) -> None:
    plan = _run_plan(
        monkeypatch,
        tmp_path,
        linear=[_linear_issue("LID-PIX", "PIX-1", "Fix the widget")],
        jira=[_jira_issue("JIRA-1", "Fix the widget", "linear-id: ABC-9\nlinear: STALE-UUID")],
        team="PIX",
    )

    assert not [action for action in plan if action.get("target_id") == "JIRA-1"]


def test_team_scoped_plan_reclaims_its_own_team_target(monkeypatch, tmp_path) -> None:
    plan = _run_plan(
        monkeypatch,
        tmp_path,
        linear=[_linear_issue("LID-PIX", "PIX-1", "Fix the widget")],
        jira=[_jira_issue("JIRA-1", "Fix the widget", "linear-id: PIX-7\nlinear: STALE-UUID")],
        team="PIX",
    )

    updates = [action for action in plan if action.get("target_id") == "JIRA-1"]
    assert len(updates) == 1
    assert updates[0]["action"] == "update"
    assert "linear: LID-PIX" in updates[0]["body"]
    assert not any(action.get("is_orphan") for action in plan)


def test_reclaimed_target_is_reserved_for_one_linear_issue(monkeypatch, tmp_path) -> None:
    plan = _run_plan(
        monkeypatch,
        tmp_path,
        linear=[
            _linear_issue("LID-A", "PIX-1", "Duplicate title"),
            _linear_issue("LID-B", "PIX-2", "Duplicate title"),
        ],
        jira=[_jira_issue("JIRA-1", "Duplicate title", "linear-id: PIX-9\nlinear: STALE-UUID")],
    )

    updates = [action for action in plan if action.get("target_id") == "JIRA-1"]
    creates = [action for action in plan if action["action"] == "create"]

    assert len(updates) == 1
    assert len(creates) == 1


def test_live_metadata_mapping_beats_a_title_match(monkeypatch, tmp_path) -> None:
    plan = _run_plan(
        monkeypatch,
        tmp_path,
        linear=[
            _linear_issue("LID-A", "PIX-1", "Shared title"),
            _linear_issue("LID-B", "PIX-2", "Shared title"),
        ],
        jira=[
            _jira_issue("JIRA-1", "Shared title", "linear-id: PIX-2\nlinear: LID-B"),
            _jira_issue("JIRA-2", "Shared title", "linear-id: PIX-1"),
        ],
    )

    updates = {action["target_id"]: action for action in plan if action["action"] == "update"}

    assert set(updates) == {"JIRA-1", "JIRA-2"}
    assert "linear: LID-B" in updates["JIRA-1"]["body"]
    assert "linear: LID-A" in updates["JIRA-2"]["body"]
    assert not [action for action in plan if action["action"] == "create"]
