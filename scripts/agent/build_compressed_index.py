#!/usr/bin/env python3
"""
Build the compressed skills index for low-token startup context.

What this script does:
- Scans `.agents/skills/*/SKILL.md`
- Extracts a concise summary and category per skill
- Writes `.agents/skills-index-compressed.json` with deterministic ordering
- Emits stable startup metadata for lazy-loading flows

Design goals:
- Repo-relative paths (no hardcoded absolute machine paths)
- Deterministic output (stable key ordering + fixed generation mode)
- Safe defaults when files are missing or partially populated
"""

from __future__ import annotations

import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def discover_repo_root() -> Path:
    """
    Resolve repository root robustly using this script location:
    <repo>/scripts/agent/build_compressed_index.py
    """
    return Path(__file__).resolve().parents[2]


REPO_ROOT = discover_repo_root()
AGENT_ROOT = REPO_ROOT / ".agents"
SKILLS_DIR = AGENT_ROOT / "skills"
COMPRESSED_INDEX = AGENT_ROOT / "skills-index-compressed.json"
GENERATOR = "pixelated/scripts/agent/build_compressed_index.py"
SCHEMA_VERSION = "2.0"

# Global user-level skill stores. Skills installed via `droid mcp add`,
# Factory's plugin installer, or `dotagents` land under
# `~/.agents/skills/` (canonical). `~/.factory/skills/` is a relay
# directory of symlinks pointing at the same canonical store.
GLOBAL_SKILLS_DIR = Path.home() / ".agents" / "skills"
GLOBAL_RELAY_DIR = Path.home() / ".factory" / "skills"


CATEGORY_PATTERNS: dict[str, str] = {
    # Workflow / orchestration skills (Droid Spec + Missions) MUST match
    # before any other category, so a skill named "droid-workflow" doesn't
    # fall through to `devops` (which also contains "workflow").
    "workflow": "droid-workflow,spec,mission,factory-mission",
    "frontend": "frontend,ui,ux,react,nextjs,tailwind,web-design,radix,wcag,accessibility",
    "backend": "backend,api,fastapi,nodejs,auth,service",
    "devops": "devops,ci,cd,docker,kubernetes,k8s,terraform,deploy,vercel,monorepo",
    "security": "security,audit,compliance,sast,hardening,xss,penetration,pentest",
    "testing": "test,testing,playwright,e2e,tdd,verification,debug",
    "ai": "ai,agent,rag,langchain,langgraph,ml,mlops,prompt,memory,vector",
    "data": "database,postgres,sql,nosql,analytics,observability,prometheus,grafana",
    "automation": "automation,orchestration,mcp,subagent,parallel,n8n,zapier",
    "documentation": "documentation,documenter,readme,mermaid,planning",
    "language": "python,typescript,javascript,bash,shell",
}


def guess_category(skill_name: str) -> str:
    name = skill_name.lower()
    for category, pattern in CATEGORY_PATTERNS.items():
        for pat in pattern.split(","):
            if pat and pat in name:
                return category
    return "general"


def strip_frontmatter(content: str) -> tuple[dict[str, str], str]:
    """
    Naive YAML frontmatter parser for simple key:value fields.
    Supports folded scalars (description: >) by joining indented continuation lines.
    Returns (frontmatter_dict, remaining_content).
    """
    if not content.startswith("---\n"):
        return {}, content

    match = re.match(r"^---\n(.*?)\n---\n?", content, flags=re.DOTALL)
    if not match:
        return {}, content

    raw = match.group(1)
    rest = content[match.end() :]

    data: dict[str, str] = {}
    lines = raw.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            i += 1
            continue
        key, value = stripped.split(":", 1)
        key = key.strip()
        value = value.strip()
        if value == ">":
            collected = []
            i += 1
            while i < len(lines):
                nxt = lines[i]
                if not nxt.strip():
                    i += 1
                    break
                if not nxt.startswith((" ", "\t")):
                    break
                collected.append(nxt.strip())
                i += 1
            data[key] = " ".join(collected).strip().strip('"').strip("'")
            continue
        data[key] = value.strip('"').strip("'")
        i += 1
    return data, rest


