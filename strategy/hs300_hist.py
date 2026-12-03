"""按公告重建沪深300历史成分。仅 fetch 导入联网模块。"""
import argparse
from dataclasses import dataclass
from datetime import date, datetime, timedelta
import hashlib
from html import unescape
import json
import re
import subprocess
import sys
from urllib.parse import urljoin

import pandas as pd

from . import config as c
from .data import Requests, TZ, as_date, atomic_save, column, hist_path, index_path, read_bars, update_cache

SNAPSHOT = "2026-11-27"
REGULAR = (14796, 15044, 15267, 15471, 15690, 3006000, 3006137, 3006324)
TEMPORARY = (15546, 1006022, 3006227)
BASE = "https://www.csindex.com.cn"
KEYWORDS = ("关于沪深300、中证500、中证1000", "关于调整沪深300等指数样本",
            "关于沪深300等指数样本临时调整")
INTERVALS = ["代码", "名称", "起始交易日", "结束交易日", "来源事件"]
ST_COLUMNS = ["代码", "起", "止", "来源"]
FT_URL = "https://market.ft.tech/gateway/api/v1/market/data/stock-st-history"
FT_CSV = "st_history_ft.csv"
FT_META = "st_history_ft_meta.json"
FT_COLUMNS = ["symbol", "st_type", "st_name", "start_date", "end_date",
              "delist_end", "publish_date", "reason_head"]
ST_METHOD = ("ST 区间以 ft.tech 风险警示历史为主，含退市整理期，起止日均包含当日，空止日表示持续。"
             "深市简称变更和风险警示板快照用于交叉校验。请求失败时，深市用简称变更回退，"
             "沪市标记数据缺失并按未过滤处理。")


def root():
    return c.DATA_DIR / "hs300_hist"


def read_csv(name):
    return pd.read_csv(root() / name, dtype=str, keep_default_na=False)


def write_json(path, value):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def code_of(value):
    return str(value).strip().removesuffix(".0").zfill(6)


def board(code):
    if code.startswith(("688", "689")):
        return "科创板"
    if code.startswith("60"):
        return "沪市主板"
    if code.startswith("00"):
        return "深市主板"
    if code.startswith("30"):
        return "创业板"
    return "北交所" if code.startswith(("4", "8", "92")) else "其他"


def tradable(code):
    return code.startswith(("60", "00", "30"))


def marked(name):
    return bool(re.search(r"ST|退", str(name), re.I))


def parse_pdf(text, count):
    sections = re.split(r"沪深\s*300\s*指数样本调整名单\s*[：:]", text, maxsplit=1)
    if len(sections) != 2:
        raise ValueError("缺少沪深300标题")
    sections = re.split(r"中证\s*500\s*指数样本调整名单\s*[：:]", sections[1], maxsplit=1)
    if len(sections) != 2:
        raise ValueError("缺少中证500标题")
    rows = re.findall(r"^[^\S\n]*(\d{6})[^\S\n]+(.+?)[^\S\n]+(\d{6})[^\S\n]+(.+?)\s*$",
                      sections[0], re.M)
    outgoing = {out: name.strip() for out, name, _, _ in rows}
    incoming = {inc: name.strip() for _, _, inc, name in rows}
    if len(rows) != count or len(outgoing) != count or len(incoming) != count:
        raise ValueError(f"公告 {count} 只，解析 {len(rows)} 行、调出 {len(outgoing)}、调入 {len(incoming)}")
    return outgoing, incoming


def parse_xlsx(path):
    frame = pd.read_excel(path, header=None, dtype=str).fillna("")
    row = frame.loc[frame[0].map(code_of).eq("000300")]
    if len(row) != 1:
        raise ValueError(f"{path.name} 中 000300 行数为 {len(row)}")
    changes = []
    for label in ("调出", "调入"):
        start = list(frame.iloc[0]).index(label)
        stop = list(frame.iloc[0]).index("调入") if label == "调出" else len(frame.columns)
        values = row.iloc[0, start:stop].tolist()
        pairs = {code_of(code): name.strip() for code, name in zip(values[::2], values[1::2])
                 if re.fullmatch(r"\d{6}", code_of(code)) and name.strip()}
        if len(pairs) != 1:
            raise ValueError(f"{path.name} 预期一只沪深300{label}股票")
        changes.append(pairs)
    return tuple(changes)


