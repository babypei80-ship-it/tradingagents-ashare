"""使用本地通达信日线逐日更新指标策略模拟账本。"""
import argparse
from contextlib import closing
from dataclasses import asdict
from datetime import datetime
import json
import os
from pathlib import Path
import sqlite3
from zoneinfo import ZoneInfo

import pandas as pd

from .data import atomic_save
from .indicator_strategy import (
    Account, DEFAULT_SYMBOLS, NAV_COLUMNS, POSITION_COLUMNS, TRADE_COLUMNS, add_arguments,
    indicators, parameters_from, step, trading_date,
)
from .tdx_bars import read_day

LEDGER_DIR = Path(os.environ.get("TA_PAPER_DIR", "paper/indicator_etf"))


def dump(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def report(day, snapshot):
    value = snapshot["nav"]
    lines = [f"# 指标策略模拟盘 {day}", "", f"数据日期 {day}",
             f"现金 {value['cash']:.2f} 元，持仓市值 {value['market_value']:.2f} 元，"
             f"总权益 {value['equity']:.2f} 元，净值 {value['nav']:.6f}",
             "", "## 今日信号", ""]
    lines.extend(f"- {code} {item['reason']}" for code, item in snapshot["signals"].items())
    lines += ["", "## 收盘持仓", ""]
    lines.extend(f"- {pos['symbol']} {pos['shares']} 股，最近收盘 {pos['mark']:.4f} 元，"
                 f"盯市市值 {pos['shares'] * pos['mark']:.2f} 元，止损价 {pos['stop']:.4f} 元"
                 for pos in snapshot["account"]["positions"].values())
    if not snapshot["account"]["positions"]:
        lines.append("空仓")
    lines += ["", "## 当日成交", ""]
    lines.extend(f"- {t['symbol']} {t['side']} {t['shares']} 股，成交价 {t['price']:.4f} 元，"
                 f"费用 {t['fee']:.2f} 元。{t['reason']}" for t in snapshot["trades"])
    if not snapshot["trades"]:
        lines.append("无成交")
    lines += ["", "收盘信号等待该标的下一根日线开盘撮合。已有持仓在买入后的交易日"
              "按当日开盘或最低价检查止损，止损优先。", "",
              "风险提示：仅为本地模拟，不是真实交易，不构成投资建议。回测不代表未来。"]
    return "\n".join(lines) + "\n"


def save_exports(db, dest, day):
    reports = dest / "reports"
    reports.mkdir(exist_ok=True)
    trades, nav = [], []
    for stored_day, raw in db.execute("SELECT day, snapshot FROM sessions ORDER BY day"):
        snapshot = json.loads(raw)
        trades.extend(snapshot["trades"])
        nav.append(snapshot["nav"])
        path = reports / f"{stored_day}.md"
        content = report(stored_day, snapshot)
        if not path.exists() or path.read_text(encoding="utf-8") != content:
            path.write_text(content, encoding="utf-8")
    atomic_save(pd.DataFrame(trades, columns=TRADE_COLUMNS), dest / "trades.csv")
    atomic_save(pd.DataFrame(nav, columns=NAV_COLUMNS), dest / "nav.csv")
    positions = snapshot["account"]["positions"].values()
    atomic_save(pd.DataFrame(positions, columns=POSITION_COLUMNS), dest / "positions.csv")
    return reports / f"{day}.md"


def run(frames, requested_date, p, dest=LEDGER_DIR):
    symbols = sorted(frames)
    dates = sorted({stamp.date().isoformat() for bars in frames.values() for stamp in bars.index})
    if requested_date is None:
        today = datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()
        available = [day for day in dates if day <= today]
        if not available:
            raise ValueError("今天及之前没有可用日线")
        requested_date = available[-1]
    if requested_date not in dates:
        raise ValueError(f"{requested_date} 没有可用日线")

    settings = dump({"symbols": symbols, "parameters": asdict(p)})
    dest.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(dest / "ledger.sqlite", timeout=30)) as db:
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, value TEXT)")
            db.execute("CREATE TABLE IF NOT EXISTS sessions (day TEXT PRIMARY KEY, snapshot TEXT)")
            saved = db.execute("SELECT value FROM settings WHERE id=1").fetchone()
            if saved:
                previous = json.loads(saved[0])
                old_params = previous.get("parameters", {})
                if ("slippage" in old_params
                        or old_params.get("slippage_per_share") != p.slippage_per_share
                        or old_params.get("slippage_pct") != p.slippage_pct):
                    raise ValueError("已有账本是旧滑点口径，不要混用。"
                                     "请将旧目录改名归档后，用新口径重新建账。")
                if previous != json.loads(settings):
                    raise ValueError("标的或策略参数与已有账本不一致。"
                                     "如需更换参数，请将旧目录改名归档后重新建账。")
            db.execute("INSERT OR IGNORE INTO settings VALUES (1, ?)", (settings,))
            last = db.execute("SELECT day, snapshot FROM sessions ORDER BY day DESC LIMIT 1").fetchone()
            if last and requested_date <= last[0]:
                if not db.execute("SELECT 1 FROM sessions WHERE day=?", (requested_date,)).fetchone():
                    raise ValueError(f"{requested_date} 早于账本起始日或缺少当日快照")
            else:
                book = Account(**json.loads(last[1])["account"]) if last else Account(p.initial_cash)
                days = [day for day in dates if last[0] < day <= requested_date] if last else [requested_date]
                prepared = {code: indicators(frames[code].loc[:requested_date], p) for code in symbols}
                for day in days:
                    stamp = pd.Timestamp(day)
                    bars = {code: frame.loc[stamp] for code, frame in prepared.items() if stamp in frame.index}
                    trades, nav, signals = step(book, day, bars, p)
                    for code in symbols:
                        if code not in bars:
                            signals[code] = {"reason": "当日无日线，既有持仓沿用最近收盘盯市"}
                    snap = {"account": asdict(book), "nav": nav, "trades": trades, "signals": signals}
                    db.execute("INSERT INTO sessions VALUES (?, ?)", (day, dump(snap)))
        with db:
            db.execute("BEGIN IMMEDIATE")
            return save_exports(db, dest, requested_date)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    add_arguments(parser)
    parser.add_argument("--date", type=trading_date)
    args = parser.parse_args()
    symbols = args.symbol or DEFAULT_SYMBOLS
    try:
        print(run({code: read_day(code, args.vipdoc) for code in symbols},
                  args.date, parameters_from(args), LEDGER_DIR))
    except (OSError, ValueError, sqlite3.Error) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
