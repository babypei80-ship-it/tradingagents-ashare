"""逐笔核对历史成分回测的成交、股票池与持仓上限。"""
from collections import Counter
import math

import pandas as pd

from . import config as c
from .backtest import sessions_for
from .data import hist_path, index_path, read_bars
from .execution import fee
from .execution_v2 import (
    adjustment_factor, close_ratios, decimal, limit_price, locked_down, raw_bars,
    round2, slipped,
)
from .hs300_hist import ST_METHOD, load_membership, markdown_table, read_json, write_json


def verify(trades, calendar, membership, bars, metrics, qfq):
    checks = {name: {"通过": 0, "失败": 0, "失败明细": []} for name in (
        "下一交易日买入", "买价含滑点", "T+1卖出", "整手股数", "买入开盘未涨停",
        "同时持仓上限", "信号日为成分且非ST", "卖价精确到分", "跌停日无卖出",
        "卖出股数与复权一致", "费用及盈亏一致", "卖出阶段及成交价一致",
    )}
    buy_membership = {"在成分内": 0, "已不在成分内": 0}

    def record(name, valid, detail):
        checks[name]["通过" if valid else "失败"] += 1
        if not valid:
            checks[name]["失败明细"].append(detail)

    buys, open_sells, intraday_sells = Counter(), Counter(), Counter()
    raw = {code: raw_bars(frame) for code, frame in bars.items()}
    ratios = {code: close_ratios(frame, bars[code]) for code, frame in qfq.items()}

    def verify_entry(trade, label):
        code, signal, buy = (trade[key] for key in ("代码", "信号日", "买入日"))
        si, bi = (calendar.get(day) for day in (signal, buy))
        record("下一交易日买入", si is not None and bi == si + 1, label)
        shares = trade["股数"]
        record("整手股数", shares > 0 and shares % c.LOT == 0, f"{label} 股数 {shares}")
        frame = raw[code]
        day = pd.Timestamp(buy)
        opening = frame.at[day, "开盘"] if day in frame.index else math.nan
        previous = frame.at[day, "previous_close"] if day in frame.index else math.nan
        expected = slipped(opening) if opening > 0 else None
        record("买价含滑点", expected is not None and trade["买入价"] == expected,
               f"{label} 买入价 {trade['买入价']}，预期 {expected}")
        record("买入开盘未涨停", previous > 0 and opening > 0
               and round2(opening) < limit_price(previous, code, membership.audit(code, buy)[1]),
               f"{label} 开盘 {opening}，前收 {previous}")
        member, st, reason = membership.audit(code, signal)
        record("信号日为成分且非ST", member and not st, f"{label} {reason}")
        buy_membership["在成分内" if membership.audit(code, buy)[0] else "已不在成分内"] += 1
        buys[buy] += 1
        return frame, day, shares

    for _, trade in trades.iterrows():
        code, signal, buy, sell = (trade[key] for key in ("代码", "信号日", "买入日", "卖出日"))
        label = f"{code} 信号 {signal} 买入 {buy} 卖出 {sell}"
        frame, day, shares = verify_entry(trade, label)
        bi, ei = (calendar.get(value) for value in (buy, sell))
        record("T+1卖出", bi is not None and ei is not None and ei >= bi + 1, label)
        exit_day = pd.Timestamp(sell)
        phase, reason, price = (trade[key] for key in ("卖出阶段", "卖出原因", "卖出价"))
        record("卖价精确到分", math.isfinite(price) and decimal(price) == decimal(round2(price)), label)
        exit_bar = frame.loc[exit_day] if exit_day in frame.index else None
        floor = None
        if exit_bar is not None and exit_bar["previous_close"] > 0:
            floor = limit_price(exit_bar["previous_close"], code, membership.audit(code, sell)[1],
                                down=True)
        record("跌停日无卖出", exit_bar is not None and not locked_down(exit_bar, floor), label)
        trigger = None
        if exit_bar is not None:
            opening = exit_bar["开盘"]
            stop, take = trade["止损价"], trade["止盈价"]
            if phase == "开盘" and (reason in ("跌停顺延", "趋势破位", "时间到期")
                                    or (reason == "止损" and opening <= stop)
                                    or (reason == "止盈" and opening >= take)):
                trigger = opening
            elif phase == "盘中" and stop < opening < take:
                if reason == "止损" and exit_bar["最低"] <= stop and (floor is None or stop >= floor):
                    trigger = stop
                if reason == "止盈" and exit_bar["最高"] >= take and exit_bar["最低"] > max(
                    stop, floor if floor is not None else stop
                ):
                    trigger = take
            elif phase == "收盘" and reason == "回测结束平仓" and sell == metrics["区间"][1]:
                trigger = exit_bar["收盘"]
        record("卖出阶段及成交价一致", trigger is not None and price == slipped(trigger, sell=True), label)
        (open_sells if phase == "开盘" else intraday_sells)[sell] += 1

        reference = ratios[code].get(day)
        history = ratios[code].loc[(ratios[code].index > day) & (ratios[code].index <= exit_day)]
        held_shares = float(shares)
        adjustments = 0
        for date, ratio in history.items():
            if reference is None or date.strftime("%Y-%m-%d") not in calendar:
                continue
            factor = adjustment_factor(ratio, reference)
            if factor is not None:
                held_shares *= float(factor)
                reference = ratio
                adjustments += 1
        sold_shares = trade["卖出股数"]
        record("卖出股数与复权一致", reference is not None and sold_shares == math.floor(held_shares)
               and math.isclose(held_shares, trade["卖出前持有股数"], rel_tol=1e-12)
               and adjustments == trade["复权调整次数"], label)
        bought, sold = trade["买入价"] * shares, price * sold_shares
        fees = fee(bought) + (fee(sold, sell=True) if sold_shares else 0)
        record("费用及盈亏一致", math.isclose(trade["手续费合计"], fees, abs_tol=1e-8)
               and math.isclose(trade["盈亏金额"], sold - bought - fees, abs_tol=1e-8), label)

    for position in metrics["期末持仓"]:
        verify_entry(position, f"{position['代码']} 买入 {position['买入日']} 期末未平仓")
    first, last = metrics["区间"]
    held, peak = 0, 0
    invalid = (buys.keys() | open_sells.keys() | intraday_sells.keys()) - {
        day for day in calendar if first <= day <= last
    }
    for day in sorted(invalid):
        record("同时持仓上限", False, f"{day} 成交日期不在回测交易日历")
    for day in calendar:
        if first <= day <= last:
            before = held
            after_open = before - open_sells[day] + buys[day]
            held = after_open - intraday_sells[day]
            peak = max(peak, before, after_open)
            record("同时持仓上限", 0 <= before - open_sells[day] and 0 <= held
                   and max(before, after_open) <= c.MAX_POSITIONS,
                   f"{day} 开盘前 {before}，开盘撮合后 {after_open}，盘后 {held}")
    return {"交易次数": len(trades), "买入日成分统计": buy_membership, "峰值持仓": peak, "检查": checks}


