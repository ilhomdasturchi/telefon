"""Create dist/telefon.zip quickly (store already-compressed binaries)."""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PORTABLE = ROOT / "dist" / "telefon-portable"
ZIP_PATH = ROOT / "dist" / "telefon.zip"

# EXEs/resources barely shrink with deflate — storing is much faster.
STORE_SUFFIXES = {".exe", ".neu", ".dll", ".pak", ".dat", ".bin"}


def main() -> int:
    if not PORTABLE.is_dir():
        print(f"Missing {PORTABLE}", file=sys.stderr)
        return 1

    files: list[Path] = []
    for dirpath, _dirnames, filenames in os.walk(PORTABLE):
        for name in filenames:
            path = Path(dirpath) / name
            # Public zip. Never ship the real .env (keys) or runtime logs.
            rel = path.relative_to(PORTABLE)
            if path.name == ".env" or (rel.parts and rel.parts[0] == "logs"):
                continue
            files.append(path)
    files.sort(key=lambda p: str(p).lower())

    if ZIP_PATH.exists():
        ZIP_PATH.unlink()

    t0 = time.perf_counter()
    with zipfile.ZipFile(ZIP_PATH, mode="w", allowZip64=True) as zf:
        for path in files:
            rel = path.relative_to(PORTABLE).as_posix()
            if path.suffix.lower() in STORE_SUFFIXES:
                zinfo = zipfile.ZipInfo.from_file(path, arcname=rel)
                zinfo.compress_type = zipfile.ZIP_STORED
                zf.writestr(zinfo, path.read_bytes())
            else:
                zf.write(
                    path,
                    arcname=rel,
                    compress_type=zipfile.ZIP_DEFLATED,
                    compresslevel=1,
                )

    digest = hashlib.sha256(ZIP_PATH.read_bytes()).hexdigest()
    elapsed = time.perf_counter() - t0
    size = ZIP_PATH.stat().st_size
    print(f"zip {ZIP_PATH.name}: {size / (1024 * 1024):.1f} MB in {elapsed:.1f}s", flush=True)
    print(json.dumps({"path": str(ZIP_PATH), "sha256": digest, "bytes": size}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
