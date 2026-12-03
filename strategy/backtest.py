"""逐日回测 A 股策略。"""
import argparse
import json
import os

import pandas as pd

from . import config as c, execution_v2
from .data import load_market
from .execution import Book, NAV_COLUMNS, TRADE_COLUMNS, nav, step
from .metrics import recalculate
from .rules import features, signals_on


def sessions_for(index):
    return {date.strftime("%Y-%m-%d"): i for i, date in enumerate(index.index)}


def drawdown(values):
    peaks = values.cummax()
    losses = values / peaks - 1
    end = losses.idxmin()
    start = values.loc[:end].idxmax()
    return losses, {"值": float(losses.loc[end]), "起日": str(start), "止日": str(end)}


def annualize(total, sessions):
    return float((1 + total) ** (c.ANNUAL_SESSIONS / sessions) - 1)


def summarize(equity, trades, book):
    equity = equity.set_index("日期")
    strategy = equity["总权益"] / c.INITIAL_CASH
    benchmark = equity["沪深300归一化净值"]
    _, strategy_dd = drawdown(strategy)
    _, benchmark_dd = drawdown(benchmark)
    gain = float(strategy.iloc[-1] - 1)
    benchmark_gain = float(benchmark.iloc[-1] - 1)
    count = len(trades)
    profits = trades["盈亏金额"]
    wins, losses = profits[profits > 0], profits[profits < 0]
    return {
        "区间": [equity.index[0], equity.index[-1]], "配置区间": [c.START, c.END],
        "交易日数": len(equity), "年化口径": f"按 {c.ANNUAL_SESSIONS} 个交易日复利折算",
        "初始资金": c.INITIAL_CASH, "总收益": gain, "年化收益": annualize(gain, len(equity)),
        "最大回撤": strategy_dd, "胜率": len(wins) / count if count else None,
        "盈亏比": float(wins.mean() / -losses.mean()) if len(wins) and len(losses) else None,
        "交易次数": count, "平均持有天数": float(trades["持有天数"].mean()) if count else None,
        "沪深300同期收益": benchmark_gain,
        "沪深300年化": annualize(benchmark_gain, len(equity)),
        "沪深300最大回撤": benchmark_dd, "超额收益": gain - benchmark_gain,
        "跳过的涨停买入次数": book.limit_up_skips, "跌停顺延次数": book.limit_down_delays,
        "期末未平仓数": len(book.positions),
    }


def plot_setup(cache=None):
    os.environ.setdefault("MPLCONFIGDIR", str(cache or c.DATA_DIR / "matplotlib"))
    import matplotlib
    matplotlib.use("Agg")
    from matplotlib import font_manager, pyplot as plt

    preferred = ("Noto Sans CJK SC", "Source Han Sans SC", "Microsoft YaHei", "SimHei",
                 "WenQuanYi Zen Hei")
    installed = {font.name for font in font_manager.fontManager.ttflist}
    chinese = next((font for font in preferred if font in installed), None)
    params = {"font.family": chinese, "axes.unicode_minus": False} if chinese else {}
    return plt, params


def plot(equity, path, strategy, engine="legacy"):
    plt, params = plot_setup(path.parent.parent / "matplotlib" if engine == "v2" else None)
    labels = (("策略", "沪深300", "净值", "回撤") if params
              else ("Strategy", "CSI 300", "NAV", "Drawdown"))
    strategy_nav = equity["总权益"] / c.INITIAL_CASH
    benchmark = equity["沪深300归一化净值"]
    dates = pd.to_datetime(equity["日期"])
    with plt.rc_context(params):
        fig, (top, bottom) = plt.subplots(2, 1, sharex=True, figsize=(10, 6),
                                         gridspec_kw={"height_ratios": [2, 1]})
        for values, label in ((strategy_nav, f"{labels[0]} {strategy}"), (benchmark, labels[1])):
            top.plot(dates, values, label=label)
            peaks = values.cummax()
            if engine == "v2":
                peaks = peaks.clip(lower=1.0)
            bottom.plot(dates, (values / peaks - 1) * 100, label=label)
        top.set_ylabel(labels[2])
        bottom.set_ylabel(f"{labels[3]} (%)")
        top.legend()
        for ax in (top, bottom):
            ax.grid(alpha=0.25)
        fig.tight_layout()
        fig.savefig(path, dpi=150)
        plt.close(fig)


def plot_compare(results):
    from matplotlib import pyplot as plt

    fig, ax = plt.subplots(figsize=(10, 5))
    for strategy, equity in results.items():
        ax.plot(pd.to_datetime(equity["日期"]), equity["总权益"] / c.INITIAL_CASH,
                label=f"Strategy {strategy}")
    ax.plot(pd.to_datetime(equity["日期"]), equity["沪深300归一化净值"], label="CSI 300")
    ax.set_ylabel("NAV")
    ax.legend()
    ax.grid(alpha=0.25)
    fig.tight_layout()
    fig.savefig(c.RESULTS_DIR / "equity_compare.png", dpi=150)
    plt.close(fig)


