#!/usr/bin/env python3
"""从 AKShare 的申万接口生成选股观察用的行业映射。"""

import argparse
from collections import Counter, defaultdict
from datetime import date, datetime
import json
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile
from time import sleep
from zoneinfo import ZoneInfo


DEFAULT_OUT = Path(__file__).resolve().parents[1] / "config" / "industry-map.json"
GENERATED_BY = "webui/tools/build-industry-map.py"
SOURCE = (
    "申万宏源研究所行业分类，AKShare index_first_info_sw（乐咕乐股转载）、"
    "index_component_sw、stock_industry_clf_hist_sw"
)


class IndustryDataError(ValueError):
    pass


def records(frame, columns):
    if not set(columns).issubset(frame.columns):
        raise IndustryDataError("接口返回列不完整")
    rows = frame.to_dict(orient="records")
    if not rows:
        raise IndustryDataError("接口返回空数据")
    return rows


def code6(value):
    match = re.fullmatch(r"([0-9]{1,6})(?:\.0+|\.SI|\.SH|\.SZ|\.BJ)?", str(value).strip().upper())
    return match.group(1).zfill(6) if match else None


def effective_date(value):
    try:
        return date.fromisoformat(str(value)[:10])
    except ValueError:
        return None


def latest_classes(frame, as_of):
    latest = {}
    for row in records(frame, ("symbol", "start_date", "industry_code", "update_time")):
        symbol = code6(row["symbol"])
        industry = code6(row["industry_code"])
        start = effective_date(row["start_date"])
        if symbol and industry and start and start <= as_of:
            update = str(row["update_time"]) if effective_date(row["update_time"]) else ""
            order = (start, update, industry)
            if symbol not in latest or order > latest[symbol]:
                latest[symbol] = order
    if not latest:
        raise IndustryDataError("分类历史没有可用于生成日的有效记录")
    return {symbol: entry[-1][:2] for symbol, entry in latest.items()}


def learn_prefixes(components, prefixes):
    votes = defaultdict(Counter)
    for symbol, entry in components.items():
        if symbol in prefixes:
            votes[prefixes[symbol]][entry["code"]] += 1
    mapping = {}
    for prefix, counts in votes.items():
        code, count = counts.most_common(1)[0]
        # 只采用有绝对多数的对应关系，冲突未能消解时保留未知。
        if count * 2 > counts.total():
            mapping[prefix] = code
    return mapping


def build(ak, as_of, pause=sleep):
    industries = {}
    for row in records(ak.index_first_info_sw(), ("行业代码", "行业名称")):
        code = code6(row["行业代码"])
        name = str(row["行业名称"]).strip()
        if not code or code in industries or not name or name.lower() in {"nan", "none", "<na>"}:
            raise IndustryDataError("申万一级行业代码或名称无效")
        industries[code] = name
    if len(industries) != 31 or len(set(industries.values())) != 31:
        raise IndustryDataError("申万一级行业目录未包含 31 个不同的行业")

    components = {}
    for code, name in sorted(industries.items()):
        pause(2.5)
        rows = records(ak.index_component_sw(symbol=code), ("证券代码", "证券名称", "计入日期"))
        for row in rows:
            symbol = code6(row["证券代码"])
            start = effective_date(row["计入日期"])
            if not symbol or not start:
                raise IndustryDataError("成分股的证券代码或计入日期无效")
            if start <= as_of:
                previous = components.get(symbol)
                if previous and previous[0] == start and previous[1]["code"] != code:
                    raise IndustryDataError("同一股票存在同时生效的一级行业成分记录")
                if previous is None or start > previous[0]:
                    components[symbol] = (start, {"industry": name, "code": code, "via": "index_component_sw"})
    mapping = {symbol: entry for symbol, (_, entry) in components.items()}
    if set(entry["code"] for entry in mapping.values()) != set(industries):
        raise IndustryDataError("成分股结果未覆盖全部申万一级行业")

    pause(2.5)
    prefixes = latest_classes(ak.stock_industry_clf_hist_sw(), as_of)
    learned = learn_prefixes(mapping, prefixes)
    if not learned:
        raise IndustryDataError("分类历史与成分股没有可用的行业前缀对应")
    for symbol, prefix in prefixes.items():
        if symbol not in mapping and prefix in learned:
            code = learned[prefix]
            mapping[symbol] = {"industry": industries[code], "code": code, "via": "clf_hist_sw"}

    return {
        "source": SOURCE,
        "asOf": as_of.isoformat(),
        "classification": "申万一级（2021版）",
        "generatedBy": GENERATED_BY,
        "count": len(mapping),
        "industries": industries,
        "map": mapping,
    }


def write_atomic(out, data):
    temp = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=out.parent,
                                prefix=out.name + ".", suffix=".tmp", delete=False) as handle:
            temp = Path(handle.name)
            json.dump(data, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
        temp.replace(out)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="行业映射输出路径")
    parser.add_argument("--dry-run", action="store_true", help="请求数据并仅打印统计，省略文件写入")
    args = parser.parse_args(argv)
    try:
        import akshare as ak

        data = build(ak, datetime.now(ZoneInfo("Asia/Shanghai")).date())
        if not args.dry_run:
            write_atomic(args.out, data)
    except Exception as error:
        # 错误详情可能含上游 URL 或请求参数，只报告异常类型及本脚本产生的校验说明。
        detail = f"（{error}）" if isinstance(error, IndustryDataError) else ""
        print(f"行业映射生成中止，原文件保留：{type(error).__name__}{detail}", file=sys.stderr)
        return 1

    counts = Counter(entry["via"] for entry in data["map"].values())
    print(f"生成日 {data['asOf']}，一级行业 {len(data['industries'])} 个，"
          f"股票 {data['count']} 只（成分 {counts['index_component_sw']} 只，历史分类补全 {counts['clf_hist_sw']} 只）。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
