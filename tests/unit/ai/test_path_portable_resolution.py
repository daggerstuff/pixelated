"""Regression tests for checkout-relative path resolution."""

from __future__ import annotations

import importlib
import json
import sys
import types
from pathlib import Path
from unittest.mock import patch

import pytest

from ai.tools.utilities.common import dataset_registry
from ai.tools.utilities.common.dataset_registry import (
    iter_dataset_refs,
    load_registry,
    resolve_fallback_path,
    resolve_portable_path,
)

REPO_ROOT = Path(__file__).resolve().parents[3]


class _PassThroughDecorator:
    def __call__(self, *args: object, **kwargs: object) -> object:
        if len(args) == 1 and callable(args[0]) and not kwargs:
            return args[0]
        return lambda obj: obj


class _FakeApp:
    def __init__(self, name: str) -> None:
        self.name = name

    def cls(self, *_args: object, **_kwargs: object) -> _PassThroughDecorator:
        return _PassThroughDecorator()

    def local_entrypoint(self, *_args: object, **_kwargs: object) -> _PassThroughDecorator:
        return _PassThroughDecorator()


class _FakeVolume:
    @classmethod
    def from_name(cls, _name: str) -> _FakeVolume:
        return cls()


class _FakeImage:
    @classmethod
    def debian_slim(cls, *_args: object, **_kwargs: object) -> _FakeImage:
        return cls()

    def pip_install(self, *_args: object, **_kwargs: object) -> _FakeImage:
        return self


def _make_decorator(*_args: object, **_kwargs: object) -> _PassThroughDecorator:
    return _PassThroughDecorator()


def _stub_heavy_modal_dependencies() -> dict[str, types.ModuleType]:
    modal = types.ModuleType("modal")
    modal.App = _FakeApp
    modal.Volume = _FakeVolume
    modal.Image = _FakeImage
    modal.enter = _make_decorator
    modal.exit = _make_decorator
    modal.method = _make_decorator

    vllm = types.ModuleType("vllm")
    vllm.LLM = object
    vllm.SamplingParams = object
    vllm_distributed = types.ModuleType("vllm.distributed")
    parallel_state = types.ModuleType("vllm.distributed.parallel_state")
    parallel_state.destroy_model_parallel = lambda: None

    return {
        "modal": modal,
        "vllm": vllm,
        "vllm.distributed": vllm_distributed,
        "vllm.distributed.parallel_state": parallel_state,
    }


def test_resolve_portable_path_resolves_repo_root_relative_existing_path() -> None:
    resolved = resolve_portable_path("ai/qa/validation/therapy_bench/golden_questions.json")

    assert resolved == REPO_ROOT / "ai/qa/validation/therapy_bench/golden_questions.json"
    assert resolved.is_file()


def test_resolve_portable_path_normalizes_parent_segments_within_checkout() -> None:
    resolved = resolve_portable_path("ai/configs/../configs/dataset_registry.json")

    assert resolved == REPO_ROOT / "ai/configs/dataset_registry.json"
    assert resolved.is_file()


@pytest.mark.parametrize(
    "escaping_path",
    [
        "../../ai/data/generated/dpo_preference_pairs_10k.jsonl",
        "../outside.json",
    ],
)
def test_resolve_portable_path_rejects_checkout_escapes(escaping_path: str) -> None:
    with pytest.raises(ValueError, match="escapes the checkout"):
        resolve_portable_path(escaping_path)


def test_resolve_portable_path_standalone_ai_checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ai_root = tmp_path
    target = ai_root / "data/generated/dpo_preference_pairs_10k.jsonl"
    target.parent.mkdir(parents=True)
    target.write_text("{}\n", encoding="utf-8")
    monkeypatch.setattr(dataset_registry, "get_repo_root", lambda: ai_root)
    monkeypatch.setattr(dataset_registry, "get_ai_root", lambda: ai_root)

    assert resolve_portable_path("data/generated/dpo_preference_pairs_10k.jsonl") == target
    assert resolve_portable_path("data/generated/missing.jsonl") == ai_root / "data/generated/missing.jsonl"


