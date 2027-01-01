#!/usr/bin/env python3
"""Initialize the pinned Camoufox 159 bundle's OneCRL before pooled browser use.

The browser includes the revocation records and startup import. Its idle-startup
registration still waits for a window, so pooled browsers need the earlier hook.
"""

import hashlib
from pathlib import Path
import sys
from zipfile import ZipFile

from omni_archive import open_archive


MANIFEST = "components/components.manifest"
MANIFEST_SHA256 = "c2522c8d061631ab9855b7650ed07c5871bf991bd36683fee40bccdac594d66f"
IDLE_INIT = "category browser-idle-startup resource://gre/modules/psm/RemoteSecuritySettings.sys.mjs RemoteSecuritySettings.init"
EARLY_INIT = IDLE_INIT.replace("browser-idle-startup", "browser-before-ui-startup")


def prepare(root: Path):
    archive = root / "browser/omni.ja"
    temporary = archive.with_suffix(".patched")
    try:
        with open_archive(archive) as source:
            if source.namelist().count(MANIFEST) != 1:
                raise ValueError("Expected exactly one browser components manifest")
            original = source.read(MANIFEST)
            if hashlib.sha256(original).hexdigest() != MANIFEST_SHA256:
                raise ValueError("Unexpected pinned browser components manifest")
            manifest = original.decode()
            if manifest.count(IDLE_INIT) != 1:
                raise ValueError("Expected one OneCRL idle-startup registration")
            patched = manifest.replace(IDLE_INIT, EARLY_INIT).encode()
            with ZipFile(temporary, "w") as target:
                target.comment = source.comment
                for entry in source.infolist():
                    data = patched if entry.filename == MANIFEST else source.read(entry)
                    target.writestr(entry, data)
        temporary.chmod(archive.stat().st_mode)
        temporary.replace(archive)
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
