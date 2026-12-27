"""Tests for DVC pipeline generation."""

from __future__ import annotations

import shlex
from pathlib import Path
from typing import Any, cast

import yaml

from scripts.data.designer.constants import CONSTRUCTION_SPEC_VERSION, PROMPT_VERSION
from scripts.data.designer.dvc_pipeline import generate_dvc_yaml, generate_params_yaml
from scripts.data.designer.release_manifest import DVCPointer, ReleaseManifest, build_manifest_from_records
from scripts.data.designer.schemas import (
    ChatMessage,
    ConstructionRecord,
    ContributionMode,
    HumanReviewStatus,
    JudgeResult,
    TargetProduct,
    UsePolicy,
)
from scripts.data.designer.scripts.dry_run_construction_release import main

BUILDER_HASH = "sha256:" + "c" * 64


def _make_manifest() -> ReleaseManifest:
    record = ConstructionRecord(
        product=TargetProduct.THERAPEUTIC_SFT,
        source_id="SRC-047",
        analysis_id="src047.mi-reflection",
        source_unit_refs=["annomi:dialogue-001:turn-04"],
        use_policies=[UsePolicy.DIRECT],
        contribution_mode=ContributionMode.DIRECT_SEED,
        construction_spec_version=CONSTRUCTION_SPEC_VERSION,
        model_alias="nvidia-text",
        prompt_version=PROMPT_VERSION,
        judge_results={"clinical_safety": JudgeResult(score=5, reason="Safe")},
        human_review_status=HumanReviewStatus.APPROVED,
        lineage_hashes=["sha256:source"],
        messages=[
            ChatMessage(role="system", content="You are a therapist."),
            ChatMessage(role="user", content="I feel stuck."),
            ChatMessage(role="assistant", content="Tell me more."),
        ],
    )
    return build_manifest_from_records(
        release_id="REL-001",
        release_version="1.0.0",
        product=TargetProduct.THERAPEUTIC_SFT,
        records=[record],
        source_registry_version="2026-08-20.1",
        builder_config_hash=BUILDER_HASH,
        dvc_pointers=[
            DVCPointer(
                path="ai/data/curated/construction/releases/REL-001/construction_records.jsonl",
                md5="0" * 32,
                size=1,
                file_type="construction_records",
            ),
        ],
        created_at="2026-08-27T00:00:00Z",
        created_by="test-runner",
    )


def test_generate_dvc_yaml_uses_end_to_end_dry_run_cli(tmp_path: Path) -> None:
    output_dir = str(tmp_path / "release")
    yaml_text = generate_dvc_yaml(
        manifest=_make_manifest(),
        construction_records_path=f"{output_dir}/construction_records.jsonl",
        output_data_dir=output_dir,
    )

    pipeline = cast(dict[str, Any], yaml.safe_load(yaml_text))
    stage = cast(dict[str, Any], pipeline["stages"]["construction_release"])

    command = str(stage["cmd"])
    assert "--construct" not in command
    assert "--split" not in command
    assert "--manifest" not in command
    assert "--audit" not in command
    assert f"--output-dir {output_dir}" in command
    assert "--registry scripts/data/designer/fixtures/dry_run_sources.jsonl" in command
    assert "--release-id REL-001" in command
    assert "--release-version 1.0.0" in command
    assert "--created-by test-runner" in command

    assert stage["deps"] == [
        "scripts/data/designer/scripts/dry_run_construction_release.py",
        "scripts/data/designer/fixtures/dry_run_sources.jsonl",
    ]
    outs = cast(list[str], stage["outs"])
    assert f"{output_dir}/construction_records.jsonl" in outs
    assert f"{output_dir}/preview/PVW-001.json" in outs
    assert f"{output_dir}/split/train.jsonl" in outs
    assert f"{output_dir}/p13_release_manifest.json" in outs
    assert f"{output_dir}/manifest.json" in outs
    assert f"{output_dir}/lineage_audit.json" in outs


def test_generated_command_runs_dry_run_release(tmp_path: Path) -> None:
    output_dir = str(tmp_path / "release")
    yaml_text = generate_dvc_yaml(manifest=_make_manifest(), output_data_dir=output_dir)
    pipeline = cast(dict[str, Any], yaml.safe_load(yaml_text))
    stage = cast(dict[str, Any], pipeline["stages"]["construction_release"])
    tokens = shlex.split(str(stage["cmd"]))

    assert tokens[:3] == ["uv", "run", "python"]
    exit_code = main(tokens[4:])

    assert exit_code == 0
    for artifact in cast(list[str], stage["outs"]):
        assert Path(artifact).is_file(), artifact


def test_generate_dvc_yaml_defaults_release_output_dir() -> None:
    yaml_text = generate_dvc_yaml(manifest=_make_manifest())

    pipeline = cast(dict[str, Any], yaml.safe_load(yaml_text))
    stage = cast(dict[str, Any], pipeline["stages"]["construction_release"])
    assert "--output-dir ai/data/curated/construction/releases/REL-001" in str(stage["cmd"])


def test_generate_params_yaml_records_canonical_split_ratios() -> None:
    params_text = generate_params_yaml(
        manifest=_make_manifest(),
        construction_records_path="ai/data/curated/construction/releases/REL-001/construction_records.jsonl",
        output_data_dir="ai/data/curated/construction/releases/REL-001",
    )

    params = cast(dict[str, Any], yaml.safe_load(params_text))
    construction = cast(dict[str, Any], params["construction"])
    assert construction["release_id"] == "REL-001"
    assert construction["release_version"] == "1.0.0"
    assert construction["split_ratios"] == {"train": 0.7, "val": 0.15, "test": 0.15}
