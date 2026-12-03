"""本地通达信三因子与可选 PCA。

季度首个指数交易日使用此前已越过保守披露日期的最新快照。
用上一指数交易日的不复权收盘计算 FN64 总股本市值与 FN4/收盘 BM。
市值中位数、BM 30/70 分位独立排序为六组，组内每日等权。
"""
import logging
from pathlib import Path
import struct

import numpy as np
import pandas as pd
import statsmodels.api as sm

from .risk_check import adjusted_returns
from .tdx_bars import VIPDOC, read_day, read_index

DIRECTORY_ENTRY = struct.Struct("<6sxI")
RECORD_SIZE = 658 * 4
FEATURE_COLUMNS = ("volume_ratio", "return20", "rsi", "atr", "ma_slope", "slow_slope")
GROUPS = pd.MultiIndex.from_product([["S", "B"], ["L", "M", "H"]])


def read_financial_snapshot(path):
    """读取 FN4 与 FN64。原始 float32 股本存在大整数舍入误差。"""
    payload = Path(path).read_bytes()
    if len(payload) < 20:
        raise ValueError(f"财务文件头不完整：{path}")
    report_date, count = struct.unpack_from("<IH", payload, 2)
    reported_size = struct.unpack_from("<I", payload, 12)[0]
    directory_end = 20 + count * DIRECTORY_ENTRY.size
    if (count and reported_size != RECORD_SIZE) or directory_end > len(payload):
        raise ValueError(f"财务记录长度或目录无效：{path}")
    rows = []
    for entry_offset in range(20, directory_end, DIRECTORY_ENTRY.size):
        raw_code, offset = DIRECTORY_ENTRY.unpack_from(payload, entry_offset)
        if (not raw_code.isdigit() or payload[entry_offset + 6] != 0
                or not directory_end <= offset <= len(payload) - RECORD_SIZE):
            raise ValueError(f"财务目录条目无效：{path}")
        book = struct.unpack_from("<f", payload, offset + (4 - 1) * 4)[0]
        shares = struct.unpack_from("<f", payload, offset + (64 - 1) * 4)[0]
        rows.append((raw_code.decode("ascii"), book, shares))
    snapshot = pd.DataFrame(rows, columns=["代码", "每股净资产", "总股本"])
    snapshot = snapshot.set_index("代码")
    if not snapshot.index.is_unique:
        raise ValueError(f"财务目录包含重复代码：{path}")
    return pd.to_datetime(str(report_date), format="%Y%m%d"), snapshot


def available_after(report_date):
    """可用日保守代理，须严格晚于对应日期才纳入。"""
    deadlines = {(12, 31): (5, 31), (3, 31): (5, 31), (6, 30): (9, 30), (9, 30): (11, 30)}
    month, day = deadlines[report_date.month, report_date.day]
    return pd.Timestamp(report_date.year + (report_date.month == 12), month, day)


def size_value_groups(snapshot, prices):
    data = snapshot.join(prices.rename("close"), how="inner")
    data = data.loc[np.isfinite(data).all(axis=1) & (data > 0).all(axis=1)]
    cap = data["总股本"] * data["close"]
    bm = data["每股净资产"] / data["close"]
    low, high = bm.quantile([0.3, 0.7])
    return pd.DataFrame({"size": np.where(cap <= cap.median(), "S", "B"),
                         "value": np.select([bm <= low, bm >= high], ["L", "H"], default="M")},
                        index=data.index)


def _factor_spreads(returns, groups):
    group_returns = {
        (size, value): returns.reindex(columns=members.index).mean(axis=1)
        for (size, value), members in groups.groupby(["size", "value"])
    }
    six = pd.DataFrame(group_returns, index=returns.index).reindex(columns=GROUPS)
    return pd.DataFrame({
        "SMB": six["S"].mean(axis=1, skipna=False) - six["B"].mean(axis=1, skipna=False),
        "HML": (six[("S", "H")] + six[("B", "H")] - six[("S", "L")] - six[("B", "L")]) / 2,
    })


