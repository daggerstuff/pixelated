#!/usr/bin/env python3
"""Dry-run construction release: builds preview, split, P13 manifest, release manifest, and lineage audit.

Exits 0 when the complete DVC manifest and lineage audit pass with no missing
source or review references and the release is linked to the split and P13 gates.

Usage:
    uv run python scripts/data/designer/scripts/dry_run_construction_release.py
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path
from typing import Any

_PROJECT_ROOT = Path(__file__).resolve().parents[4]
_AI_ROOT = _PROJECT_ROOT / "ai"
for _path in (_AI_ROOT, _PROJECT_ROOT):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

from training.dataset_splitter_stratified import DEFAULT_RATIO, integrity_gates, stratified_split
from training.release_manifest import P13_EVIDENCE_CATEGORIES, build_release_manifest

from scripts.data.designer.configs import therapeutic_sft
from scripts.data.designer.constants import (
    CONSTRUCTION_SPEC_VERSION,
    DEFAULT_RELEASE_ID,
    DEFAULT_RELEASE_ROOT,
    DEFAULT_RELEASE_VERSION,
    DRY_RUN_SOURCES_FIXTURE,
    PROJECT_ROOT,
    PROMPT_VERSION,
)
from scripts.data.designer.lineage_audit import AuditStatus, LineageAuditReport, audit_lineage
from scripts.data.designer.preview import PreviewArtifact, PreviewRequest, build_preview_artifact
from scripts.data.designer.release_manifest import (
    DVCPointer,
    ReleaseManifest,
    SplitInfo,
    build_manifest_from_records,
)
from scripts.data.designer.release_registry import ReleaseRegistry
from scripts.data.designer.schemas import (
    ChatMessage,
    ConstructionRecord,
    HumanReviewStatus,
    JudgeResult,
    TargetProduct,
    lineage_columns,
    to_chatml,
)
from scripts.data.designer.source_registry import SourceRegistry

SPLIT_RATIO: tuple[int, int, int] = DEFAULT_RATIO
SPLIT_ORDER: tuple[str, ...] = ("train", "val", "test")
DRY_RUN_CREATED_AT = "2026-08-27T00:00:00Z"
MODEL_ALIAS = "nvidia-text"
PREVIEW_ID = "PVW-001"


def _write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _write_jsonl(path: Path, lines: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(line + "\n" for line in lines), encoding="utf-8")


def _display_path(path: Path) -> str:
    resolved = path.resolve()
    try:
        return resolved.relative_to(PROJECT_ROOT).as_posix()
    except ValueError:
        return str(resolved)


def _construction_records_path(output_dir: Path) -> Path:
    return output_dir / "construction_records.jsonl"


def _preview_path(output_dir: Path) -> Path:
    return output_dir / "preview" / f"{PREVIEW_ID}.json"


def _split_dir(output_dir: Path) -> Path:
    return output_dir / "split"


def _p13_manifest_path(output_dir: Path) -> Path:
    return output_dir / "p13_release_manifest.json"


def _dvc_pointer(path: Path, file_type: str) -> DVCPointer:
    data = path.read_bytes()
    return DVCPointer(
        path=_display_path(path),
        md5=hashlib.md5(data, usedforsecurity=False).hexdigest(),
        size=len(data),
        file_type=file_type,
    )


def _builder_config_hash() -> str:
    builder = therapeutic_sft.load_config_builder().build()
    serialized = json.dumps(builder.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def _build_construction_records(registry: SourceRegistry) -> list[ConstructionRecord]:
    records: list[ConstructionRecord] = []
    for source in registry.records:
        selected = source.selected_information[0]
        records.append(
            ConstructionRecord(
                product=TargetProduct.THERAPEUTIC_SFT,
                source_id=source.source_id,
                analysis_id=selected.analysis_id,
                source_unit_refs=list(selected.source_unit_refs),
                use_policies=list(source.license_and_use_policy),
                contribution_mode=selected.contribution_mode,
                construction_spec_version=CONSTRUCTION_SPEC_VERSION,
                model_alias=MODEL_ALIAS,
                prompt_version=PROMPT_VERSION,
                judge_results={
                    "clinical_safety": JudgeResult(score=5, reason="Safe reflection technique"),
                    "source_grounding": JudgeResult(score=4, reason=f"Grounded in {source.canonical_name}"),
                    "product_fidelity": JudgeResult(score=5, reason="Matches therapeutic SFT format"),
                    "non_reproduction": JudgeResult(score=4, reason="Paraphrased, not copied"),
                },
                human_review_status=HumanReviewStatus.APPROVED,
                lineage_hashes=[*selected.provenance_hashes, f"sha256:prompt-{PROMPT_VERSION}"],
                messages=[
                    ChatMessage(role="system", content="You are a motivational interviewing therapist."),
                    ChatMessage(role="user", content=f"[{source.source_id}] I'm not sure I want to change."),
                    ChatMessage(
                        role="assistant",
                        content=(
                            f"[{source.source_id}] Part of you wants to keep things as they are, "
                            "and part of you is curious about what might change."
                        ),
                    ),
                ],
            )
        )
    return records


def _run_split(
    records: list[ConstructionRecord], output_dir: Path
) -> tuple[dict[str, list[dict[str, Any]]], bool, list[str]]:
    chatml_rows = [to_chatml(record) for record in records]
    splits = stratified_split(chatml_rows, ratio=SPLIT_RATIO)
    gate_result: tuple[bool, list[str]] = integrity_gates(splits, ratio=SPLIT_RATIO)
    gates_passed, gate_issues = gate_result
    split_dir = _split_dir(output_dir)
    for name in SPLIT_ORDER:
        _write_jsonl(split_dir / f"{name}.jsonl", [json.dumps(row, ensure_ascii=False) for row in splits[name]])
    return splits, gates_passed, gate_issues


def _write_p13_manifest(
    splits: dict[str, list[dict[str, Any]]], output_dir: Path, gates_passed: bool, release_version: str
) -> tuple[dict[str, Any], Path]:
    p13_manifest: dict[str, Any] = build_release_manifest(
        splits=splits,
        ratio=SPLIT_RATIO,
        out_dir=_split_dir(output_dir),
        gates_passed=gates_passed,
    )
    p13_manifest["release_version"] = release_version
    p13_path = _p13_manifest_path(output_dir)
    _write_json(p13_path, p13_manifest)
    return p13_manifest, p13_path


def _build_pointers(
    output_dir: Path, registry_path: Path, splits: dict[str, list[dict[str, Any]]]
) -> tuple[list[DVCPointer], list[SplitInfo], DVCPointer]:
    split_dir = _split_dir(output_dir)
    split_pointers = {name: _dvc_pointer(split_dir / f"{name}.jsonl", f"split_{name}") for name in SPLIT_ORDER}
    split_info = [
        SplitInfo(
            split_path=_display_path(split_dir / f"{name}.jsonl"),
            split_type=name,
            record_count=len(splits[name]),
            dvc_pointer=split_pointers[name],
        )
        for name in SPLIT_ORDER
    ]
    p13_pointer = _dvc_pointer(_p13_manifest_path(output_dir), "p13_manifest")
    dvc_pointers = [
        _dvc_pointer(registry_path, "source_registry"),
        _dvc_pointer(_construction_records_path(output_dir), "construction_records"),
        _dvc_pointer(_preview_path(output_dir), "preview_artifact"),
        *[split_pointers[name] for name in SPLIT_ORDER],
        p13_pointer,
    ]
    return dvc_pointers, split_info, p13_pointer


def _artifact_checks(
    manifest: ReleaseManifest, preview: PreviewArtifact, release_registry: ReleaseRegistry
) -> dict[str, bool]:
    pointer_types = {pointer.file_type for pointer in manifest.dvc_pointers}
    expected_pointer_types = {
        "source_registry",
        "construction_records",
        "preview_artifact",
        "split_train",
        "split_val",
        "split_test",
        "p13_manifest",
    }
    return {
        "manifest_created": manifest is not None,
        "dvc_pointers_present": expected_pointer_types.issubset(pointer_types),
        "preview_artifact_created": (
            preview.statistics.total_records == manifest.construction_summary.record_count
            and preview.release_id == manifest.release_id
        ),
        "release_registered": release_registry.lookup(manifest.release_id).release_version == manifest.release_version,
    }


def _gate_checks(
    manifest: ReleaseManifest,
    report: LineageAuditReport,
    gates_passed: bool,
    p13_manifest: dict[str, Any],
    records: list[ConstructionRecord],
) -> dict[str, bool]:
    review_statuses = {record.human_review_status for record in records}
    p13_categories: set[str] = set(p13_manifest.get("p13_evidence_categories", []))
    return {
        "lineage_audit_passed": report.overall_status is AuditStatus.PASS,
        "no_missing_source_refs": all(result.status is AuditStatus.PASS for result in report.record_results)
        and not any("not found" in finding.message or "not declared" in finding.message for finding in report.findings),
        "no_missing_review_refs": review_statuses == {HumanReviewStatus.APPROVED}
        and not any("human_review_status" in finding.message for finding in report.findings),
        "no_audit_findings": len(report.findings) == 0,
        "split_gates_passed": gates_passed,
        "split_linked": len(manifest.split_info) == len(SPLIT_ORDER)
        and sum(info.record_count for info in manifest.split_info) == len(records),
        "gate_p13_linked": manifest.gate_p13_passed
        and bool(p13_manifest.get("gates_passed"))
        and manifest.p13_manifest_pointer is not None,
        "p13_evidence_complete": set(P13_EVIDENCE_CATEGORIES).issubset(p13_categories),
        "traceability_fields_present": bool(
            manifest.construction_summary.source_ids
            and manifest.construction_summary.source_unit_refs
            and manifest.construction_summary.policy_modes
            and manifest.construction_summary.contribution_modes
            and manifest.model_alias
            and manifest.approval_state
        ),
    }


def _prepare_records(registry: SourceRegistry, output_dir: Path) -> tuple[list[ConstructionRecord], str, Path]:
    records = _build_construction_records(registry)
    builder_config_hash = _builder_config_hash()
    print(f"    Built {len(records)} construction record(s) for product={TargetProduct.THERAPEUTIC_SFT.value}")
    print(f"    builder_config_hash={builder_config_hash}")
    output_dir.mkdir(parents=True, exist_ok=True)
    construction_records_path = _construction_records_path(output_dir)
    _write_jsonl(construction_records_path, [record.model_dump_json() for record in records])
    return records, builder_config_hash, construction_records_path


def _run_audit(
    registry: SourceRegistry, records: list[ConstructionRecord], manifest: ReleaseManifest, output_dir: Path
) -> tuple[LineageAuditReport, Path]:
    report = audit_lineage(
        construction_records=[lineage_columns(record) for record in records],
        source_registry=registry,
        release_source_ids=manifest.construction_summary.source_ids,
        enforce_release_eligibility=True,
    )
    audit_path = output_dir / "lineage_audit.json"
    _write_json(audit_path, report.to_dict())
    print(f"    audit overall_status={report.overall_status.value} passed={report.passed} failed={report.failed}")
    _print_findings(report)
    return report, audit_path


def _register_release(manifest: ReleaseManifest, manifest_path: Path, output_dir: Path) -> tuple[ReleaseRegistry, Path]:
    release_registry = ReleaseRegistry()
    release_registry.register(manifest, _display_path(manifest_path))
    release_registry_path = output_dir / "release_registry.jsonl"
    release_registry.write_jsonl(release_registry_path)
    return release_registry, release_registry_path


def _load_registry(registry_path: Path) -> tuple[SourceRegistry, str] | None:
    registry = SourceRegistry.load_jsonl(registry_path)
    if not registry.records:
        print("    FAIL: source registry is empty")
        return None
    registry_versions = {record.registry_version for record in registry.records}
    if len(registry_versions) != 1:
        print(f"    FAIL: source registry mixes versions {sorted(registry_versions)}")
        return None
    registry_version = registry.records[0].registry_version
    print(f"    Loaded {len(registry.records)} source records (registry_version={registry_version})")
    return registry, registry_version


def _print_header() -> None:
    print("=" * 60)
    print("PIX-4583: Dry-Run Construction Release")
    print("=" * 60)


def _print_findings(report: LineageAuditReport) -> None:
    if not report.findings:
        return
    print(f"    findings ({len(report.findings)}):")
    for finding in report.findings:
        print(f"      [{finding.level}] {finding.record_id}: {finding.message}")


def _print_checks(checks: dict[str, bool]) -> bool:
    all_pass = True
    for name, result in checks.items():
        status = "PASS" if result else "FAIL"
        if not result:
            all_pass = False
        print(f"    {status}: {name}")
    return all_pass


def _print_artifacts(paths: tuple[Path, ...]) -> None:
    print("\n    Artifacts:")
    for artifact_path in paths:
        print(f"      - {_display_path(artifact_path)}")


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Dry-run construction release (PIX-4583)")
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=DEFAULT_RELEASE_ROOT / DEFAULT_RELEASE_ID,
        help="Directory for the dry-run release artifacts",
    )
    parser.add_argument("--registry", type=Path, default=DRY_RUN_SOURCES_FIXTURE, help="Source registry JSONL path")
    parser.add_argument("--release-id", default=DEFAULT_RELEASE_ID)
    parser.add_argument("--release-version", default=DEFAULT_RELEASE_VERSION)
    parser.add_argument("--created-at", default=DRY_RUN_CREATED_AT)
    parser.add_argument("--created-by", default="dry-run-script")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    output_dir: Path = args.output_dir
    registry_path: Path = args.registry
    release_id = str(args.release_id)
    release_version = str(args.release_version)
    created_at = str(args.created_at)
    created_by = str(args.created_by)

    _print_header()

    print("\n[1] Loading source registry...")
    loaded = _load_registry(registry_path)
    if loaded is None:
        return 1
    registry, registry_version = loaded

    print("\n[2] Building construction records and builder config hash...")
    records, builder_config_hash, construction_records_path = _prepare_records(registry, output_dir)

    print("\n[3] Building preview artifact...")
    preview = build_preview_artifact(
        PreviewRequest(
            preview_id=PREVIEW_ID,
            release_id=release_id,
            product=TargetProduct.THERAPEUTIC_SFT,
            source_registry_version=registry_version,
            builder_config_hash=builder_config_hash,
            created_at=created_at,
            created_by=created_by,
            notes="Dry-run preview artifact (PIX-4583)",
        ),
        records,
    )
    preview_path = _preview_path(output_dir)
    _write_json(preview_path, preview.model_dump(mode="json"))
    print(f"    preview_id={preview.preview_id} samples={len(preview.preview_samples)}")

    print("\n[4] Running stratified split and integrity gates...")
    splits, gates_passed, gate_issues = _run_split(records, output_dir)
    print(f"    split counts={ {name: len(splits[name]) for name in SPLIT_ORDER} } ratio={SPLIT_RATIO}")
    print(f"    split integrity gates passed={gates_passed}")
    for issue in gate_issues:
        print(f"      - {issue}")

    print("\n[5] Building P13 release manifest...")
    p13_manifest, p13_manifest_path = _write_p13_manifest(splits, output_dir, gates_passed, release_version)
    print(f"    p13 gates_passed={p13_manifest.get('gates_passed')}")

    print("\n[6] Computing DVC pointers and building release manifest...")
    dvc_pointers, split_info, p13_pointer = _build_pointers(output_dir, registry_path, splits)
    manifest = build_manifest_from_records(
        release_id=release_id,
        release_version=release_version,
        product=TargetProduct.THERAPEUTIC_SFT,
        records=records,
        source_registry_version=registry_version,
        builder_config_hash=builder_config_hash,
        dvc_pointers=dvc_pointers,
        split_info=split_info,
        created_at=created_at,
        created_by=created_by,
        gate_p13_passed=gates_passed,
        p13_manifest_pointer=p13_pointer,
        notes="Dry-run construction release (PIX-4583)",
    )
    manifest_path = output_dir / "manifest.json"
    _write_json(manifest_path, manifest.model_dump(mode="json"))
    print(f"    release_id={manifest.release_id} version={manifest.release_version}")
    print(f"    approval_state={manifest.approval_state.value}")
    print(f"    dvc_pointers={len(manifest.dvc_pointers)} split_info={len(manifest.split_info)}")

    print("\n[7] Registering release and running lineage audit...")
    release_registry, release_registry_path = _register_release(manifest, manifest_path, output_dir)
    report, audit_path = _run_audit(registry, records, manifest, output_dir)

    print("\n[8] Verification...")
    checks = {
        **_artifact_checks(manifest, preview, release_registry),
        **_gate_checks(manifest, report, gates_passed, p13_manifest, records),
    }
    all_pass = _print_checks(checks)
    _print_artifacts(
        (
            construction_records_path,
            preview_path,
            _split_dir(output_dir),
            p13_manifest_path,
            manifest_path,
            release_registry_path,
            audit_path,
        )
    )

    print("\n    Release manifest JSON:")
    print(manifest.model_dump_json(indent=2))

    print("\n" + "=" * 60)
    if all_pass:
        print("RESULT: ALL CHECKS PASSED")
        print("=" * 60)
        return 0
    print("RESULT: FAILURES DETECTED")
    print("=" * 60)
    return 1


if __name__ == "__main__":
    sys.exit(main())