def next_session(calendar, day):
    offset = calendar.searchsorted(pd.Timestamp(day), side="right")
    if offset == len(calendar):
        raise ValueError(f"{day} 之后缺少指数交易日")
    return as_date(calendar[offset])


def snapshot(frame=None):
    if frame is None:
        frame = read_csv("current_cons.csv")
    dates = pd.to_datetime(column(frame, "日期").astype(str), format="mixed", errors="coerce")
    if dates.empty or not dates.eq(pd.Timestamp(SNAPSHOT)).all():
        raise ValueError(f"current_cons.csv 需要 {SNAPSHOT} 的成分快照")
    names = dict(zip(column(frame, "成分券代码").map(code_of), column(frame, "成分券名称")))
    if len(frame) != c.POOL_SIZE or len(names) != c.POOL_SIZE or any(
        not re.fullmatch(r"\d{6}", code) or not name.strip() for code, name in names.items()
    ):
        raise ValueError(f"当前成分快照需要 {c.POOL_SIZE} 个不同代码及简称")
    return names


def attachments(notes, report=None):
    """先核对所有附件，包括回测后才生效的公告。"""
    meta = {int(note["id"]): note for note in notes}
    parsed = {}
    errors = []
    for identifier in (*REGULAR, *TEMPORARY):
        try:
            if identifier in REGULAR:
                count = int(meta[identifier]["sh300"])
                parsed[identifier] = parse_pdf(
                    (root() / "pdf" / f"{identifier}.txt").read_text(encoding="utf-8"), count)
            else:
                parsed[identifier] = parse_xlsx(root() / "pdf" / f"{identifier}.xlsx")
            status = f"调出 {len(parsed[identifier][0])} 只、调入 {len(parsed[identifier][1])} 只"
        except (OSError, ValueError, KeyError) as exc:
            status = f"失败：{exc}"
            errors.append(f"{identifier} {status}")
        if report is not None:
            report.append(f"- {identifier} {status}")
    if errors:
        raise ValueError("；".join(errors))
    return parsed


@dataclass
class Event:
    identifier: int
    day: str
    outgoing: dict
    incoming: dict
    basis: str = "公告收市后"


def delist_dates(name):
    frame = read_csv(name)
    codes = column(frame, "公司代码", "证券代码", "A股代码", "代码").map(code_of)
    dates = pd.to_datetime(column(frame, "终止上市日期", "终止上市日", "退市日期", "退市日",
                                  "摘牌日期", "摘牌日", "暂停上市日期"), errors="coerce")
    return {code: as_date(day) for code, day in zip(codes, dates) if pd.notna(day)}


def make_events(notes, parsed, calendar, fallback):
    events = []
    for note in notes:
        identifier = int(note["id"])
        if identifier not in REGULAR or note["effective_after_close"] >= c.END:
            continue
        day = next_session(calendar, note["effective_after_close"])
        events.append(Event(identifier, day, *parsed[identifier]))
    for identifier in TEMPORARY:
        outgoing, incoming = parsed[identifier]
        code = next(iter(outgoing))
        path = hist_path(code)
        bars = read_bars(path) if path.exists() else pd.DataFrame()
        if not bars.empty:
            last = as_date(bars.index[-1])
            day = next_session(calendar, last)
            basis = f"{code} 最后日线 {last} 的下一交易日"
        elif code in fallback:
            # 终止上市日已经是退出名单所依据的日期，若休市则顺延。
            reported = fallback[code]
            offset = calendar.searchsorted(pd.Timestamp(reported))
            if offset == len(calendar):
                raise ValueError(f"{identifier} 上交所终止上市日 {reported} 超出交易日历")
            day = as_date(calendar[offset])
            basis = f"{code} 缺日线，以上交所终止上市日 {reported} 为准，休市顺延"
        else:
            raise ValueError(f"{identifier} 缺少 {code} 的日线与上交所终止上市日期")
        if day <= c.END:
            events.append(Event(identifier, day, outgoing, incoming, basis))
    return events


