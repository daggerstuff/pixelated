#!/usr/bin/env python3
"""Backfill Linear detail fields onto their Jira mirrors.

Linear is the source of truth. For every live Pixelated issue that has a Jira
mirror, copy the detail fields Jira can represent:

  Due Date      -> duedate
  Estimate      -> customfield_10016 (Story point estimate)
  Parent        -> parent (when both sides are subtasks)
  Blocked by    -> Blocks link (inward: is blocked by)
  Related to    -> Relates link
  Project       -> Epic (existing epic with the same name, else created)
  Cycle         -> Sprint on the PIX Scrum board
  Labels        -> labels (normalized; Jira rejects whitespace)
  Assignee      -> mapped account id

Milestones and Initiatives have no Jira field; they are appended to the
description so nothing is lost.

Usage: --apply to write, otherwise dry-run.
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.parse
import urllib.request
from collections.abc import Iterator
from typing import Any

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))

from scripts.task_sync import provider_bridge as pb

LINEAR_API = "https://api.linear.app/graphql"
TOKEN = os.environ.get("LINEAR_API_KEY") or os.environ.get("LINEAR_TOKEN")

ASSIGNEE_MAP = {
    "chad@pixelatedempathy.com": "712020:3edf14fd-1a3d-46af-bebf-46771a92b4fb",
}

STORY_POINTS = "customfield_10016"
EPIC_LINK = "customfield_10014"  # legacy epic link, may be unused on team-managed
APPLY = "--apply" in sys.argv


def gql(query: str, variables: dict[str, Any] | None = None) -> dict[str, Any]:
    req = urllib.request.Request(
        LINEAR_API,
        data=json.dumps({"query": query, "variables": variables or {}}).encode(),
        headers={"Authorization": TOKEN or "", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        payload = json.loads(resp.read())
    if not isinstance(payload, dict):
        raise RuntimeError("Linear GraphQL returned a non-object payload")
    return payload


def fetch_linear() -> list[dict[str, Any]]:
    issues: list[dict[str, Any]] = []
    after = None
    while True:
        data = gql(
            """
