"""仅用本地缓存回测沪深300历史成分的 r4 规则。"""

import argparse
from collections import Counter
import json
from pathlib import Path
import sys

import pandas as pd

ROOT = Path(__file__).resolve().parent
# 支持直接运行脚本，从 invest 目录导入旧 strategy 包。
sys.path.insert(0, str(ROOT.parents[1]))

from strategy import config as c, execution_v2 as v2
from strategy.backtest import sessions_for, summarize
from strategy.data import index_path, read_bars
from strategy.execution import Book, NAV_COLUMNS, TRADE_COLUMNS, nav
from strategy.hs300_hist import load_candidate_bars, load_candidates, load_membership
from strategy.metrics import recalculate
from strategy.rules import features, signals_on

from execution_r4 import (
    DAILY_SKIP, DELAY_COLUMN, ESTIMATED_STOP_SKIP, INDUSTRY_SKIP, prepare_raw, step,
)
from r4_config import MAX_DAILY_ENTRIES, MAX_PER_INDUSTRY

MA_BASES = {"R1": "qfq", "R2": "raw"}
MA_LABELS = {"qfq": "前复权", "raw": "不复权"}
OUTPUT_FILES = ("trades.csv", "equity.csv", "metrics.json")


def load_inputs(ma_basis):
    candidates = load_candidates()
    bars, missing = load_candidate_bars(candidates)
    raw_bars, missing_raw = load_candidate_bars(candidates, raw=True)
    common = bars.keys() & raw_bars.keys()
    pool = candidates.loc[candidates["代码"].isin(common)]
    unmatched = sum(len(bars[code].loc[c.START:c.END].index.symmetric_difference(
        raw_bars[code].loc[c.START:c.END].index)) for code in common)
    index = read_bars(index_path(), index=True)
    membership = load_membership()
    coverage = {"候选只数": len(candidates), "缺失hist只数": len(missing),
                "缺失hist代码": missing, "缺失hist_raw只数": len(missing_raw),
                "缺失hist_raw代码": missing_raw, "双口径不配对日线数": unmatched,
                "排除688只数": int(candidates["代码"].str.startswith("688").sum()),
                "排除科创板只数": int(candidates["科创板"].eq("True").sum())}
    frames = {code: features(bars[code]) for code in common}
    ratios = {code: v2.close_ratios(frames[code], raw_bars[code]) for code in common}
    raw = {code: prepare_raw(raw_bars[code], ratios[code].index, ma_basis) for code in common}
    return pool, frames, index, membership, coverage, raw, ratios


