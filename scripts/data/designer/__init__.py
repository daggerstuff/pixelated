"""Source-aware dataset construction with NVIDIA Data Designer."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

_PROJECT_ROOT = Path(__file__).resolve().parents[3]
_VENDORED_DATA_DESIGNER_PATHS = (
    _PROJECT_ROOT / "ai/DataDesigner/packages/data-designer-config/src",
    _PROJECT_ROOT / "ai/DataDesigner/packages/data-designer-engine/src",
    _PROJECT_ROOT / "ai/DataDesigner/packages/data-designer/src",
)


def ensure_data_designer_importable() -> None:
    """Expose the vendored Data Designer sources when the environment lacks the package."""

    if importlib.util.find_spec("data_designer") is not None:
        return
    for path in _VENDORED_DATA_DESIGNER_PATHS:
        resolved = str(path)
        if path.is_dir() and resolved not in sys.path:
            sys.path.insert(0, resolved)


ensure_data_designer_importable()
