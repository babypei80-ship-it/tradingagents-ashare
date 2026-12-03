"""使用本地通达信日线回测指标策略。"""
import argparse
import json
from pathlib import Path
import tempfile

import pandas as pd

from . import config, metrics
from .backtest import annualize, plot_setup
from .indicator_strategy import (
    Account, DEFAULT_SYMBOLS, NAV_COLUMNS, TRADE_COLUMNS, add_arguments, fee, fill_price, indicators,
    parameters_from, size_order, step, trading_date,
)
from .tdx_bars import read_day

LEGACY_OUTPUT = config.ROOT / "results" / "indicator_etf_2025"
OUTPUT = config.ROOT / "results" / "indicator_etf_2025_slippage_tick001"


def buy_and_hold(window, p):
    buy = fill_price(window["开盘"].iloc[0], p)
    shares = size_order(buy, p.initial_cash, p.initial_cash, p)
    cost = buy * shares
    cash = p.initial_cash - cost - (fee(cost, p) if shares else 0)
    values = cash + window["收盘"] * shares
    if shares:
        proceeds = fill_price(window["收盘"].iloc[-1], p, sell=True) * shares
        values.iloc[-1] = cash + proceeds - fee(proceeds, p, sell=True)
    return values / p.initial_cash


def performance(values):
    total = float(values.iloc[-1] - 1)
    return {"total_return": total, "annualized_return": annualize(total, len(values)),
            "max_drawdown": metrics.drawdown(metrics.with_initial(values)),
            "sharpe": metrics.sharpe(values)}


def simulate(code, bars, start, end, p):
    """运行同一策略账户，返回净值和交易记录，仅使用截至 end 的日线。"""
    window = indicators(bars.loc[:end], p).loc[start:end]
    if window.empty:
        raise ValueError(f"{code} 在 {start} 至 {end} 没有可用日线")
    account = Account(p.initial_cash)
    trades, records = [], []
    for day, row in window.iterrows():
        fills, value, _ = step(account, day.date().isoformat(), {code: row}, p)
        trades.extend(fills)
        records.append(value)
    equity = pd.DataFrame(records, columns=NAV_COLUMNS).set_index("date")
    return window, equity, trades, len(account.positions)


def run(code, bars, start, end, p, output=OUTPUT):
    if output.resolve().is_relative_to(LEGACY_OUTPUT.resolve()):
        raise ValueError("该目录保留旧 1% 回测结果，请用 --output-dir 指定新目录")
    window, equity, trades, open_positions = simulate(code, bars, start, end, p)
    equity["buy_hold_nav"] = buy_and_hold(window, p).to_numpy()
    closed = [trade["pnl"] for trade in trades if trade["side"] == "卖出"]
    wins = [pnl for pnl in closed if pnl > 0]
    losses = [pnl for pnl in closed if pnl < 0]
    result = {
        "symbol": code, "start": equity.index[0], "end": equity.index[-1], "sessions": len(equity),
        **performance(equity["nav"]), "trades": len(closed),
        "win_rate": len(wins) / len(closed) if closed else None,
        "profit_loss_ratio": (sum(wins) / len(wins)) / (-sum(losses) / len(losses))
        if wins and losses else None,
        "open_positions": open_positions,
        "buy_hold": performance(equity["buy_hold_nav"]),
    }
    dest = output / code
    dest.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(trades, columns=TRADE_COLUMNS).to_csv(dest / "trades.csv", index=False)
    equity.to_csv(dest / "equity.csv")
    (dest / "metrics.json").write_text(json.dumps(result, ensure_ascii=False, indent=2,
                                                allow_nan=False) + "\n", encoding="utf-8")
    with tempfile.TemporaryDirectory() as cache:
        plt, _ = plot_setup(cache)
        fig, ax = plt.subplots(figsize=(10, 5))
        try:
            dates = pd.to_datetime(equity.index)
            ax.plot(dates, equity["nav"], label="Strategy")
            ax.plot(dates, equity["buy_hold_nav"], label="Buy & hold")
            ax.set_ylabel("NAV")
            ax.legend()
            fig.tight_layout()
            fig.savefig(dest / "equity.png", dpi=150)
        finally:
            plt.close(fig)


def write_summary(output, symbols):
    rows = []
    for code in symbols:
        result = json.loads((output / code / "metrics.json").read_text(encoding="utf-8"))
        benchmark = result.pop("buy_hold")
        result["max_drawdown"] = result["max_drawdown"]["值"]
        benchmark["max_drawdown"] = benchmark["max_drawdown"]["值"]
        rows.append({**result, **{f"buy_hold_{key}": value for key, value in benchmark.items()}})
    frame = pd.DataFrame(rows)
    frame.to_csv(output / "summary.csv", index=False)
    headings = frame.columns.tolist()
    lines = ["# 指标策略回测汇总", "", "| " + " | ".join(headings) + " |",
             "| " + " | ".join("---" for _ in headings) + " |"]
    for row in rows:
        cells = ["—" if value is None else f"{value:.6g}" if isinstance(value, float)
                 else str(value) for value in row.values()]
        lines.append("| " + " | ".join(cells) + " |")
    (output / "summary.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    add_arguments(parser)
    parser.add_argument("--start", type=trading_date, default="2025-01-01")
    parser.add_argument("--end", type=trading_date, default="2025-12-31")
    parser.add_argument("--output-dir", type=Path, default=OUTPUT)
    parser.add_argument("--search", action="store_true", help="开启走步寻参研究")
    parser.add_argument("--seed", type=int, choices=(20261130,), default=20261130)
    args = parser.parse_args()
    if args.start > args.end:
        parser.error("起始日必须早于或等于结束日")
    symbols = tuple(dict.fromkeys(args.symbol or DEFAULT_SYMBOLS))
    try:
        p = parameters_from(args)
        if args.search:
            from .param_search import search_report
            from .research_output import new_destination

            destination = new_destination(args.output_dir)
            if symbols != DEFAULT_SYMBOLS and set(symbols) != set(DEFAULT_SYMBOLS):
                raise ValueError("寻参需要同时评估 510300、510500、159915")
            frames = {code: read_day(code, args.vipdoc) for code in DEFAULT_SYMBOLS}
            print(search_report(frames, args.start, args.end, destination, args.seed))
            return
        frames = {code: read_day(code, args.vipdoc) for code in symbols}
        for code, bars in frames.items():
            run(code, bars, args.start, args.end, p, args.output_dir)
        write_summary(args.output_dir, symbols)
    except (OSError, ValueError) as exc:
        parser.exit(1, f"{exc}\n")
    print(args.output_dir / "summary.md")


if __name__ == "__main__":
    main()
