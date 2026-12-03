"""Collect full-market A-share tables and rank the eligible stocks."""
import argparse
import csv
import json
import math
import os
import re
import socket
import sys
import time
from contextlib import ExitStack, contextmanager
from dataclasses import replace
from datetime import date, datetime, time as clock_time, timedelta, timezone
from functools import partial
from hashlib import sha256
from importlib.resources import files
from io import BytesIO
from pathlib import Path
from tempfile import NamedTemporaryFile
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import uuid4

import pandas as pd

ROOT = Path(__file__).resolve().parent
BEIJING = timezone(timedelta(hours=8))
VERSION = "1.1.0"
DISCLAIMER = "仅供研究，不保证收益"
LIMIT_MESSAGE = "接口可能限流，已停止该接口，未重试"
SPOT_COLUMNS = {
    "代码": "code", "名称": "name", "最新价": "close", "涨跌幅": "changePct",
    "成交额": "turnoverCny", "市盈率-动态": "pe", "市净率": "pb", "总市值": "marketCap",
    "60日涨跌幅": "return60d", "年初至今涨跌幅": "returnYtd",
}
QUALITY_COLUMNS = {
    "净资产收益率": "roe", "销售毛利率": "grossMargin",
    "净利润-同比增长": "profitYoy", "营业总收入-同比增长": "revenueYoy",
}
PER_SHARE_COLUMNS = {"每股收益": "eps", "每股净资产": "bookValuePerShare"}
REPORT_QUARTERS = {"0331": 1, "0630": 2, "0930": 3, "1231": 4}
EXCHANGE_LISTS = (
    ("sh_main", "XSHG", "证券代码", "证券简称", "上市日期"),
    ("sh_star", "XSHG", "证券代码", "证券简称", "上市日期"),
    ("sz", "XSHE", "A股代码", "A股简称", "A股上市日期"),
)
FLOW_COLUMN = "5日主力净流入-净占比"
THS_NET = "资金流入净额"
FLOW_DISABLED_REASON = "资金流未启用（默认 off）"
FLOW_INTERFACES = {
    "em": ("flow", "stock_fund_flow_individual_rank_em", {"indicator": "5日"}),
    "ths": ("flow", "stock_fund_flow_individual_ths", {"symbol": "5日排行"}),
}
FACTOR_FIELDS = ("factorsUsed", "weightsUsed", "factorsDropped", "coverage")
SOURCE_DATE_FIELDS = ("price", "valuation", "financial", "flow")
FACTORS = {
    "trend": ("return60d", "returnYtd"),
    "momentum": ("changePct", "return60d"),
    "value": ("pe", "pb"),
    "quality": tuple(QUALITY_COLUMNS.values()),
    "flow": ("mainFlow5d",),
}
FIELDS = ("rank", "key", "code", "name", "close", "changePct", "turnoverCny",
          "pe", "pb", "marketCap", "marketCapSource", "marketCapBasis", "listDate")
FILTER_FLAGS = ("exclude_risk_names", "exclude_suspended", "exclude_bse")
FILTER_LIMITS = ("min_list_days", "min_turnover_cny")


class ScreenerError(Exception):
    pass


class RateLimited(ScreenerError):
    pass


class SkipRun(ScreenerError):
    pass


class TdxPricesUnavailable(ScreenerError):
    pass