def extract_summary(skill_file: Path) -> tuple[str, dict[str, str]]:
    """
    Extract a one-line summary from SKILL.md with frontmatter preference.
    """
    if not skill_file.exists():
        return "No SKILL.md file found.", {}

    try:
        content = skill_file.read_text(encoding="utf-8")
    except Exception as exc:
        return f"Error reading SKILL.md: {exc}", {}

    frontmatter, body = strip_frontmatter(content)

    # 1) Prefer explicit description in frontmatter
    desc = frontmatter.get("description", "").strip()
    if desc:
        return truncate(desc, 140), frontmatter

    # 2) First meaningful non-heading, non-list line
    for line in body.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith(("#", "-", ">")):
            continue
        if len(s) < 20:
            continue
        return truncate(s, 140), frontmatter

    return "Skill content not yet documented.", frontmatter


def truncate(text: str, max_len: int) -> str:
    if len(text) <= max_len:
        return text
    return text[: max_len - 3].rstrip() + "..."


def stable_now_utc() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _iter_skill_dirs(source: Path, _dedupe: set[Path] | None = None) -> list[Path]:
    """Iterate skill directories under `source` following symlinks safely.

    Returns directories in name-sorted order. Symlinks and nested repos
    are resolved once and cached in `_dedupe` to prevent cycles. Hidden
    directories and package directories without a `SKILL.md` are skipped.
    """
    if _dedupe is None:
        _dedupe = set()
    if not source.exists():
        return []
    out: list[Path] = []
    for p in sorted(source.iterdir(), key=lambda q: q.name):
        if p.name.startswith("."):
            continue
        if not p.is_dir() and not p.is_symlink():
            continue
        real = p.resolve()
        if real in _dedupe or not real.exists() or not real.is_dir():
            continue
        if not (p / "SKILL.md").exists() and (p / "package.json").exists():
            continue
        _dedupe.add(real)
        out.append(p)
    return out


def list_skill_dirs() -> list[Path]:
    """List project-local skill directories (`.agent/skills/`)."""
    return _iter_skill_dirs(repo_root_skills_dir())


def repo_root_skills_dir() -> Path:
    return SKILLS_DIR


def list_global_skill_dirs() -> list[Path]:
    """Discover globally installed skills from both canonical and relay paths.

    Deduplicates across sources by real path. Skips directories that look
    like the nested skill-index subrepo (no SKILL.md, has package.json).
    """
    return [path for _label, path in iter_global_skill_dirs()]


def iter_global_skill_dirs() -> list[tuple[str, Path]]:
    """Global skill directories with the store they came from.

    The label keeps the canonical store ahead of the relay: both are global,
    but a relay entry must not replace canonical metadata for the same name.
    """
    dedupe: set[Path] = set()
    out: list[tuple[str, Path]] = []
    sources = [
        ("global", GLOBAL_SKILLS_DIR),
        ("global_relay", GLOBAL_RELAY_DIR),
    ]
    for label, src in sources:
        for p in _iter_skill_dirs(src, dedupe):
            if not (p / "SKILL.md").exists() and (p / "package.json").exists():
                # Looks like a subrepo holding skill sources, not a skill itself.
                continue
            out.append((label, p))
    return out


def _entry_status(skill_file: Path, summary: str, totals: dict[str, int]) -> str:
    """Classify one skill file, counting it in the matching total.

    A file that could not be read is an error, not a populated entry: the index
    must not report an unusable skill as present.
    """
    if not skill_file.exists():
        totals["missing"] += 1
        return "missing"
    if summary.startswith("Error reading SKILL.md:"):
        totals["errors"] += 1
        return "error"
    try:
        size = skill_file.stat().st_size
    except OSError:
        totals["errors"] += 1
        return "error"
    totals["populated"] += 1
    return "sparse" if size < 80 else "populated"


