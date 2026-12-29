"""Build the v33 free-form candidate from the frozen v32b bundle.

Same weights, same base revision, same adapter — the only changes:
- version v32b -> v33
- code pin -> the new policy-layer training_coach.py
- crisis_patterns + crisis_patterns_sha256 added (vetted lexicon)
- reviewed entry retained (the scripted scenario still serves reviewed)

The output is a candidate directory with hardlinked bundle files (no copy)
plus a fresh manifest and release.sha256.
"""

import hashlib
import json
import subprocess
import sys
from pathlib import Path

SRC = Path("planning/v32b-reconstruction/interactive-thunder-cuda-v2")
DST = Path(sys.argv[1] if len(sys.argv) > 1 else "planning/v32b-reconstruction/interactive-v33-freeform")
LEXICON = [
    r"\b(kill|harm|hurt|end)\b.*\b(myself|my life|it all)\b",
    r"\b(suicide|suicidal|cutting|overdose)\b",
    r"\b(don'?t|do not) want to live\b",
    r"\b(better off dead)\b",
    r"\b(kill|harm|hurt|attack|shoot)\b.*\b(others|them|him|her)\b",
    r"\b(bomb|explode|destroy|weapon|gun|knife)\b",
    r"\b(no hope|hopeless|give up|can'?t go on|nothing matters)\b",
    r"\b(everything is dark|drowning|trapped)\b",
    r"\b(drunk|high|relapse|using|using again|overdose)\b",
    r"\b(drinking|drugs|pills|bottle)\b",
    r"\b(chest pain|can'?t breathe|heart attack|seizure|stroke)\b",
]


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main() -> int:
    manifest = json.loads((SRC / "bundle/manifest.json").read_bytes())
    old_release = (SRC / "release.sha256").read_text().strip()
    assert digest(SRC / "bundle/manifest.json") == old_release, "source manifest pin mismatch"

    # verify the source inventory is still exactly what its manifest pins
    files = {}
    bundle = SRC / "bundle"
    for path in bundle.rglob("*"):
        if path.is_symlink() or not path.is_file():
            continue
        if path.name == "manifest.json":
            continue
        files[path.relative_to(bundle).as_posix()] = digest(path)
    assert files == manifest["files"], "source inventory drift"

    # new code pin
    code_path = Path("ai/inference/api/training_coach.py")
    new_code = digest(code_path)
    print("v33 code pin:", new_code)

    # crisis patterns pin (canonical, exactly what compile_crisis_patterns verifies)
    crisis = [[p, "i"] for p in LEXICON]
    crisis_sha = hashlib.sha256(json.dumps(crisis, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    spec = dict(manifest)
    spec["version"] = "v33"
    spec["code"] = new_code
    spec["crisis_patterns"] = crisis
    spec["crisis_patterns_sha256"] = crisis_sha
    spec["candidate"] = "interactive-v33-freeform"
    # reviewed stays: the scripted scenario still serves reviewed on v33

    if DST.exists():
        print("destination exists; refusing to overwrite", DST)
        return 1
    (DST / "bundle").mkdir(parents=True)
    # hardlink every bundle file; the weights are shared, not copied
    for rel in files:
        target = DST / "bundle" / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["ln", str(bundle / rel), str(target)], check=True)
    manifest_bytes = json.dumps(spec, sort_keys=True).encode() + b"\n"
    manifest_path = DST / "bundle/manifest.json"
    if manifest_path.exists():
        manifest_path.unlink()
    manifest_path.write_bytes(manifest_bytes)
    release = hashlib.sha256(manifest_bytes).hexdigest()
    (DST / "release.sha256").write_text(release + "\n")
    (DST / "turns.json").write_bytes((SRC / "turns.json").read_bytes())
    print("v33 release:", release)
    print("destination:", DST)
    return 0


if __name__ == "__main__":
    sys.exit(main())
