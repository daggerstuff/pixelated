"""Preview artifact schema for pre-release construction previews."""

from __future__ import annotations

from collections import Counter
from typing import Any

from pydantic import Field

from scripts.data.designer.schemas import ConstructionRecord, HumanReviewStatus, StrictModel, TargetProduct


class PreviewSample(StrictModel):
    """A single sample row in a preview artifact."""

    index: int = Field(ge=0)
    source_id: str = Field(pattern=r"^SRC-\d{3}$")
    analysis_id: str = Field(pattern=r"^[a-z0-9][a-z0-9._-]+$")
    contribution_mode: str = Field(min_length=1)
    human_review_status: HumanReviewStatus
    preview_content: dict[str, Any] = Field(default_factory=dict)


class PreviewStatistics(StrictModel):
    """Aggregate statistics for a preview artifact."""

    total_records: int = Field(ge=0)
    total_source_ids: int = Field(ge=0)
    total_analysis_ids: int = Field(ge=0)
    by_human_review_status: dict[str, int] = Field(default_factory=dict)
    by_contribution_mode: dict[str, int] = Field(default_factory=dict)


class PreviewLineageSummary(StrictModel):
    """Lineage summary for a preview artifact."""

    source_registry_version: str = Field(min_length=1)
    construction_spec_version: str = Field(min_length=1)
    prompt_version: str = Field(min_length=1)
    model_alias: str = Field(min_length=1)
    builder_config_hash: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")
    source_ids: list[str] = Field(min_length=1)
    analysis_ids: list[str] = Field(min_length=1)
    source_unit_refs: list[str] = Field(min_length=1)


class PreviewArtifact(StrictModel):
    """Pre-release preview metadata with sample rows, statistics, and lineage."""

    preview_id: str = Field(pattern=r"^PVW-\d{3}$")
    release_id: str = Field(pattern=r"^REL-\d{3}$")
    product: TargetProduct
    preview_samples: list[PreviewSample] = Field(min_length=1)
    statistics: PreviewStatistics
    lineage_summary: PreviewLineageSummary
    created_at: str = Field(min_length=1)
    created_by: str = Field(min_length=1)
    notes: str | None = None


class PreviewRequest(StrictModel):
    """Inputs required to build a preview artifact."""

    preview_id: str = Field(pattern=r"^PVW-\d{3}$")
    release_id: str = Field(pattern=r"^REL-\d{3}$")
    product: TargetProduct
    source_registry_version: str = Field(min_length=1)
    builder_config_hash: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")
    created_at: str = Field(min_length=1)
    created_by: str = Field(min_length=1)
    max_samples: int | None = Field(default=None, ge=1)
    notes: str | None = None


def _preview_content(record: ConstructionRecord) -> dict[str, Any]:
    content: dict[str, Any] = {}
    if record.messages:
        content["messages"] = [message.model_dump() for message in record.messages]
    if record.prompt is not None:
        content["prompt"] = record.prompt
    if record.chosen is not None:
        content["chosen"] = record.chosen
    if record.rejected is not None:
        content["rejected"] = record.rejected
    if record.query is not None:
        content["query"] = record.query
    if record.answer is not None:
        content["answer"] = record.answer
    if record.citations:
        content["citations"] = record.citations
    content["judge_scores"] = {name: result.score for name, result in record.judge_results.items()}
    content["use_policies"] = [policy.value for policy in record.use_policies]
    return content


def build_preview_artifact(request: PreviewRequest, records: list[ConstructionRecord]) -> PreviewArtifact:
    """Build a pre-release preview artifact from construction records."""

    if not records:
        raise ValueError("preview artifact requires at least one construction record")

    sample_records = records if request.max_samples is None else records[: request.max_samples]
    samples = [
        PreviewSample(
            index=index,
            source_id=record.source_id,
            analysis_id=record.analysis_id,
            contribution_mode=record.contribution_mode.value,
            human_review_status=record.human_review_status,
            preview_content=_preview_content(record),
        )
        for index, record in enumerate(sample_records)
    ]
    review_counts = Counter(record.human_review_status.value for record in records)
    mode_counts = Counter(record.contribution_mode.value for record in records)
    first = records[0]
    statistics = PreviewStatistics(
        total_records=len(records),
        total_source_ids=len({record.source_id for record in records}),
        total_analysis_ids=len({record.analysis_id for record in records}),
        by_human_review_status=dict(sorted(review_counts.items())),
        by_contribution_mode=dict(sorted(mode_counts.items())),
    )
    lineage_summary = PreviewLineageSummary(
        source_registry_version=request.source_registry_version,
        construction_spec_version=first.construction_spec_version,
        prompt_version=first.prompt_version,
        model_alias=first.model_alias,
        builder_config_hash=request.builder_config_hash,
        source_ids=sorted({record.source_id for record in records}),
        analysis_ids=sorted({record.analysis_id for record in records}),
        source_unit_refs=sorted({ref for record in records for ref in record.source_unit_refs}),
    )
    return PreviewArtifact(
        preview_id=request.preview_id,
        release_id=request.release_id,
        product=request.product,
        preview_samples=samples,
        statistics=statistics,
        lineage_summary=lineage_summary,
        created_at=request.created_at,
        created_by=request.created_by,
        notes=request.notes,
    )
