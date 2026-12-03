"""用真实 Git 验证安装脚本的字节级换行归一化。"""

import hashlib
from pathlib import Path
import subprocess
import tempfile
import unittest


def blob_sha1(content):
    header = f"blob {len(content)}\0".encode("ascii")
    return hashlib.sha1(header + content).hexdigest()


def normalized_hashes(content):
    if b"\0" in content:
        return ()
    lf = content.replace(b"\r\n", b"\n")
    return blob_sha1(lf), blob_sha1(lf.replace(b"\n", b"\r\n"))


class InstallBaselineTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "--quiet", "--object-format=sha1")

    def git(self, *args):
        return subprocess.run(
            ["git", "-C", str(self.repo), *args], check=True, capture_output=True, text=True
        ).stdout.strip()

    def git_blob(self, content):
        (self.repo / "sample.dat").write_bytes(content)
        return self.git("hash-object", "--no-filters", "--", "sample.dat")

    def normalized_pair(self, actual, lf, crlf):
        raw = self.git_blob(actual)
        self.assertEqual(blob_sha1(actual), raw)
        self.assertEqual(normalized_hashes(actual), (self.git_blob(lf), self.git_blob(crlf)))
        self.assertNotIn(self.git_blob(lf + b"changed"), (raw, *normalized_hashes(actual)))

    def test_lf(self):
        self.normalized_pair(b"a\nb\n", b"a\nb\n", b"a\r\nb\r\n")

    def test_crlf(self):
        self.normalized_pair(b"a\r\nb\r\n", b"a\nb\n", b"a\r\nb\r\n")

    def test_mixed_utf8_bom_and_lone_cr(self):
        first = "首行".encode("utf-8")
        self.normalized_pair(
            b"\xef\xbb\xbf" + first + b"\r\nb\nc\rd",
            b"\xef\xbb\xbf" + first + b"\nb\nc\rd",
            b"\xef\xbb\xbf" + first + b"\r\nb\r\nc\rd",
        )

    def test_binary_only_matches_raw(self):
        content = b"\xff\0a\r\nb"
        raw = self.git_blob(content)
        self.assertEqual(blob_sha1(content), raw)
        self.assertEqual(normalized_hashes(content), ())
        self.assertNotEqual(raw, self.git_blob(b"\xff\0a\nb"))


if __name__ == "__main__":
    unittest.main()
