import argparse
import hashlib
import json
import shutil
from pathlib import Path


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def freeze(source: Path, destination: Path, api: Path, device: str = "cpu") -> None:
    original = source / "bundle/manifest.json"
    raw = original.read_bytes()
    if digest(original) != (source / "release.sha256").read_text().strip():
        raise ValueError("source release pin mismatch")
    spec = json.loads(raw)
    bundle = source / "bundle"
    files: dict[str, str] = {}
    for path in bundle.rglob("*"):
        if path.is_symlink():
            raise ValueError("symlink in source bundle")
        if path != original and not path.is_dir():
            if not path.is_file() or path.stat().st_mode & 0o222:
                raise ValueError("source model files must be regular and read-only")
            files[path.relative_to(bundle).as_posix()] = digest(path)
    if not files or files != spec["files"]:
        raise ValueError("source inventory mismatch")
    spec["device"] = device
    spec["code"] = digest(api / "training_coach.py")
    spec["listener"] = digest(api / "coach_local.py")
    destination.mkdir(mode=0o700)
    for name in files:
        target = destination / "bundle" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(bundle / name, target)
    manifest = destination / "bundle/manifest.json"
    manifest.write_text(json.dumps(spec, sort_keys=True) + "\n")
    (destination / "release.sha256").write_text(digest(manifest) + "\n")
    (destination / "turns.json").write_bytes((source / "turns.json").read_bytes())
    if original.read_bytes() != raw:
        raise ValueError("source manifest changed during freeze")
    for path in destination.rglob("*"):
        if path.is_dir():
            path.chmod(0o500)
        elif path.relative_to(destination).as_posix() not in {f"bundle/{name}" for name in files}:
            path.chmod(0o400)
    destination.chmod(0o500)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--device", choices=("cpu", "cuda:0"), default="cpu")
    args = parser.parse_args()
    freeze(args.source, args.destination, Path(__file__).resolve().parents[2] / "ai/inference/api", args.device)


if __name__ == "__main__":
    main()
