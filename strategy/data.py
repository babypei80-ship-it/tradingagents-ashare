"""离线缓存读取及独立联网取数入口。"""
import argparse
from datetime import datetime
from pathlib import Path
import sys
import tempfile
import time
from zoneinfo import ZoneInfo

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    __package__ = "strategy"

import numpy as np
import pandas as pd

from . import config as c

TZ = ZoneInfo("Asia/Shanghai")
DATE = "日期"
OHLC = ["开盘", "收盘", "最高", "最低"]
NUMERIC = OHLC + ["成交量", "成交额", "涨跌幅"]
POOL_COLUMNS = ["代码", "名称", "成交额", "快照时间"]


def as_date(value):
    return pd.Timestamp(value).strftime("%Y-%m-%d")


def numbers(series):
    return pd.to_numeric(series.astype(str).str.replace(r"[,%，%]", "", regex=True),
                         errors="coerce")


def column(frame, *choices):
    for name in choices:
        if name in frame:
            return frame[name]
    raise ValueError(f"缺少列 {choices}")


def snapshot(frame):
    code = (column(frame, "代码", "股票代码", "证券代码").astype(str).str.strip()
            .str.replace(r"\.0$", "", regex=True).str.zfill(6))
    name = column(frame, "名称", "股票名称", "证券简称").astype("string").str.strip()
    amount = numbers(column(frame, "成交额", "成交金额", "成交额(元)", "成交额（元）"))
    opening = numbers(column(frame, "今开", "开盘", "开盘价", "今日开盘"))
    valid = (code.str.fullmatch(r"(60|00|30)\d{4}") & name.notna()
             & name.ne("") & ~name.str.contains("ST|退", case=False, na=False)
             & amount.gt(0) & opening.gt(0))
    result = pd.DataFrame({"代码": code, "名称": name, "成交额": amount}).loc[valid]
    result = result.sort_values(["成交额", "代码"], ascending=[False, True])
    result = result.drop_duplicates("代码").head(c.POOL_RESERVE).copy()
    result["快照时间"] = datetime.now(TZ).isoformat(timespec="seconds")
    return result


def read_pool(path=None):
    return pd.read_csv(path or c.DATA_DIR / "universe_final.csv", dtype={"代码": str})


def normalize(frame, index=False):
    required = [DATE, *OHLC] if index else [DATE, *OHLC, "成交量", "成交额"]
    for name in required:
        if name not in frame:
            raise ValueError(f"缺少日线列 {name}")
    frame = frame.copy()
    frame[DATE] = pd.to_datetime(frame[DATE], errors="coerce").dt.normalize()
    for name in NUMERIC:
        if name in frame:
            frame[name] = numbers(frame[name]).replace([np.inf, -np.inf], np.nan)
    frame = frame.dropna(subset=required)
    return frame.sort_values(DATE, kind="stable").drop_duplicates(DATE, keep="last")


def read_bars(path, index=False):
    return normalize(pd.read_parquet(path), index).set_index(DATE)


def hist_path(code, raw=False):
    return c.DATA_DIR / ("hist_raw" if raw else "hist") / f"{code}.parquet"


def index_path():
    return c.DATA_DIR / "index_000300.parquet"


def load_market():
    pool = read_pool()
    bars = {code: read_bars(hist_path(code)) for code in pool["代码"]}
    return pool, bars, read_bars(index_path(), index=True)


