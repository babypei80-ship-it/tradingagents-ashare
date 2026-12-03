"""盘后数据包的离线导入测试。"""
from contextlib import redirect_stderr
import importlib.util
import io
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch
import zipfile


spec = importlib.util.spec_from_file_location("update_daily", Path(__file__).with_name("update-daily.py"))
update_daily = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update_daily)


def bar(day):
    return struct.pack("<I", day) + bytes(28)


class LocalPackageTests(unittest.TestCase):
    day = 20261201
    iso = "2026-12-01"
    stock = "bj/lday/bj899001.day"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "vipdoc"
        self.package = Path(temp.name) / "hsjday.zip"
        self.enterContext(patch.object(update_daily, "MIN_MEMBERS", 3))
        self.urlopen = self.enterContext(patch.object(update_daily.urllib.request, "urlopen",
                                                      side_effect=AssertionError("本地导入不得联网")))
        self.addCleanup(self.urlopen.assert_not_called)

    def make_zip(self, sh, sz):
        with zipfile.ZipFile(self.package, "w") as archive:
            for entry, day in zip(update_daily.INDICES, (sh, sz)):
                if day is not None:
                    archive.writestr(entry, bar(day))
            archive.writestr(self.stock, bar(self.day))
            archive.writestr("sh/lday/sh600001.day", bar(self.day))

    def test_package_import_and_idempotent_retry(self):
        self.make_zip(self.day, self.day)
        old = self.root / self.stock
        old.parent.mkdir(parents=True)
        old.write_bytes(bar(20261130))
        result = update_daily.sync(self.root, self.iso, self.package)
        self.assertEqual(result, {"source": "package", "date": self.iso, "updated": 4})
        self.assertEqual(old.read_bytes(), bar(20261130) + bar(self.day))
        self.assertEqual(update_daily.sync(self.root, self.iso, self.package)["updated"], 0)

    def test_wrong_index_date_or_missing_index_leaves_vipdoc_untouched(self):
        existing = self.root / update_daily.INDICES[0]
        existing.parent.mkdir(parents=True)
        existing.write_bytes(bar(self.day))
        for sh, sz in ((20261130, self.day), (self.day, 20261130), (self.day, None)):
            with self.subTest(sh=sh, sz=sz), redirect_stderr(io.StringIO()) as error:
                self.make_zip(sh, sz)
                args = ["--vipdoc", str(self.root), "--day", self.iso, "--package", str(self.package)]
                self.assertEqual(update_daily.main(args), 1)
                self.assertIn("指数", error.getvalue())
                self.assertEqual(list(self.root.rglob("*.day")), [existing])
                self.assertEqual(existing.read_bytes(), bar(self.day))

    def test_unreadable_package_does_not_fall_back_to_network(self):
        for raw in (None, b"invalid zip"):
            with self.subTest(raw=raw), redirect_stderr(io.StringIO()):
                if raw:
                    self.package.write_bytes(raw)
                self.assertEqual(update_daily.main(["--vipdoc", str(self.root), "--day", self.iso,
                                                    "--package", str(self.package)]), 1)
                self.assertFalse(self.root.exists())


if __name__ == "__main__":
    unittest.main()