def configure_proxy():
    """Set the proxy environment for this Python process and its children."""
    mode = os.environ.get("INVEST_MODE", "local" if os.name == "nt" else "proxy").strip().lower()
    keys = ("ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "http_proxy", "https_proxy")
    if mode == "local":
        for key in keys:
            os.environ.pop(key, None)
        return
    if mode != "proxy":
        raise ScreenerError("INVEST_MODE 须为 proxy 或 local。")
    try:
        with socket.create_connection(("127.0.0.1", 1080), timeout=1):
            pass
    except OSError as error:
        raise ScreenerError("proxy 模式需要本机 1080 端口已有可用的本地代理（INVEST_MODE=local 可直连）。") from error
    for key in keys:
        os.environ[key] = "socks5h://127.0.0.1:1080"
    exceptions = {}
    for value in (os.environ.get("NO_PROXY", ""), os.environ.get("no_proxy", ""), "127.0.0.1,localhost"):
        for entry in value.split(","):
            entry = entry.strip()
            if entry:
                exceptions.setdefault(entry.casefold(), entry)
    os.environ["NO_PROXY"] = os.environ["no_proxy"] = ",".join(exceptions.values())


@contextmanager
def no_http_retries(interval=0):
    from akshare.utils import http

    last_request = None

    def checked(fetch, url, *args, **kwargs):
        nonlocal last_request
        if interval and last_request is not None:
            remaining = interval - (time.monotonic() - last_request)
            if remaining > 0:
                time.sleep(remaining)
        last_request = time.monotonic()
        response = fetch(url, *args, **kwargs)
        response.raise_for_status()
        host = urlsplit(url).hostname or ""
        if host.endswith(".eastmoney.com") or host == "query.sse.com.cn":
            payload = response.json()
            if host == "datacenter-web.eastmoney.com":
                rows = (payload.get("result") or {}).get("data") if isinstance(payload, dict) else None
            elif host == "query.sse.com.cn":
                rows = payload.get("result") if isinstance(payload, dict) else None
            else:
                rows = (payload.get("data") or {}).get("diff") if isinstance(payload, dict) else None
            if not rows:
                error = RateLimited(LIMIT_MESSAGE)
                error.detail = {"host": host, "httpStatus": getattr(response, "status_code", None), "reason": "empty_rows"}
                raise error
        return response

    def request_once(method, url, *, fresh_session=False, **kwargs):
        # http.request already opens a fresh session for each invocation.
        return checked(partial(http.request, method), url, **kwargs)

    with patch.object(http, "get", partial(checked, http.get)), patch.object(
        http, "request_with_retry", request_once
    ):
        yield


def limit_cause(error):
    """Why a run stopped as rate limited, without URLs, headers or bodies."""
    detail = getattr(error, "detail", None)
    if detail:
        return detail
    source = error.__cause__ or error
    response = getattr(source, "response", None)
    return {
        "type": type(source).__name__,
        "httpStatus": getattr(response, "status_code", None) or getattr(source, "status_code", None),
        "message": str(source)[:200],
    }


def suspected_limit(error):
    """Handle built-in and HTTP-library exceptions without depending on a transport."""
    names = {kind.__name__ for kind in type(error).__mro__}
    response = getattr(error, "response", None)
    status = getattr(response, "status_code", None) or getattr(error, "status_code", None)
    return status in (403, 429) or bool(names & {"ConnectionError", "JSONDecodeError", "RateLimitError"})


def report_period(day):
    year = day.year
    if day >= date(year, 11, 1):
        return f"{year}0930"
    if day >= date(year, 9, 1):
        return f"{year}0630"
    if day >= date(year, 5, 1):
        return f"{year}0331"
    return f"{year - 1}0930"


def check_time(now, force):
    if force:
        return
    if now.weekday() >= 5:
        raise SkipRun("北京时间非交易日，跳过选股。")
    if now.time() < clock_time(15, 10):
        raise SkipRun("北京时间尚未到 15:10，跳过选股。")
    stamp = now.strftime("%Y%m%d")
    calendar = load_calendar()
    if not calendar or not calendar[0] <= stamp <= calendar[-1]:
        raise ScreenerError("AKShare 本地交易日历未覆盖今天，请更新交易日历。")
    if stamp not in calendar:
        raise SkipRun("北京时间非交易日，跳过选股。")


def load_calendar():
    try:
        with files("akshare").joinpath("data", "calendar.json").open(encoding="utf-8") as source:
            return json.load(source)
    except FileNotFoundError:
        return []


def load_settings(path):
    with path.open(encoding="utf-8-sig") as source:
        config = json.load(source)
    filters = config["filters"]
    if any(type(filters.get(key)) is not bool for key in FILTER_FLAGS):
        raise ScreenerError("筛选开关须为 JSON 布尔值。")
    if any(type(filters.get(key)) not in (int, float) or not math.isfinite(filters[key])
           or filters[key] < 0 for key in FILTER_LIMITS) or type(filters["min_list_days"]) is not int:
        raise ScreenerError("成交额须为非负数，上市天数须为非负整数。")
    weights = config["weights"]
    if set(weights) != set(FACTORS) or any(
        type(value) not in (int, float) or not math.isfinite(value) or value < 0
        for value in weights.values()
    ) or not max(weights.values()):
        raise ScreenerError("须为五个因子设置非负权重，且至少一项大于零。")
    scale = max(weights.values())
    total = sum(value / scale for value in weights.values())
    return filters, {factor: (weights[factor] / scale) / total for factor in FACTORS}


def select_columns(frame, mapping, source):
    absent = mapping.keys() - set(frame.columns)
    if absent:
        raise ScreenerError(f"{source} 缺少列：{', '.join(sorted(absent))}。")
    return frame[list(mapping)].rename(columns=mapping).copy()


def codes(values):
    return values.astype("string").str.strip().str.replace(r"\.0$", "", regex=True).str.zfill(6)


def numeric(values):
    return pd.to_numeric(values, errors="coerce").replace([math.inf, -math.inf], float("nan"))


def prepare_spot(source):
    required = {field: SPOT_COLUMNS[field] for field in ("代码", "名称", "最新价", "成交额")}
    spot = select_columns(source, required, "市场快照")
    for label, field in SPOT_COLUMNS.items():
        if label not in required:
            spot[field] = source.get(label, float("nan"))
    spot["code"] = codes(spot["code"])
    for column in spot.columns.difference(["code", "name"]):
        spot[column] = numeric(spot[column])
    reported = spot["marketCap"].notna()
    spot["marketCapSource"] = pd.Series("eastmoney-spot", index=spot.index).where(reported, "missing")
    spot["marketCapBasis"] = pd.Series("reported", index=spot.index).where(reported, "missing")
    return spot


def traded(spot):
    valid = spot["close"].gt(0).fillna(False) & spot["turnoverCny"].gt(0).fillna(False)
    return valid & ~spot["stale"] if "stale" in spot else valid


def exchange_listings(tables, local):
    listings = []
    for label, exchange_code, code_column, name_column, date_column in EXCHANGE_LISTS:
        columns = {code_column: "code", date_column: "listDate"}
        if local:
            columns[name_column] = "exchangeName"
        listing = select_columns(tables[label], columns, label)
        listing["key"] = exchange_code + ":" + codes(listing.pop("code"))
        listing["listDate"] = pd.to_datetime(listing["listDate"], errors="coerce", format="mixed")
        if local and label == "sz" and "A股总股本" in tables[label]:
            shares = tables[label]["A股总股本"].astype("string").str.replace(",", "", regex=False)
            listing["aShares"] = numeric(shares).astype(float)
        listings.append(listing)
    return pd.concat(listings, ignore_index=True).dropna(subset=["key", "listDate"]).drop_duplicates("key").set_index("key")


def apply_local_metadata(spot, listings):
    spot["name"] = spot["name"].fillna(spot["key"].map(listings["exchangeName"]))
    a_shares = spot["key"].map(listings["aShares"]) if "aShares" in listings else pd.Series(float("nan"), index=spot.index)
    tq_cap = numeric(spot["totalShares"].where(spot["totalShares"].gt(0)) * spot["close"])
    exchange_cap = numeric(a_shares.where(a_shares.gt(0)) * spot["close"])
    spot["marketCap"] = tq_cap.astype(float).fillna(exchange_cap.astype(float))
    spot["marketCapSource"] = "missing"
    spot["marketCapBasis"] = "missing"
    spot.loc[exchange_cap.notna(), ["marketCapSource", "marketCapBasis"]] = ["a-share-shares×close", "a-share-shares×close"]
    spot.loc[tq_cap.notna(), "marketCapSource"] = spot.loc[tq_cap.notna(), "shareSource"]
    spot.loc[tq_cap.notna(), "marketCapBasis"] = "total-shares×close"


def valuation_ratio(close, denominator):
    denominator = numeric(denominator)
    # Zero has no quotient; keep a numeric zero so it receives the existing invalid score.
    ratio = numeric(close / denominator.where(denominator.ne(0)))
    return ratio.mask(denominator.eq(0).fillna(False), 0)


def stock_keys(codes):
    shanghai = codes.str.startswith("6", na=False)
    beijing = codes.str.startswith(("4", "8", "92"), na=False)
    return ("XSHE:" + codes).where(~shanghai, "XSHG:" + codes).where(~beijing, "XBSE:" + codes)


def screen(spot, tables, day, filters, weights, top, counts, local_period=None, flow_source="off"):
    spot["key"] = stock_keys(spot["code"])
    listings = exchange_listings(tables, local_period is not None)
    spot["listDate"] = spot["key"].map(listings["listDate"])
    if local_period is not None:
        apply_local_metadata(spot, listings)

    counts["snapshot"] = len(spot)
    valid = spot["code"].str.fullmatch(r"[0-9]{6}", na=False) & spot["name"].notna()
    counts["invalidIdentity"] = int((~valid).sum())
    spot = spot[valid].drop_duplicates("key").copy()
    counts["duplicateIdentity"] = counts["snapshot"] - counts["invalidIdentity"] - len(spot)

    rejected = [
        ("riskName", filters["exclude_risk_names"],
         lambda rows: rows["name"].astype("string").str.contains("ST|退", case=False, na=False)
         | rows.get("isRisk", False)),
        ("suspended", filters["exclude_suspended"], lambda rows: ~traded(rows)),
        ("beijingExchange", filters["exclude_bse"], lambda rows: rows["key"].str.startswith("XBSE:")),
        ("missingListDate", True, lambda rows: rows["listDate"].isna()),
        ("tooNew", True, lambda rows: rows["listDate"] > pd.Timestamp(day - timedelta(days=filters["min_list_days"]))),
        ("lowTurnover", True, lambda rows: ~rows["turnoverCny"].ge(filters["min_turnover_cny"]).fillna(False)),
    ]
    for reason, enabled, matches in rejected:
        counts[reason] = 0
        if not enabled:
            continue
        removed = matches(spot)
        counts[reason] = int(removed.sum())
        spot = spot[~removed].copy()
    counts["eligible"] = len(spot)
    spot = spot.reset_index(drop=True)
    spot["listDate"] = spot["listDate"].dt.strftime("%Y-%m-%d")

    if "financial" in tables:
        source = tables["financial"]
        financial = select_columns(source, {"股票代码": "code", "最新公告日期": "announced"}, "业绩报表")
        columns = {**QUALITY_COLUMNS, **(PER_SHARE_COLUMNS if local_period else {})}
        for label, field in columns.items():
            financial[field] = source.get(label, float("nan"))
        financial["announced"] = pd.to_datetime(financial["announced"], errors="coerce", format="mixed")
        financial = financial[financial["announced"].le(pd.Timestamp(day))]
        financial = financial.sort_values("announced", ascending=False, kind="stable").drop(columns="announced")
        spot = merge_by_code(spot, financial)
        if local_period is not None:
            eps = numeric(spot.pop("eps")) * 4 / REPORT_QUARTERS[local_period[-4:]]
            spot["pe"] = valuation_ratio(spot["close"], eps)
            spot["pb"] = valuation_ratio(spot["close"], spot.pop("bookValuePerShare"))
    else:
        spot = spot.assign(**dict.fromkeys(QUALITY_COLUMNS.values(), float("nan")))
        if local_period is not None:
            spot = spot.assign(pe=float("nan"), pb=float("nan"))
    flow_table = None if flow_source == "off" else tables.get("flow")
    spot, flow_points, flow_basis = apply_flow(spot, flow_table, flow_source)
    reasons = {"flow": "unavailable"} if flow_table is None else {}
    if "financial" not in tables:
        reasons["quality"] = "unavailable"
        if local_period is not None:
            reasons["value"] = "unavailable"
    ranking = score(spot, weights, top, flow_points, reasons)
    if flow_source == "off":
        ranking["factorsDropped"]["flow"] = FLOW_DISABLED_REASON
    return {**ranking, "flowBasis": flow_basis}


def money_cny(values):
    parts = values.astype("string").str.strip().str.extract(
        r"^([+-]?(?:[0-9][0-9,]*(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)\s*(亿|万)?元?$"
    )
    return numeric(numeric(parts[0].str.replace(",", "", regex=False))
                   * parts[1].map({"亿": 1e8, "万": 1e4}).fillna(1))


def apply_flow(spot, table, source):
    if table is None:
        return spot.assign(mainFlow5d=float("nan")), None, None
    if source == "em":
        flow = select_columns(table, {"代码": "code", FLOW_COLUMN: "mainFlow5d"}, "东方财富5日资金流")
        return merge_by_code(spot, flow), None, "em-main-flow-ratio"

    flow = select_columns(table, {"股票代码": "code", THS_NET: "flowNetCny"}, "同花顺5日资金流")
    flow["flowNetCny"] = money_cny(flow["flowNetCny"])
    spot = merge_by_code(spot, flow)
    amounts = numeric(spot.get("amount5d", pd.Series(float("nan"), index=spot.index)))
    ratio = numeric(spot["flowNetCny"] / amounts.where(amounts.gt(0)))
    net = spot["flowNetCny"]
    points = percentile(ratio).fillna(percentile(net))
    spot = spot.assign(flowRatio=ratio)
    basis = "ths-net-percentile"
    if ratio.notna().any():
        basis = "ths-ratio-with-net-fallback" if (ratio.isna() & net.notna()).any() else "ths-ratio"
    return spot, points, basis


def merge_by_code(spot, table):
    table["code"] = codes(table["code"])
    return spot.merge(table.dropna(subset=["code"]).drop_duplicates("code"), on="code", how="left")


def percentile(values):
    count = values.count()
    if count <= 1:
        return values.where(values.isna(), 50.0)
    return (values.rank(method="average") - 1) * (100 / (count - 1))


def score(frame, weights, top, flow_points=None, drop_reasons=None):
    columns = list(dict.fromkeys(column for group in FACTORS.values() for column in group))
    points = {}
    missing = {}
    invalid = {}
    for column in columns:
        if column == "mainFlow5d" and flow_points is not None:
            points[column] = flow_points
            missing[column] = flow_points.isna()
            continue
        values = numeric(frame[column])
        missing[column] = values.isna()
        if column in FACTORS["value"]:
            invalid[column] = values.le(0).fillna(False)
            points[column] = percentile(-values.mask(invalid[column])).mask(invalid[column], 0)
        else:
            points[column] = percentile(values)
    points = pd.DataFrame(points, index=frame.index)
    scores = {}
    for factor, group in FACTORS.items():
        indicators = points[list(group)]
        scores[factor] = indicators.mean(axis=1).where(indicators.count(axis=1).ge((len(group) + 1) // 2))
    scores = pd.DataFrame(scores, index=frame.index)
    coverage = {factor: {"valid": int(scores[factor].count()), "candidates": len(frame)} for factor in FACTORS}
    used = [factor for factor in FACTORS if weights[factor] > 0 and coverage[factor]["valid"]]
    dropped = {
        factor: "zero_weight" if not weights[factor] else (drop_reasons or {}).get(factor, "zero_coverage")
        for factor in FACTORS if factor not in used
    }
    weight_sum = sum(weights[factor] for factor in used)
    normalized = {factor: weights[factor] / weight_sum for factor in used}
    scores = scores[used]
    totals = scores.mul(pd.Series(normalized, dtype=float)).sum(axis=1)
    complete = scores.notna().all(axis=1) & bool(used)
    order = frame.assign(total=totals).sort_values(["total", "code"], ascending=[False, True]).index
    official = order[complete.loc[order]][:top]
    shadow = None
    if "momentum" in used:
        # Change only the research variant. The official scores, order and signal inputs stay independent.
        alternative = totals + normalized["momentum"] * (points["changePct"] - scores["momentum"])
        comparable = complete & alternative.notna()
        research = frame.loc[comparable, ["code", "name"]].assign(total=alternative[comparable])
        research = research.sort_values(["total", "code"], ascending=[False, True])
        leaders = research.head(top)
        positions = pd.Series(range(1, len(research) + 1), index=research.index)
        shadow = {
            "method": "momentum-daily-only-v1", "universe": len(research),
            "overlap": int(leaders.index.isin(official).sum()),
            "leaders": [{"code": row.code, "name": row["name"], "score": round(float(row.total), 4)}
                        for _, row in leaders.iterrows()],
            "officialRanks": {str(frame.at[i, "code"]): int(positions.at[i]) for i in official if i in positions},
        }

    def ranked(indices):
        result = []
        for rank, index in enumerate(indices, 1):
            row = frame.loc[index, list(FIELDS[1:])].astype(object)
            record = {
                "rank": rank, **row.where(row.notna(), None).to_dict(),
                "scores": {factor: round(float(value), 4) for factor, value in scores.loc[index].dropna().items()},
                "total": round(float(totals[index]), 4),
                "missing": [column for column in columns if missing[column][index]],
                "invalid": [column for column in invalid if invalid[column][index]],
                "missingFactors": [factor for factor in used if pd.isna(scores.at[index, factor])],
            }
            for field in ("flowRatio", "flowNetCny"):
                if field in frame:
                    value = frame.at[index, field]
                    record[field] = float(value) if pd.notna(value) else None
            result.append(record)
        return result

    return {
        "rows": ranked(official),
        "shadowRanking": shadow,
        "incomplete": ranked(order[~complete.loc[order]][:top * 3]),
        "factorsUsed": used, "weightsUsed": normalized, "factorsDropped": dropped, "coverage": coverage,
    }


def atomic_write(path, write, encoding="utf-8"):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = None
    try:
        with NamedTemporaryFile(mode="w", encoding=encoding, newline="", dir=path.parent, delete=False) as target:
            temp = Path(target.name)
            write(target)
        temp.replace(path)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def write_json(path, data):
    def write(target):
        json.dump(data, target, ensure_ascii=False, allow_nan=False, indent=2)
        target.write("\n")
    atomic_write(path, write)


def write_csv(path, rows, result):
    metadata = {field: json.dumps(result[field], ensure_ascii=False, separators=(",", ":"))
                for field in FACTOR_FIELDS}
    metadata["status"] = result["status"]

    def write(target):
        writer = csv.DictWriter(target, fieldnames=[
            *FIELDS, *FACTORS, "total", "missing", "invalid", "missingFactors", "flowRatio", "flowNetCny", *metadata,
        ])
        writer.writeheader()
        for row in rows:
            writer.writerow({
                **{field: row[field] for field in FIELDS}, **row["scores"], **metadata,
                "total": row["total"], "missing": "|".join(row["missing"]),
                "invalid": "|".join(row["invalid"]), "missingFactors": "|".join(row["missingFactors"]),
                "flowRatio": row.get("flowRatio"), "flowNetCny": row.get("flowNetCny"),
            })
    atomic_write(path, write, encoding="utf-8-sig")


def interfaces(period, flow_source="off"):
    common = (
        ("spot", "stock_zh_a_spot_em", {}),
        ("sh_main", "stock_info_sh_name_code", {"symbol": "主板A股"}),
        ("sh_star", "stock_info_sh_name_code", {"symbol": "科创板"}),
        ("sz", "stock_info_sz_name_code", {"symbol": "A股列表"}),
        ("financial", "stock_yjbb_em", {"date": period}),
    )
    return common + (FLOW_INTERFACES[flow_source],) if flow_source != "off" else common


def tdx_bridge_module():
    # The installer puts both scripts in sibling directories.
    root = str(ROOT.parent)
    sys.path.insert(0, root)
    try:
        from tdx import tdx_bridge
        return tdx_bridge
    finally:
        sys.path.remove(root)


def tdx_price_reader(choice):
    if choice == "akshare":
        return None
    tdx_bridge = tdx_bridge_module()
    try:
        config = tdx_bridge.load_config()
        mirror = os.environ.get("TA_TDX_VIPDOC")
        if mirror:
            config = replace(config, daily_directory=Path(mirror).resolve())
        if (choice == "tdx" or config.configured or mirror) and tdx_bridge.list_markets(config):
            return partial(tdx_bridge.snapshot_all, config, stocks_only=True)
    except tdx_bridge.BridgeError as error:
        if choice == "tdx":
            raise ScreenerError(str(error)) from error
    if choice == "tdx":
        raise ScreenerError("无法读取通达信 vipdoc 日线目录，请检查 TA_TDX_DIR 或 tdx.json。")
    return None


def read_tdx_prices(reader, run, cache, refresh):
    interface = "tdx.snapshot_all"
    directory = str(getattr(reader.args[0], "daily_directory", None) or reader.args[0].directory)
    params = {"stocks_only": True, "directoryHash": sha256(directory.encode()).hexdigest()[:16]}
    trade_date = run["cacheTradeDate"]
    entry = {"name": interface, "params": params, "startedAt": datetime.now(BEIJING).isoformat(),
             "rows": None, "cached": False}
    run["interfaces"].append(entry)
    try:
        paths = cache_paths(cache, interface, trade_date, params)
        cached = None if refresh else read_cache(paths, interface, params, run["fixture"])
        if cached is not None:
            table, metadata = cached
            try:
                prices = prepare_tdx(table, trade_date)
            except ScreenerError:
                pass
            else:
                entry.update(metadata.get("snapshot", {}), rows=len(table), cached=True)
                run["sourceDates"]["price"] = trade_date
                return prices

        snapshot = reader()
        entry["rows"] = len(snapshot["rows"])
        details = {key: snapshot[key] for key in ("skippedRecords", "laggingCount", "unreadableFiles")}
        entry.update(details)
        market_date = snapshot["dataDate"]
        if not market_date:
            raise ScreenerError("通达信本地日线没有可用的 A 股行情。")
        prices = prepare_tdx(pd.DataFrame(snapshot["rows"]), market_date)
        run["sourceDates"]["price"] = market_date
        paths = cache_paths(cache, interface, market_date, params)
        save_cache(paths, interface, params, prices, run["fixture"], snapshot=details)
        return prices
    except Exception as error:
        entry["reason"] = "unavailable"
        raise TdxPricesUnavailable(f"读取通达信本地行情失败（{error}）。") from error
    finally:
        entry["endedAt"] = datetime.now(BEIJING).isoformat()


def prepare_tdx(table, market_date):
    prices = table.rename(columns={"amount": "turnoverCny"}) if "turnoverCny" not in table else table.copy()
    required = {"code", "date", "close", "turnoverCny", "changePct", "return60d", "returnYtd"}
    if required - set(prices.columns):
        raise ScreenerError("通达信本地快照缺少所需行情列。")
    prices["code"] = codes(prices["code"])
    dates = pd.to_datetime(prices["date"], errors="coerce", format="mixed").dt.strftime("%Y-%m-%d")
    prices = prices[dates.le(market_date)].copy()
    prices["stale"] = dates.loc[prices.index].lt(market_date)
    for field in ("close", "turnoverCny", "changePct", "return60d", "returnYtd"):
        prices[field] = numeric(prices[field])
    if not traded(prices).any():
        raise ScreenerError("通达信市场快照无可用成交。")
    return prices


def local_spot(prices, run, replay=False):
    if replay:
        name = prices["name"].astype("string") if "name" in prices else pd.Series(pd.NA, index=prices.index, dtype="string")
        run["metaSource"] = "tq" if name.notna().any() else "exchange-list"
        return prices.assign(
            name=name, totalShares=numeric(prices.get("totalShares", pd.Series(float("nan"), index=prices.index))),
            shareSource=prices.get("shareSource", "tq-stock-info"),
            isRisk=prices["isRisk"].astype("string").str.lower().isin(("true", "1")) if "isRisk" in prices else False,
        )
    tdx_bridge = tdx_bridge_module()
    keys = stock_keys(prices["code"])
    try:
        meta = tdx_bridge.stock_meta(tdx_bridge.load_config(), keys.drop_duplicates(),
                                     market_date=run["sourceDates"]["price"])
        reason = "通达信股票信息缺少可匹配的名称，使用交易所名单。"
    except tdx_bridge.StockMetaError as error:
        meta, reason = {}, str(error)
    except tdx_bridge.BridgeError:
        meta, reason = {}, "通达信股票信息配置读取失败。"
    names = {key: row["name"] for key, row in meta.items() if row["name"]}
    run["metaSource"] = "tq" if names else "exchange-list"
    if not names:
        run["metaSourceReason"] = reason[:200]
    elif len(names) < keys.nunique():
        run["metaSourceReason"] = "部分证券缺少通达信名称，使用交易所名单补齐。"
    return prices.assign(
        name=keys.map(names).astype("string"),
        totalShares=numeric(keys.map({key: row["totalShares"] for key, row in meta.items()})).astype(float),
        shareSource=keys.map({key: row["shareSource"] for key, row in meta.items()}).astype("string").fillna("missing"),
        isRisk=keys.isin({key for key, row in meta.items() if row["isRisk"]}),
    )


def read_raw_table(path):
    try:
        return pd.read_csv(path, encoding="utf-8-sig", dtype=str)
    except (FileNotFoundError, pd.errors.EmptyDataError):
        return pd.DataFrame()


def iso_day(value):
    try:
        return date.fromisoformat(value).isoformat()
    except (TypeError, ValueError):
        return None


def period_stamp(value):
    stamp = str(value).strip().replace("-", "")
    return stamp if re.fullmatch(r"[0-9]{8}", stamp) and stamp[-4:] in REPORT_QUARTERS else None


def infer_period(financial, market_day):
    for field in ("报告期", "报告日期", "REPORT_DATE", "REPORTDATE"):
        if field in financial:
            periods = financial[field].map(period_stamp).dropna().mode()
            if not periods.empty:
                return periods.iloc[-1], "financial-column"
    # The original AKShare CSV omits REPORTDATE. Use the dominant disclosure season.
    if "最新公告日期" in financial:
        announced = pd.to_datetime(financial["最新公告日期"], errors="coerce", format="mixed")
        months = announced[announced.le(pd.Timestamp(market_day))].dt.to_period("M").dropna().mode()
        if not months.empty:
            month = months.iloc[-1]
            if month.month <= 3:
                return f"{month.year - 1}1231", "announcement-season"
            quarter = "0331" if month.month <= 6 else "0630" if month.month <= 9 else "0930"
            return f"{month.year}{quarter}", "announcement-season"
    return report_period(market_day), "market-date"


def replay_metadata(directory):
    paths = (directory.parent.parent / "runs" / directory.name / "run.json",
             directory.parent / "run.json", directory.parent.parent / "run.json")
    for path in paths:
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict):
            return data
    return {}


def cache_paths(root, interface, stamp, params):
    digest = sha256(json.dumps(params, sort_keys=True).encode()).hexdigest()[:16]
    base = root / interface / stamp / digest
    return base.with_suffix(".csv"), base.with_suffix(".json")


def read_cache(paths, interface, params, fixture):
    csv_path, meta_path = paths
    try:
        metadata = json.loads(meta_path.read_text(encoding="utf-8"))
        if (metadata["source"] != interface or metadata["params"] != params or metadata.get("fixture", False) != fixture
                or metadata["rows"] <= 0):
            return None
        payload = csv_path.read_bytes()
        if sha256(payload).hexdigest() != metadata["sha256"]:
            return None
        table = pd.read_csv(BytesIO(payload), encoding="utf-8-sig", dtype=str)
        return (table, metadata) if len(table) == metadata["rows"] else None
    except (OSError, ValueError, TypeError, KeyError):
        return None


def save_cache(paths, interface, params, table, fixture, **extra):
    csv_path, meta_path = paths
    payload = table.to_csv(index=False)
    atomic_write(csv_path, lambda target: target.write(payload), "utf-8-sig")
    write_json(meta_path, {
        "rows": len(table), "fetchedAt": datetime.now(BEIJING).isoformat(), "source": interface,
        "params": params, "fixture": fixture, "sha256": sha256(payload.encode("utf-8-sig")).hexdigest(), **extra,
    })


def validate_table(table, label, local, flow_source):
    if label == "spot":
        return prepare_spot(table)
    if label == "financial":
        columns = ("股票代码", "最新公告日期")
    elif label == "flow":
        columns = ("股票代码", THS_NET) if flow_source == "ths" else ("代码", FLOW_COLUMN)
    else:
        _, _, code, name, listed = next(item for item in EXCHANGE_LISTS if item[0] == label)
        columns = (code, listed, name) if local else (code, listed)
    if not set(columns).issubset(table.columns):
        raise ScreenerError(f"{label} 缺少所需列。")


def collect(fetch, run, raw, pause, cache, *, local_prices=None, from_raw=None, offline=False,
            refresh=False, pull=(), setup=None, request_day=None):
    tables = {}
    spot = local_prices
    requests = 0
    required_failures = []
    setup_error = None
    setup_attempted = False
    flow_source = run["fundflowSource"]
    for label, interface, params in interfaces(run["reportPeriod"], flow_source):
        if label == "spot" and local_prices is not None or label == "financial" and run["eastmoney"] == "off":
            continue
        required = label not in ("financial", "flow")
        entry = {"name": interface, "params": params, "startedAt": datetime.now(BEIJING).isoformat(),
                 "rows": None, "cached": False}
        run["interfaces"].append(entry)
        stamp = run["reportPeriod"] if label == "financial" else run["cacheTradeDate"]
        paths = cache_paths(cache, interface, stamp, params)
        try:
            table = None
            if from_raw is not None:
                source = read_raw_table(from_raw / f"{label}.csv")
                if not source.empty and (label != "flow" or (THS_NET if flow_source == "ths" else FLOW_COLUMN) in source):
                    table = source
                    entry["fromRaw"] = True
            if table is None and not refresh:
                cached = read_cache(paths, interface, params, run["fixture"])
                if cached is not None:
                    table, _ = cached
                    try:
                        validate_table(table, label, local_prices is not None, flow_source)
                    except ScreenerError:
                        table = None
                    else:
                        entry["cached"] = True
            if table is None:
                if offline or (from_raw is not None and label not in pull):
                    raise ScreenerError("本地原始表和缓存均无可用数据。")
                if from_raw is not None and label != "financial" and stamp != request_day:
                    raise ScreenerError("该接口仅提供当前交易日数据，无法补拉历史日期。")
                if not setup_attempted and setup is not None:
                    setup_attempted = True
                    try:
                        setup()
                    except (ScreenerError, OSError, ImportError) as error:
                        setup_error = error
                if setup_error is not None:
                    raise ScreenerError(str(setup_error)) from setup_error
                if requests:
                    pause(2)
                requests += 1
                table = fetch(label, interface, params)
                if table.empty:
                    raise RateLimited(LIMIT_MESSAGE)
            prepared = validate_table(table, label, local_prices is not None, flow_source)
            entry["rows"] = len(table)
            if not entry.get("fromRaw"):
                date_field = "price" if label == "spot" else label
                if date_field in run["sourceDates"]:
                    run["sourceDates"][date_field] = None
            if label == "spot":
                spot = prepared
                if not entry.get("fromRaw"):
                    run["sourceDates"]["valuation"] = None
                if not spot["close"].gt(0).any():
                    raise ScreenerError("市场快照无可用价格。")
                if not traded(spot).any():
                    if from_raw is not None or offline:
                        raise ScreenerError("市场快照无有效成交。")
                    raise SkipRun("市场快照无成交，按非交易日处理。")
                run["sourceDates"]["price"] = run["sourceDates"]["price"] or stamp
                run["sourceDates"]["valuation"] = run["sourceDates"]["valuation"] or run["sourceDates"]["price"]
            elif label == "financial":
                announced = pd.to_datetime(table["最新公告日期"], errors="coerce", format="mixed")
                cutoff = run["sourceDates"]["price"] or run["cacheTradeDate"]
                last = announced[announced.le(pd.Timestamp(cutoff))].max()
                run["sourceDates"]["financial"] = (
                    run["sourceDates"]["financial"] or last.date().isoformat() if pd.notna(last) else None
                )
                if local_prices is not None and pd.notna(last):
                    run["sourceDates"]["valuation"] = run["sourceDates"]["valuation"] or run["sourceDates"]["price"]
            elif label == "flow":
                run["sourceDates"]["flow"] = run["sourceDates"]["flow"] or stamp
        except SkipRun:
            if table is not None:
                atomic_write(raw / f"{label}.csv", lambda target: table.to_csv(target, index=False), "utf-8-sig")
            raise
        except Exception as error:
            limited = isinstance(error, RateLimited) or suspected_limit(error)
            reason = "rate_limited" if limited else "unavailable"
            entry["reason"] = reason
            if required:
                required_failures.append((interface, limited, error))
                continue
            run["sourceDates"][label] = None
            if label == "financial" and local_prices is not None:
                run["sourceDates"]["valuation"] = None
            failure = {"name": interface, "reason": reason}
            if limited:
                detail = limit_cause(error)
                failure["detail"] = {key: detail[key] for key in ("type", "host", "httpStatus", "reason") if key in detail}
            elif isinstance(error, ScreenerError):
                failure["detail"] = {"message": str(error)}
            else:
                failure["detail"] = {"type": type(error).__name__}
            run["degradedInterfaces"].append(failure)
        else:
            if not entry["cached"] and not entry.get("fromRaw"):
                save_cache(paths, interface, params, table, run["fixture"])
            atomic_write(raw / f"{label}.csv", lambda target: table.to_csv(target, index=False), "utf-8-sig")
            tables[label] = table
        finally:
            entry["endedAt"] = datetime.now(BEIJING).isoformat()
    if required_failures:
        fatal = next((item for item in required_failures if not item[1]), None)
        if fatal:
            interface, _, error = fatal
            explanation = error if isinstance(error, ScreenerError) else type(error).__name__
            raise ScreenerError(f"{interface} 失败（{explanation}）。") from error
        raise RateLimited(LIMIT_MESSAGE) from required_failures[0][2]
    return spot, tables


def trade_day(day):
    stamp = day.strftime("%Y%m%d")
    calendar = load_calendar()
    if calendar and calendar[0] <= stamp <= calendar[-1]:
        return next(datetime.strptime(value, "%Y%m%d").date() for value in reversed(calendar) if value <= stamp)
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    return day


def run_screener(output, config, now, top, fetch, pause=time.sleep, fixture=False, setup=None,
                 price_source="akshare", eastmoney="on", fundflow_source=None, from_raw=None,
                 offline=False, refresh=False, pull=(), expected_price_date=None):
    started = time.monotonic()
    now = now.astimezone(BEIJING)
    data_date = now.date().isoformat()
    run_id = uuid4().hex
    run = {
        "dataDate": data_date, "startedAt": now.isoformat(), "codeVersion": VERSION,
        "disclaimer": DISCLAIMER, "reportPeriod": report_period(now.date()), "fixture": fixture,
        "interfaces": [], "filterCounts": {}, "weights": {}, "count": 0, "success": False, "status": "failed",
        "eastmoney": eastmoney, "priceSource": "akshare", "sourceDates": dict.fromkeys(SOURCE_DATE_FIELDS),
        "degradedInterfaces": [],
    }
    code = 0
    try:
        filters, run["weights"] = load_settings(config)
        run["filters"] = filters
        local_prices = None
        original = {}
        if from_raw is not None:
            from_raw = from_raw.resolve(strict=True)
            if not from_raw.is_dir():
                raise ScreenerError("--from-raw 需要一个目录。")
            run["fromRaw"] = str(from_raw)
            original = replay_metadata(from_raw)
            source_dates = original.get("sourceDates")
            if isinstance(source_dates, dict):
                run["sourceDates"] = {field: iso_day(source_dates.get(field)) for field in SOURCE_DATE_FIELDS}
            tdx_table = read_raw_table(from_raw / "tdx.csv")
            if not tdx_table.empty:
                if "date" not in tdx_table:
                    raise ScreenerError("tdx.csv 缺少 date 列。")
                dates = pd.to_datetime(tdx_table["date"], errors="coerce", format="mixed").dropna().dt.date.mode()
                inferred = dates.iloc[-1].isoformat() if not dates.empty else None
                price_date = run["sourceDates"]["price"] or inferred
                if price_date is None:
                    raise ScreenerError("tdx.csv 无法推断行情日期。")
                run["sourceDates"]["price"] = price_date
                run["priceSource"] = "tdx-local"
                local_prices = prepare_tdx(tdx_table, price_date)
            run["dataDate"] = iso_day(original.get("dataDate")) or run["sourceDates"]["price"] or data_date
            # A day's summary may now point at a replay, while the attempt record is immutable.
            run["cacheTradeDate"] = iso_day(original.get("cacheTradeDate")) or run["dataDate"]
        else:
            run["cacheTradeDate"] = trade_day(now.date()).isoformat()
            price_reader = tdx_price_reader(price_source)
            if price_reader:
                run["priceSource"] = "tdx-local"
                try:
                    local_prices = read_tdx_prices(price_reader, run, output / "cache", refresh)
                except TdxPricesUnavailable:
                    if price_source == "tdx":
                        raise
                    run["priceSource"] = "akshare"
                    run["degradedInterfaces"].append({"name": "tdx.snapshot_all", "reason": "unavailable"})
        if expected_price_date and (data_date != expected_price_date or
                                    run["sourceDates"]["price"] != expected_price_date):
            raise ScreenerError(f"自动选股需要 {expected_price_date} 的本地日线，实际行情日期为 "
                                f"{run['sourceDates']['price'] or '未知'}，已停止出榜和财报封存。")
        run["fundflowSource"] = fundflow_source or "off"
        if eastmoney == "off" and run["fundflowSource"] == "em":
            raise ScreenerError("--eastmoney off 时不能指定 --fundflow-source em，请选 ths 或 off。")
        if eastmoney == "off":
            run["sourceDates"]["financial"] = None
            if local_prices is not None:
                run["sourceDates"]["valuation"] = None
        if run["fundflowSource"] == "off":
            run["sourceDates"]["flow"] = None

        market_day = date.fromisoformat(run["sourceDates"]["price"] or run["cacheTradeDate"])
        period = period_stamp(original.get("reportPeriod"))
        if period:
            run.update(reportPeriod=period, reportPeriodSource="run.json")
        elif from_raw is not None:
            period, source = infer_period(read_raw_table(from_raw / "financial.csv"), market_day)
            run.update(reportPeriod=period, reportPeriodSource=source)
        else:
            run["reportPeriod"] = report_period(market_day)

        day_dir = output / run["dataDate"]
        attempt = day_dir / "runs" / run_id
        raw = day_dir / "raw" / run_id
        if local_prices is not None:
            local_prices = local_spot(local_prices, run, replay=from_raw is not None or offline)
            # Keep the exact snapshot in raw. The approximation applies only while scoring this replay.
            atomic_write(raw / "tdx.csv", lambda target: local_prices.to_csv(target, index=False), "utf-8-sig")
        spot, tables = collect(fetch, run, raw, pause, output / "cache", local_prices=local_prices,
                               from_raw=from_raw, offline=offline, refresh=refresh, pull=pull, setup=setup,
                               request_day=trade_day(now.date()).isoformat() if from_raw and pull and not offline else None)
        if local_prices is not None and "flow" in tables and run["fundflowSource"] == "ths" and "amount5d" not in spot:
            spot = spot.assign(amount5d=spot["turnoverCny"] * 5)
            run["approximate"] = {"amount5d": "turnoverCny×5"}
        local_period = run["reportPeriod"] if local_prices is not None else None
        ranking = screen(spot, tables, market_day, filters, run["weights"], top, run["filterCounts"],
                         local_period, run["fundflowSource"])
        if local_period and not fixture and not offline and from_raw is None and price_reader:
            try:
                from financial_archive import freeze
                tdx_config = price_reader.args[0]
                vipdoc_path = getattr(tdx_config, "daily_directory", None) or tdx_config.directory
                run["financialArchive"] = freeze(attempt, vipdoc_path, local_period)
            except (ImportError, OSError, ValueError, AttributeError, IndexError) as error:
                run["financialArchive"] = f"unavailable: {type(error).__name__}"
        status = "degraded" if run["degradedInterfaces"] else "success"
        result = {
            "dataDate": run["dataDate"], "generatedAt": datetime.now(BEIJING).isoformat(),
            "disclaimer": DISCLAIMER, "weights": run["weights"], "status": status, **ranking,
            "priceSource": run["priceSource"], "sourceDates": run["sourceDates"],
            "fundflowSource": run["fundflowSource"], "degradedInterfaces": run["degradedInterfaces"],
        }
        if "metaSource" in run:
            result["metaSource"] = run["metaSource"]
        result_name = f"top{top}.json"
        for directory in (attempt, day_dir):
            write_json(directory / result_name, result)
            write_csv(directory / f"top{top}.csv", result["rows"], result)
            write_csv(directory / "incomplete.csv", result["incomplete"], result)
        run.update({field: result[field] for field in (*FACTOR_FIELDS, "flowBasis")})
        run.update(status=status, success=True, count=len(result["rows"]), generatedAt=result["generatedAt"],
                   incomplete=[{field: row[field] for field in ("code", "total", "missingFactors", "missing")}
                               for row in result["incomplete"]])
        code = 3 if status == "degraded" else 0
        message = f"{run['dataDate']} 选股完成，共 {run['count']} 只，数据不全 {len(result['incomplete'])} 只。"
    except RateLimited as error:
        code, message = 2, str(error)
        run["status"] = "rate_limited"
        run["cause"] = limit_cause(error)
    except SkipRun as error:
        message = str(error)
        run["status"] = "skipped"
    except (ScreenerError, OSError, ValueError, TypeError, KeyError, ImportError) as error:
        code, message = 1, str(error)
    run.update(message=message, endedAt=datetime.now(BEIJING).isoformat(),
               elapsedSeconds=round(time.monotonic() - started, 3))
    day_dir = output / run["dataDate"]
    attempt = day_dir / "runs" / run_id
    write_json(attempt / "run.json", run)
    write_json(day_dir / "run.json", run)
    if code in (0, 3) and run["success"]:
        write_json(output / "latest.json", {
            "dataDate": run["dataDate"], "generatedAt": run["generatedAt"], "status": run["status"],
            "path": (attempt / result_name).relative_to(output).as_posix(),
        })
    print(message, file=sys.stderr if code else sys.stdout)
    return code


def positive_int(value):
    number = int(value)
    if not 1 <= number <= 10000:
        raise argparse.ArgumentTypeError("须为 1 至 10000 的整数")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(description="收盘后运行的沪深 A 股选股。")
    parser.add_argument("--top", type=positive_int, default=20)
    parser.add_argument("--force", action="store_true", help="跳过交易日和 15:10 检查")
    parser.add_argument("--fixture-dir", type=Path, help="使用指定目录的离线 CSV 样例")
    parser.add_argument("--output", type=Path, help="输出目录（默认 screener/output）")
    parser.add_argument("--price-source", choices=("auto", "tdx", "akshare"), default="auto")
    parser.add_argument("--eastmoney", choices=("on", "off"),
                        help="是否使用东方财富业绩报表（默认 on）；off 禁止 em 资金流")
    parser.add_argument("--fundflow-source", choices=("em", "ths", "off"),
                        help="资金流来源（默认 off），em 和 ths 为可选网页接口")
    parser.add_argument("--from-raw", type=Path, help="根据已有 raw attempt 重算")
    parser.add_argument("--offline", action="store_true", help="仅用本地数据，禁止联网")
    parser.add_argument("--refresh", action="store_true", help="忽略接口缓存")
    parser.add_argument("--expected-price-date", type=date.fromisoformat, help="自动选股要求的当天本地行情日期")
    args = parser.parse_args(argv)
    if args.fixture_dir and args.output is None:
        parser.error("离线样例需要用 --output 指定独立输出目录")
    if args.eastmoney == "off" and args.fundflow_source == "em":
        print("--eastmoney off 时不能指定 --fundflow-source em，请选 ths 或 off。", file=sys.stderr)
        return 1
    now = datetime.now(BEIJING)
    if args.expected_price_date and args.expected_price_date != now.date():
        print("自动选股指定日期与北京时间当天不一致，已停止运行。", file=sys.stderr)
        return 1

    def fetch(label, interface, params):
        if args.fixture_dir:
            filename = "flow_ths.csv" if interface == FLOW_INTERFACES["ths"][1] else f"{label}.csv"
            return read_raw_table(args.fixture_dir / filename)
        import akshare as ak
        return getattr(ak, interface)(**params)

    try:
        if args.from_raw is None:
            check_time(now, args.force)
        pull = []
        if args.eastmoney == "on":
            pull.append("financial")
        if args.fundflow_source in FLOW_INTERFACES:
            pull.append("flow")
        with ExitStack() as stack:
            def setup():
                if not args.fixture_dir:
                    configure_proxy()
                    stack.enter_context(no_http_retries(interval=2))

            return run_screener(args.output or ROOT / "output", ROOT / "weights.json", now, args.top, fetch,
                                pause=(lambda _: None) if args.fixture_dir else time.sleep,
                                setup=setup, fixture=bool(args.fixture_dir), price_source=args.price_source,
                                eastmoney=args.eastmoney or "on", fundflow_source=args.fundflow_source,
                                from_raw=args.from_raw, offline=args.offline, refresh=args.refresh, pull=pull,
                                expected_price_date=args.expected_price_date.isoformat() if args.expected_price_date else None)
    except SkipRun as error:
        print(error)
        return 0
    except (ScreenerError, ImportError, OSError, ValueError) as error:
        print(f"选股运行失败：{error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