def atomic_save(frame, path, parquet=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        tmp = Path(handle.name)
    try:
        if parquet:
            frame.to_parquet(tmp, index=False)
        else:
            frame.to_csv(tmp, index=False, encoding="utf-8-sig")
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


class Requests:
    def __init__(self):
        self.count = 0
        self.failures = []

    def run(self, label, function):
        for attempt in range(c.RETRIES + 1):
            self.count += 1
            try:
                return function()
            except Exception as exc:
                print(f"{label} 请求失败（第 {attempt + 1} 次） {exc}", file=sys.stderr)
                if attempt < c.RETRIES:
                    time.sleep(c.RETRY_DELAY)
        self.failures.append(label)
        return None


def update_cache(path, end, requests, fetch, index=False, *, raw=False):
    old = read_bars(path, index) if path.exists() else None
    last = old.index.max() if old is not None and len(old) else None
    end_date = pd.Timestamp(end)
    if last is not None and last >= end_date:
        return "已是最新"
    start = (max(pd.Timestamp(c.DATA_START), last - pd.Timedelta(days=c.LOOKBACK_OVERLAP_DAYS))
             if last is not None else pd.Timestamp(c.DATA_START))

    def pull(since, label):
        def get():
            raw = fetch(since.strftime("%Y%m%d"), end_date.strftime("%Y%m%d"))
            if raw.empty:
                return pd.DataFrame()
            return normalize(raw, index).set_index(DATE)
        return requests.run(label, get)

    fresh = pull(start, path.stem)
    if fresh is None:
        return "失败，保留现有缓存"
    if fresh.empty:
        return "无新增数据"
    if last is not None:
        overlap = old.index.intersection(fresh.index)
        changed = len(overlap) and not np.allclose(
            old.loc[overlap, "收盘"], fresh.loc[overlap, "收盘"], rtol=0, atol=1e-8
        )
        if not (index or raw) and (changed or not len(overlap)):
            fresh = pull(pd.Timestamp(c.DATA_START), f"{path.stem} 全量")
            if fresh is None or fresh.empty:
                if fresh is not None:
                    requests.failures.append(f"{path.stem} 全量为空")
                return "全量失败，保留现有缓存"
        else:
            fresh = pd.concat([old, fresh])
    fresh = fresh[~fresh.index.duplicated(keep="last")].sort_index()
    atomic_save(fresh.reset_index(), path, parquet=True)
    return f"缓存至 {fresh.index[-1]:%Y-%m-%d}"


def latest_snapshot():
    paths = sorted(c.DATA_DIR.glob("universe_[0-9]*.csv"))
    if not paths:
        raise SystemExit("缺少股票池快照，请先执行 universe")
    return paths[-1]


def finalize(pool, end):
    cutoff = pd.Timestamp(end)
    listings = {}
    for code in pool["代码"]:
        path = hist_path(code)
        if path.exists():
            bars = read_bars(path)
            if (bars.index <= cutoff).sum() >= c.MIN_LISTING_BARS:
                first = as_date(bars.index[0])
                listings[code] = first if first > c.LISTING_CUTOFF else f"≤{c.LISTING_CUTOFF}"
    final = pool.loc[pool["代码"].isin(listings)].head(c.POOL_SIZE).copy()
    final["上市日近似"] = final["代码"].map(listings)
    atomic_save(final, c.DATA_DIR / "universe_final.csv")
    print(f"最终股票池 {len(final)}/{c.POOL_SIZE} 只")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["universe", "hist", "index", "all"])
    parser.add_argument("--end", type=as_date, default=c.END, help="拉取截止日")
    parser.add_argument("--universe", choices=["legacy", "hs300_hist"], default="legacy")
    parser.add_argument("--raw", action="store_true", help="补充历史成分的不复权日线")
    args = parser.parse_args()
    if args.universe == "hs300_hist" and args.command != "hist":
        parser.error("--universe hs300_hist 只用于 hist")
    if args.raw and args.universe != "hs300_hist":
        parser.error("--raw 只用于 hist --universe hs300_hist")
    if args.universe == "hs300_hist":
        from .hs300_hist import fetch_hist, load_candidates

        candidates = load_candidates()
        sys.path.insert(0, str(c.ROOT.parent))
        import ak_cn

        ak_cn.MIN_INTERVAL = max(2.0, ak_cn.MIN_INTERVAL)
        requests = Requests()
        codes = (candidates["代码"] if args.raw
                 else candidates.loc[candidates["可交易"].eq("True"), "代码"])
        fetch_hist(ak_cn, codes, args.end, requests, raw=args.raw)
        return
    # ak_cn 导入会按 INVEST_MODE 配置本机直连或已有本地代理，因此仅在显式运行取数命令时导入。
    sys.path.insert(0, str(c.ROOT.parent))
    import ak_cn

    requests = Requests()
    pool = None
    if args.command in ("universe", "all"):
        pool = requests.run("全市场快照", lambda: snapshot(ak_cn.spot_em()))
        if pool is not None:
            stamp = datetime.now(TZ).strftime("%Y%m%d")
            atomic_save(pool, c.DATA_DIR / f"universe_{stamp}.csv")
            print(f"快照备选 {len(pool)} 只")
    if args.command == "hist" or (args.command == "all" and pool is not None):
        pool = read_pool(latest_snapshot()) if pool is None else pool
        for i, code in enumerate(pool["代码"], 1):
            status = update_cache(hist_path(code), args.end, requests,
                                  lambda start, end: ak_cn.hist(code, start, end, adjust="qfq"))
            print(f"[{i}/{len(pool)}] {code} {status}", flush=True)
        finalize(pool, c.END)
    if args.command in ("index", "all"):
        def fetch_index(start, end):
            ak_cn._throttle()
            return ak_cn.ak.index_zh_hist_em(
                symbol="000300", period="daily", start_date=start, end_date=end
            )
        print("沪深300", update_cache(index_path(), args.end, requests, fetch_index, index=True))
    print(f"请求数 {requests.count}，失败数 {len(requests.failures)}")
    if requests.failures:
        print("失败列表 " + "、".join(requests.failures))


if __name__ == "__main__":
    main()