def test_resolve_portable_path_prefers_ai_root_in_parent_checkout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ai_root = tmp_path / "ai"
    ai_candidate = ai_root / "data/generated/dpo_preference_pairs_10k.jsonl"
    repo_candidate = tmp_path / "data/generated/dpo_preference_pairs_10k.jsonl"
    repo_prefixed = tmp_path / "ai/data/generated/repo_prefixed.jsonl"
    ai_root_prefixed = ai_root / "ai/data/generated/repo_prefixed.jsonl"
    for path in (ai_candidate, repo_candidate, repo_prefixed, ai_root_prefixed):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("{}\n", encoding="utf-8")
    monkeypatch.setattr(dataset_registry, "get_ai_root", lambda: ai_root)
    monkeypatch.setattr(dataset_registry, "get_repo_root", lambda: tmp_path)

    assert resolve_portable_path("data/generated/dpo_preference_pairs_10k.jsonl") == ai_candidate
    assert resolve_portable_path("ai/data/generated/repo_prefixed.jsonl") == repo_prefixed
    with pytest.raises(ValueError, match="escapes the checkout"):
        resolve_portable_path("../outside.json")


@pytest.mark.parametrize(
    "registry_relpath",
    [
        "ai/configs/dataset_registry.json",
        "ai/config/dataset_registry.json",
    ],
)
def test_registry_fallback_values_are_ai_root_relative(registry_relpath: str) -> None:
    registry = json.loads((REPO_ROOT / registry_relpath).read_text(encoding="utf-8"))
    local = registry["edge_case_sources"]["safety_dpo_pairs_10k"]["fallback_paths"]["local"]

    assert local == "data/generated/dpo_preference_pairs_10k.jsonl"
    assert not local.startswith("ai/")
    assert "../" not in local


def test_resolve_portable_path_leaves_absolute_urls_and_blank_unchanged() -> None:
    absolute = REPO_ROOT / "ai/configs/dataset_registry.json"

    assert resolve_portable_path(str(absolute)) == absolute
    assert resolve_portable_path("gdrive://datasets/example") == Path("gdrive://datasets/example")
    assert resolve_portable_path("") == Path("")
    assert resolve_portable_path("   ") == Path("   ")


def test_registry_fallback_paths_stay_inside_checkout() -> None:
    registry = load_registry()
    assert "../../ai/" not in json.dumps(registry)

    refs = [ref for ref in iter_dataset_refs(registry) if ref.key == "edge_case_sources.safety_dpo_pairs_10k"]
    assert len(refs) == 1
    resolved = resolve_fallback_path(refs[0])
    assert resolved is not None
    resolved_path = Path(resolved)
    assert resolved_path == REPO_ROOT / "ai/data/generated/dpo_preference_pairs_10k.jsonl"
    assert resolved_path.is_relative_to(REPO_ROOT)


def test_modal_app_default_paths_resolve_inside_checkout() -> None:
    module_name = "ai.infrastructure.deployment.modal_app"
    with patch.dict(sys.modules, _stub_heavy_modal_dependencies()):
        sys.modules.pop(module_name, None)
        modal_app = importlib.import_module(module_name)
        captured: dict[str, Path] = {}

        def fake_load_prompts(path: Path) -> tuple[list[str], list[str]]:
            captured["prompts"] = path
            return [], []

        def fake_load_existing_results(path: Path, _resume: bool) -> list[dict]:
            captured["output"] = path
            return []

        modal_app._load_prompts = fake_load_prompts
        modal_app._load_existing_results = fake_load_existing_results
        modal_app.main()

    prompts_path = captured["prompts"]
    output_path = captured["output"]
    assert prompts_path == REPO_ROOT / "ai/qa/validation/therapy_bench/golden_questions.json"
    assert prompts_path.is_file()
    assert output_path == REPO_ROOT / "ai/qa/validation/therapy_bench/evaluation_results_modal.json"
    assert output_path.parent.is_dir()
    assert output_path.is_relative_to(REPO_ROOT)
    assert "ai/lab/evals" not in output_path.as_posix()