def construct_factors(market, bars, snapshots, start=None, end=None):
    """输入指数日线、代码到股票日线的映射及报告期到快照的映射。"""
    market_returns = adjusted_returns(market).rename("MKT")
    daily = {code: adjusted_returns(frame) for code, frame in bars.items()}
    if start is not None:
        first_quarter = pd.Timestamp(start).to_period("Q").start_time
        market_returns = market_returns.loc[first_quarter:]
    market_returns = market_returns.loc[:end]
    quarterly = []
    for _, sessions in market_returns.groupby(market_returns.index.to_period("Q")):
        first = sessions.index[0]
        prior_sessions = market.index[market.index < first]
        eligible = [period for period, data in snapshots.items()
                    if not data.empty and available_after(period) < first]
        if not eligible or prior_sessions.empty:
            continue
        prior = prior_sessions.max()
        snapshot = snapshots[max(eligible)]
        prices = pd.Series({code: bars[code]["收盘"].get(prior, np.nan)
                            for code in snapshot.index.intersection(bars)}, dtype=float)
        groups = size_value_groups(snapshot, prices)
        returns = pd.DataFrame({code: daily[code].reindex(sessions.index)
                                for code in groups.index}, index=sessions.index)
        # 分组后，交易日无日线按最近价格的零变动处理。
        quarterly.append(_factor_spreads(returns.fillna(0), groups))
    spreads = pd.concat(quarterly) if quarterly else pd.DataFrame(columns=["SMB", "HML"])
    return market_returns.to_frame().join(spreads).loc[start:end]


def load_local_factors(vipdoc=VIPDOC, start=None, end=None, codes=None):
    """可选 codes 限定研究样本，默认枚举本地沪深北 A 股日线。"""
    root = Path(vipdoc)
    market = read_index("000300", root=root)
    snapshots = dict(read_financial_snapshot(path) for path in sorted((root / "cw").glob("gpcw????????.dat")))
    if not any(not snapshot.empty for snapshot in snapshots.values()):
        raise ValueError("找不到本地财务快照")
    explicit_codes = codes is not None
    if not explicit_codes:
        patterns = {"sh": ("60", "68"), "sz": ("00", "30"), "bj": ("4", "8", "9")}
        codes = [path.stem[2:] for exchange, prefixes in patterns.items()
                 for path in (root / exchange / "lday").glob(f"{exchange}??????.day")
                 if path.stem[2:].startswith(prefixes)]
    bars = {}
    for code in dict.fromkeys(codes):
        try:
            frame = read_day(code, root)
        except (ValueError, FileNotFoundError) as error:
            if explicit_codes:
                raise
            logging.warning("跳过无有效日线的证券 %s：%s", code, error)
            continue
        if start is not None:
            first_quarter = pd.Timestamp(start).to_period("Q").start_time
            offset = max(frame.index.searchsorted(first_quarter) - 1, 0)
            frame = frame.iloc[offset:]
        frame = frame.loc[:end]
        if not frame.empty:
            bars[code] = frame
    return construct_factors(market, bars, snapshots, start, end)


def attribute_returns(returns, factors):
    """无风险利率取零，按共同日期做含截距的 OLS。"""
    sample = factors[["MKT", "SMB", "HML"]].join(returns.rename("return"), how="inner").dropna()
    design = sm.add_constant(sample[["MKT", "SMB", "HML"]], has_constant="add")
    if len(sample) <= design.shape[1] or np.linalg.matrix_rank(design) < design.shape[1]:
        raise ValueError("三因子回归需要足量且满秩的共同观测")
    return sm.OLS(sample["return"], design).fit()


def feature_pca(features, threshold=0.8, columns=FEATURE_COLUMNS):
    """对完整观测标准化，返回得分、载荷及各保留主成分解释方差占比。"""
    if not 0 < threshold <= 1:
        raise ValueError("解释方差阈值须在 (0, 1]")
    features = features.copy()
    if "ma_slope" in columns and "ma_slope" not in features:
        features["ma_slope"] = features["ma"] / features["old_ma"] - 1
    if "slow_slope" in columns and "slow_slope" not in features:
        features["slow_slope"] = features["slow"] / features["old_slow"] - 1
    sample = features[list(columns)].replace([np.inf, -np.inf], np.nan).dropna()
    std = sample.std(ddof=0)
    std = std[std > 0]
    if len(sample) < 2 or std.empty:
        raise ValueError("PCA 需要至少两行和一个非常量数值因子")
    data = (sample[std.index] - sample[std.index].mean()) / std
    _, singular, components = np.linalg.svd(data, full_matrices=False)
    explained = singular ** 2 / (singular ** 2).sum()
    cumulative = explained.cumsum()
    cumulative[-1] = 1.0
    keep = int(np.searchsorted(cumulative, threshold) + 1)
    labels = [f"PC{i + 1}" for i in range(keep)]
    loadings = pd.DataFrame(components[:keep].T, index=std.index, columns=labels)
    return data @ loadings, loadings, pd.Series(explained[:keep], index=labels, name="解释方差占比")