def reconstruct(current, events, calendar, report, size=None):
    size = c.POOL_SIZE if size is None else size
    if len(current) != size:
        raise ValueError(f"终点需要 {size} 只，实际 {len(current)} 只")
    active = {code: (name, "", "终点快照") for code, name in current.items()}
    rows = []
    if len({event.day for event in events}) != len(events):
        raise ValueError("多个事件同日生效，需要先确认公告事件顺序")
    for event in sorted(events, key=lambda e: e.day, reverse=True):
        missing = set(event.incoming) - active.keys()
        present = set(event.outgoing) & active.keys()
        before = (active.keys() - event.incoming.keys()) | event.outgoing.keys()
        failure = (missing or present or len(before) != size or len(active) != size
                   or len(event.outgoing) != len(event.incoming))
        outcome = (f"失败，调入缺失 {sorted(missing)}，调出仍在 {sorted(present)}"
                   if failure else "通过")
        report.append(f"| {event.identifier} | {event.day} | {event.basis} | "
                      f"{len(event.outgoing)}/{len(event.incoming)} | {len(before)} → {len(active)} | {outcome} |")
        if failure:
            raise ValueError(f"{event.identifier} 倒推校验失败，详见事件表")
        offset = calendar.get_loc(pd.Timestamp(event.day))
        if not offset:
            raise ValueError(f"{event.identifier} 生效日前缺少交易日历")
        previous = as_date(calendar[offset - 1])
        for code, name in event.incoming.items():
            _, end, _ = active.pop(code)
            rows.append((code, name, event.day, end, str(event.identifier)))
        for code, name in event.outgoing.items():
            active[code] = (name, previous, f"{event.identifier} 调出之前")
    for code, (name, end, source) in active.items():
        rows.append((code, name, as_date(calendar[0]), end, f"{source}，起点截于日历首日"))
    return pd.DataFrame(rows, columns=INTERVALS).sort_values(["代码", "起始交易日"])


def candidates_of(intervals):
    overlap = intervals.loc[(intervals["起始交易日"] <= c.END)
                            & (intervals["结束交易日"].eq("") | (intervals["结束交易日"] >= c.START))]
    result = overlap.drop_duplicates("代码", keep="last")[["代码", "名称"]].copy()
    result["板块"] = result["代码"].map(board)
    result["可交易"] = result["代码"].map(tradable)
    result["科创板"] = result["板块"].eq("科创板")
    return result.reset_index(drop=True)


def sz_periods(frame, code, fallback):
    changes = frame.loc[frame["证券代码"].map(code_of).eq(code)].copy()
    changes["日期"] = pd.to_datetime(changes["变更日期"], errors="raise").map(as_date)
    changes = changes.sort_values("日期", kind="stable")
    start, name = "", fallback
    if not changes.empty:
        name = changes.iloc[0]["变更前简称"]
    rows = []
    for _, row in changes.iterrows():
        day = row["日期"]
        if marked(name) and start != day:
            rows.append((code, start, as_date(pd.Timestamp(day) - pd.Timedelta(days=1)), "SZSE名称变更"))
        start, name = day, row["变更后简称"] or row["证券简称"]
    if marked(name):
        rows.append((code, start, "", "SZSE名称变更"))
    return rows


def ft_date(value):
    return datetime.strptime(str(value), "%Y%m%d").date().isoformat() if value else ""


def parse_ft(payload, symbols):
    if payload.get("code") != 200 or not isinstance(payload.get("data"), list):
        raise ValueError("ft.tech ST 响应格式或状态异常")
    rows = []
    for item in payload["data"]:
        start, end = ft_date(item["start_date"]), ft_date(item["end_date"])
        if item["symbol"] not in symbols or not start or (end and end < start):
            raise ValueError(f"ft.tech ST 代码或日期异常：{item['symbol']}")
        row = {key: item[key] for key in FT_COLUMNS[:-1]}
        row["reason_head"] = (item.get("reason") or "")[:80]
        rows.append(row)
    return pd.DataFrame(rows, columns=FT_COLUMNS, dtype=object)


