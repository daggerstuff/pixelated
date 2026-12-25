"""Unit tests for the Qdrant documentation indexer."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts" / "devops" / "qdrant_docs_index.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("qdrant_docs_index", SCRIPT_PATH)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["qdrant_docs_index"] = module
    spec.loader.exec_module(module)
    return module


qdi = _load_module()


class InMemoryVectorBackend:
    """In-memory VectorBackend test double mirroring mcp-server-qdrant payloads."""

    def __init__(self, model_name: str = qdi.DEFAULT_EMBEDDING_MODEL) -> None:
        self._vector_name = qdi.fastembed_vector_name(model_name)
        self.collections: dict[str, dict[str, dict[str, Any]]] = {}
        self.upsert_calls: list[list[str]] = []
        self.delete_calls: list[list[str]] = []

    @property
    def vector_name(self) -> str:
        return self._vector_name

    def ensure_collection(self, collection: str, recreate: bool = False) -> None:
        if recreate or collection not in self.collections:
            self.collections[collection] = {}

    def list_existing_points(self, collection: str) -> list[Any]:
        points = []
        for point_id, record in self.collections.get(collection, {}).items():
            meta = record["metadata"]
            points.append(
                qdi.ExistingPoint(
                    point_id=point_id,
                    path=meta["path"],
                    sha256=meta["sha256"],
                )
            )
        return points

    def upsert_chunks(self, collection: str, chunks: list[Any]) -> None:
        store = self.collections.setdefault(collection, {})
        self.upsert_calls.append([c.point_id for c in chunks])
        for chunk in chunks:
            store[chunk.point_id] = {
                "document": chunk.content,
                "metadata": {
                    "path": chunk.path,
                    "title": chunk.title,
                    "section": chunk.section,
                    "chunk_index": chunk.chunk_index,
                    "sha256": chunk.sha256,
                },
            }

    def delete_points(self, collection: str, point_ids: list[str]) -> None:
        store = self.collections.setdefault(collection, {})
        self.delete_calls.append(list(point_ids))
        for point_id in point_ids:
            store.pop(point_id, None)

    def search(self, collection: str, query: str, limit: int) -> list[dict[str, Any]]:
        terms = query.lower().split()
        hits = []
        for record in self.collections.get(collection, {}).values():
            doc_lower = record["document"].lower()
            matches = sum(1 for t in terms if t in doc_lower)
            if matches:
                hits.append(
                    {
                        "score": matches / max(1, len(terms)),
                        "document": record["document"],
                        "metadata": record["metadata"],
                    }
                )
        hits.sort(key=lambda item: item["score"], reverse=True)
        return hits[:limit]

    def collection_stats(self, collection: str) -> dict[str, Any]:
        exists = collection in self.collections
        return {
            "collection": collection,
            "exists": exists,
            "points_count": len(self.collections.get(collection, {})),
            "vector_name": self._vector_name,
        }


def test_fastembed_vector_name_matches_mcp_server_qdrant() -> None:
    assert qdi.fastembed_vector_name("sentence-transformers/all-MiniLM-L6-v2") == "fast-all-minilm-l6-v2"


def test_discover_doc_files_excludes_archive_and_secrets(tmp_path: Path) -> None:
    (tmp_path / "AGENTS.md").write_text("# Agents\nProtocol", encoding="utf-8")
    (tmp_path / ".env").write_text("SECRET=123", encoding="utf-8")
    (tmp_path / "docs" / "guides").mkdir(parents=True)
    (tmp_path / "docs" / "guides" / "setup.md").write_text("# Setup\nRun pnpm dev", encoding="utf-8")
    (tmp_path / "docs" / "archive").mkdir(parents=True)
    (tmp_path / "docs" / "archive" / "old.md").write_text("# Old", encoding="utf-8")
    (tmp_path / "node_modules" / "pkg").mkdir(parents=True)
    (tmp_path / "node_modules" / "pkg" / "README.md").write_text("# Pkg", encoding="utf-8")

    found = [p.relative_to(tmp_path).as_posix() for p in qdi.discover_doc_files(tmp_path)]
    assert found == ["AGENTS.md", "docs/guides/setup.md"]


def test_chunk_markdown_respects_headings_size_and_deterministic_ids() -> None:
    text = (
        "# Main Title\n\nIntro paragraph.\n\n"
        "## Section Alpha\n\n" + ("Alpha sentence. " * 40) + "\n\n"
        "## Section Beta\n\nShort beta note."
    )
    chunks_a = qdi.chunk_markdown("docs/sample.md", text, max_chars=240, overlap_chars=40)
    chunks_b = qdi.chunk_markdown("docs/sample.md", text, max_chars=240, overlap_chars=40)

    assert len(chunks_a) > 2
    assert [c.point_id for c in chunks_a] == [c.point_id for c in chunks_b]
    assert all(c.title == "Main Title" for c in chunks_a)
    assert all(c.path == "docs/sample.md" for c in chunks_a)
    assert chunks_a[0].content.startswith("[docs/sample.md — ")


def test_incremental_sync_upserts_updates_and_deletes_stale(tmp_path: Path) -> None:
    (tmp_path / "docs").mkdir()
    doc_a = tmp_path / "docs" / "alpha.md"
    doc_b = tmp_path / "docs" / "beta.md"
    doc_a.write_text("# Alpha\nFirst version of alpha documentation.", encoding="utf-8")
    doc_b.write_text("# Beta\nBeta documentation.", encoding="utf-8")

    backend = InMemoryVectorBackend()
    cfg = qdi.IndexConfig(repo_root=tmp_path, collection="test_docs", batch_size=2)

    first = qdi.sync_docs_to_qdrant(cfg, backend=backend)
    assert first.files_scanned == 2
    assert first.upserted == 2
    assert first.deleted == 0
    assert first.unchanged == 0

    second = qdi.sync_docs_to_qdrant(cfg, backend=backend)
    assert second.upserted == 0
    assert second.deleted == 0
    assert second.unchanged == 2

    doc_a.write_text("# Alpha\nUpdated content for alpha.", encoding="utf-8")
    doc_b.unlink()
    third = qdi.sync_docs_to_qdrant(cfg, backend=backend)
    assert third.files_scanned == 1
    assert third.upserted == 1
    assert third.deleted == 1
    assert third.unchanged == 0

    hits = backend.search("test_docs", "updated alpha", limit=3)
    assert len(hits) == 1
    assert hits[0]["metadata"]["path"] == "docs/alpha.md"


def test_cli_dry_run_against_repo_docs() -> None:
    exit_code = qdi.main(["--repo-root", str(REPO_ROOT), "index", "--dry-run"])
    assert exit_code == 0
