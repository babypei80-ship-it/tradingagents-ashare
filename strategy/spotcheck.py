"""按原始缓存复核回测成交与涨停跳过样本。"""
import json
import math

import pandas as pd

from . import config as c
from .daily import markdown_table
from .data import hist_path, index_path, read_bars
from .execution import LIMIT_RETURN_TOLERANCE, ONE_PRICE_REL_TOLERANCE, limit_rate


def expected_exit(trade, bars, calendar, end):
    buy = pd.Timestamp(trade["买入日"])
    buy_session = calendar.get_loc(buy)
    stop, take = trade["止损价"], trade["止盈价"]
    ma = bars["收盘"].rolling(c.FAST_MA).mean()
    previous = bars["收盘"].shift()
    pending = ""
    for session, day in enumerate(calendar[buy_session:calendar.get_loc(end) + 1], buy_session):
        if day in bars.index:
            row = bars.loc[day]
            opening, close, high, low = row[["开盘", "收盘", "最高", "最低"]]
            if day > buy:
                prev = previous.loc[day]
                if (prev > 0 and math.isclose(high, low, rel_tol=ONE_PRICE_REL_TOLERANCE)
                        and close / prev <= 1 - (limit_rate(trade["代码"]) - LIMIT_RETURN_TOLERANCE)):
                    pending = "跌停顺延"
                    continue
                if pending:
                    return day, opening, pending, "待卖后的可交易日开盘"
                if opening <= stop:
                    return day, opening, "止损", "开盘 ≤ 止损"
                if opening >= take:
                    return day, opening, "止盈", "开盘 ≥ 止盈"
                if low <= stop:
                    return day, stop, "止损", "盘中最低 ≤ 止损"
                if high >= take:
                    return day, take, "止盈", "盘中最高 ≥ 止盈"
                if day == end:
                    return day, close, "回测结束平仓", "期末收盘"
            if close < ma.loc[day]:
                pending = "趋势破位"
        if not pending and session - buy_session + 1 >= c.MAX_HOLD:
            pending = "时间到期"
    raise ValueError(f"样本找不到可卖出日 {trade}")


def main():
    calendar = read_bars(index_path(), index=True).index
    samples, skips = [], []
    for strategy, count in (("A", 3), ("B", 2)):
        folder = c.RESULTS_DIR / f"backtest_{strategy}"
        trades = pd.read_csv(folder / "trades.csv", dtype={"代码": str})
        metrics = json.loads((folder / "metrics.json").read_text(encoding="utf-8"))
        for trade in trades.sample(n=min(count, len(trades)), random_state=42).to_dict("records"):
            bars = read_bars(hist_path(trade["代码"]))
            signal, buy, sell = (pd.Timestamp(trade[key]) for key in ("信号日", "买入日", "卖出日"))
            buy_open = bars.loc[buy, "开盘"]
            expected_buy = buy_open * (1 + c.SLIPPAGE)
            exit_day, raw_exit, reason, rule = expected_exit(
                trade, bars, calendar, pd.Timestamp(metrics["区间"][-1]))
            expected_sell = raw_exit * (1 - c.SLIPPAGE)
            held = calendar.get_loc(sell) - calendar.get_loc(buy)
            passed = (calendar.get_loc(buy) - calendar.get_loc(signal) == 1
                      and held >= 1 and held == trade["持有天数"]
                      and sell == exit_day and trade["卖出原因"] == reason
                      and math.isclose(trade["买入价"], expected_buy)
                      and math.isclose(trade["卖出价"], expected_sell))
            samples.append([
                strategy, trade["代码"], trade["名称"], trade["信号日"], bars.loc[signal, "收盘"],
                trade["买入日"], buy_open, trade["买入价"], expected_buy, trade["卖出日"], held,
                trade["卖出原因"], rule, raw_exit, trade["卖出价"], expected_sell, "通过" if passed else "失败",
            ])
        skip = metrics["首个涨停跳过"]
        if skip:
            bars = read_bars(hist_path(skip["代码"]))
            day = pd.Timestamp(skip["跳过日"])
            previous = bars["收盘"].shift().loc[day]
            opening = bars.loc[day, "开盘"]
            change = opening / previous - 1
            threshold = limit_rate(skip["代码"]) - LIMIT_RETURN_TOLERANCE
            passed = (opening / previous >= 1 + threshold
                      and calendar.get_loc(day) - calendar.get_loc(skip["信号日"]) == 1)
            skips.append([strategy, skip["代码"], skip["名称"], skip["信号日"], skip["跳过日"],
                          previous, opening, f"{change:.4%}", f"{threshold:.2%}", "通过" if passed else "失败"])

    samples_table = pd.DataFrame(samples, columns=[
        "策略", "代码", "名称", "信号日", "信号日收盘", "买入日", "开盘", "买入价", "应买价",
        "卖出日", "间隔交易日", "卖出原因", "价格规则", "原始卖价", "卖出价", "应卖价", "校验",
    ])
    skips_table = pd.DataFrame(skips, columns=[
        "策略", "代码", "名称", "信号日", "跳过日", "前收", "开盘", "开盘涨幅", "判定阈值", "校验",
    ])
    passed = sum(row[-1] == "通过" for row in samples)
    summary = (f"随机抽查 {len(samples)} 笔成交，{passed} 笔通过。核对了买入日、T+1、"
               f"买卖滑点、首个符合规则的卖出日期和卖出原因。实际涨停跳过实例 {len(skips)} 条，"
               f"{sum(row[-1] == '通过' for row in skips)} 条通过。")
    result = "\n\n".join([
        "# 回测成交抽查", summary, "抽样使用固定随机种子 42，便于复核。名称沿用股票池快照，行情按证券代码匹配。",
        markdown_table(samples_table), "## 涨停开盘跳过",
        markdown_table(skips_table) if skips else "回测未出现涨停开盘跳过。",
    ]) + "\n"
    (c.RESULTS_DIR / "spotcheck.md").write_text(result, encoding="utf-8")
    print(result)
    if passed != len(samples) or any(row[-1] != "通过" for row in skips):
        raise SystemExit("抽查存在失败")


if __name__ == "__main__":
    main()
