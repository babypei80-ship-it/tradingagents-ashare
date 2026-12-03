"""导入通达信个人盘后日线到研究镜像。

网页服务不再调用本脚本。Invest-TDX-Daily-Fetch 用 --package 纯本地导入，
省略 --package 的联网下载入口仅供手动使用。
"""
import argparse
from datetime import date
import json
import os
from pathlib import Path
import re
import struct
import sys
import tempfile
import urllib.request
import zipfile


BASE = "https://data.tdx.com.cn/vipdoc/"
MEMBER = re.compile(r"(sh|sz|bj)/lday/\1[0-9]{6}\.day")
INDICES = ["sh/lday/sh000001.day", "sz/lday/sz399001.day"]
MIN_MEMBERS = 3000


def last_date(data):
    if len(data) < 32 or len(data) % 32:
        raise ValueError("日线文件为空或长度不是 32 字节的整数倍")
    return struct.unpack_from("<I", data, len(data) - 32)[0]


def file_date(path):
    if not path.is_file():
        return 0
    with path.open("rb") as handle:
        size = handle.seek(0, 2)
        if size < 32 or size % 32:
            return 0
        handle.seek(-32, 2)
        return last_date(handle.read(32))


def import_package(package, root, day):
    updated = 0
    with zipfile.ZipFile(package) as archive:
        names = [i for i in archive.infolist() if MEMBER.fullmatch(i.filename)]
        if len(names) < MIN_MEMBERS or len(names) != len({i.filename for i in names}):
            raise ValueError("数据包日线文件数量不足或有重复路径")
        if any(i.file_size > 4_000_000 or i.file_size % 32 for i in names) or sum(i.file_size for i in names) > 3_000_000_000:
            raise ValueError("数据包日线文件长度或总大小无效")
        for key in INDICES:
            if key not in archive.NameToInfo:
                raise ValueError(f"数据包缺少指数 {key}")
            actual = last_date(archive.read(key))
            if actual != day:
                raise ValueError(f"数据包指数 {key} 末条日期为 {actual}，要求 {day}")
        # 指数作为就绪标记，在所有个股文件之后发布。
        names.sort(key=lambda i: i.filename in INDICES)
        for info in names:
            if not info.file_size:
                continue
            target = (root / info.filename).resolve()
            if not target.is_relative_to(root):
                raise ValueError("日线目标路径超出研究镜像")
            raw = archive.read(info)
            date = last_date(raw)
            if date > day:
                raise ValueError("数据包含晚于指定日期的日线记录")
            previous = file_date(target)
            if previous >= date:
                continue
            if previous:
                old = target.read_bytes()
                # 保留官方数据包首条日期之前的本地历史。
                first = struct.unpack_from("<I", raw)[0]
                prefix = next((i for i in range(0, len(old), 32) if struct.unpack_from("<I", old, i)[0] >= first), len(old))
                raw = old[:prefix] + raw
            target.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as out:
                tmp = Path(out.name)
                out.write(raw)
            try:
                os.replace(tmp, target)
            finally:
                tmp.unlink(missing_ok=True)
            updated += 1
    return updated


def sync(root, iso, local_zip=None):
    day = int(date.fromisoformat(iso).strftime("%Y%m%d"))
    root = root.resolve()
    if local_zip is not None:
        return {"source": "package", "date": iso, "updated": import_package(local_zip, root, day)}
    if all(file_date(root / name) == day for name in INDICES):
        return {"source": "local", "date": iso, "updated": 0}
    mirror_package = root.parent / "hsjday" / "hsjday.zip"
    if mirror_package.is_file():
        try:
            with zipfile.ZipFile(mirror_package) as archive:
                fresh = all(last_date(archive.read(key)) == day for key in INDICES)
        except (OSError, ValueError, KeyError, zipfile.BadZipFile):
            fresh = False
        if fresh:
            return {"source": "cached-package", "date": iso, "updated": import_package(mirror_package, root, day)}
    with urllib.request.urlopen(BASE + "_hsjdayinfo.js", timeout=20) as response:
        metadata = response.read(8192).decode("ascii", "replace")
    stamp = re.search(r'HSJDAY_SOFT_TIME\s*=\s*"(\d{4}-\d{2}-\d{2}) ', metadata)
    if not stamp or stamp[1] != iso:
        raise ValueError("官网尚未发布此日期的数据包：" + iso)
    with tempfile.TemporaryDirectory(prefix="ta-daily-") as temp:
        package = Path(temp) / "hsjday.zip"
        with urllib.request.urlopen(BASE + "hsjday.zip", timeout=45) as response, package.open("wb") as out:
            while chunk := response.read(1024 * 1024):
                out.write(chunk)
                if out.tell() > 1_500_000_000:
                    raise ValueError("下载超过数据包大小上限")
        count = import_package(package, root, day)
    return {"source": "tdx-official", "date": iso, "updated": count}


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--vipdoc", required=True, type=Path)
    parser.add_argument("--day", required=True)
    parser.add_argument("--package", type=Path)
    args = parser.parse_args(argv)
    try:
        print(json.dumps(sync(args.vipdoc, args.day, args.package)))
    except (OSError, ValueError, KeyError, zipfile.BadZipFile, RuntimeError) as error:
        print(f"日线处理失败：{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
