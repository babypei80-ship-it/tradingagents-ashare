import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

from strategy import config as c
from strategy.data import Requests, update_cache
from strategy.execution import Book, fee, size_order, step
from strategy.rules import Signal, features, signals_on


def fixture():
    history = pd.bdate_range(end="2026-11-23", periods=300)
    days = history.append(pd.bdate_range("2026-11-24", "2026-11-27"))
    close = np.r_[np.linspace(8, 10, 299), 10.30, 10.32, 9.50, 9.60, 9.65]
    bars = pd.DataFrame({
        "开盘": close - 0.02, "收盘": close, "最高": close + 0.02, "最低": close - 0.03,
        "成交量": np.r_[np.full(299, 1e7), 2e7, np.full(4, 1e7)], "成交额": 2e8,
    }, index=days)
    bars.loc["2026-11-24", "最低"] = 9.30
    bars.index.name = "日期"
    return bars


def sample_signal(code="600001"):
    return Signal(code, "示例", "A", "2026-11-23", 10., 0.20, 9., 1., "合成信号")


class MatchingTests(unittest.TestCase):
    def setUp(self):
        self.book = Book(100_000)
        self.days = pd.bdate_range("2026-11-23", "2026-11-27")
        self.numbers = {str(d.date()): i for i, d in enumerate(self.days)}
        self.frames = {"600001": pd.DataFrame({
            "开盘": [10., 10., 10., 10., 10.], "收盘": [10., 10., 10., 10., 10.],
            "最高": [10.1, 10.1, 10.1, 10.1, 10.1], "最低": [9.9, 9.0, 9.9, 9.9, 9.9],
            "previous_close": [10.] * 5, "ma": [9.] * 5,
        }, index=self.days)}

    def run_day(self, i, pending=()):
        return step(self.book, self.days[i], self.frames, pending, self.numbers)

    def test_signal_to_next_open_and_t_plus_one(self):
        bars = fixture()
        pool = pd.DataFrame({"代码": ["600001"], "名称": ["示例"]})
        self.frames = {"600001": features(bars)}
        self.assertEqual(self.run_day(0), ([], []))
        pending = signals_on(self.days[0], pool, self.frames, ("A",))
        self.assertEqual(len(pending), 1)
        trades, orders = self.run_day(1, pending)
        self.assertEqual(trades, [])
        self.assertEqual(orders[0][2], "成交")
        position = self.book.positions["600001"]
        self.assertEqual(position.price, bars.loc[self.days[1], "开盘"] * (1 + c.SLIPPAGE))
        self.assertLess(bars.loc[self.days[1], "最低"], position.stop)
        self.assertEqual(self.run_day(2)[0][0]["卖出原因"], "止损")

    def test_causal_signals(self):
        bars = fixture()
        pool = pd.DataFrame({"代码": ["600001"], "名称": ["示例"]})
        date = self.days[0]
        prefix = features(bars.loc[:date])
        full = features(bars)
        pd.testing.assert_frame_equal(full.loc[:date], prefix)
        self.assertEqual(signals_on(date, pool, {"600001": full}),
                         signals_on(date, pool, {"600001": prefix}))

    def test_pullback_strategy(self):
        days = pd.bdate_range(end="2026-11-27", periods=300)
        x = np.arange(len(days))
        close = 10 + x * 0.01 + 0.22 * np.sin(x / 4)
        bars = pd.DataFrame({
            "开盘": close - 0.02, "收盘": close, "最高": close + 0.03, "最低": close - 0.05,
            "成交量": 1e7, "成交额": 2e8,
        }, index=days)
        pool = pd.DataFrame({"代码": ["600001"], "名称": ["示例"]})
        day = pd.Timestamp("2026-11-13")
        signals = signals_on(day, pool, {"600001": features(bars)})
        self.assertEqual([signal.strategy for signal in signals], ["B"])
        self.assertEqual(signals, signals_on(day, pool, {"600001": features(bars.loc[:day])}))

    def test_time_expiry_uses_next_open(self):
        self.run_day(1, [sample_signal()])
        with patch("strategy.execution.c.MAX_HOLD", 2):
            self.assertFalse(self.run_day(2)[0])
            self.assertEqual(self.book.positions["600001"].exit_pending, "时间到期")
            trade = self.run_day(3)[0][0]
        self.assertEqual(trade["卖出原因"], "时间到期")
        self.assertEqual(trade["持有天数"], 2)

    def test_final_close_and_no_new_positions(self):
        self.run_day(1, [sample_signal()])
        self.frames["600001"].loc[self.days[2], "收盘"] = 10.08
        trades, orders = step(self.book, self.days[2], self.frames, [sample_signal()],
                              self.numbers, final=True)
        self.assertEqual(trades[0]["卖出原因"], "回测结束平仓")
        self.assertAlmostEqual(trades[0]["卖出价"], 10.08 * (1 - c.SLIPPAGE))
        self.assertIn("T+1", orders[0][2])
        self.assertFalse(self.book.positions)

    def test_limit_up_and_high_open(self):
        for opening, status in [(11, "涨停开盘"), (10.51, "高开超过上限")]:
            with self.subTest(status=status):
                self.frames["600001"].loc[self.days[1], "开盘"] = opening
                _, orders = self.run_day(1, [sample_signal()])
                self.assertEqual(orders[0][2], status)
                self.assertFalse(self.book.positions)
        self.assertEqual(self.book.limit_up_skips, 1)
        for code, ratio, expected in (
            ("600002", 1.0981, "涨停开盘"), ("600002", 1.0979, "高开超过上限"),
            ("300001", 1.198, "涨停开盘"), ("301001", 1.1979, "高开超过上限"),
        ):
            with self.subTest(code=code, ratio=ratio):
                f = self.frames["600001"].copy()
                self.frames[code] = f
                previous = 1.013
                f.loc[self.days[1], ["previous_close", "开盘"]] = [previous, previous * ratio]
                signal = sample_signal(code)
                signal.close = 1.0
                self.assertEqual(self.run_day(1, [signal])[1][0][2], expected)

    def test_limit_down_and_suspension_delays(self):
        self.run_day(1, [sample_signal()])
        f = self.frames["600001"]
        f.loc[self.days[2], ["开盘", "收盘", "最高", "最低"]] = [9.01, 9.01, 9.010001, 9.01]
        self.assertFalse(self.run_day(2)[0])
        self.assertEqual(self.book.limit_down_delays, 1)
        self.frames["600001"] = f.drop(self.days[3])
        self.assertFalse(self.run_day(3)[0])
        trades, _ = self.run_day(4)
        self.assertEqual(trades[0]["卖出原因"], "跌停顺延")
        self.assertAlmostEqual(trades[0]["卖出价"], 9.99)

    def test_dual_touch_favors_stop(self):
        self.run_day(1, [sample_signal()])
        p = self.book.positions["600001"]
        self.frames["600001"].loc[self.days[2], ["最低", "最高"]] = [p.stop, p.take]
        trade = self.run_day(2)[0][0]
        self.assertEqual(trade["卖出原因"], "止损")
        self.assertAlmostEqual(trade["卖出价"], p.stop * (1 - c.SLIPPAGE))

    def test_fees_and_lots(self):
        self.assertEqual(fee(1000), 5)
        self.assertAlmostEqual(fee(1000, sell=True), 5.5)
        self.assertEqual(fee(100_000), 25)
        self.assertEqual(size_order(13, 10_000, 10_000), 700)
        self.assertEqual(size_order(10, 2000, 1000), 0)
        self.assertEqual(size_order(10, 2000, 1005), 100)

    def test_max_positions(self):
        code = "600001"
        candidates = [sample_signal(f"60000{i}") for i in range(1, 8)]
        self.frames = {s.code: self.frames[code] for s in candidates}
        self.run_day(1, candidates)
        self.assertEqual(len(self.book.positions), 5)

    def test_current_ma_and_next_open(self):
        self.run_day(1, [sample_signal()])
        f = self.frames["600001"]
        f.loc[self.days[2], ["收盘", "ma"]] = [9.95, 10.05]
        self.assertFalse(self.run_day(2)[0])
        position = self.book.positions["600001"]
        self.assertEqual(position.exit_pending, "趋势破位")
        self.assertEqual(self.run_day(3)[0][0]["卖出原因"], "趋势破位")

    def test_suspended_expiry_keeps_last_mark_and_sells_at_reopen(self):
        self.run_day(1, [sample_signal()])
        f = self.frames["600001"].drop(self.days[2:4])
        self.frames["600001"] = f
        f.loc[self.days[4], "开盘"] = 10.05
        with patch("strategy.execution.c.MAX_HOLD", 2):
            self.assertFalse(self.run_day(2)[0])
            p = self.book.positions["600001"]
            self.assertEqual(p.mark, 10.)
            self.assertEqual(p.exit_pending, "时间到期")
            self.assertFalse(self.run_day(3)[0])
            trade = self.run_day(4)[0][0]
        self.assertEqual(trade["卖出原因"], "时间到期")
        self.assertEqual(trade["持有天数"], 3)
        self.assertAlmostEqual(trade["卖出价"], 10.05 * (1 - c.SLIPPAGE))

    def test_intraday_exit_does_not_free_opening_cash_or_slot(self):
        for cash, max_positions, rejected in (
            (0, 5, "不足一手或现金不足"), (100_000, 1, "仓位已满")
        ):
            with self.subTest(rejected=rejected):
                self.book = Book(100_000)
                self.run_day(1, [sample_signal()])
                self.book.cash = cash
                old, new = self.frames["600001"], sample_signal("600002")
                self.frames[new.code] = old.copy()
                old.loc[self.days[2], "最低"] = self.book.positions["600001"].stop
                with patch("strategy.execution.c.MAX_POSITIONS", max_positions):
                    trades, orders = self.run_day(2, [new])
                self.assertEqual(trades[0]["卖出原因"], "止损")
                self.assertEqual(orders[0][2], rejected)
                self.assertFalse(self.book.positions)

    def test_open_take_profit_frees_cash_before_intraday_stop(self):
        self.run_day(1, [sample_signal()])
        self.book.cash = 0
        p = self.book.positions["600001"]
        old, new = self.frames["600001"], sample_signal("600002")
        self.frames[new.code] = old.copy()
        opening = p.take + 1
        old.loc[self.days[2], ["开盘", "最高", "最低"]] = [opening, opening, p.stop]
        trades, orders = self.run_day(2, [new])
        self.assertEqual(trades[0]["卖出原因"], "止盈")
        self.assertAlmostEqual(trades[0]["卖出价"], opening * (1 - c.SLIPPAGE))
        self.assertEqual(orders[0][2], "成交")
        expected = size_order(10 * (1 + c.SLIPPAGE), p.mark * p.shares / c.MAX_POSITIONS, 100_000)
        self.assertEqual(self.book.positions[new.code].shares, expected)


