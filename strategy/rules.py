"""因果指标与选股规则。"""
from dataclasses import dataclass

import numpy as np

from . import config as c


@dataclass
class Signal:
    code: str
    name: str
    strategy: str
    date: str
    close: float
    atr: float
    ma: float
    score: float
    reason: str


def features(bars):
    f = bars.copy()
    close = f["收盘"]
    f["previous_close"] = close.shift()
    f["ma"] = close.rolling(c.FAST_MA).mean()
    f["slow"] = close.rolling(c.SLOW_MA).mean()
    f["old_ma"] = f["ma"].shift(c.FAST_SLOPE)
    f["old_slow"] = f["slow"].shift(c.SLOW_SLOPE)
    f["previous_ma"] = f["ma"].shift()
    f["previous_low"] = f["最低"].shift()
    f["prior_high"] = f["最高"].shift().rolling(c.BREAKOUT).max()
    f["volume_ratio"] = f["成交量"] / f["成交量"].rolling(c.FAST_MA).mean()
    f["return20"] = close.pct_change(c.FAST_MA)
    f["turnover"] = f["成交额"].rolling(c.FAST_MA).mean()
    change = close.pct_change() * 100
    if "涨跌幅" in f:
        change = f["涨跌幅"].fillna(change)
    f["change"] = change
    delta = close.diff()
    gains = delta.clip(lower=0).ewm(alpha=1 / c.RSI_PERIOD, min_periods=c.RSI_PERIOD,
                                    adjust=False).mean()
    losses = (-delta.clip(upper=0)).ewm(alpha=1 / c.RSI_PERIOD, min_periods=c.RSI_PERIOD,
                                       adjust=False).mean()
    f["rsi"] = (100 * gains / (gains + losses)).mask((gains == 0) & (losses == 0), 50)
    true_range = np.maximum.reduce([
        (f["最高"] - f["最低"]).to_numpy(),
        (f["最高"] - f["previous_close"]).abs().fillna(0).to_numpy(),
        (f["最低"] - f["previous_close"]).abs().fillna(0).to_numpy(),
    ])
    f["atr"] = true_range
    f["atr"] = f["atr"].ewm(alpha=1 / c.ATR_PERIOD, min_periods=c.ATR_PERIOD,
                            adjust=False).mean()
    f["prior_bars"] = np.arange(len(f))
    return f


def levels(price, atr):
    stop = max(price - c.ATR_MULTIPLE * atr, price * (1 - c.MAX_LOSS))
    return stop, price + c.REWARD_RISK * (price - stop)


def signals_on(date, pool, frames, strategies=("A", "B"), allowed=None):
    result = []
    for code, name in pool[["代码", "名称"]].itertuples(index=False, name=None):
        if allowed is not None and code not in allowed:
            continue
        f = frames[code]
        if date not in f.index:
            continue
        r = f.loc[date]
        close = r["收盘"]
        ma, slow = r["ma"], r["slow"]
        if (r["prior_bars"] < c.MIN_LISTING_BARS or not r["turnover"] >= c.MIN_TURNOVER
                or not (close > 0 and r["atr"] > 0)):
            continue
        liquidity = f"{c.FAST_MA}日均额 {r['turnover'] / 1e8:.2f} 亿元"
        if ("A" in strategies and close > ma > slow and ma > r["old_ma"]
                and close > r["prior_high"] and r["volume_ratio"] >= c.VOLUME_MULTIPLE
                and r["change"] < c.MAX_SIGNAL_CHANGE):
            reason = (f"收盘 {close:.2f} > MA{c.FAST_MA} {ma:.2f} > MA{c.SLOW_MA} {slow:.2f}，"
                      f"MA{c.FAST_MA} 高于 {c.FAST_SLOPE} 日前 {r['old_ma']:.2f}，"
                      f"突破前 {c.BREAKOUT} 日最高 {r['prior_high']:.2f}，"
                      f"量比 {r['volume_ratio']:.2f}，日涨幅 {r['change']:.2f}%，"
                      f"{c.FAST_MA}日涨幅 {r['return20']:.2%}，{liquidity}")
            result.append(Signal(code, name, "A", date.strftime("%Y-%m-%d"), close, r["atr"],
                                 ma, r["volume_ratio"] * r["return20"], reason))
        touch = r["previous_ma"] * (1 + c.PULLBACK_TOLERANCE)
        if ("B" in strategies and ma > slow > r["old_slow"] and r["previous_low"] <= touch
                and close > max(ma, r["开盘"]) and c.RSI_LOW <= r["rsi"] <= c.RSI_HIGH):
            reason = (f"MA{c.FAST_MA} {ma:.2f} > MA{c.SLOW_MA} {slow:.2f}，"
                      f"MA{c.SLOW_MA} 高于 {c.SLOW_SLOPE} 日前 {r['old_slow']:.2f}，"
                      f"昨低 {r['previous_low']:.2f} ≤ 昨均线触及上限 {touch:.2f}，"
                      f"今收 {close:.2f} 站上均线且高于开盘 {r['开盘']:.2f}，"
                      f"RSI{c.RSI_PERIOD} {r['rsi']:.2f}，{liquidity}")
            result.append(Signal(code, name, "B", date.strftime("%Y-%m-%d"), close, r["atr"],
                                 ma, close / ma - 1, reason))
    return sorted(result, key=lambda s: (-s.score, s.code, s.strategy))
