import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest import mock
from zipfile import ZipFile


spec = importlib.util.spec_from_file_location("http_patch", Path(__file__).with_name("apply-http-connect-patch.py"))
http_patch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(http_patch)


class HttpConnectPatchTests(unittest.TestCase):
    def make_fixture(self, directory):
        root = Path(directory)
        archive = root / "omni.ja"
        patch = root / "fixture.patch"
        original = b"original\n"
        patched = b"patched\n"
        patch.write_text("--- a/NetworkObserver.js\n+++ b/NetworkObserver.js\n@@ -1 +1 @@\n-original\n+patched\n")
        with ZipFile(archive, "w") as target:
            target.writestr(http_patch.MODULE, original)
            target.writestr("unrelated", b"unchanged")
        return root, archive, patch, original, patched

    def test_hash_checked_patch_preserves_unrelated_entries(self):
        with tempfile.TemporaryDirectory() as directory:
            root, archive, patch, original, patched = self.make_fixture(directory)
            with mock.patch.multiple(http_patch, PATCH=patch,
                                     SOURCE_SHA256=hashlib.sha256(original).hexdigest(),
                                     PATCHED_SHA256=hashlib.sha256(patched).hexdigest()):
                http_patch.apply(root)
            with ZipFile(archive) as target:
                self.assertEqual(target.read(http_patch.MODULE), patched)
                self.assertEqual(target.read("unrelated"), b"unchanged")
            self.assertEqual(list(root.glob("*.http-patched")), [])

    def test_unexpected_original_or_result_leaves_archive_unchanged(self):
        for valid_original in (False, True):
            with self.subTest(valid_original=valid_original), tempfile.TemporaryDirectory() as directory:
                root, archive, patch, original, _ = self.make_fixture(directory)
                before = archive.read_bytes()
                expected = hashlib.sha256(original).hexdigest() if valid_original else "invalid"
                with mock.patch.multiple(http_patch, PATCH=patch, SOURCE_SHA256=expected, PATCHED_SHA256="invalid"):
                    with self.assertRaisesRegex(ValueError, "Unexpected .*Firefox network observer"):
                        http_patch.apply(root)
                self.assertEqual(archive.read_bytes(), before)
                self.assertEqual(list(root.glob("*.http-patched")), [])


if __name__ == "__main__":
    unittest.main()
