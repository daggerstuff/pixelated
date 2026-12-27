"""Tests for pre-release preview artifact construction."""

from __future__ import annotations

import pytest

from scripts.data.designer.constants import CONSTRUCTION_SPEC_VERSION, PROMPT_VERSION
from scripts.data.designer.preview import PreviewArtifact, PreviewRequest, build_preview_artifact
from scripts.data.designer.schemas import (
    ChatMessage,
    ConstructionRecord,
    ContributionMode,
    HumanReviewStatus,
    JudgeResult,
    TargetProduct,
    UsePolicy,
)

BUILDER_HASH = "sha256:" + "b" * 64


def _make_record(source_id: str = "SRC-047", analysis_id: str = "src047.mi-reflection") -> ConstructionRecord:
    return ConstructionRecord(
        product=TargetProduct.THERAPEUTIC_SFT,
        source_id=source_id,
        analysis_id=analysis_id,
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


def _make_request(**overrides: object) -> PreviewRequest:
    payload: dict[str, object] = {
        "preview_id": "PVW-001",
        "release_id": "REL-001",
        "product": TargetProduct.THERAPEUTIC_SFT,
        "source_registry_version": "2026-08-20.1",
        "builder_config_hash": BUILDER_HASH,
        "created_at": "2026-08-27T00:00:00Z",
        "created_by": "test-runner",
    }
    payload.update(overrides)
    return PreviewRequest.model_validate(payload)


class TestPreviewArtifact:
    def test_build_preview_artifact(self) -> None:
        preview = build_preview_artifact(_make_request(), [_make_record()])

        assert preview.preview_id == "PVW-001"
        assert preview.release_id == "REL-001"
        assert preview.statistics.total_records == 1
        assert preview.statistics.total_source_ids == 1
        assert preview.statistics.by_human_review_status == {"approved": 1}
        assert preview.statistics.by_contribution_mode == {"direct_seed": 1}
        assert preview.lineage_summary.source_ids == ["SRC-047"]
        assert preview.lineage_summary.builder_config_hash == BUILDER_HASH
        sample = preview.preview_samples[0]
        assert sample.source_id == "SRC-047"
        assert sample.preview_content["judge_scores"] == {"clinical_safety": 5}
        assert sample.preview_content["use_policies"] == ["direct"]

    def test_preview_round_trip_and_sample_limit(self) -> None:
        records = [
            _make_record("SRC-047", "src047.mi-reflection"),
            _make_record("SRC-048", "src048.mi-reflection"),
        ]
        preview = build_preview_artifact(
            _make_request(preview_id="PVW-002", release_id="REL-002", max_samples=1),
            records,
        )

        assert len(preview.preview_samples) == 1
        assert preview.statistics.total_records == 2
        restored = PreviewArtifact.model_validate_json(preview.model_dump_json())
        assert restored == preview

    def test_empty_records_rejected(self) -> None:
        with pytest.raises(ValueError, match="at least one"):
            build_preview_artifact(_make_request(), [])

    def test_invalid_max_samples_rejected(self) -> None:
        with pytest.raises(ValueError, match="max_samples"):
            _make_request(max_samples=0)