def load_ft_cache():
    csv_path, meta_path = root() / FT_CSV, root() / FT_META
    if csv_path.exists() and meta_path.exists():
        return read_csv(FT_CSV), read_json(meta_path)
    return pd.DataFrame(columns=FT_COLUMNS), {}


def fetch_st_history(codes, get, requests):
    cached, meta = load_ft_cache()
    covered = set(meta.get("covered_codes", []))
    uncovered = set(codes) - covered
    if not uncovered:
        return
    pending = sorted(uncovered)
    # 旧元数据未确认的记录可在 CSV 已写入、元数据尚未落地时出现。
    frames = [cached.loc[cached["symbol"].str[:6].isin(covered)]]
    failures = []
    for batch in meta.get("failed_batches", []):
        remaining = sorted(set(batch["codes"]) - uncovered)
        if remaining:
            failures.append({**batch, "codes": remaining})
    batches = []
    for offset in range(0, len(pending), 50):
        batch = pending[offset:offset + 50]
        symbols = [code + (".SH" if code.startswith("60") else ".SZ") for code in batch]

        def pull():
            return parse_ft(get(FT_URL, {"symbol": ",".join(symbols)}).json(), symbols)

        frame = requests.run(f"ft.tech ST {batch[0]}–{batch[-1]}", pull)
        stats = {"codes": batch, "returned_rows": None if frame is None else len(frame)}
        batches.append(stats)
        if frame is None:
            failures.append(stats)
        else:
            covered.update(batch)
            frames.append(frame)
    atomic_save(pd.concat(frames, ignore_index=True), root() / FT_CSV)
    write_json(root() / FT_META, {"fetched_at": datetime.now(TZ).isoformat(),
                                "batch_count": len(batches), "batches": batches,
                                "failed_batches": failures, "covered_codes": sorted(covered)})


def period_differences(ft, sz):
    """返回两来源覆盖不同的自然日区间，合并相邻且差异方向相同的区间。"""
    edges = {date.min}
    for _, start, end, _ in [*ft, *sz]:
        if start:
            edges.add(date.fromisoformat(start))
        if end:
            edges.add(date.fromisoformat(end) + timedelta(days=1))
    edges = sorted(edges)
    differences = []
    for i, edge in enumerate(edges):
        day = edge.isoformat()
        in_ft, in_sz = (any((not start or start <= day) and (not end or day <= end)
                            for _, start, end, _ in rows) for rows in (ft, sz))
        if in_ft == in_sz:
            continue
        start = "" if edge == date.min else day
        end = (edges[i + 1] - timedelta(days=1)).isoformat() if i + 1 < len(edges) else ""
        source = "仅 ft.tech" if in_ft else "仅 SZSE名称变更"
        if differences and differences[-1][2] == source and differences[-1][1] == (
            edge - timedelta(days=1)
        ).isoformat():
            start = differences.pop()[0]
        differences.append((start, end, source))
    return differences