def scan_skills() -> tuple[dict[str, Any], dict[str, int]]:
    """Scan project-local and global skill stores, project-first.

    Precedence (highest -> lowest):
        1. `.agents/skills/`     (project copy)
        2. `~/.agents/skills/`   (canonical global)
        3. `~/.factory/skills/`  (relay)

    The project copy wins so the index describes the file the loader will
    resolve for that checkout; canonical globals beat the relay on a name
    collision.
    """
    skills: dict[str, Any] = {}
    totals = {"total": 0, "populated": 0, "missing": 0, "errors": 0}

    def _scan(skill_dir: Path, scope: str) -> None:
        totals["total"] += 1
        skill_name = skill_dir.name
        skill_file = skill_dir / "SKILL.md"

        summary, frontmatter = extract_summary(skill_file)
        category = guess_category(skill_name)

        if skill_file.exists():
            try:
                rel_path = skill_file.relative_to(REPO_ROOT).as_posix()
            except ValueError:
                rel_path = str(skill_file)
        else:
            try:
                rel_path = (skill_dir / "SKILL.md").relative_to(REPO_ROOT).as_posix()
            except ValueError:
                rel_path = str(skill_dir / "SKILL.md")

        status = _entry_status(skill_file, summary, totals)

        entry: dict[str, Any] = {
            "name": skill_name,
            "summary": summary,
            "category": category,
            "path": rel_path,
            "status": status,
            "scope": scope,
        }

        for k in ("version", "model", "trigger", "description"):
            if frontmatter.get(k):
                entry[k] = frontmatter[k]

        if scope == "local":
            skills[skill_name] = entry
        else:
            # The relay and then canonical globals fill gaps only.
            skills.setdefault(skill_name, entry)

    for skill_dir in list_skill_dirs():
        _scan(skill_dir, "local")

    for label, skill_dir in iter_global_skill_dirs():
        _scan(skill_dir, label)

    return skills, totals

    return skills, totals


def build_index() -> dict[str, Any]:
    skills, totals = scan_skills()

    categories: dict[str, int] = {}
    for item in skills.values():
        c = str(item.get("category", "general"))
        categories[c] = categories.get(c, 0) + 1
    categories = dict(sorted(categories.items(), key=lambda kv: kv[0]))

    # deterministic snapshot fingerprint input (stable because keys sorted)
    skills_json = json.dumps(skills, ensure_ascii=False, sort_keys=True)
    char_count = len(skills_json)
    token_estimate = max(1, char_count // 4) if skills else 0

    # Workflow skills get promoted into `workflow_skills_first` so
    # orchestrators (Droid Spec Mode, Missions) can preload them.
    workflow_names = [n for n, v in skills.items() if v.get("category") == "workflow"]
    workflow_names.sort()

    index: dict[str, Any] = {
        "$schema": "https://json-schema.org/draft-07/schema",
        "version": SCHEMA_VERSION,
        "generated_at_utc": stable_now_utc(),
        "generator": GENERATOR,
        "repo_root": REPO_ROOT.as_posix(),
        "description": "Compressed skill metadata for low-token startup context. Load full SKILL.md on-demand.",
        "workflow_skills_first": workflow_names,
        "startup": {
            "mode": "lazy",
            "default_load": [".agents/skills-index-compressed.json"],
            "defer_load": [".agents/skills/*/SKILL.md"],
            "target_startup_tokens_max": 20000,
            "estimated_index_tokens": token_estimate,
            "within_target": token_estimate <= 20000,
        },
        "stats": {
            "total": totals["total"],
            "populated": totals["populated"],
            "missing": totals["missing"],
            "errors": totals["errors"],
            "categories": categories,
        },
        "skills": dict(sorted(skills.items(), key=lambda kv: kv[0])),
    }

    return index


def write_index(index: dict[str, Any]) -> None:
    AGENT_ROOT.mkdir(parents=True, exist_ok=True)
    COMPRESSED_INDEX.write_text(
        json.dumps(index, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def main() -> int:
    if not SKILLS_DIR.exists() and not any(path.exists() for path in (GLOBAL_SKILLS_DIR, GLOBAL_RELAY_DIR)):
        sys.stdout.write(f"Error: no skills to index: {SKILLS_DIR} is absent and neither global store exists\n")
        return 1

    index = build_index()
    write_index(index)

    stats = index.get("stats", {})
    startup = index.get("startup", {})

    sys.stdout.write(f"Repo root: {REPO_ROOT}\n")
    sys.stdout.write(f"Skills dir: {SKILLS_DIR}\n")
    sys.stdout.write(f"Wrote: {COMPRESSED_INDEX}\n")
    sys.stdout.write(
        "Stats: total={total}, populated={populated}, missing={missing}, errors={errors}\n".format(
            total=stats.get("total", 0),
            populated=stats.get("populated", 0),
            missing=stats.get("missing", 0),
            errors=stats.get("errors", 0),
        )
    )
    sys.stdout.write(
        "Startup tokens estimate: {tok} (target <= {target}) | within_target={ok}\n".format(
            tok=startup.get("estimated_index_tokens", 0),
            target=startup.get("target_startup_tokens_max", 20000),
            ok=startup.get("within_target", False),
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
