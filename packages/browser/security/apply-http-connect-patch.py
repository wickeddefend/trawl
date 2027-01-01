#!/usr/bin/env python3
"""Apply the pinned browser HTTP transport compatibility patch at image build time."""

import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
from zipfile import ZipFile

from omni_archive import open_archive


MODULE = "modules/juggler/NetworkObserver.js"
SOURCE_SHA256 = "a254d7c101467d59e7b56e0e20ca14f5894dd3bf7be9dc7b9db49eed8e4cd800"
PATCHED_SHA256 = "5466e52aa7046ba858928694a005ead762314587898ec7bc78e4d7d4163cfae9"
PATCH = Path(__file__).with_name("http-connect-auth.patch")


def apply(root: Path):
    archive = root / "omni.ja"
    temporary = archive.with_suffix(".http-patched")
    try:
        with open_archive(archive) as source:
            if source.namelist().count(MODULE) != 1:
                raise ValueError("Expected exactly one Firefox network observer")
            original = source.read(MODULE)
            if hashlib.sha256(original).hexdigest() != SOURCE_SHA256:
                raise ValueError("Unexpected pinned Firefox network observer")
            with tempfile.TemporaryDirectory() as directory:
                module = Path(directory) / "NetworkObserver.js"
                module.write_bytes(original)
                subprocess.run(["patch", "--batch", "--forward", "--fuzz=0", str(module), "-i", str(PATCH)], check=True)
                patched = module.read_bytes()
            if hashlib.sha256(patched).hexdigest() != PATCHED_SHA256:
                raise ValueError("Unexpected patched Firefox network observer")
            with ZipFile(temporary, "w") as target:
                target.comment = source.comment
                for entry in source.infolist():
                    data = patched if entry.filename == MODULE else source.read(entry)
                    target.writestr(entry, data)
        temporary.chmod(archive.stat().st_mode)
        temporary.replace(archive)
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    apply(Path(sys.argv[1]))