class CacheTests(unittest.TestCase):
    def test_incremental_overlap_and_full_refresh(self):
        bars = fixture().reset_index()
        with tempfile.TemporaryDirectory() as dest:
            path = Path(dest) / "600001.parquet"
            bars.iloc[:-2].to_parquet(path, index=False)
            requests = Requests()
            starts = []

            def fetch(start, end):
                starts.append(start)
                adjusted = bars.copy()
                adjusted["收盘"] *= 0.99
                return adjusted.loc[adjusted["日期"] >= pd.Timestamp(start)]

            end = str(bars["日期"].iloc[-1].date())
            update_cache(path, end, requests, fetch)
            self.assertEqual(requests.count, 2)
            self.assertEqual(starts[-1], c.DATA_START)
            self.assertAlmostEqual(pd.read_parquet(path)["收盘"].iloc[0], bars["收盘"].iloc[0] * 0.99)
            update_cache(path, end, requests, fetch)
            self.assertEqual(requests.count, 2)

    def test_retry_count(self):
        requests = Requests()
        with patch("strategy.data.time.sleep") as wait, patch("sys.stderr"):
            self.assertIsNone(requests.run("离线故障", lambda: 1 / 0))
        self.assertEqual(requests.count, 3)
        self.assertEqual(wait.call_count, 2)
        self.assertEqual(requests.failures, ["离线故障"])