def build_st(candidates, report):
    raw, meta = load_ft_cache()
    covered = set(meta.get("covered_codes", []))
    failed = {code for batch in meta.get("failed_batches", []) for code in batch["codes"]}
    ft = {}
    for row in raw.itertuples(index=False):
        code = row.symbol[:6]
        if code in covered:
            ft.setdefault(code, []).append((code, ft_date(row.start_date), ft_date(row.end_date), "ft.tech"))
    sz = read_csv("sz_name_changes.csv")
    risk = read_csv("current_st.csv")
    current_st = set(column(risk, "代码", "证券代码").map(code_of))
    rows, differences, missing, current_gaps = [], [], [], []
    allowed = candidates.loc[candidates["代码"].map(tradable), ["代码", "名称"]]
    for code, name in allowed.itertuples(index=False, name=None):
        primary = ft.get(code, [])
        if code in current_st and not any(start <= SNAPSHOT and not end for _, start, end, _ in primary):
            current_gaps.append(code)
        if code in covered:
            rows.extend(primary)
            if not code.startswith("60"):
                secondary = sz_periods(sz, code, name)
                differences.extend((code, *row) for row in period_differences(primary, secondary))
            continue
        if code in failed and not code.startswith("60"):
            rows.extend((code, start, end, "SZSE名称变更(回退)")
                        for _, start, end, _ in sz_periods(sz, code, name))
        else:
            missing.append(code)
            rows.append((code, "", "", "缺失"))
    st = pd.DataFrame(rows, columns=ST_COLUMNS).sort_values(ST_COLUMNS)
    hits = st.loc[st["来源"].ne("缺失") & (st["起"] <= c.END)
                  & (st["止"].eq("") | (st["止"] >= c.START))]
    report.extend([
        "", "## ST 历史与不确定性", "", ST_METHOD,
        "ft.tech 为第三方接口，可能有遗漏或延迟，建议抽样核对交易所公告。",
        f"最近一次拉取时间 {meta.get('fetched_at', '无')}，请求 {meta.get('batch_count', 0)} 批，"
        f"缓存失败 {len(meta.get('failed_batches', []))} 批，"
        f"覆盖候选 {len(covered & set(allowed['代码']))}/{len(allowed)} 只。",
        f"ST 数据缺失、未过滤：{'、'.join(missing) or '无'}。",
        f"风险警示板候选中，ft.tech 无进行中区间：{'、'.join(current_gaps) or '无'}。",
        "", f"{c.START} 至 {c.END} 命中 ST 的候选共 {hits['代码'].nunique()} 只。", "",
        markdown_table(hits), "", "深市两个来源覆盖不一致的区间（仅提示）", "",
        markdown_table(pd.DataFrame(differences, columns=["代码", "起", "止", "差异"]))
        if differences else "无。", "",
    ])
    return st


class Membership:
    def __init__(self, intervals, st):
        self.intervals = self.group(intervals, "起始交易日", "结束交易日", "来源事件")
        self.st = self.group(st.loc[st["来源"].ne("缺失")], "起", "止", "来源")
        self.missing_st = set(st.loc[st["来源"].eq("缺失"), "代码"])

    @staticmethod
    def group(frame, start, end, source):
        return {code: list(group[[start, end, source]].itertuples(index=False, name=None))
                for code, group in frame.groupby("代码")}

    @staticmethod
    def sources(groups, code, day):
        return [source for start, end, source in groups.get(code, ())
                if (not start or start <= day) and (not end or day <= end)]

    def audit(self, code, date):
        day = as_date(date)
        member = self.sources(self.intervals, code, day)
        st = [f"ST {start or '起点未定'} 至 {end or '持续'}（{source}）"
              for start, end, source in self.st.get(code, ())
              if (not start or start <= day) and (not end or day <= end)]
        status = "ST 数据缺失、未过滤" if code in self.missing_st else "未标记ST"
        reasons = (member or ["非当日成分"]) + (st or [status])
        if not tradable(code):
            reasons.append(f"{board(code)}不在交易范围")
        return bool(member), bool(st), "；".join(reasons)

    def members_on(self, date):
        day = as_date(date)
        return {code for code in self.intervals if tradable(code)
                and self.sources(self.intervals, code, day) and not self.sources(self.st, code, day)}


def load_membership():
    report_path = root() / "build_report.md"
    if report_path.exists() and "## 构建状态：通过" not in report_path.read_text(encoding="utf-8"):
        raise ValueError("最近一次历史成分构建失败，见 build_report.md")
    return Membership(read_csv("membership_intervals.csv"), read_csv("st_periods.csv"))


def members_on(date):
    return load_membership().members_on(date)


def membership_audit(code, date):
    return load_membership().audit(code, date)


def load_candidates():
    return read_csv("candidates.csv")


def load_candidate_bars(candidates, raw=False):
    bars, missing = {}, []
    codes = (candidates["代码"] if raw else
             candidates.loc[candidates["可交易"].astype(str).eq("True"), "代码"])
    for code in codes:
        path = hist_path(code, raw=raw)
        frame = read_bars(path) if path.exists() else pd.DataFrame()
        if frame.empty:
            missing.append(code)
        else:
            bars[code] = frame
    return bars, missing


