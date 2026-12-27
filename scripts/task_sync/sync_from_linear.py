#!/usr/bin/env python3
"""
Sync from Linear (Source of Truth) to:
  - GitHub Issues
  - Jira Issues
  - Asana Tasks
  - GitLab Issues

Ensures NO duplicates are created (matching by ID and title similarity).
Updates existing issues to keep them in sync.
Cleans up target issues pointing to deleted/non-existent Linear IDs.
Ensures the pixelated-sync metadata is present to prevent feedback loops.
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.parse
import urllib.request
from typing import Any

from dotenv import load_dotenv

# Add the repository root to Python path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))

from scripts.task_sync.provider_bridge import (
    apply_asana_action,
    apply_github_action,
    apply_jira_action,
    export_asana_tasks,
    export_github_issues,
    export_jira_issues,
)


def _resolve_env_config() -> tuple[str | None, str, set[str]]:
    linear_token = os.environ.get("LINEAR_API_KEY") or os.environ.get("LINEAR_TOKEN")
    team = os.environ.get("SYNC_LINEAR_TEAM", "").strip()
    providers = {
        p.strip().lower() for p in os.environ.get("SYNC_PROVIDERS", "github,jira,asana,gitlab").split(",") if p.strip()
    }
    return linear_token, team, providers


LINEAR_API = "https://api.linear.app/graphql"
REPO = "daggerstuff/pixelated"

# Scope controls. Defaults preserve the historical behaviour (every team,
# every provider), so an unset env means "sync everything".
LINEAR_TOKEN, SYNC_LINEAR_TEAM, SYNC_PROVIDERS = _resolve_env_config()


def apply_github_repo_defaults() -> None:
    if not REPO or "/" not in REPO:
        return
    owner, repo_name = REPO.split("/", 1)
    os.environ.setdefault("GITHUB_OWNER", owner)
    os.environ.setdefault("GITHUB_REPO", repo_name)


SYNC_BLOCK_START = "<!-- pixelated-sync"
SYNC_BLOCK_END = "-->"

# ---------------------------------------------------------------------------
# Utility Functions
# ---------------------------------------------------------------------------


def slugify(title: str) -> str:
    t = title.lower()
    t = re.sub(r"[^a-z0-9\s-]", "", t)
    t = re.sub(r"[\s-]+", "-", t)
    return t.strip("-")


_JIRA_STATUS_CATEGORY = {
    "backlog": "To Do",
    "triage": "To Do",
    "open": "To Do",
    "review": "In Progress",
    "in_progress": "In Progress",
    "closed": "done",
}


def _status_equivalent(jira_normalized: str, linear_normalized: str) -> bool:
    """True when both states map to the same Jira status category."""
    return _JIRA_STATUS_CATEGORY.get(jira_normalized) == _JIRA_STATUS_CATEGORY.get(linear_normalized)


def _normalize_body(body: str) -> str:
    """Collapse whitespace so an ADF round-trip does not look like an edit."""
    return " ".join((body or "").split())


def clean_title(title: str) -> str:
    if not title:
        return ""
    t = title.lower()
    t = re.sub(r"[^a-z0-9\s]", "", t)
    return " ".join(t.split())


def extract_sync_metadata(body: str) -> dict[str, str]:
    if not body or SYNC_BLOCK_START not in body:
        return {}
    _, _, after = body.partition(SYNC_BLOCK_START)
    block_text, _, _ = after.partition(SYNC_BLOCK_END)
    metadata = {}
    for line in block_text.splitlines():
        match = re.match(r"(?im)^\s*(?P<key>[a-z0-9_-]+)\s*:\s*(?P<value>.+?)\s*$", line)
        if match:
            metadata[match.group("key").strip().lower()] = match.group("value").strip()
    return metadata


def task_body_without_sync_block(body: str) -> str:
    if not body or SYNC_BLOCK_START not in body:
        return (body or "").strip()
    lines = []
    in_block = False
    for line in body.splitlines():
        stripped = line.strip()
        if stripped.startswith(SYNC_BLOCK_START):
            in_block = True
            continue
        if in_block and stripped == SYNC_BLOCK_END:
            in_block = False
            continue
        if not in_block:
            lines.append(line)
    return "\n".join(lines).strip()


def normalize_linear_state(state_name: str) -> str:
    s = state_name.lower()
    if "backlog" in s:
        return "backlog"
    if "triage" in s:
        return "triage"
    if "progress" in s or "active" in s:
        return "in_progress"
    if "review" in s:
        return "review"
    if s in ("done", "closed", "canceled", "cancelled", "duplicate"):
        return "closed"
    return "open"


def get_priority_label(priority: int) -> str:
    return {0: "urgent", 1: "high", 2: "medium", 3: "low", 4: "none"}.get(priority, "none")


def get_linear_labels(issue: dict[str, Any]) -> list[str]:
    """Extract label names from a Linear issue node."""
    label_nodes = issue.get("labels", {}).get("nodes") or []
    return [str(n.get("name") or "").strip() for n in label_nodes if n.get("name")]


def linear_team_key(identifier: str | None) -> str:
    """Team key of a Linear identifier such as ``PIX-5314`` (empty if unknown)."""
    if not identifier or "-" not in identifier:
        return ""
    return identifier.split("-", 1)[0].strip().upper()


def can_reclaim_target(target: dict[str, Any], *, team_scope: str = "") -> bool:
    """Whether a title match may adopt this target.

    A team-scoped run only fetched the selected team's issues, so a target
    attributed to another team is not evidence of a stale mapping; adopting
    it would overwrite that team's issue.
    """
    if not team_scope:
        return True
    return linear_team_key(target["metadata"].get("linear-id")) == team_scope.upper()


# ---------------------------------------------------------------------------
# Linear Client
# ---------------------------------------------------------------------------


def _gql(query: str, variables: dict[str, Any] | None = None) -> dict[str, Any]:
    payload = json.dumps({"query": query, "variables": variables or {}}).encode()
    req = urllib.request.Request(
        LINEAR_API,
        data=payload,
        headers={"Authorization": LINEAR_TOKEN or "", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        result: dict[str, Any] = json.loads(resp.read())
        return result


def fetch_all_linear_issues() -> list[dict[str, Any]]:
    if SYNC_LINEAR_TEAM:
        print(f"Fetching live Linear issues for team {SYNC_LINEAR_TEAM}...")
    else:
        print("Fetching all live Linear issues (unfiltered)...")
    issues: list[dict[str, Any]] = []
    after = None
    while True:
        data = _gql(
            """
