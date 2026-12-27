"""Version and path constants shared by the construction release tooling."""

from __future__ import annotations

from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[3]

CONSTRUCTION_SPEC_VERSION = "1.0.0"
PROMPT_VERSION = "2026-08-20.1"

REGISTRY_RELATIVE_PATH = "ai/data/curated/construction/source_registry/representative_sources.jsonl"
REGISTRY_PATH = PROJECT_ROOT / REGISTRY_RELATIVE_PATH

FIXTURE_DIR = Path(__file__).resolve().parent / "fixtures"
REPRESENTATIVE_SOURCES_FIXTURE = FIXTURE_DIR / "representative_sources.jsonl"
DRY_RUN_SOURCES_FIXTURE = FIXTURE_DIR / "dry_run_sources.jsonl"

DEFAULT_RELEASE_ID = "REL-001"
DEFAULT_RELEASE_VERSION = "1.0.0"
DEFAULT_RELEASE_ROOT = PROJECT_ROOT / "ai/data/curated/construction/releases"