def markdown_table(frame):
    def cell(value):
        return str(value).replace("|", r"\|").replace("\n", " ")
    return "\n".join(
        ["| " + " | ".join(map(cell, frame.columns)) + " |",
         "| " + " | ".join(["---"] * len(frame.columns)) + " |"]
        + ["| " + " | ".join(map(cell, row)) + " |"
           for row in frame.itertuples(index=False, name=None)]
    )


def build():
    report = ["# 沪深300历史成分构建", "", "## 附件解析", ""]
    root().mkdir(parents=True, exist_ok=True)
    errors = []
    try:
        notes = read_json(root() / "announcements.json")
        parsed = attachments(notes, report)
        current = snapshot()
        calendar = read_bars(index_path(), index=True).index
        if pd.Timestamp(c.END) not in calendar or calendar[0] > pd.Timestamp(c.START):
            raise ValueError("沪深300交易日历未覆盖整个回测窗口")
        fallback = delist_dates("sh_delist.csv") if (root() / "sh_delist.csv").exists() else {}
        events = make_events(notes, parsed, calendar, fallback)
        report.extend(["", "## 逐事件倒推", "",
                       "| 公告 | 适用首日 | 日期依据 | 调出/调入 | 调整前 → 后 | 校验 |",
                       "| --- | --- | --- | --- | --- | --- |"])
        intervals = reconstruct(current, events, calendar, report)
        skipped = sorted(set(parsed) - {event.identifier for event in events})
        report.extend(["", f"回测窗口结束后才适用的公告：{', '.join(map(str, skipped)) or '无'}。"])
        candidates = candidates_of(intervals)
        bars, missing = load_candidate_bars(candidates)
        report.extend(["", "## 候选和行情覆盖", "",
                       f"区间候选 {len(candidates)} 只，可交易板块 {int(candidates['可交易'].sum())} 只。",
                       "", markdown_table(candidates.groupby(["板块", "可交易"]).size()
                                          .reset_index(name="只数")), "",
                       f"缺失或空日线 {len(missing)} 只：{'、'.join(missing) or '无'}。"])
        delisted = set(fallback)
        if (root() / "sz_delist.csv").exists():
            delisted.update(delist_dates("sz_delist.csv"))
        delisted.update(code for identifier in TEMPORARY for code in parsed[identifier][0])
        report.extend(["", "退市候选行情覆盖", "", markdown_table(pd.DataFrame(
            [(code, as_date(bars[code].index[-1]) if code in bars else "缺失")
             for code in sorted(delisted & set(candidates.loc[candidates["可交易"], "代码"]))],
            columns=["代码", "缓存末日"]))])
        st = build_st(candidates, report)
        atomic_save(intervals, root() / "membership_intervals.csv")
        atomic_save(candidates, root() / "candidates.csv")
        atomic_save(st, root() / "st_periods.csv")
    except Exception as exc:
        errors.append(str(exc))
        raise
    finally:
        status = "失败" if errors else "通过"
        report.extend(["", f"## 构建状态：{status}", "", *errors])
        (root() / "build_report.md").write_text("\n".join(report) + "\n", encoding="utf-8")
        print(f"构建{status}，见 {root() / 'build_report.md'}")


def fetch_hist(ak_cn, codes, end, requests, record=None, *, raw=False):
    missing = []
    for code in sorted(set(codes)):
        path = hist_path(code, raw=raw)
        if not raw and path.exists() and not read_bars(path).empty:
            continue
        failures = len(requests.failures)
        status = update_cache(path, end, requests,
                              lambda start, stop: ak_cn.hist(code, start, stop,
                                                           adjust="" if raw else "qfq"),
                              raw=raw)
        print(f"{code} {status}", flush=True)
        if not path.exists() or read_bars(path).empty or len(requests.failures) > failures:
            missing.append((code, status))
        elif record is not None:
            record(path, "https://push2his.eastmoney.com/api/qt/stock/kline/get",
                   datetime.now(TZ).isoformat())
    name = "missing_hist_raw.csv" if raw else "missing_hist.csv"
    atomic_save(pd.DataFrame(missing, columns=["代码", "原因"]), root() / name)


def strip_html(value):
    return unescape(re.sub(r"<[^>]*>", "", value))