def run(strategy, pool, frames, index, membership=None, coverage=None, *, raw_bars=None):
    if membership is not None:
        if raw_bars is None:
            raise ValueError("v2 需要不复权日线")
        ratios = {code: execution_v2.close_ratios(frames[code], bars)
                  for code, bars in raw_bars.items()}
        # 仅在双口径均有有效 K 线时撮合。前收仍取完整的不复权日线。
        raw = {code: execution_v2.raw_bars(bars).loc[ratios[code].index]
               for code, bars in raw_bars.items()}
    window = index.loc[c.START:c.END]
    if window.empty:
        raise SystemExit("沪深300缓存没有回测区间内的交易日")
    numbers = sessions_for(index)
    base = window["收盘"].iloc[0]
    book = Book(c.INITIAL_CASH)
    pending, trades, equity = [], [], []
    first_limit_skip = None
    removed_while_held = set()
    for date, row in window.iterrows():
        final = date == window.index[-1]
        if membership is not None:
            for position in book.positions.values():
                previous = index.index[numbers[date.strftime("%Y-%m-%d")] - 1]
                if (membership.audit(position.code, previous)[0]
                        and not membership.audit(position.code, date)[0]):
                    removed_while_held.add((position.code, position.date))
        if membership is None:
            closed, orders = step(book, date, frames, pending, numbers, final=final)
        else:
            closed, orders = execution_v2.step(
                book, date, frames, raw, ratios, membership, pending, numbers, final=final)
        if first_limit_skip is None:
            for signal, (_, _, status) in zip(pending, orders):
                if status == "涨停开盘":
                    first_limit_skip = {
                        "代码": signal.code, "名称": signal.name, "信号日": signal.date,
                        "跳过日": date.strftime("%Y-%m-%d"),
                    }
                    break
        trades.extend(closed)
        equity.append(nav(book, date.strftime("%Y-%m-%d"), row["收盘"] / base))
        if not final:
            if membership is None:
                pending = signals_on(date, pool, frames, (strategy,))
            else:
                pending = signals_on(date, pool, frames, (strategy,), membership.members_on(date))
    columns = TRADE_COLUMNS if membership is None else TRADE_COLUMNS + execution_v2.TRADE_EXTRA
    trades = pd.DataFrame(trades, columns=columns)
    equity = pd.DataFrame(equity, columns=NAV_COLUMNS)
    metrics = summarize(equity, trades, book)
    metrics["首个涨停跳过"] = first_limit_skip
    output = c.RESULTS_DIR
    if membership is not None:
        columns = ["信号日是否在成分内", "信号日是否ST", "买入时是否仍在成分内", "卖出时是否仍在成分内"]
        audit = []
        for _, trade in trades.iterrows():
            code = trade["代码"]
            member, st, _ = membership.audit(code, trade["信号日"])
            audit.append((member, st, membership.audit(code, trade["买入日"])[0],
                          membership.audit(code, trade["卖出日"])[0]))
        trades[columns] = pd.DataFrame(audit, columns=columns, index=trades.index)
        metrics.update(coverage or {}, universe="hs300_hist")
        metrics["持仓期间被调出的笔数"] = len(removed_while_held)
        metrics["期末持仓"] = [
            {"代码": p.code, "信号日": p.signal_date, "买入日": p.date, "买入价": p.price, "股数": p.bought,
             "持有股数": p.shares, "复权调整次数": p.adjustments}
            for p in book.positions.values()
        ]
        metrics.update(recalculate(equity, trades, c.INITIAL_CASH, metrics["期末持仓"],
                                   len(book.positions)))
        metrics["复权调整总次数"] = (int(trades["复权调整次数"].sum())
                              + sum(p.adjustments for p in book.positions.values()))
        output = c.v2_results_dir()
    dest = output / f"backtest_{strategy}"
    dest.mkdir(parents=True, exist_ok=True)
    trades.to_csv(dest / "trades.csv", index=False, encoding="utf-8-sig")
    equity.to_csv(dest / "equity.csv", index=False, encoding="utf-8-sig")
    (dest / "metrics.json").write_text(json.dumps(metrics, ensure_ascii=False, indent=2,
                                                  allow_nan=False) + "\n", encoding="utf-8")
    if membership is None:
        plot(equity, dest / "equity.png", strategy)
    else:
        plot(equity, dest / "equity.png", strategy, engine="v2")
    print(f"策略 {strategy}，{len(trades)} 笔已平仓，结果 {dest}")
    return equity


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--strategy", choices=["A", "B", "both"], default="both")
    parser.add_argument("--universe", choices=["legacy", "hs300_hist"], default="legacy")
    args = parser.parse_args()
    if args.universe == "hs300_hist":
        from .data import index_path, read_bars
        from .hs300_hist import load_candidate_bars, load_candidates, load_membership

        candidates = load_candidates()
        bars, missing = load_candidate_bars(candidates)
        raw, missing_raw = load_candidate_bars(candidates, raw=True)
        common = bars.keys() & raw.keys()
        pool = candidates.loc[candidates["代码"].isin(common)]
        unmatched = sum(len(bars[code].loc[c.START:c.END].index.symmetric_difference(
            raw[code].loc[c.START:c.END].index)) for code in common)
        index = read_bars(index_path(), index=True)
        membership = load_membership()
        coverage = {"候选只数": len(candidates), "缺失hist只数": len(missing),
                    "缺失hist代码": missing, "缺失hist_raw只数": len(missing_raw),
                    "缺失hist_raw代码": missing_raw, "双口径不配对日线数": unmatched,
                    "排除688只数": int(candidates["代码"].str.startswith("688").sum()),
                    "排除科创板只数": int(candidates["科创板"].eq("True").sum())}
        frames = {code: features(bars[code]) for code in common}
        raw = {code: raw[code] for code in common}
        for strategy in (("A", "B") if args.strategy == "both" else (args.strategy,)):
            run(strategy, pool, frames, index, membership, coverage, raw_bars=raw)
        return
    pool, bars, index = load_market()
    frames = {code: features(frame) for code, frame in bars.items()}
    if args.strategy == "both":
        results = {strategy: run(strategy, pool, frames, index) for strategy in ("A", "B")}
        plot_compare(results)
    else:
        run(args.strategy, pool, frames, index)


if __name__ == "__main__":
    main()