def main():
    results_dir = c.v2_results_dir()
    index = read_bars(index_path(), index=True)
    calendar = sessions_for(index)
    membership = load_membership()
    results = {}
    report = ["# 历史成分回测逐笔核对", "", "持仓按交易日核对，计入期末未平仓；"
              "盘中卖出在当日开盘买入之后扣减。买入检查包含期末未平仓，卖出检查覆盖已平仓交易。",
              "", ST_METHOD, "核对读取构建生成的 st_periods.csv，命中明细包含区间和来源。"]
    for strategy in ("A", "B"):
        folder = results_dir / f"backtest_{strategy}"
        metrics = read_json(folder / "metrics.json")
        trades = pd.read_csv(folder / "trades.csv", dtype={"代码": str})
        codes = set(trades["代码"]) | {p["代码"] for p in metrics["期末持仓"]}
        bars = {code: read_bars(hist_path(code, raw=True)) for code in codes}
        qfq = {code: read_bars(hist_path(code)) for code in trades["代码"].unique()}
        result = verify(trades, calendar, membership, bars, metrics, qfq)
        results[strategy] = result
        counts = result["买入日成分统计"]
        report.extend(["", f"## 策略 {strategy}", "",
                       f"买入日在成分内 {counts['在成分内']} 笔，已不在成分内 {counts['已不在成分内']} 笔。"
                       f"峰值持仓 {result['峰值持仓']} 只。", "",
                       markdown_table(pd.DataFrame(
                           [(name, count["通过"], count["失败"]) for name, count in result["检查"].items()],
                           columns=["检查", "通过", "失败"]))])
        for name, count in result["检查"].items():
            if count["失败"]:
                report.extend(["", f"### {name}", "", *[f"- {item}" for item in count["失败明细"]]])
    write_json(results_dir / "verification.json", results)
    (results_dir / "verification.md").write_text("\n".join(report) + "\n", encoding="utf-8")
    if any(check["失败"] for result in results.values() for check in result["检查"].values()):
        raise SystemExit("存在核对失败，见 verification.md")


if __name__ == "__main__":
    main()
