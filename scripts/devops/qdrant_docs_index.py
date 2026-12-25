#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12,<3.14"
# dependencies = [
#   "fastembed>=0.6.0",
#   "python-dotenv>=1.0.1",
#   "qdrant-client>=1.16.2",
# ]
# ///
"""Index non-PHI repository documentation into Qdrant for mcp-server-qdrant.

Builds deterministic, heading-aware Markdown chunks matching the exact vector
name (``fast-all-minilm-l6-v2``) and payload layout (``{"document", "metadata"}``)
used by ``mcp-server-qdrant``, so any MCP client calling ``qdrant-find`` can
search repository architecture, policies, and runbooks incrementally.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import sys
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

DEFAULT_COLLECTION = "pixelated_docs"
DEFAULT_EMBEDDING_MODEL = "sentence-transformers/all-MiniLM-L6-v2"
DEFAULT_MAX_CHARS = 1600
DEFAULT_OVERLAP_CHARS = 200
DEFAULT_BATCH_SIZE = 64
LOCAL_QDRANT_URL = "http://localhost:6333"

DEFAULT_INCLUDE_PATTERNS = (
    "AGENTS.md",
    "CONTRIBUTING.md",
    "README.md",
    "TASTES.md",
    "docs/**/*.md",
    "infra/**/README.md",
    "scripts/**/README*.md",
    ".github/**/*.md",
)

DEFAULT_EXCLUDE_PREFIXES = (
    ".git/",
    ".venv/",
    "node_modules/",
    "dist/",
    "docs/archive/",
    "docs/planning/archive/",
)

HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
UUID_NAMESPACE = uuid.UUID("6ba7b811-9dad-11d1-80b4-00c04fd430c8")


@dataclass(frozen=True)
class DocChunk:
    """Single Markdown chunk prepared for Qdrant upsert."""

    point_id: str
    path: str
    title: str
    section: str
    chunk_index: int
    content: str
    sha256: str


@dataclass(frozen=True)
class ExistingPoint:
    """Minimal metadata tracked for incremental diffing."""

    point_id: str
    path: str
    sha256: str


@dataclass(frozen=True)
class SyncPlan:
    """Incremental changes computed between local chunks and Qdrant state."""

    to_upsert: list[DocChunk]
    to_delete: list[str]
    unchanged_count: int


@dataclass(frozen=True)
class IndexConfig:
    """Configuration for document discovery and chunking."""

    repo_root: Path
    collection: str = DEFAULT_COLLECTION
    model_name: str = DEFAULT_EMBEDDING_MODEL
    max_chars: int = DEFAULT_MAX_CHARS
    overlap_chars: int = DEFAULT_OVERLAP_CHARS
    batch_size: int = DEFAULT_BATCH_SIZE
    include_patterns: tuple[str, ...] = DEFAULT_INCLUDE_PATTERNS
    exclude_prefixes: tuple[str, ...] = DEFAULT_EXCLUDE_PREFIXES
    full_rebuild: bool = False


@dataclass
class SyncSummary:
    """Summary returned after running an index sync."""

    files_scanned: int
    total_chunks: int
    upserted: int
    deleted: int
    unchanged: int
    dry_run: bool = False
    collection: str = DEFAULT_COLLECTION
    vector_name: str = ""
    warnings: list[str] = field(default_factory=list)


class VectorBackend(Protocol):
    """Abstract storage/embedding interface so indexing logic stays testable."""

    @property
    def vector_name(self) -> str: ...

    def ensure_collection(self, collection: str, recreate: bool = False) -> None: ...

    def list_existing_points(self, collection: str) -> list[ExistingPoint]: ...

    def upsert_chunks(self, collection: str, chunks: list[DocChunk]) -> None: ...

    def delete_points(self, collection: str, point_ids: list[str]) -> None: ...

    def search(self, collection: str, query: str, limit: int) -> list[dict[str, Any]]: ...

    def collection_stats(self, collection: str) -> dict[str, Any]: ...


def fastembed_vector_name(model_name: str) -> str:
    """Return the Qdrant named-vector key expected by mcp-server-qdrant."""
    short = model_name.rsplit("/", maxsplit=1)[-1].lower()
    return f"fast-{short}"


def deterministic_point_id(rel_path: str, chunk_index: int) -> str:
    """Build a deterministic UUID string for a document chunk."""
    return str(uuid.uuid5(UUID_NAMESPACE, f"pixelated-docs:{rel_path}:{chunk_index}"))


def discover_doc_files(
    repo_root: Path,
    include_patterns: tuple[str, ...] = DEFAULT_INCLUDE_PATTERNS,
    exclude_prefixes: tuple[str, ...] = DEFAULT_EXCLUDE_PREFIXES,
) -> list[Path]:
    """Discover non-PHI Markdown files inside ``repo_root`` deterministically."""
    seen: dict[str, Path] = {}
    root_resolved = repo_root.resolve()

    for pattern in include_patterns:
        for candidate in repo_root.glob(pattern):
            if not candidate.is_file():
                continue
            try:
                rel = candidate.resolve().relative_to(root_resolved).as_posix()
            except ValueError:
                continue
            if any(rel.startswith(prefix) for prefix in exclude_prefixes):
                continue
            seen[rel] = candidate

    return [seen[key] for key in sorted(seen)]


def _extract_title(lines: list[str], fallback: str) -> str:
    for line in lines:
        match = HEADING_RE.match(line)
        if match and len(match.group(1)) == 1:
            return match.group(2).strip()
    return fallback


def _split_oversized_text(text: str, max_chars: int, overlap_chars: int) -> list[str]:
    if len(text) <= max_chars:
        return [text]

    parts: list[str] = []
    start = 0
    step_min = max(1, max_chars - overlap_chars)

    while start < len(text):
        end = min(len(text), start + max_chars)
        if end < len(text):
            newline_pos = text.rfind("\n\n", start + step_min // 2, end)
            if newline_pos == -1:
                newline_pos = text.rfind("\n", start + step_min // 2, end)
            if newline_pos != -1 and newline_pos > start:
                end = newline_pos

        piece = text[start:end].strip()
        if piece:
            parts.append(piece)

        if end >= len(text):
            break
        next_start = max(start + 1, end - overlap_chars)
        start = next_start

    return parts


def chunk_markdown(
    rel_path: str,
    markdown_text: str,
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    overlap_chars: int = DEFAULT_OVERLAP_CHARS,
) -> list[DocChunk]:
    """Split a Markdown file into heading-aware chunks with deterministic IDs."""
    stripped = markdown_text.strip()
    if not stripped:
        return []

    lines = markdown_text.splitlines()
    doc_title = _extract_title(lines, fallback=Path(rel_path).stem)

    sections: list[tuple[str, str]] = []
    current_heading = doc_title
    current_lines: list[str] = []

    for line in lines:
        match = HEADING_RE.match(line)
        if match:
            body = "\n".join(current_lines).strip()
            if body:
                sections.append((current_heading, body))
            current_heading = match.group(2).strip()
            current_lines = [line]
        else:
            current_lines.append(line)

    tail = "\n".join(current_lines).strip()
    if tail:
        sections.append((current_heading, tail))

    merged_sections: list[tuple[str, str]] = []
    for heading, body in sections:
        if merged_sections and len(merged_sections[-1][1]) + len(body) + 2 <= max_chars // 2:
            prev_heading, prev_body = merged_sections[-1]
            merged_sections[-1] = (prev_heading, f"{prev_body}\n\n{body}")
        else:
            merged_sections.append((heading, body))

    chunks: list[DocChunk] = []
    chunk_index = 0
    for section, body in merged_sections:
        for piece in _split_oversized_text(body, max_chars=max_chars, overlap_chars=overlap_chars):
            full_text = f"[{rel_path} — {section}]\n{piece}"
            digest = hashlib.sha256(full_text.encode("utf-8")).hexdigest()
            chunks.append(
                DocChunk(
                    point_id=deterministic_point_id(rel_path, chunk_index),
                    path=rel_path,
                    title=doc_title,
                    section=section,
                    chunk_index=chunk_index,
                    content=full_text,
                    sha256=digest,
                )
            )
            chunk_index += 1

    return chunks


def build_sync_plan(
    local_chunks: list[DocChunk],
    existing_points: list[ExistingPoint],
    *,
    full_rebuild: bool = False,
) -> SyncPlan:
    """Compute incremental upserts and stale point deletions."""
    if full_rebuild:
        return SyncPlan(to_upsert=list(local_chunks), to_delete=[], unchanged_count=0)

    existing_by_id = {pt.point_id: pt for pt in existing_points}
    local_ids = {chunk.point_id for chunk in local_chunks}

    to_upsert: list[DocChunk] = []
    unchanged = 0
    for chunk in local_chunks:
        prior = existing_by_id.get(chunk.point_id)
        if prior is not None and prior.sha256 == chunk.sha256:
            unchanged += 1
        else:
            to_upsert.append(chunk)

    to_delete = sorted(pt_id for pt_id in existing_by_id if pt_id not in local_ids)
    return SyncPlan(to_upsert=to_upsert, to_delete=to_delete, unchanged_count=unchanged)


def load_dotenv_if_present(repo_root: Path) -> None:
    """Load ``.env`` variables into ``os.environ`` without overwriting set vars."""
    env_file = repo_root / ".env"
    if not env_file.is_file():
        return
    try:
        from dotenv import load_dotenv

        load_dotenv(env_file, override=False)
    except ImportError:
        for raw_line in env_file.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", maxsplit=1)
            key = key.strip()
            val = val.strip().strip("'").strip('"')
            os.environ.setdefault(key, val)


def resolve_qdrant_connection(*, use_local: bool = False) -> tuple[str, str | None]:
    """Resolve Qdrant URL and optional API key from flags or environment."""
    if use_local:
        return LOCAL_QDRANT_URL, None
    url = os.environ.get("QDRANT_URL") or os.environ.get("VECTOR_STORE_URL") or LOCAL_QDRANT_URL
    api_key = os.environ.get("QDRANT_API_KEY") or os.environ.get("VECTOR_STORE_API_KEY") or None
    return url.rstrip("/"), api_key


class QdrantBackend:
    """Live Qdrant + FastEmbed implementation matching mcp-server-qdrant."""

    def __init__(self, url: str, api_key: str | None, model_name: str = DEFAULT_EMBEDDING_MODEL):
        from fastembed import TextEmbedding
        from qdrant_client import QdrantClient

        self._url = url
        self._model_name = model_name
        self._vector_name = fastembed_vector_name(model_name)
        self._client = QdrantClient(url=url, api_key=api_key, timeout=30.0)
        self._embedder = TextEmbedding(model_name)

    @property
    def vector_name(self) -> str:
        return self._vector_name

    def _vector_size(self) -> int:
        desc = self._embedder._get_model_description(self._model_name)
        return int(desc.dim)

    def ensure_collection(self, collection: str, recreate: bool = False) -> None:
        from qdrant_client import models

        exists = self._client.collection_exists(collection)
        if recreate and exists:
            self._client.delete_collection(collection)
            exists = False

        if not exists:
            self._client.create_collection(
                collection_name=collection,
                vectors_config={
                    self._vector_name: models.VectorParams(
                        size=self._vector_size(),
                        distance=models.Distance.COSINE,
                    )
                },
            )
            self._client.create_payload_index(
                collection_name=collection,
                field_name="metadata.path",
                field_schema=models.PayloadSchemaType.KEYWORD,
            )

    def list_existing_points(self, collection: str) -> list[ExistingPoint]:
        if not self._client.collection_exists(collection):
            return []

        points: list[ExistingPoint] = []
        offset: Any = None
        while True:
            batch, next_offset = self._client.scroll(
                collection_name=collection,
                limit=256,
                offset=offset,
                with_payload=["metadata.path", "metadata.sha256"],
                with_vectors=False,
            )
            for item in batch:
                meta = (item.payload or {}).get("metadata") or {}
                points.append(
                    ExistingPoint(
                        point_id=str(item.id),
                        path=str(meta.get("path", "")),
                        sha256=str(meta.get("sha256", "")),
                    )
                )
            if next_offset is None:
                break
            offset = next_offset
        return points

    def upsert_chunks(self, collection: str, chunks: list[DocChunk]) -> None:
        from qdrant_client import models

        if not chunks:
            return
        now_iso = datetime.now(UTC).isoformat()
        vectors = [vec.tolist() for vec in self._embedder.passage_embed([c.content for c in chunks])]
        points = [
            models.PointStruct(
                id=chunk.point_id,
                vector={self._vector_name: vec},
                payload={
                    "document": chunk.content,
                    "metadata": {
                        "path": chunk.path,
                        "title": chunk.title,
                        "section": chunk.section,
                        "chunk_index": chunk.chunk_index,
                        "sha256": chunk.sha256,
                        "indexed_at": now_iso,
                    },
                },
            )
            for chunk, vec in zip(chunks, vectors, strict=True)
        ]
        self._client.upsert(collection_name=collection, points=points)

    def delete_points(self, collection: str, point_ids: list[str]) -> None:
        from qdrant_client import models

        if not point_ids:
            return
        self._client.delete(
            collection_name=collection,
            points_selector=models.PointIdsList(points=point_ids),
        )

    def search(self, collection: str, query: str, limit: int) -> list[dict[str, Any]]:
        if not self._client.collection_exists(collection):
            return []
        query_vec = next(iter(self._embedder.query_embed([query]))).tolist()
        response = self._client.query_points(
            collection_name=collection,
            query=query_vec,
            using=self._vector_name,
            limit=limit,
            with_payload=True,
        )
        results: list[dict[str, Any]] = []
        for hit in response.points:
            payload = hit.payload or {}
            results.append(
                {
                    "score": float(hit.score),
                    "document": payload.get("document", ""),
                    "metadata": payload.get("metadata", {}),
                }
            )
        return results

    def collection_stats(self, collection: str) -> dict[str, Any]:
        exists = self._client.collection_exists(collection)
        if not exists:
            return {"collection": collection, "exists": False, "points_count": 0}
        info = self._client.get_collection(collection)
        return {
            "collection": collection,
            "exists": True,
            "points_count": info.points_count,
            "status": str(info.status),
            "vector_name": self._vector_name,
        }


def collect_repo_chunks(config: IndexConfig) -> tuple[int, list[DocChunk], list[str]]:
    """Read and chunk all matched Markdown files under ``config.repo_root``."""
    files = discover_doc_files(
        config.repo_root,
        include_patterns=config.include_patterns,
        exclude_prefixes=config.exclude_prefixes,
    )
    all_chunks: list[DocChunk] = []
    warnings: list[str] = []
    root_resolved = config.repo_root.resolve()

    for path in files:
        rel_path = path.resolve().relative_to(root_resolved).as_posix()
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError as exc:
            warnings.append(f"Skipped non-UTF-8 file {rel_path}: {exc}")
            continue
        all_chunks.extend(
            chunk_markdown(
                rel_path,
                text,
                max_chars=config.max_chars,
                overlap_chars=config.overlap_chars,
            )
        )

    return len(files), all_chunks, warnings


def sync_docs_to_qdrant(
    config: IndexConfig,
    backend: VectorBackend | None,
    *,
    dry_run: bool = False,
) -> SyncSummary:
    """Discover, chunk, and incrementally sync repository docs into Qdrant."""
    files_scanned, local_chunks, warnings = collect_repo_chunks(config)
    vector_name = backend.vector_name if backend is not None else fastembed_vector_name(config.model_name)

    if dry_run or backend is None:
        return SyncSummary(
            files_scanned=files_scanned,
            total_chunks=len(local_chunks),
            upserted=len(local_chunks),
            deleted=0,
            unchanged=0,
            dry_run=True,
            collection=config.collection,
            vector_name=vector_name,
            warnings=warnings,
        )

    backend.ensure_collection(config.collection, recreate=config.full_rebuild)
    existing = [] if config.full_rebuild else backend.list_existing_points(config.collection)
    plan = build_sync_plan(local_chunks, existing, full_rebuild=config.full_rebuild)

    for start in range(0, len(plan.to_upsert), config.batch_size):
        backend.upsert_chunks(config.collection, plan.to_upsert[start : start + config.batch_size])

    for start in range(0, len(plan.to_delete), config.batch_size):
        backend.delete_points(config.collection, plan.to_delete[start : start + config.batch_size])

    return SyncSummary(
        files_scanned=files_scanned,
        total_chunks=len(local_chunks),
        upserted=len(plan.to_upsert),
        deleted=len(plan.to_delete),
        unchanged=plan.unchanged_count,
        dry_run=False,
        collection=config.collection,
        vector_name=vector_name,
        warnings=warnings,
    )


def _format_connection_error(exc: Exception, url: str) -> str:
    msg = str(exc)
    if "403" in msg or "forbidden" in msg.lower():
        return (
            f"Qdrant rejected access to {url} with HTTP 403 (Forbidden).\n"
            "Check Qdrant Cloud cluster status, IP allowlist/firewall rules, and API key permissions,\n"
            "or run against local Docker Qdrant with --local "
            "(docker compose -f infra/docker/docker-compose.qdrant.yml up -d)."
        )
    return (
        f"Failed to reach Qdrant at {url}: {exc}\n"
        "Verify QDRANT_URL / QDRANT_API_KEY in .env or pass --local for http://localhost:6333."
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Index and query non-PHI repo docs in Qdrant.")
    parser.add_argument("--repo-root", type=Path, default=Path.cwd(), help="Repository root path")
    parser.add_argument("--collection", default=None, help=f"Collection name (default: {DEFAULT_COLLECTION})")
    parser.add_argument("--local", action="store_true", help=f"Use {LOCAL_QDRANT_URL} without API key")

    sub = parser.add_subparsers(dest="command", required=True)

    idx = sub.add_parser("index", help="Index Markdown docs into Qdrant")
    idx.add_argument("--dry-run", action="store_true", help="Discover and chunk docs without contacting Qdrant")
    idx.add_argument("--full", action="store_true", help="Recreate collection and re-index all chunks")
    idx.add_argument("--max-chars", type=int, default=DEFAULT_MAX_CHARS)
    idx.add_argument("--overlap-chars", type=int, default=DEFAULT_OVERLAP_CHARS)
    idx.add_argument("--batch-size", type=int, default=DEFAULT_BATCH_SIZE)

    srch = sub.add_parser("search", help="Semantic search against indexed docs")
    srch.add_argument("query", help="Natural-language query")
    srch.add_argument("--limit", type=int, default=5)

    sub.add_parser("status", help="Show Qdrant collection status")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    repo_root = args.repo_root.resolve()
    load_dotenv_if_present(repo_root)

    collection = args.collection or os.environ.get("COLLECTION_NAME") or DEFAULT_COLLECTION
    url, api_key = resolve_qdrant_connection(use_local=args.local)

    if args.command == "index" and args.dry_run:
        config = IndexConfig(
            repo_root=repo_root,
            collection=collection,
            max_chars=args.max_chars,
            overlap_chars=args.overlap_chars,
            batch_size=args.batch_size,
            full_rebuild=args.full,
        )
        summary = sync_docs_to_qdrant(config, backend=None, dry_run=True)
        print(
            f"[dry-run] collection={summary.collection} vector={summary.vector_name} "
            f"files={summary.files_scanned} chunks={summary.total_chunks}"
        )
        for warning in summary.warnings:
            print(f"warning: {warning}", file=sys.stderr)
        return 0

    try:
        backend = QdrantBackend(url=url, api_key=api_key)
        if args.command == "index":
            config = IndexConfig(
                repo_root=repo_root,
                collection=collection,
                max_chars=args.max_chars,
                overlap_chars=args.overlap_chars,
                batch_size=args.batch_size,
                full_rebuild=args.full,
            )
            summary = sync_docs_to_qdrant(config, backend=backend, dry_run=False)
            print(
                f"Indexed {summary.collection} ({summary.vector_name}): "
                f"files={summary.files_scanned} total_chunks={summary.total_chunks} "
                f"upserted={summary.upserted} unchanged={summary.unchanged} deleted={summary.deleted}"
            )
        elif args.command == "search":
            hits = backend.search(collection=collection, query=args.query, limit=args.limit)
            if not hits:
                print(f"No matches in {collection}.")
                return 0
            for idx_num, hit in enumerate(hits, start=1):
                meta = hit["metadata"]
                print(f"[{idx_num}] score={hit['score']:.4f} path={meta.get('path')} section={meta.get('section')}")
                print(hit["document"][:400].strip())
                print("---")
        elif args.command == "status":
            stats = backend.collection_stats(collection)
            print(stats)
    except Exception as exc:
        print(_format_connection_error(exc, url), file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
