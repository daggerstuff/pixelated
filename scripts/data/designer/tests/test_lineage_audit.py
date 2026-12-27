"""Tests for lineage audit with complete chain, missing references, and broken links."""

from __future__ import annotations

import pytest

from scripts.data.designer.constants import (
    CONSTRUCTION_SPEC_VERSION,
    PROMPT_VERSION,
    REPRESENTATIVE_SOURCES_FIXTURE,
)
from scripts.data.designer.lineage_audit import AuditStatus, audit_lineage
from scripts.data.designer.schemas import (
    ChatMessage,
    ConstructionRecord,
    ContributionMode,
    HumanReviewStatus,
    JudgeResult,
    TargetProduct,
    UsePolicy,
    lineage_columns,
)
from scripts.data.designer.source_registry import SourceRegistry

REGISTRY_PATH = REPRESENTATIVE_SOURCES_FIXTURE


@pytest.fixture
def registry() -> SourceRegistry:
    return SourceRegistry.load_jsonl(REGISTRY_PATH)


def _make_construction_record(
    source_id: str = "SRC-047",
    analysis_id: str = "src047.mi-reflection",
    use_policies: list[UsePolicy] | None = None,
    contribution_mode: ContributionMode = ContributionMode.DIRECT_SEED,
    human_review_status: HumanReviewStatus = HumanReviewStatus.APPROVED,
) -> ConstructionRecord:
    return ConstructionRecord(
        product=TargetProduct.THERAPEUTIC_SFT,
        source_id=source_id,
        analysis_id=analysis_id,
        source_unit_refs=["annomi:dialogue-001:turn-04"],
        use_policies=use_policies or [UsePolicy.DIRECT],
        contribution_mode=contribution_mode,
        construction_spec_version=CONSTRUCTION_SPEC_VERSION,
        model_alias="nvidia-text",
        prompt_version=PROMPT_VERSION,
        judge_results={"clinical_safety": JudgeResult(score=5, reason="Safe")},
        human_review_status=human_review_status,
        lineage_hashes=["sha256:source", "sha256:prompt"],
        messages=[
            ChatMessage(role="system", content="You are a therapist."),
            ChatMessage(role="user", content="I feel stuck."),
            ChatMessage(role="assistant", content="Tell me more."),
        ],
    )


class TestLineageAuditComplete:
    def test_complete_chain_passes(self, registry: SourceRegistry) -> None:
        record = _make_construction_record()
        records = [lineage_columns(record)]
        report = audit_lineage(
            construction_records=records,
            source_registry=registry,
            enforce_release_eligibility=True,
        )
        assert report.overall_status is AuditStatus.PASS
        assert report.passed == 1
        assert report.failed == 0
        assert len(record_findings := report.findings) == 0 or all(f.level == "warning" for f in record_findings)

    def test_release_source_ids_match(self, registry: SourceRegistry) -> None:
        record = _make_construction_record()
        report = audit_lineage(
            construction_records=[lineage_columns(record)],
            source_registry=registry,
            release_source_ids=["SRC-047"],
        )
        assert report.overall_status is AuditStatus.PASS


