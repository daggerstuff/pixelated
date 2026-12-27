"""DVC pipeline builder that generates dvc.yaml stages for construction releases."""

from __future__ import annotations

from pathlib import Path

import yaml

from scripts.data.designer.constants import DEFAULT_RELEASE_ROOT, DRY_RUN_SOURCES_FIXTURE, PROJECT_ROOT
from scripts.data.designer.release_manifest import ReleaseManifest

DEFAULT_SCRIPT_PATH = "scripts/data/designer/scripts/dry_run_construction_release.py"
DEFAULT_REGISTRY_PATH = DRY_RUN_SOURCES_FIXTURE.relative_to(PROJECT_ROOT).as_posix()
DEFAULT_RELEASE_ROOT_RELATIVE = DEFAULT_RELEASE_ROOT.relative_to(PROJECT_ROOT).as_posix()
PREVIEW_ID = "PVW-001"
SPLIT_RATIOS = {"train": 0.7, "val": 0.15, "test": 0.15}


def _release_output_dir(
    *,
    manifest: ReleaseManifest,
    construction_records_path: str | None,
    output_data_dir: str | None,
) -> str:
    if output_data_dir:
        return output_data_dir.rstrip("/")
    if construction_records_path:
        return Path(construction_records_path).parent.as_posix()
    return f"{DEFAULT_RELEASE_ROOT_RELATIVE}/{manifest.release_id}"


def _artifact_paths(output_dir: str) -> list[str]:
    return [
        f"{output_dir}/construction_records.jsonl",
        f"{output_dir}/preview/{PREVIEW_ID}.json",
        f"{output_dir}/split/train.jsonl",
        f"{output_dir}/split/val.jsonl",
        f"{output_dir}/split/test.jsonl",
        f"{output_dir}/p13_release_manifest.json",
        f"{output_dir}/manifest.json",
        f"{output_dir}/release_registry.jsonl",
        f"{output_dir}/lineage_audit.json",
    ]


def generate_dvc_yaml(
    *,
    manifest: ReleaseManifest,
    construction_records_path: str | None = None,
    output_data_dir: str | None = None,
    registry_path: str = DEFAULT_REGISTRY_PATH,
    script_path: str = DEFAULT_SCRIPT_PATH,
) -> str:
    """Generate dvc.yaml content for a construction release pipeline.

    The dry-run release script runs the whole chain in one invocation (records,
    preview, split, P13 manifest, release manifest, registry, lineage audit),
    so the generated dvc.yaml declares a single stage matching its real CLI.
    """
    output_dir = _release_output_dir(
        manifest=manifest,
        construction_records_path=construction_records_path,
        output_data_dir=output_data_dir,
    )
    command = (
        f"uv run python {script_path} "
        f"--output-dir {output_dir} "
        f"--registry {registry_path} "
        f"--release-id {manifest.release_id} "
        f"--release-version {manifest.release_version} "
        f"--created-at {manifest.created_at} "
        f"--created-by {manifest.created_by}"
    )
    pipeline: dict[str, object] = {
        "stages": {
            "construction_release": {
                "cmd": command,
                "deps": [script_path, registry_path],
                "outs": _artifact_paths(output_dir),
            },
        },
    }
    yaml_text: str = yaml.dump(pipeline, default_flow_style=False, sort_keys=False)
    return yaml_text


def generate_params_yaml(
    *,
    manifest: ReleaseManifest,
    construction_records_path: str,
    output_data_dir: str,
) -> str:
    """Generate params.yaml content for a construction release pipeline."""
    params: dict[str, object] = {
        "construction": {
            "release_id": manifest.release_id,
            "release_version": manifest.release_version,
            "product": manifest.product.value,
            "source_registry_version": manifest.source_registry_version,
            "construction_spec_version": manifest.construction_spec_version,
            "prompt_version": manifest.prompt_version,
            "model_alias": manifest.model_alias,
            "builder_config_hash": manifest.builder_config_hash,
            "construction_records_path": construction_records_path,
            "output_data_dir": output_data_dir,
            "split_ratios": dict(SPLIT_RATIOS),
        },
    }
    yaml_text: str = yaml.dump(params, default_flow_style=False, sort_keys=False)
    return yaml_text