class CliTests(unittest.TestCase):
    def test_offline_workflow(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data, results, report = root / "data", root / "results", root / "report.md"
            (data / "hist").mkdir(parents=True)
            bars = fixture()
            bars.reset_index().to_parquet(data / "hist" / "600001.parquet", index=False)
            bars.reset_index().to_parquet(data / "index_000300.parquet", index=False)
            pd.DataFrame([["600001", "示例", 2e8, "2026-11-27T15:00:00+08:00"]],
                         columns=["代码", "名称", "成交额", "快照时间"]).to_csv(
                             data / "universe_final.csv", index=False)
            env = dict(os.environ, STRATEGY_DATA_DIR=str(data), STRATEGY_RESULTS_DIR=str(results),
                       STRATEGY_REPORT_PATH=str(report), MPLCONFIGDIR=str(data / "matplotlib"))

            def cli(module, *args, ok=True):
                proc = subprocess.run([sys.executable, "-m", f"strategy.{module}", *args],
                                      cwd=c.ROOT.parent, env=env, capture_output=True, text=True,
                                      timeout=60)
                self.assertEqual(proc.returncode, 0 if ok else 1, proc.stdout + proc.stderr)
                return proc.stdout

            cli("backtest", "--strategy", "both")
            cli("daily", "--date", "2026-11-23")
            cli("daily")
            cli("paper", "init", "--cash", "100000")
            cli("paper", "init", ok=False)
            cli("paper", "plan", "--date", "2026-11-23")
            pending_path = results / "paper" / "pending.csv"
            self.assertEqual(pd.read_csv(pending_path)["代码"].tolist(), [600001])
            cli("paper", "update", "--date", "2026-11-25", ok=False)
            self.assertIn("成交", cli("paper", "update", "--date", "2026-11-24"))
            self.assertIn("止损", cli("paper", "update", "--date", "2026-11-25"))
            self.assertIn("已记账", cli("paper", "update", "--date", "2026-11-25"))
            cli("report")
            self.assertIn("2026-11-27", report.read_text(encoding="utf-8"))
            strategy = results / "backtest_A"
            metrics = json.loads((strategy / "metrics.json").read_text())
            self.assertEqual(metrics["交易次数"], 1)
            self.assertTrue((strategy / "equity.png").is_file())
            self.assertTrue((results / "equity_compare.png").is_file())
            pd.testing.assert_frame_equal(pd.read_csv(strategy / "trades.csv"),
                                          pd.read_csv(results / "paper" / "trades.csv"))
            self.assertEqual(len(pd.read_csv(results / "paper" / "nav.csv")), 2)
            cli("paper", "init", "--force")
            backup, = (results / "paper").glob("ledger-*.sqlite")
            with sqlite3.connect(backup) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM trades").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