def fetch(include_hist):
    import ak_cn
    import requests as http

    ak_cn.MIN_INTERVAL = max(2.0, ak_cn.MIN_INTERVAL)
    requests = Requests()
    folder = root()
    (folder / "pdf").mkdir(parents=True, exist_ok=True)
    manifest_path = folder / "sources.json"
    sources = read_json(manifest_path) if manifest_path.exists() else {}

    def record(path, url, downloaded=None):
        key = path.relative_to(folder).as_posix() if path.is_relative_to(folder) else f"../hist/{path.name}"
        raw = path.read_bytes()
        sha = hashlib.sha256(raw).hexdigest()
        prior = sources.get(key, {})
        stamp = downloaded or (prior.get("下载时间") if prior.get("sha256") == sha else None)
        sources[key] = {
            "url": url, "字节数": len(raw), "sha256": sha,
            "下载时间": stamp or datetime.fromtimestamp(path.stat().st_mtime, TZ).isoformat(),
            "时间依据": "本次取数" if downloaded else
                (prior.get("时间依据", "文件修改时间") if stamp else "文件修改时间"),
        }
        write_json(manifest_path, sources)

    def get(url, params=None):
        ak_cn.ensure_proxy()
        ak_cn._throttle()
        response = http.get(url, params=params, headers={"User-Agent": "Mozilla/5.0"}, timeout=45)
        response.raise_for_status()
        return response

    def required(label, call):
        value = requests.run(label, call)
        if value is None:
            raise ValueError(f"无法获取 {label}")
        return value

    def stamp():
        return datetime.now(TZ).isoformat()

    def cache_api(filename, method, url, **kwargs):
        path = folder / filename
        downloaded = None
        if not path.exists():
            def pull():
                ak_cn._throttle()
                return getattr(ak_cn.ak, method)(**kwargs)
            frame = required(method, pull)
            if filename == "current_cons.csv":
                snapshot(frame)
            if filename == "sz_delist.csv" and not len(frame.columns):
                frame = pd.DataFrame(columns=["证券代码", "终止上市日期"])
            atomic_save(frame, path)
            downloaded = stamp()
        record(path, url, downloaded)

    cache_api("current_cons.csv", "index_stock_cons_csindex",
              "https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000300cons.xls",
              symbol="000300")
    current = snapshot()
    note_path = folder / "announcements.json"
    notes = {int(note["id"]): note for note in read_json(note_path)} if note_path.exists() else {}
    ids = {*REGULAR, *TEMPORARY}
    search_url = f"{BASE}/csindex-home/search/search-content"
    if any(identifier not in notes or not notes[identifier].get("url") for identifier in ids):
        for keyword in KEYWORDS:
            params = {"lang": "cn", "searchInput": keyword, "pageNum": 1, "pageSize": 50,
                      "sortField": "date", "dateRange": "all", "contentType": "announcement"}
            items = required(keyword, lambda: get(search_url, params).json()["data"])
            for item in items:
                identifier = int(item["id"])
                title = strip_html(item["headline"])
                publish = str(item["itemDate"])[:10]
                if (identifier in ids and "沪深300" in title
                        and "2023-05-01" <= publish <= SNAPSHOT):
                    notes.setdefault(identifier, {"id": identifier, "title": title, "publish": publish})
    for identifier in (*REGULAR, *TEMPORARY):
        if identifier not in notes:
            raise ValueError(f"公告列表缺少 {identifier}")
        note = notes[identifier]
        regular = identifier in REGULAR
        note["type"] = "定期调整" if regular else "临时调整"
        extension = ".pdf" if regular else ".xlsx"
        detail_url = f"{BASE}/csindex-home/announcement/queryAnnouncementById?id={identifier}"
        if not note.get("url") or (regular and ("sh300" not in note or "effective_after_close" not in note)):
            detail = required(str(identifier), lambda: get(detail_url).json()["data"])
            urls = [entry["fileUrl"] for entry in detail["enclosureList"]
                    if entry["fileUrl"].split("?")[0].lower().endswith(extension)]
            if not urls:
                raise ValueError(f"{identifier} 缺少 {extension} 附件 URL")
            note["url"] = urljoin(BASE, urls[0])
            if regular:
                content = strip_html(detail["content"])
                day = re.search(r"(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日\s*收市后", content)
                count = re.search(r"沪深\s*300\s*指数[^。；]{0,80}?(?:更换|调整)\s*(\d+)\s*只", content)
                if not day or not count:
                    raise ValueError(f"{identifier} 无法从正文识别收市后生效日或更换只数")
                year, month, day = map(int, day.groups())
                note.update(effective_after_close=f"{year:04d}-{month:02d}-{day:02d}", sh300=int(count[1]))
        write_json(note_path, [notes[key] for key in sorted(ids & notes.keys())])
        path = folder / "pdf" / f"{identifier}{extension}"
        downloaded = None
        if not path.exists():
            raw = required(str(identifier), lambda: get(note["url"]).content)
            if not raw.startswith(b"%PDF" if regular else b"PK"):
                raise ValueError(f"{identifier} 返回内容与 {extension} 不符")
            tmp = path.with_suffix(".part")
            tmp.write_bytes(raw)
            tmp.replace(path)
            downloaded = stamp()
        record(path, note["url"], downloaded)
        txt = path.with_suffix(".txt")
        if regular:
            if not txt.exists():
                tmp = txt.with_suffix(".tmp")
                subprocess.run(["pdftotext", "-layout", str(path), str(tmp)], check=True)
                tmp.replace(txt)
            record(txt, note["url"])
    record(note_path, search_url, stamp())
    cache_api("sz_name_changes.csv", "stock_info_sz_change_name", "https://www.szse.cn/",
              symbol="简称变更")
    cache_api("sh_delist.csv", "stock_info_sh_delist", "https://www.sse.com.cn/")
    cache_api("sz_delist.csv", "stock_info_sz_delist", "https://www.szse.cn/", symbol="终止上市公司")
    if not (folder / "current_st.csv").exists():
        # AKShare 的风险警示板会分页并在内部重试。让 Requests 统一控制重试，
        # 并对每一页降频，包含 AKShare 在内部发出的请求。
        from akshare.utils import http as ak_http

        request_page = ak_http.request_with_retry

        def throttled_page(*args, **kwargs):
            ak_cn._throttle()
            return request_page(*args, **{**kwargs, "max_retries": 1})

        ak_http.request_with_retry = throttled_page
        try:
            cache_api("current_st.csv", "stock_zh_a_st_em",
                      "https://quote.eastmoney.com/center/gridlist.html#st_board")
        finally:
            ak_http.request_with_retry = request_page
    else:
        record(folder / "current_st.csv", "https://quote.eastmoney.com/center/gridlist.html#st_board")
    parsed = attachments(notes.values())
    # 日期尚不齐时先补齐可能在窗口内的股票，再由 build 精确裁剪。
    codes = set(current)
    for identifier in (*REGULAR, *TEMPORARY):
        note = notes[identifier]
        if identifier in REGULAR and not c.START <= note["effective_after_close"] < c.END:
            continue
        for side in parsed[identifier]:
            codes.update(side)
    codes = {code for code in codes if tradable(code)}
    # 首次 build 需要被吸收股票的最后交易日。
    merger_exits = {code for identifier in TEMPORARY for code in parsed[identifier][0]}
    fetch_hist(ak_cn, codes | merger_exits if include_hist else merger_exits, c.END, requests, record)
    record(folder / "missing_hist.csv", "https://push2his.eastmoney.com/", stamp())
    candidate_path = folder / "candidates.csv"
    st_codes = ({code for code in load_candidates()["代码"].map(code_of) if tradable(code)}
                if candidate_path.exists() else codes)
    fetch_st_history(st_codes, get, requests)
    if requests.failures:
        print("取数失败，可重跑补齐：" + "、".join(requests.failures), file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("fetch").add_argument("--hist", action="store_true")
    commands.add_parser("build")
    args = parser.parse_args()
    try:
        if args.command == "fetch":
            fetch(args.hist)
        else:
            build()
    except (OSError, ValueError, KeyError, ImportError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
