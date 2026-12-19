#!/usr/bin/env python3
"""Build dist/dsh-multi-router-skill-<version>.zip from skills/dsh-multi-router/.

Usage (from the repository root):
    python3 scripts/build-skill-package.py
"""

from __future__ import annotations

import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "skills" / "dsh-multi-router"
DIST = ROOT / "dist"


def main():
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    version = package["version"]
    if not SOURCE.is_dir():
        raise SystemExit(f"skill source not found: {SOURCE}")
    if not (SOURCE / "SKILL.md").is_file():
        raise SystemExit(f"SKILL.md not found under {SOURCE}")

    DIST.mkdir(parents=True, exist_ok=True)
    output = DIST / f"dsh-multi-router-skill-{version}.zip"
    files = []
    for path in sorted(SOURCE.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(SOURCE)
        if "__pycache__" in relative.parts or path.suffix == ".pyc":
            continue
        files.append((path, relative))

    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path, relative in files:
            arcname = "dsh-multi-router/" + relative.as_posix()
            info = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o755 if path.name == "router.py" else 0o644) << 16
            archive.writestr(info, path.read_bytes())

    print(f"wrote {output.relative_to(ROOT)} ({output.stat().st_size} bytes, {len(files)} files)")


if __name__ == "__main__":
    main()
