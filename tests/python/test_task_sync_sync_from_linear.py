from __future__ import annotations

from typing import Any

from scripts.task_sync.sync_from_linear import is_orphan_target, linear_team_key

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