class TestLineageAuditFailures:
    def test_missing_source_id(self, registry: SourceRegistry) -> None:
        record = _make_construction_record(source_id="SRC-999")
        report = audit_lineage(
            construction_records=[lineage_columns(record)],
            source_registry=registry,
            enforce_release_eligibility=False,
        )
        assert report.overall_status is AuditStatus.FAIL
        assert any("not found in source registry" in f.message for f in report.findings)

    def test_missing_analysis_id(self, registry: SourceRegistry) -> None:
        record = _make_construction_record(analysis_id="nonexistent.analysis")
        report = audit_lineage(
            construction_records=[lineage_columns(record)],
            source_registry=registry,
            enforce_release_eligibility=False,
        )
        assert report.overall_status is AuditStatus.FAIL
        assert any("not found in" in f.message for f in report.findings)

    def test_mismatched_use_policies(self, registry: SourceRegistry) -> None:
        record = _make_construction_record(use_policies=[UsePolicy.EVAL_ONLY])
        report = audit_lineage(
            construction_records=[lineage_columns(record)],
            source_registry=registry,
            enforce_release_eligibility=False,
        )
        assert report.overall_status is AuditStatus.FAIL
        assert any("not declared by" in f.message for f in report.findings)

    def test_mismatched_contribution_mode(self, registry: SourceRegistry) -> None:
        record = _make_construction_record(contribution_mode=ContributionMode.EVALUATION_STRUCTURE)
        report = audit_lineage(
            construction_records=[lineage_columns(record)],
            source_registry=registry,
            enforce_release_eligibility=False,
        )
        assert report.overall_status is AuditStatus.FAIL
        assert any("contribution_mode" in f.message for f in report.findings)

    def test_missing_lineage_hashes(self, registry: SourceRegistry) -> None:
        record = _make_construction_record()
        cols = lineage_columns(record)
        cols["lineage_hashes"] = []
        report = audit_lineage(
            construction_records=[cols],
            source_registry=registry,
            enforce_release_eligibility=False,
        )
        assert report.overall_status is AuditStatus.FAIL
        assert any("lineage_hashes" in f.message for f in report.findings)

    def test_release_source_id_not_in_registry(self, registry: SourceRegistry) -> None:
        record = _make_construction_record()
        report = audit_lineage(
            construction_records=[lineage_columns(record)],
            source_registry=registry,
            release_source_ids=["SRC-047", "SRC-999"],
            enforce_release_eligibility=False,
        )
        assert report.overall_status is AuditStatus.FAIL
        assert any("SRC-999" in f.message and "not in source registry" in f.message for f in report.findings)

    def test_restricted_eval_material_cannot_enter_release(self, registry: SourceRegistry) -> None:
        record = _make_construction_record(
            source_id="SRC-068",
            analysis_id="src068.eval-structure",
            use_policies=[UsePolicy.EVAL_ONLY],
            contribution_mode=ContributionMode.EVALUATION_STRUCTURE,
        )
        cols = lineage_columns(record)
        cols["source_unit_refs"] = ["aipsy:prompt-001"]
        report = audit_lineage(
            construction_records=[cols],
            source_registry=registry,
            enforce_release_eligibility=False,
        )
        assert report.overall_status is AuditStatus.FAIL
        assert any("restricted" in f.message for f in report.findings)

    def test_approved_abstraction_cannot_be_used_as_direct_seed(self) -> None:
        source = SourceRegistry.load_jsonl(REGISTRY_PATH).resolve("SRC-047")
        selected = source.selected_information[0].model_copy(
            update={
                "contribution_mode": ContributionMode.ABSTRACTED_PATTERN,
                "source_text": None,
                "target_products": [TargetProduct.THERAPEUTIC_SFT],
            }
        )
        restricted = source.model_copy(
            update={
                "license_and_use_policy": [UsePolicy.COPYRIGHTED_KNOWLEDGE, UsePolicy.ATTRIBUTION],
                "direct_use_approved": False,
                "selected_information": [selected],
                "target_products": [TargetProduct.THERAPEUTIC_SFT],
            }
        )
        registry = SourceRegistry([restricted])
        record = _make_construction_record(
            use_policies=[UsePolicy.COPYRIGHTED_KNOWLEDGE],
            contribution_mode=ContributionMode.DIRECT_SEED,
        )
        report = audit_lineage(
            construction_records=[lineage_columns(record)],
            source_registry=registry,
            enforce_release_eligibility=True,
        )
        assert report.overall_status is AuditStatus.FAIL
        messages = " | ".join(f.message for f in report.findings)
        assert "does not match source abstracted_pattern" in messages
        assert "requires direct_use_approved" in messages

    def test_unapproved_construction_review_fails_release_audit(self, registry: SourceRegistry) -> None:
        record = _make_construction_record(human_review_status=HumanReviewStatus.PENDING)
        report = audit_lineage(
            construction_records=[lineage_columns(record)],
            source_registry=registry,
            enforce_release_eligibility=False,
        )
        assert report.overall_status is AuditStatus.FAIL
        assert any("human_review_status=pending" in f.message for f in report.findings)

    def test_undeclared_source_unit_ref_fails(self, registry: SourceRegistry) -> None:
        record = _make_construction_record()
        cols = lineage_columns(record)
        cols["source_unit_refs"] = ["annomi:dialogue-999:turn-01"]
        report = audit_lineage(
            construction_records=[cols],
            source_registry=registry,
            enforce_release_eligibility=False,
        )
        assert report.overall_status is AuditStatus.FAIL
        assert any("not declared by analysis" in f.message for f in report.findings)


class TestLineageAuditReportSerialization:
    def test_to_dict(self, registry: SourceRegistry) -> None:
        record = _make_construction_record()
        report = audit_lineage(
            construction_records=[lineage_columns(record)],
            source_registry=registry,
        )
        d = report.to_dict()
        assert d["overall_status"] == "pass"
        assert d["total_records"] == 1
        assert d["passed"] == 1
        assert d["failed"] == 0
        assert len(d["record_results"]) == 1