def run(strategy, pool, frames, index, membership, coverage, raw, ratios, *,
        dest, variant, ma_basis, industries, industry_snapshot):
    window = index.loc[c.START:c.END]
    if window.empty:
        raise SystemExit("沪深300缓存没有回测区间内的交易日")
    numbers = sessions_for(index)
    base = window["收盘"].iloc[0]
    book = Book(c.INITIAL_CASH)
    pending, trades, equity = [], [], []
    order_counts = Counter()
    first_limit_skip = None
    removed_while_held = set()
    for date, row in window.iterrows():
        day = date.strftime("%Y-%m-%d")
        final = date == window.index[-1]
        for position in book.positions.values():
            previous = index.index[numbers[day] - 1]
            if (membership.audit(position.code, previous)[0]
                    and not membership.audit(position.code, date)[0]):
                removed_while_held.add((position.code, position.date))
        closed, orders = step(book, date, frames, raw, ratios, membership, pending,
                              numbers, final=final, industries=industries, ma_basis=ma_basis)
        order_counts.update(status for _, _, status in orders)
        if first_limit_skip is None:
            for signal, (_, _, status) in zip(pending, orders):
                if status == "涨停开盘":
                    first_limit_skip = {"代码": signal.code, "名称": signal.name,
                                        "信号日": signal.date, "跳过日": day}
                    break
        trades.extend(closed)
        equity.append(nav(book, day, row["收盘"] / base))
        if not final:
            pending = signals_on(date, pool, frames, (strategy,), membership.members_on(date))

    trades = pd.DataFrame(trades, columns=TRADE_COLUMNS + v2.TRADE_EXTRA + [DELAY_COLUMN])
    equity = pd.DataFrame(equity, columns=NAV_COLUMNS)
    columns = ["信号日是否在成分内", "信号日是否ST", "买入时是否仍在成分内", "卖出时是否仍在成分内"]
    audit = []
    for _, trade in trades.iterrows():
        code = trade["代码"]
        member, st, _ = membership.audit(code, trade["信号日"])
        audit.append((member, st, membership.audit(code, trade["买入日"])[0],
                      membership.audit(code, trade["卖出日"])[0]))
    trades[columns] = pd.DataFrame(audit, columns=columns, index=trades.index)

    metrics = summarize(equity, trades, book)
    metrics.update(coverage, universe="hs300_hist")
    metrics["首个涨停跳过"] = first_limit_skip
    metrics["持仓期间被调出的笔数"] = len(removed_while_held)
    metrics["期末持仓"] = [
        {"代码": p.code, "信号日": p.signal_date, "买入日": p.date, "买入价": p.price,
         "股数": p.bought, "持有股数": p.shares, "复权调整次数": p.adjustments}
        for p in book.positions.values()
    ]
    metrics.update(recalculate(equity, trades, c.INITIAL_CASH, metrics["期末持仓"],
                               len(book.positions)))
    metrics["复权调整总次数"] = (int(trades["复权调整次数"].sum())
                                + sum(p.adjustments for p in book.positions.values()))
    # 合计包含期末尚未卖出的持仓，卖出笔数仅取已成交记录。
    metrics["一字跌停顺延次数"] = book.limit_down_delays
    metrics["顺延后卖出笔数"] = int(trades[DELAY_COLUMN].gt(0).sum())
    metrics["退出原因分布"] = dict(Counter(trades["卖出原因"]))
    metrics["上限跳过次数"] = {"每日": order_counts[DAILY_SKIP], "行业": order_counts[INDUSTRY_SKIP]}
    metrics["预估止损跳过次数"] = order_counts[ESTIMATED_STOP_SKIP]
    override = "，由 --ma-basis 覆盖" if ma_basis != MA_BASES[variant] else ""
    metrics["变体说明"] = (
        f"{variant}，每日最多新建 {MAX_DAILY_ENTRIES} 只、同行业最多 {MAX_PER_INDUSTRY} 只，"
        f"开盘小于等于预估止损时跳过，MA20 退出使用{MA_LABELS[ma_basis]}收盘价"
        f"（{ma_basis}{override}）。"
    )
    metrics["前视偏差说明"] = (
        f"行业限制用 asOf={industry_snapshot['asOf']} 的 {industry_snapshot['classification']}"
        "快照回溯历史，行业归属可能与当时不同，存在前视偏差。缺失分类统一归入行业未知。"
    )
    metrics_json = json.dumps(metrics, ensure_ascii=False, indent=2, allow_nan=False) + "\n"

    dest.mkdir(parents=True, exist_ok=True)
    trades.to_csv(dest / "trades.csv", index=False, encoding="utf-8-sig", mode="x")
    equity.to_csv(dest / "equity.csv", index=False, encoding="utf-8-sig", mode="x")
    with (dest / "metrics.json").open("x", encoding="utf-8") as handle:
        handle.write(metrics_json)
    print(f"策略 {strategy}，{len(trades)} 笔已平仓，结果 {dest}")


def output_paths(output, strategies):
    output = output.resolve()
    if not output.is_relative_to(ROOT):
        raise ValueError(f"--out 必须位于 {ROOT} 内")
    destinations = {}
    for strategy in strategies:
        dest = (output / f"backtest_{strategy}").resolve()
        if not dest.is_relative_to(ROOT):
            raise ValueError(f"结果子目录超出允许范围：{dest}")
        if dest.exists() and not dest.is_dir():
            raise ValueError(f"结果路径不是目录：{dest}")
        for name in OUTPUT_FILES:
            path = dest / name
            if path.exists() or path.is_symlink():
                raise ValueError(f"结果文件已存在，请选择新的 --out：{path}")
        destinations[strategy] = dest
    if len(set(destinations.values())) != len(destinations):
        raise ValueError("策略结果子目录必须各自独立")
    return destinations


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--variant", choices=MA_BASES, required=True)
    parser.add_argument("--strategy", choices=("A", "B", "both"), default="both")
    parser.add_argument("--ma-basis", choices=MA_LABELS, help="覆盖变体默认的 MA20 退出口径")
    parser.add_argument("--out", type=Path, help="结果目录，默认使用本目录下 results 中的变体子目录")
    args = parser.parse_args()
    ma_basis = args.ma_basis or MA_BASES[args.variant]
    tag = args.variant if ma_basis == MA_BASES[args.variant] else f"{args.variant}_{ma_basis}"
    strategies = ("A", "B") if args.strategy == "both" else (args.strategy,)
    try:
        destinations = output_paths(args.out or ROOT / "results" / tag, strategies)
    except (OSError, RuntimeError, ValueError) as exc:
        parser.error(str(exc))

    snapshot = json.loads((ROOT / "data" / "industry-map.json").read_text(encoding="utf-8"))
    industries = {code: item["industry"] for code, item in snapshot["map"].items()
                  if item.get("industry")}
    inputs = load_inputs(ma_basis)
    for strategy, dest in destinations.items():
        run(strategy, *inputs, dest=dest, variant=args.variant, ma_basis=ma_basis,
            industries=industries, industry_snapshot=snapshot)


if __name__ == "__main__":
    main()
