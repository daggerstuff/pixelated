# Data Designer construction tooling

Source-grounded construction configs and the PIX-4583 release/lineage tooling.

```bash
uv run pytest scripts/data/designer/tests -q
uv run python scripts/data/designer/scripts/dry_run_construction_release.py \
  --output-dir /tmp/pix4583-dry-run
```

See `docs/training/construction-release-registry.md` for artifact schemas,
reproducible commands, and the evidence required to publish a release.
