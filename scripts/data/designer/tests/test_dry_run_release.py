"""End-to-end tests for the dry-run construction release script."""

from __future__ import annotations

import json
from pathlib import Path

from scripts.data.designer.constants import REPRESENTATIVE_SOURCES_FIXTURE
from scripts.data.designer.preview import PreviewArtifact
from scripts.data.designer.release_manifest import ReleaseManifest
from scripts.data.designer.release_registry import ReleaseRegistry
from scripts.data.designer.schemas import SourceAnalysisRecord
from scripts.data.designer.scripts.dry_run_construction_release import main


def test_dry_run_release_produces_linked_artifacts(tmp_path: Path) -> None:
    exit_code = main(["--output-dir", str(tmp_path), "--created-at", "2026-08-27T00:00:00Z"])

    assert exit_code == 0

    manifest = ReleaseManifest.model_validate_json((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    assert manifest.gate_p13_passed is True
    assert manifest.p13_manifest_pointer is not None
    assert manifest.p13_manifest_pointer.file_type == "p13_manifest"
    assert len(manifest.split_info) == 3
    assert {info.split_type for info in manifest.split_info} == {"train", "val", "test"}
    assert sum(info.record_count for info in manifest.split_info) == manifest.construction_summary.record_count
    assert manifest.construction_summary.policy_modes == ["attribution", "direct"]
    assert manifest.construction_summary.contribution_modes == ["direct_seed"]
    pointer_types = {pointer.file_type for pointer in manifest.dvc_pointers}
    assert {
        "source_registry",
        "construction_records",
        "preview_artifact",
        "split_train",
        "split_val",
        "split_test",
        "p13_manifest",
    }.issubset(pointer_types)

    preview = PreviewArtifact.model_validate_json((tmp_path / "preview" / "PVW-001.json").read_text(encoding="utf-8"))
    assert preview.release_id == manifest.release_id
    assert preview.statistics.total_records == manifest.construction_summary.record_count

    p13_manifest = json.loads((tmp_path / "p13_release_manifest.json").read_text(encoding="utf-8"))
    assert p13_manifest["gates_passed"] is True
    assert p13_manifest["split_ratio"] == [70, 15, 15]
    assert p13_manifest["leakage"]["hash_disjoint"]["passed"] is True
    assert p13_manifest["leakage"]["source_family_disjoint"]["passed"] is True
    assert p13_manifest["leakage"]["evaluation_in_train"]["passed"] is True
    assert set(p13_manifest["p13_evidence_categories"]) == {
        "distribution",
        "leakage",
        "provenance",
        "pii",
        "hash",
        "statistics",
    }

    audit_report = json.loads((tmp_path / "lineage_audit.json").read_text(encoding="utf-8"))
    assert audit_report["overall_status"] == "pass"
    assert audit_report["failed"] == 0
    assert audit_report["findings"] == []

    registry = ReleaseRegistry.load_jsonl(tmp_path / "release_registry.jsonl")
    entry = registry.lookup(manifest.release_id)
    assert entry.manifest_path.endswith("manifest.json")
    assert entry.approval_state == "pending"


def test_dry_run_release_fails_without_review_approval(tmp_path: Path) -> None:
    source = SourceAnalysisRecord.model_validate_json(
        REPRESENTATIVE_SOURCES_FIXTURE.read_text(encoding="utf-8").splitlines()[0]
    )
    selected = source.selected_information[0].model_copy(update={"reviewer_decisions": []})
    unapproved = source.model_copy(update={"selected_information": [selected]})
    registry_path = tmp_path / "unapproved_sources.jsonl"
    registry_path.write_text(unapproved.model_dump_json() + "\n", encoding="utf-8")

    exit_code = main(
        [
            "--output-dir",
            str(tmp_path / "release"),
            "--registry",
            str(registry_path),
            "--created-at",
            "2026-08-27T00:00:00Z",
        ]
    )

    assert exit_code == 1
    audit_report = json.loads((tmp_path / "release" / "lineage_audit.json").read_text(encoding="utf-8"))
    assert audit_report["overall_status"] == "fail"
    assert any("reviewer decision" in finding["message"] for finding in audit_report["findings"])