query($after: String, $teamKey: String) {
  issues(first: 250, after: $after, filter: { team: { key: { eq: $teamKey } } }) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      identifier
      title
      description
      priority
      url
      labels { nodes { name } }
      state { name }
    }
  }
}""",
            {"after": after, "teamKey": SYNC_LINEAR_TEAM or None},
        )
        nodes = data["data"]["issues"]["nodes"]
        page_info = data["data"]["issues"]["pageInfo"]
        issues.extend(nodes)
        if not page_info["hasNextPage"]:
            break
        after = page_info["endCursor"]
    print(f"  → Found {len(issues)} active Linear issues.")
    return issues


# ---------------------------------------------------------------------------
# GitLab Provider
# ---------------------------------------------------------------------------


def fetch_gitlab_issues() -> list[dict[str, Any]]:
    token = os.environ.get("GITLAB_TOKEN")
    if not token:
        print("Warning: GITLAB_TOKEN not set. Skipping GitLab export.")
        return []

    print("Fetching GitLab issues...")
    headers = {"PRIVATE-TOKEN": token}
    issues: list[dict[str, Any]] = []
    page = 1
    while True:
        url = f"https://gitlab.com/api/v4/projects/pixelgroupies%2Fpixelated/issues?state=all&per_page=100&page={page}"
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = json.loads(resp.read())
                if not data:
                    break
                issues.extend(data)
                if len(data) < 100:
                    break
                page += 1
        except Exception as e:
            print(f"Error fetching GitLab issues: {e}")
            break
    print(f"  → Found {len(issues)} GitLab issues.")
    return issues


def apply_gitlab_action(action: dict[str, Any]) -> str | None:
    token = os.environ.get("GITLAB_TOKEN")
    if not token:
        return None

    headers = {"PRIVATE-TOKEN": token, "Content-Type": "application/json"}
    action_type = action.get("action")
    target_id = action.get("target_id")  # Issue iid

    payload = {
        "title": action.get("title"),
        "description": action.get("body"),
    }

    if action.get("status") == "closed":
        payload["state_event"] = "close"
    else:
        payload["state_event"] = "reopen"

    if action_type == "create":
        url = "https://gitlab.com/api/v4/projects/pixelgroupies%2Fpixelated/issues"
        method = "POST"
    else:
        url = f"https://gitlab.com/api/v4/projects/pixelgroupies%2Fpixelated/issues/{target_id}"
        method = "PUT"

    try:
        req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=30) as resp:
            res_data = json.loads(resp.read())
            return str(res_data.get("iid"))
    except Exception as e:
        print(f"Error applying GitLab action: {e}")
        return None


# ---------------------------------------------------------------------------
# Sync Logic
# ---------------------------------------------------------------------------


def build_sync_metadata_block(
    sync_key: str, status: str, linear_issue: dict[str, Any], provider_ids: dict[str, str]
) -> str:
    lines = [
        SYNC_BLOCK_START,
        f"key: {sync_key}",
        f"status: {status}",
        "source-provider: linear",
        f"source-id: {linear_issue['id']}",
        f"linear-url: {linear_issue['url']}",
        f"linear-id: {linear_issue['identifier']}",
    ]
    # Add all provider mappings
    all_mappings = dict(provider_ids)
    all_mappings["linear"] = linear_issue["id"]
    for prov, p_id in sorted(all_mappings.items()):
        if p_id:
            lines.append(f"{prov}: {p_id}")
    lines.append(SYNC_BLOCK_END)
    return "\n".join(lines)


def is_orphan_target(
    prov: str,
    target: dict[str, Any],
    *,
    linear_by_id: dict[str, dict[str, Any]],
    reclaimed_targets: set[tuple[str, str]],
    team_scope: str = "",
) -> bool:
    """Whether a target points at a Linear issue that no longer exists.

    A team-scoped Linear fetch only proves that the selected team's issues
    exist, so a target attributed to another team (by the team key in its
    ``linear-id`` marker) is never closed from a scoped run. A target
    reclaimed by title matching in this run has already been re-linked, and
    its update repairs the stale marker, so it is not an orphan either.
    """
    mapped_lid = target["metadata"].get("linear")
    if not mapped_lid or mapped_lid in linear_by_id:
        return False
    if target["state"].lower() in ("closed", "done", "canceled"):
        return False
    if (prov, target["target_id"]) in reclaimed_targets:
        return False
    if team_scope:
        return linear_team_key(target["metadata"].get("linear-id")) == team_scope.upper()
    return True


def main() -> None:  # noqa: PLR0912, PLR0915
    apply_github_repo_defaults()
    apply_mode = "--apply" in sys.argv
    print("=== Syncing from Linear (Source of Truth) ===")
    print(f"Mode: {'APPLY' if apply_mode else 'DRY RUN'}\n")

    if not LINEAR_TOKEN:
        print("ERROR: LINEAR_API_KEY or LINEAR_TOKEN not set.", file=sys.stderr)
        sys.exit(1)

    linear_issues = fetch_all_linear_issues()
    linear_by_id = {li["id"]: li for li in linear_issues}

    # -----------------------------------------------------------------------
    # 1. Fetch from other platforms
    # -----------------------------------------------------------------------
    providers_data = {}

    # GitHub
    if "github" in SYNC_PROVIDERS:
        try:
            providers_data["github"] = export_github_issues()
        except Exception as e:
            print(f"Warning: GitHub export failed: {e}")
            providers_data["github"] = []

    # Jira
    if "jira" in SYNC_PROVIDERS:
        try:
            providers_data["jira"] = export_jira_issues()
        except Exception as e:
            print(f"Warning: Jira export failed: {e}")
            providers_data["jira"] = []

    # Asana
    if "asana" in SYNC_PROVIDERS:
        try:
            providers_data["asana"] = export_asana_tasks()
        except Exception as e:
            print(f"Warning: Asana export failed: {e}")
            providers_data["asana"] = []

    # GitLab
    if "gitlab" in SYNC_PROVIDERS:
        providers_data["gitlab"] = fetch_gitlab_issues()

    # -----------------------------------------------------------------------
    # 2. Reconcile and match
    # -----------------------------------------------------------------------
    print("\nReconciling mappings...")

    # Target maps: provider -> list of normalized issues
    # Normalized structure: { id, target_id (number/key/gid), title, body, state, metadata }
    target_issues = {}
    for prov, raw_list in providers_data.items():
        normalized_list = []
        for raw in raw_list:
            if prov == "github":
                body = raw.get("body") or ""
                meta = extract_sync_metadata(body)
                normalized_list.append(
                    {
                        "target_id": str(raw["number"]),
                        "title": raw["title"],
                        "body": body,
                        "state": raw["state"],
                        "metadata": meta,
                    }
                )
            elif prov == "jira":
                desc = raw.get("fields", {}).get("description", "")
                if isinstance(desc, dict):
                    # Convert Jira ADF structure back to text if needed, but provider_bridge exports text or we extract
                    desc_text = ""
                    # If ADF, we extract text content
                    content = desc.get("content", [])
                    paragraphs = []
                    for node in content:
                        text_nodes = [t.get("text", "") for t in node.get("content", []) if t.get("type") == "text"]
                        paragraphs.append("".join(text_nodes))
                    desc_text = "\n\n".join(paragraphs)
                else:
                    desc_text = str(desc or "")
                meta = extract_sync_metadata(desc_text)
                normalized_list.append(
                    {
                        "target_id": raw["key"],
                        "title": raw.get("fields", {}).get("summary", ""),
                        "body": desc_text,
                        "state": raw.get("fields", {}).get("status", {}).get("name", ""),
                        "metadata": meta,
                    }
                )
            elif prov == "asana":
                notes = raw.get("notes") or ""
                meta = extract_sync_metadata(notes)
                normalized_list.append(
                    {
                        "target_id": raw["gid"],
                        "title": raw["name"],
                        "body": notes,
                        "state": "closed" if raw.get("completed") else "open",
                        "metadata": meta,
                    }
                )
            elif prov == "gitlab":
                desc = raw.get("description") or ""
                meta = extract_sync_metadata(desc)
                normalized_list.append(
                    {
                        "target_id": str(raw["iid"]),
                        "title": raw["title"],
                        "body": desc,
                        "state": raw["state"],
                        "metadata": meta,
                    }
                )
        target_issues[prov] = normalized_list

    # Match each Linear issue to target issues
    actions = []
    reclaimed_targets: set[tuple[str, str]] = set()
    title_matched_targets: set[tuple[str, str]] = set()
    # A live stored UUID is authoritative: reserve those targets before any
    # title matching so an earlier issue cannot adopt one by title.
    metadata_owner: dict[tuple[str, str], str] = {}
    for prov, normalized_list in target_issues.items():
        for t in normalized_list:
            owner_lid = t["metadata"].get("linear")
            if owner_lid and owner_lid in linear_by_id:
                metadata_owner[(prov, t["target_id"])] = owner_lid

    for li in linear_issues:
        lid = li["id"]
        li_title = li["title"]
        li_clean = clean_title(li_title)
        li_state = normalize_linear_state(li["state"]["name"])
        li_priority = get_priority_label(li["priority"])
        li_labels = get_linear_labels(li)

        # Build base sync metadata fields
        sync_key = slugify(li_title)

        # Find matches on each platform
        provider_matches = {}
        for prov, normalized_list in target_issues.items():
            match = None
            # A. Match by metadata ID
            for t in normalized_list:
                if t["metadata"].get("linear") == lid:
                    match = t
                    break
            # B. Match by title similarity if no metadata ID mapping exists, or
            #    if the stored Linear UUID is stale (Linear reshuffles identifiers
            #    after re-imports, leaving markers pointing at vanished issues).
            if not match:
                for t in normalized_list:
                    key = (prov, t["target_id"])
                    if key in title_matched_targets:
                        continue
                    owner = metadata_owner.get(key)
                    if owner is not None and owner != lid:
                        continue
                    target_lid = t["metadata"].get("linear")
                    stale = bool(target_lid) and target_lid not in linear_by_id
                    if (
                        (not target_lid or stale)
                        and can_reclaim_target(t, team_scope=SYNC_LINEAR_TEAM)
                        and clean_title(t["title"]) == li_clean
                        and len(li_clean) > 5
                    ):
                        match = t
                        title_matched_targets.add(key)
                        if stale:
                            reclaimed_targets.add(key)
                        break
            if match:
                provider_matches[prov] = match

        # Build known provider IDs map
        provider_ids = {}
        for prov, match in provider_matches.items():
            provider_ids[prov] = match["target_id"]

        # Generate action for each provider
        for prov in target_issues:
            # Check if this provider has credentials / is enabled
            if prov == "gitlab" and not os.environ.get("GITLAB_TOKEN"):
                continue
            if prov == "asana" and not any(
                os.environ.get(k) for k in ["ASANA_API_KEY", "ASANA_TOKEN", "ASANA_ACCESS_TOKEN", "ASANA_PAT"]
            ):
                continue

            match = provider_matches.get(prov)

            # Format the body
            clean_body = task_body_without_sync_block(li["description"] or "")
            metadata_block = build_sync_metadata_block(sync_key, li_state, li, provider_ids)
            body_with_meta = f"{clean_body}\n\n{metadata_block}"

            action = None
            if not match:
                action = {
                    "provider": prov,
                    "action": "create",
                    "sync_key": sync_key,
                    "title": li_title,
                    "body": body_with_meta,
                    "status": li_state,
                    "priority_label": li_priority,
                    "labels": li_labels,
                    "linear_id": lid,
                }
            else:
                # Check if we need to update
                needs_update = False

                # Check title difference
                if match["title"].strip() != li_title.strip():
                    needs_update = True

                # Check body difference (ignoring whitespaces/newlines)
                match_clean_body = task_body_without_sync_block(match["body"])
                # Jira's ADF round-trip collapses some blank lines, so a raw
                # comparison never converges: each write produces a body that
                # reads as "changed" on the next run. Compare normalized text.
                if _normalize_body(clean_body) != _normalize_body(match_clean_body):
                    needs_update = True

                # Check state difference. Jira has a different status vocabulary
                # (In Progress, To Do, Testing, Idea), so compare the category
                # each side maps to rather than the raw state name.
                match_status = normalize_linear_state(match["state"])
                if _status_equivalent(match_status, li_state):
                    pass
                elif match_status != li_state:
                    needs_update = True

                # Check metadata block completeness
                if not match["metadata"].get("linear") or match["metadata"].get("key") != sync_key:
                    needs_update = True

                # A reclaimed title match carries a stale Linear UUID; rewrite
                # its marker even when every visible field already matches.
                if (prov, match["target_id"]) in reclaimed_targets:
                    needs_update = True

                if needs_update:
                    action = {
                        "provider": prov,
                        "action": "update",
                        "target_id": match["target_id"],
                        "sync_key": sync_key,
                        "title": li_title,
                        "body": body_with_meta,
                        "status": li_state,
                        "priority_label": li_priority,
                        "labels": li_labels,
                        "linear_id": lid,
                    }
            if action:
                actions.append(action)

    # -----------------------------------------------------------------------
    # 3. Handle Orphans (Target issues pointing to non-existent/deleted Linear IDs)
    # -----------------------------------------------------------------------
    for prov, normalized_list in target_issues.items():
        if prov == "gitlab" and not os.environ.get("GITLAB_TOKEN"):
            continue
        if prov == "asana" and not any(
            os.environ.get(k) for k in ["ASANA_API_KEY", "ASANA_TOKEN", "ASANA_ACCESS_TOKEN", "ASANA_PAT"]
        ):
            continue

        for t in normalized_list:
            if not is_orphan_target(
                prov,
                t,
                linear_by_id=linear_by_id,
                reclaimed_targets=reclaimed_targets,
                team_scope=SYNC_LINEAR_TEAM,
            ):
                continue
            actions.append(
                {
                    "provider": prov,
                    "action": "update",
                    "target_id": t["target_id"],
                    "sync_key": t["metadata"].get("key", slugify(t["title"])),
                    "title": t["title"],
                    "body": t["body"],
                    "status": "closed",
                    "priority_label": "none",
                    "labels": [],
                    "linear_id": t["metadata"]["linear"],
                    "is_orphan": True,
                }
            )

    # Summary
    print("\nSync plan summary:")
    creates = [a for a in actions if a["action"] == "create"]
    updates = [a for a in actions if a["action"] == "update" and not a.get("is_orphan")]
    orphans = [a for a in actions if a.get("is_orphan")]

    print(f"  To CREATE: {len(creates)}")
    print(f"  To UPDATE: {len(updates)}")
    print(f"  To CLOSE (stale orphans): {len(orphans)}")

    if "--dump-plan" in sys.argv:
        dump_path = os.environ.get("SYNC_PLAN_DUMP", "sync-plan.json")
        with open(dump_path, "w", encoding="utf-8") as fh:
            json.dump(actions, fh, indent=2, ensure_ascii=False)
        print(f"  Plan written to {dump_path}")

    # Detail by provider
    for prov in target_issues:
        prov_actions = [a for a in actions if a["provider"] == prov]
        p_creates = len([a for a in prov_actions if a["action"] == "create"])
        p_updates = len([a for a in prov_actions if a["action"] == "update" and not a.get("is_orphan")])
        p_orphans = len([a for a in prov_actions if a.get("is_orphan")])
        print(f"    - {prov.upper()}: {p_creates} creates, {p_updates} updates, {p_orphans} closes")

    if not apply_mode:
        print("\nDry run complete. Use --apply to execute the sync.")
        return

    # -----------------------------------------------------------------------
    # 4. Execute Actions
    # -----------------------------------------------------------------------
    print("\nExecuting sync...")
    success_count = fail_count = 0

    for a in actions:
        prov = a["provider"]
        act = a["action"]
        sync_key = a["sync_key"]

        label_orphan = " [Orphan]" if a.get("is_orphan") else ""
        print(f"  [{prov.upper()}] Running {act}{label_orphan} for '{sync_key}'...", end="", flush=True)

        ok = False
        try:
            if prov == "github":
                res = apply_github_action(a)
                ok = bool(res.get("id") or res.get("number"))
            elif prov == "jira":
                res = apply_jira_action(a)
                ok = bool(res.get("key") or res.get("id"))
            elif prov == "asana":
                res = apply_asana_action(a)
                ok = bool(res.get("gid"))
            elif prov == "gitlab":
                gitlab_res = apply_gitlab_action(a)
                ok = bool(gitlab_res)
        except Exception as e:
            print(f" Exception: {e}")
            fail_count += 1
            continue

        if ok:
            print(" SUCCESS")
            success_count += 1
        else:
            print(" FAILED")
            fail_count += 1

    print(f"\nSync complete. Success: {success_count}, Failed: {fail_count}")


if __name__ == "__main__":
    load_dotenv()
    LINEAR_TOKEN, SYNC_LINEAR_TEAM, SYNC_PROVIDERS = _resolve_env_config()
    main()
