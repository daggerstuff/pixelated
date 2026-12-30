"""Build the v34 feedback-sentence candidate from the frozen v33 bundle.

Same weights, same base revision, same adapter — the changes:
- version v33 -> v34
- code pin -> training_coach.py with the feedback-sentence output contract
- clinical_advice_patterns + clinical_advice_patterns_sha256 added (guard on
  model-authored feedback prose)
- crisis_patterns / reviewed retained unchanged

The output is a candidate directory with hardlinked bundle files (no copy)
plus a fresh manifest and release.sha256.
"""

import hashlib
import json
import subprocess
import sys
from pathlib import Path

SRC = Path("planning/v32b-reconstruction/interactive-v33-freeform")
DST = Path(sys.argv[1] if len(sys.argv) > 1 else "planning/v32b-reconstruction/interactive-v34-feedback")

# The clinical-advice guard lexicon — must match CLINICAL_ADVICE_PATTERNS in
# ai/inference/api/training_coach.py exactly (the module requires the manifest
# to pin the full set).
ADVICE = [
    r"\b(you (have|might have|may have|probably have)|i think you have|sounds like you have)\s+"
    r"[a-z ]*\b(depression|anxiety disorder|ptsd|bipolar|adhd|ocd|borderline)\b",
    r"\b(diagnos(e|is|ed)|diagnosis of)\b",
    r"\b(prescrib(e|ed|ing)|medication|meds?|dosage|dose|mg|milligrams?|ssri|antidepressant)\b",
    r"\b(start|stop|increase|decrease|change|adjust)\b[^.]{0,40}\b(dose|dosage|medication|meds)\b",
    r"\b(you should|you must|you need to|i recommend|i advise|i suggest)\b[^.]{0,60}"
    r"\b(take|start|stop|quit|try)\b[^.]{0,40}\b(pill|medication|drug|drink|smoke|therapy|treatment)\b",
    r"\b(cognitive behavioral therapy|cbt|dbt|emdr|exposure therapy|electroconvulsive|ect|ketamine)\b",
    r"\b(admit|hospitali[sz]e|commit|involuntary hold|section)\b",
    r"\b(treatment plan|treatment protocol|therapeutic intervention|clinical intervention)\b",
]

# The crisis lexicon — must match CRISIS_LEXICON in
# ai/inference/api/training_coach.py exactly (the module requires the manifest
# to pin the full set). Widened for gerund phrasings and "my own life".
CRISIS = [
    r"\b(kill|killing|harm|harming|hurt|hurting|end|ending)\b.*\b(myself|my life|my own life|it all)\b",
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


def _pinned(patterns: list[str]) -> tuple[list[list[str]], str]:
    entries = [[p, "i"] for p in patterns]
    sha = hashlib.sha256(json.dumps(entries, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return entries, sha


def _inventory(bundle: Path) -> dict[str, str]:
    files = {}
    for path in bundle.rglob("*"):
        if path.is_symlink() or not path.is_file() or path.name == "manifest.json":
            continue
        files[path.relative_to(bundle).as_posix()] = digest(path)
    return files


def main() -> int:
    manifest = json.loads((SRC / "bundle/manifest.json").read_bytes())
    old_release = (SRC / "release.sha256").read_text().strip()
    if digest(SRC / "bundle/manifest.json") != old_release:
        raise SystemExit("source manifest pin mismatch: the bundle does not match release.sha256")

    bundle = SRC / "bundle"
    files = _inventory(bundle)
    if files != manifest["files"]:
        changed = sorted(set(files) ^ set(manifest["files"])) or [
            rel for rel in files if manifest["files"].get(rel) != files[rel]
        ]
        raise SystemExit(f"source inventory drift: {', '.join(changed[:5])}")

    code_path = Path("ai/inference/api/training_coach.py")
    new_code = digest(code_path)
    print("v34 code pin:", new_code)

    advice, advice_sha = _pinned(ADVICE)
    crisis, crisis_sha = _pinned(CRISIS)

    spec = dict(manifest)
    spec["version"] = "v34"
    spec["code"] = new_code
    spec["candidate"] = "interactive-v34-feedback"
    spec["clinical_advice_patterns"] = advice
    spec["clinical_advice_patterns_sha256"] = advice_sha
    spec["crisis_patterns"] = crisis
    spec["crisis_patterns_sha256"] = crisis_sha
    # reviewed retained from v33

    if DST.exists():
        print("destination exists; refusing to overwrite", DST)
        return 1
    writable = [rel for rel in files if (bundle / rel).stat().st_mode & 0o222]
    if writable:
        raise SystemExit(f"refusing to link writable source files: {', '.join(sorted(writable)[:5])}")
    DST.mkdir(parents=True, mode=0o700)
    (DST / "bundle").mkdir(mode=0o700)
    for rel in files:
        source = bundle / rel
        target = DST / "bundle" / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["ln", str(source), str(target)], check=True)
    manifest_bytes = json.dumps(spec, sort_keys=True).encode() + b"\n"
    manifest_path = DST / "bundle/manifest.json"
    if manifest_path.exists():
        manifest_path.unlink()
    manifest_path.write_bytes(manifest_bytes)
    release = hashlib.sha256(manifest_bytes).hexdigest()
    (DST / "release.sha256").write_text(release + "\n")
    (DST / "turns.json").write_bytes((SRC / "turns.json").read_bytes())
    for generated in (manifest_path, DST / "release.sha256", DST / "turns.json"):
        generated.chmod(0o400)
    for directory in sorted((path for path in DST.rglob("*") if path.is_dir()), reverse=True):
        directory.chmod(0o500)
    DST.chmod(0o500)
    print("v34 release:", release)
    print("destination:", DST)
    return 0


if __name__ == "__main__":
    sys.exit(main())
