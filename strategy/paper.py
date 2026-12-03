"""离线模拟盘账本与日终更新。"""
import argparse
from contextlib import closing
from dataclasses import asdict
from datetime import datetime
import json
import math
import sqlite3

import pandas as pd

from . import config as c
from .backtest import sessions_for
from .daily import COLUMNS, candidate_row, market, read_candidates, write_candidates
from .data import as_date, atomic_save, hist_path, read_bars
from .execution import Book, NAV_COLUMNS, POSITION_COLUMNS, Position, TRADE_COLUMNS, nav, step
from .rules import Signal, features, signals_on

SCHEMA = """
CREATE TABLE IF NOT EXISTS account (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    initial_cash REAL NOT NULL, cash REAL NOT NULL, positions TEXT NOT NULL,
    last_date TEXT, benchmark_base REAL
);
CREATE TABLE IF NOT EXISTS plans (signal_date TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY, signal_date TEXT NOT NULL REFERENCES plans(signal_date),
    signal TEXT NOT NULL, status TEXT NOT NULL, execution_date TEXT
);
CREATE TABLE IF NOT EXISTS trades (id INTEGER PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS nav (date TEXT PRIMARY KEY, record TEXT NOT NULL);
"""


def dump(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def ledger_path():
    return c.RESULTS_DIR / "paper" / "ledger.sqlite"


def connect():
    db = sqlite3.connect(ledger_path())
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


def account(db):
    row = db.execute("SELECT * FROM account WHERE id = 1").fetchone()
    if row is None:
        raise SystemExit("模拟盘尚未初始化")
    return row


def restore(row):
    return Book(row["cash"], {p["code"]: Position(**p) for p in json.loads(row["positions"])})


def export(db):
    dest = ledger_path().parent
    positions = restore(account(db)).positions.values()
    rows = [p.record() for p in positions]
    atomic_save(pd.DataFrame(rows, columns=POSITION_COLUMNS), dest / "positions.csv")
    for table, filename, columns, ordering in (
        ("trades", "trades.csv", TRADE_COLUMNS, "id"), ("nav", "nav.csv", NAV_COLUMNS, "date")
    ):
        rows = [json.loads(row[0]) for row in db.execute(f"SELECT record FROM {table} ORDER BY {ordering}")]
        atomic_save(pd.DataFrame(rows, columns=columns), dest / filename)

    pending = [candidate_row(Signal(**json.loads(row[0]))) for row in db.execute(
        "SELECT signal FROM orders WHERE status = 'pending' ORDER BY signal_date, id"
    )]
    atomic_save(pd.DataFrame(pending, columns=COLUMNS), dest / "pending.csv")


def initialize(cash, force):
    if not math.isfinite(cash) or cash <= 0:
        raise SystemExit("初始资金必须是正数")
    path = ledger_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    existed = path.exists()
    if existed and not force:
        raise SystemExit("账本已存在，使用 --force 可备份后重置")
    with closing(connect()) as db, db:
        db.executescript(SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        if existed or db.execute("SELECT 1 FROM account").fetchone():
            if not force:
                raise SystemExit("账本已存在，使用 --force 可备份后重置")
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
            backup = path.with_name(f"ledger-{stamp}.sqlite")
            with closing(connect()) as source, closing(sqlite3.connect(backup)) as target:
                source.backup(target)
            print(f"旧账本已备份到 {backup}")
        for table in ("orders", "plans", "trades", "nav", "account"):
            db.execute(f"DELETE FROM {table}")
        db.execute("INSERT INTO account VALUES (1, ?, ?, '[]', NULL, NULL)", (cash, cash))
        export(db)
    print(f"模拟盘已初始化，资金 {cash:.2f} 元")


def save_plan(db, day, signals):
    db.execute("INSERT OR IGNORE INTO plans VALUES (?)", (day,))
    db.execute("DELETE FROM orders WHERE signal_date = ? AND status = 'pending'", (day,))
    db.executemany("INSERT INTO orders (signal_date, signal, status) VALUES (?, ?, 'pending')",
                   [(day, dump(asdict(s))) for s in signals])


def plan(db, day):
    signals = read_candidates(day)
    with db:
        db.execute("BEGIN IMMEDIATE")
        last = account(db)["last_date"]
        if last and day != last:
            raise SystemExit(f"已有更新记录，只能为最新账本日 {last} 重做计划")
        other = db.execute("SELECT signal_date FROM plans WHERE signal_date <> ?", (day,)).fetchone()
        if not last and other:
            raise SystemExit(f"已有 {other[0]} 的初始计划，请先更新其下一交易日")
        save_plan(db, day, signals)
    with db:
        db.execute("BEGIN IMMEDIATE")
        export(db)
    print(f"{day} 的下一交易日有 {len(signals)} 条待成交计划")


def update(db, day):
    pool, frames, index = market()
    numbers = sessions_for(index)
    date = pd.Timestamp(day)
    if day not in numbers:
        raise SystemExit(f"{day} 不在缓存交易日历")
    previous = index.index[numbers[day] - 1].strftime("%Y-%m-%d") if numbers[day] else None
    with db:
        db.execute("BEGIN IMMEDIATE")
        state = account(db)
        last = state["last_date"]
        if last == day:
            export(db)
            print(f"{day} 已记账，CSV 已重新导出")
            return
        anchor = last or db.execute("SELECT MAX(signal_date) FROM plans").fetchone()[0]
        if anchor and anchor != previous:
            raise SystemExit(f"请按缓存交易日顺序更新，{day} 的前一交易日为 {previous}，账本基准为 {anchor}")
        book = restore(state)
        pending_rows = db.execute(
            "SELECT id, signal FROM orders WHERE signal_date = ? AND status = 'pending' ORDER BY id",
            (previous,),
        ).fetchall()
        pending = [Signal(**json.loads(row["signal"])) for row in pending_rows]
        extra_codes = (set(book.positions) | {s.code for s in pending}) - frames.keys()
        for code in extra_codes:
            frames[code] = features(read_bars(hist_path(code)))
        trades, orders = step(book, date, frames, pending, numbers)
        db.executemany("UPDATE orders SET status = ?, execution_date = ? WHERE id = ?",
                       [(order[2], day, row["id"]) for row, order in zip(pending_rows, orders)])
        db.executemany("INSERT INTO trades (record) VALUES (?)", [(dump(t),) for t in trades])
        base = state["benchmark_base"] or float(index.loc[date, "收盘"])
        value = nav(book, day, index.loc[date, "收盘"] / base)
        db.execute("INSERT INTO nav VALUES (?, ?)", (day, dump(value)))
        db.execute("UPDATE account SET cash=?, positions=?, last_date=?, benchmark_base=? WHERE id=1",
                   (book.cash, dump([asdict(p) for p in book.positions.values()]), day, base))
        candidates = signals_on(date, pool, frames)
        write_candidates(day, candidates)
        save_plan(db, day, candidates)
    with db:
        db.execute("BEGIN IMMEDIATE")
        export(db)
    print(f"{day} 持仓 {len(book.positions)} 只，累计盈亏 "
          f"{value['总权益'] - state['initial_cash']:.2f} 元，次日候选 {len(candidates)} 条")
    for p in book.positions.values():
        queued = f"，待卖 {p.exit_pending}" if p.exit_pending else ""
        print(f"持仓 {p.code} {p.name}，{p.shares} 股，最近收盘 {p.mark:.2f}{queued}")
    for t in trades:
        print(f"卖出 {t['代码']} {t['卖出原因']}，成交价 {t['卖出价']:.3f} 元")
    for code, strategy, status in orders:
        print(f"买入计划 {code} {strategy} {status}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    init = commands.add_parser("init")
    init.add_argument("--cash", type=float, default=c.INITIAL_CASH)
    init.add_argument("--force", action="store_true")
    for command in ("plan", "update"):
        commands.add_parser(command).add_argument("--date", type=as_date, required=True)
    args = parser.parse_args()
    if args.command == "init":
        initialize(args.cash, args.force)
    else:
        if not ledger_path().exists():
            raise SystemExit("请先初始化模拟盘")
        with closing(connect()) as db:
            (plan if args.command == "plan" else update)(db, args.date)


if __name__ == "__main__":
    main()
