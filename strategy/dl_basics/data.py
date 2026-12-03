"""构造按标签日期切分的滚动窗口。"""
import numpy as np
import pandas as pd
from numpy.lib.stride_tricks import sliding_window_view

from strategy.config import CORP_ACTION_THRESHOLD
from strategy.tdx_bars import read_day

ETFS = ("510300", "510500", "159915")
TRAIN_END = "2024-12-31"
VALID_END = "2025-12-31"


def adjusted_returns(bars):
    # 与 risk_check.adjusted_returns 使用同一整数分阈值，包含恰好 5%。
    bars = bars.sort_index()
    previous = bars["收盘"].shift()
    scale = 10_000
    gap = (bars["开盘"].mul(100).round() - previous.mul(100).round()).abs()
    large_gap = gap * scale >= previous.mul(100).round() * round(CORP_ACTION_THRESHOLD * scale)
    return (bars["收盘"] / previous.where(~large_gap, bars["开盘"]) - 1).dropna()


def make_samples(bars, window):
    returns = adjusted_returns(bars)
    if len(returns) <= window:
        raise ValueError("日线不足以构造一个完整窗口和次日标签")
    windows = sliding_window_view(returns.to_numpy(), window + 1)
    samples = pd.DataFrame(windows[:, :-1])
    samples["feature_date"] = returns.index[window - 1:-1]
    samples["label_date"] = returns.index[window:]
    samples["target"] = (windows[:, -1] > 0).astype(float)
    return samples


def load_samples(holdings, window):
    codes = pd.read_csv(holdings, dtype={"代码": str})["代码"].str.strip()
    frames, coverage = [], []
    for code in dict.fromkeys([*codes, *ETFS]):
        bars = read_day(code)
        coverage.append((code, bars.index.min().date(), bars.index.max().date(), len(bars)))
        frames.append(make_samples(bars.loc[:VALID_END], window).assign(code=code))
    return pd.concat(frames, ignore_index=True), coverage


def split_samples(samples):
    dates = samples["label_date"]
    return samples.loc[dates <= TRAIN_END], samples.loc[(dates > TRAIN_END) & (dates <= VALID_END)]


class Standardizer:
    def __init__(self, train):
        self.mean = train.mean(axis=0)
        scale = train.std(axis=0)
        self.scale = np.where(scale == 0, 1.0, scale)

    def transform(self, x):
        return (x - self.mean) / self.scale