query($after: String) {
  issues(first: 250, after: $after, filter: {team: {key: {eq: "PIX"}}}) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier title description dueDate estimate
      priorityLabel
      labels { nodes { name } }
      assignee { email }
      project { name initiatives { nodes { name } } }
      projectMilestone { name }
      cycle { name startsAt endsAt }
      parent { identifier }
      relations { nodes { type relatedIssue { id identifier } } }
      inverseRelations { nodes { type issue { id identifier } } }
    }
  }
}""",
            {"after": after},
        )
        page = data["data"]["issues"]
        issues.extend(page["nodes"])
        if not page["pageInfo"]["hasNextPage"]:
            break
        after = page["pageInfo"]["endCursor"]
    return issues


def jira_headers() -> tuple[str, dict[str, str]]:
    site = pb.resolve_jira_site_url()
    headers = pb.build_jira_auth_header(pb.resolve_jira_user(), pb.resolve_jira_token())
    return site, headers


def fetch_jira(site: str, headers: dict[str, str], types: dict[str, str] | None = None) -> dict[str, str]:
    """Map linear uuid -> jira issue key, filling `types` (key -> issue type)."""
    by_uuid: dict[str, str] = {}
    token = None
    while True:
        params = {
            "jql": "project = PIX ORDER BY created ASC",
            "fields": "summary,description,duedate,labels,parent,issuelinks,customfield_10016,assignee,issuetype",
            "maxResults": "100",
        }
        if token:
            params["nextPageToken"] = token
        url = f"{site}/rest/api/3/search/jql?{urllib.parse.urlencode(params)}"
        payload = pb._json_request("GET", url, headers=headers)
        for issue in payload.get("issues", []):
            desc = issue["fields"].get("description")
            text = ""
            if isinstance(desc, dict):
                for node in desc.get("content", []):
                    for leaf in node.get("content", []):
                        if leaf.get("type") == "text":
                            text += leaf.get("text", "") + "\n"
            match = re.search(r"^linear:\s*([0-9a-f-]{36})", text, re.M)
            if match:
                by_uuid[match.group(1)] = issue["key"]
            if types is not None:
                types[issue["key"]] = (issue["fields"].get("issuetype") or {}).get("name", "")
        if payload.get("isLast") or not payload.get("nextPageToken"):
            break
        token = payload["nextPageToken"]
    return by_uuid


def ensure_epic(site: str, headers: dict[str, str], name: str, cache: dict[str, str]) -> str | None:
    if name in cache:
        return cache[name]
    jql = f'project = PIX AND issuetype = Epic AND summary ~ "{name}"'
    url = (
        f"{site}/rest/api/3/search/jql?{urllib.parse.urlencode({'jql': jql, 'fields': 'summary', 'maxResults': '20'})}"
    )
    found = pb._json_request("GET", url, headers=headers).get("issues", [])
    for issue in found:
        if issue["fields"].get("summary", "").strip().lower() == name.strip().lower():
            key = issue.get("key")
            if isinstance(key, str):
                cache[name] = key
                return key
    if not APPLY:
        cache[name] = "<new>"
        return None
    created = pb._json_request(
        "POST",
        f"{site}/rest/api/3/issue",
        headers=headers,
        payload={
            "fields": {
                "project": {"key": "PIX"},
                "issuetype": {"name": "Epic"},
                "summary": name,
                "description": pb.jira_adf_document(f'Mirrored from the Linear project "{name}".'),
            }
        },
    )
    key = created.get("key")
    if not isinstance(key, str):
        raise RuntimeError(f"Jira returned no key for the new epic {name!r}")
    cache[name] = key
    return key


def ensure_sprints(site: str, headers: dict[str, str], board_id: int) -> dict[str, int]:
    """Create sprints from Linear cycles, keyed by name."""
    existing: dict[str, int] = {}
    start = 0
    while True:
        url = f"{site}/rest/agile/1.0/board/{board_id}/sprint?startAt={start}&maxResults=50"
        payload = pb._json_request("GET", url, headers=headers)
        for sprint in payload.get("values", []):
            existing[sprint["name"]] = sprint["id"]
        if payload.get("isLast", True):
            break
        start += 50
    return existing


def sync_cycles(ctx: Ctx, linear: list[dict[str, Any]]) -> dict[str, int]:
    """Create one sprint per Linear cycle and return name -> sprint id."""
    sprints = ensure_sprints(ctx.site, ctx.headers, ctx.board_id)
    cycles: dict[str, tuple[str, str]] = {}
    for li in linear:
        cycle = li.get("cycle") or {}
        name = cycle.get("name")
        if not name:
            continue
        starts, ends = cycle.get("startsAt") or "", cycle.get("endsAt") or ""
        prev = cycles.get(name, ("9999", "0000"))
        cycles[name] = (min(prev[0], starts) if starts else prev[0], max(prev[1], ends) if ends else prev[1])
    for name, (starts, ends) in cycles.items():
        if name in sprints:
            continue
        if not APPLY:
            print(f"  [dry] would create sprint {name!r}")
            continue
        sprint_id = create_sprint(ctx, name, starts, ends)
        if sprint_id:
            sprints[name] = sprint_id
    return sprints


def assign_sprint(ctx: Ctx, key: str, sprint_id: int) -> None:
    pb._json_request(
        "POST",
        f"{ctx.site}/rest/agile/1.0/sprint/{sprint_id}/issue",
        headers=ctx.headers,
        payload={"issues": [key]},
    )


class Ctx:
    def __init__(self, site: str, headers: dict[str, str], board_id: int) -> None:
        self.site = site
        self.headers = headers
        self.board_id = board_id
        self.epics: dict[str, str] = {}
        self.mirror: dict[str, str] = {}
        self.types: dict[str, str] = {}
        self.sprints: dict[str, int] = {}
        self.stats = {"fields": 0, "links": 0, "sprints": 0, "errors": 0}


def create_sprint(ctx: Ctx, name: str, start_date: str, end_date: str) -> int | None:
    body: dict[str, Any] = {"name": name, "originBoardId": ctx.board_id}
    if start_date and end_date:
        body["startDate"] = start_date
        body["endDate"] = end_date
    try:
        payload = pb._json_request(
            "POST", f"{ctx.site}/rest/agile/1.0/board/{ctx.board_id}/sprint", headers=ctx.headers, payload=body
        )
        sprint_id = payload.get("id")
        return sprint_id if isinstance(sprint_id, int) else None
    except Exception as exc:
        print(f"  ! sprint create failed for {name}: {exc}")
        return None


def adf_text(issue: dict[str, Any]) -> dict[str, Any]:
    document = pb.jira_adf_document(issue.get("description") or "")
    if not isinstance(document, dict):
        raise RuntimeError("jira_adf_document returned a non-object document")
    return document


def build_fields(ctx: Ctx, li: dict[str, Any], jira_key: str) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    if li.get("dueDate"):
        fields["duedate"] = li["dueDate"]
    if li.get("estimate") is not None:
        fields[STORY_POINTS] = li["estimate"]
    assignee = (li.get("assignee") or {}).get("email")
    if assignee and assignee in ASSIGNEE_MAP:
        fields["assignee"] = {"accountId": ASSIGNEE_MAP[assignee]}
    labels = [n["name"] for n in (li.get("labels") or {}).get("nodes", []) if n.get("name")]
    # Jira has no initiative or milestone field on this project (Epics cannot
    # nest and versions/components are unused), so both ride along as labels.
    for initiative in ((li.get("project") or {}).get("initiatives") or {}).get("nodes", []):
        name = initiative.get("name")
        if name:
            labels.append(f"initiative:{name}")
    milestone = (li.get("projectMilestone") or {}).get("name")
    if milestone:
        labels.append(f"milestone:{milestone}")
    if labels:
        fields["labels"] = pb._normalize_jira_labels(labels)

    # A Subtask may only parent to a same-project standard issue, never an Epic,
    # so its Linear parent ticket wins. Everything else parents to the Epic that
    # mirrors its Linear project.
    if ctx.types.get(jira_key) == "Subtask":
        linear_parent = (li.get("parent") or {}).get("identifier")
        parent_key = ctx.mirror.get(linear_parent or "")
        if parent_key:
            fields["parent"] = {"key": parent_key}
    else:
        project = (li.get("project") or {}).get("name")
        if project:
            epic_key = ensure_epic(ctx.site, ctx.headers, project, ctx.epics)
            if epic_key and epic_key != "<new>":
                fields["parent"] = {"key": epic_key}
    return fields


def iter_relations(li: dict[str, Any]) -> Iterator[tuple[str, str]]:
    """Yield (relation_type, other_linear_uuid) for both directions.

    Linear stores "X blocks Y" on X.relations and Y.inverseRelations, so the
    inverse side must be inverted to recover the real direction. UUIDs are
    yielded because the Jira mirror map is keyed by UUID, not identifier.
    """
    inverse = {"blocks": "blocked_by", "blocked_by": "blocks"}
    for rel in (li.get("relations") or {}).get("nodes", []):
        other = (rel.get("relatedIssue") or {}).get("id")
        rel_type = rel.get("type")
        if isinstance(other, str) and isinstance(rel_type, str):
            yield rel_type, other
    for rel in (li.get("inverseRelations") or {}).get("nodes", []):
        other = (rel.get("issue") or {}).get("id")
        rel_type = inverse.get(rel.get("type"), rel.get("type"))
        if isinstance(other, str) and isinstance(rel_type, str):
            yield rel_type, other


def apply_links(ctx: Ctx, li: dict[str, Any], key: str, mirror: dict[str, str]) -> None:
    for rel_type, other_id in iter_relations(li):
        if not isinstance(other_id, str) or other_id not in mirror:
            continue
        link_type = {"blocks": "Blocks", "blocked_by": "Blocks", "related": "Relates"}.get(str(rel_type))
        if not link_type:
            continue
        other_key = mirror[other_id]
        inward, outward = (key, other_key) if rel_type == "blocked_by" else (other_key, key)
        if APPLY:
            pb._json_request(
                "POST",
                f"{ctx.site}/rest/api/3/issueLink",
                headers=ctx.headers,
                payload={
                    "type": {"name": link_type},
                    "inwardIssue": {"key": inward},
                    "outwardIssue": {"key": outward},
                },
            )
        ctx.stats["links"] += 1


def main() -> None:
    if not TOKEN:
        sys.exit("LINEAR_API_KEY/LINEAR_TOKEN not set")
    site, headers = jira_headers()
    with open("/tmp/pix-board.json", encoding="utf-8") as fh:
        board_id = int(json.load(fh)["boardId"])

    print("fetching Linear...")
    linear = fetch_linear()
    print(f"  {len(linear)} live Pixelated issues")
    print("fetching Jira mirrors...")
    ctx = Ctx(site, headers, board_id)
    mirror = fetch_jira(site, headers, ctx.types)
    ctx.mirror = mirror
    print(f"  {len(mirror)} Jira issues carry a Linear marker")
    ctx.sprints = sync_cycles(ctx, linear)
    print(f"  {len(ctx.sprints)} sprints")

    planned = [li for li in linear if li["id"] in mirror]
    print(f"matched: {len(planned)}\n")

    for li in planned:
        key = mirror[li["id"]]
        try:
            fields = build_fields(ctx, li, key)
            if fields:
                if APPLY:
                    pb._json_request(
                        "PUT", f"{site}/rest/api/3/issue/{key}", headers=headers, payload={"fields": fields}
                    )
                ctx.stats["fields"] += 1
            cycle_name = (li.get("cycle") or {}).get("name")
            sprint_id = ctx.sprints.get(cycle_name or "")
            if sprint_id:
                if APPLY:
                    assign_sprint(ctx, key, sprint_id)
                ctx.stats["sprints"] += 1
            apply_links(ctx, li, key, mirror)
        except Exception as exc:
            ctx.stats["errors"] += 1
            print(f"  ! {key}: {exc}")

    print(f"\n{'APPLIED' if APPLY else 'DRY RUN'}: {ctx.stats}")


if __name__ == "__main__":
    main()
