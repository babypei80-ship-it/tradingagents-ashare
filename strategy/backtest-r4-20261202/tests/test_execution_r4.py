"""用合成日线验证 r4 的撮合规则和结果输出。"""

import json
from pathlib import Path
import unittest
from unittest.mock import mock_open, patch

import pandas as pd

from strategy import config as c, execution_v2 as v2
from strategy.backtest import sessions_for
from strategy.execution import Book
from strategy.hs300_hist import INTERVALS, Membership, ST_COLUMNS
from strategy.rules import Signal

from execution_r4 import DAILY_SKIP, ESTIMATED_STOP_SKIP, INDUSTRY_SKIP, prepare_raw, step
from run_r4 import ROOT, output_paths, run


CODES = ("600001", "600002", "600003", "600004", "600005")
ENTRY = 20


class ExecutionR4Tests(unittest.TestCase):
    def setUp(self):
        self.days = pd.bdate_range("2026-08-03", periods=ENTRY + c.MAX_HOLD + 2)
        self.numbers = sessions_for(pd.DataFrame(index=self.days))
        self.membership = Membership(pd.DataFrame(columns=INTERVALS),
                                     pd.DataFrame(columns=ST_COLUMNS))
        self.book = Book(c.INITIAL_CASH)
        self.bars = {
            code: pd.DataFrame({"开盘": 20., "最高": 20.2, "最低": 19.8, "收盘": 20.},
                               index=self.days)
            for code in CODES
        }
        self.frames = {code: bars * .5 for code, bars in self.bars.items()}
        for frame in self.frames.values():
            frame["ma"] = 5.
        self.industries = dict(zip(CODES, ("银行", "煤炭", "计算机", "电子", "通信")))

    def signal(self, code=CODES[0], *, entry=ENTRY, score=1, atr=.5):
        return Signal(code, code, "A", self.day(entry - 1), 10., atr, 5., score, "合成信号")

    def day(self, offset):
        return self.days[offset].strftime("%Y-%m-%d")

    def set_bar(self, offset, code=CODES[0], **values):
        for column, value in values.items():
            self.bars[code].at[self.days[offset], column] = value
            self.frames[code].at[self.days[offset], column] = value * .5

    def set_locked_bar(self, offset, price, code=CODES[0]):
        self.set_bar(offset, code=code, 开盘=price, 最高=price, 最低=price, 收盘=price)

    def prepare_bars(self, ma_basis):
        ratios = {code: v2.close_ratios(self.frames[code], bars)
                  for code, bars in self.bars.items()}
        raw = {code: prepare_raw(bars, ratios[code].index, ma_basis)
               for code, bars in self.bars.items()}
        return raw, ratios

    def run_day(self, offset, pending=(), *, ma_basis="qfq"):
        raw, ratios = self.prepare_bars(ma_basis)
        return step(self.book, self.days[offset], self.frames, raw, ratios, self.membership,
                    pending, self.numbers, industries=self.industries, ma_basis=ma_basis)

    def buy(self, **kwargs):
        trades, orders = self.run_day(ENTRY, [self.signal()], **kwargs)
        self.assertEqual(trades, [])
        self.assertEqual(orders, [(CODES[0], "A", "成交")])
        return self.book.positions[CODES[0]]

    def test_daily_cap_uses_score_and_resets_on_next_day(self):
        signals = [self.signal(CODES[i], score=score)
                   for i, score in ((3, 4), (0, 2), (2, 1), (4, 3), (1, 4))]
        _, orders = self.run_day(ENTRY, signals)
        self.assertEqual(orders, [
            (CODES[1], "A", "成交"), (CODES[3], "A", "成交"), (CODES[4], "A", "成交"),
            (CODES[0], "A", DAILY_SKIP), (CODES[2], "A", DAILY_SKIP),
        ])
        _, orders = self.run_day(ENTRY + 1, [self.signal(entry=ENTRY + 1)])
        self.assertEqual(orders, [(CODES[0], "A", "成交")])

    def test_industry_cap_counts_existing_and_new_positions(self):
        for industry in ("银行", None):
            with self.subTest(industry=industry):
                self.book = Book(c.INITIAL_CASH)
                self.industries = dict.fromkeys(CODES[:3], industry) if industry else {}
                self.buy()
                signals = [self.signal(code, entry=ENTRY + 1, score=score)
                           for code, score in zip(CODES[1:3], (5, 3))]
                _, orders = self.run_day(ENTRY + 1, signals)
                self.assertEqual(orders, [(CODES[1], "A", "成交"), (CODES[2], "A", INDUSTRY_SKIP)])
                self.assertEqual(set(self.book.positions), set(CODES[:2]))

    def test_open_at_or_below_estimated_stop_does_not_use_a_daily_slot(self):
        for opening in (19.20, 19.19):
            with self.subTest(opening=opening):
                self.book = Book(c.INITIAL_CASH)
                self.set_bar(ENTRY, 开盘=opening, 最低=opening)
                # 前复权 ATR 为 0.20，原价 ATR 为 0.40，预估止损为 19.20。
                signals = [self.signal(score=10, atr=.2)]
                signals.extend(self.signal(code) for code in CODES[1:4])
                _, orders = self.run_day(ENTRY, signals)
                self.assertEqual(orders[0], (CODES[0], "A", ESTIMATED_STOP_SKIP))
                self.assertEqual([status for _, _, status in orders[1:]], ["成交"] * 3)
                self.assertNotIn(CODES[0], self.book.positions)

    def test_open_above_formula_stop_can_enter_at_the_same_rounded_cent(self):
        self.set_bar(ENTRY, 开盘=19.20, 最低=19.20)
        # 信号口径 ATR 为 0.2005，换算后的预估止损为 19.198。
        _, orders = self.run_day(ENTRY, [self.signal(atr=.2005)])
        self.assertEqual(orders, [(CODES[0], "A", "成交")])

    def test_raw_ma_break_includes_current_close_and_exits_at_next_open(self):
        for basis in ("raw", "qfq"):
            with self.subTest(basis=basis):
                self.book = Book(c.INITIAL_CASH)
                self.buy(ma_basis=basis)
                # 原价此前 19 根含一个未配对交易日，共 19 根收盘价均为 20。
                # 今日收盘 19.50，含当日的原价均线为 19.975，前复权仍高于其均线。
                self.frames[CODES[0]] = self.frames[CODES[0]].drop(self.days[ENTRY - 2],
                                                                  errors="ignore")
                self.set_bar(ENTRY + 1, 收盘=19.50, 最低=19.40)
                self.assertEqual(self.run_day(ENTRY + 1, ma_basis=basis)[0], [])
                position = self.book.positions[CODES[0]]
                self.assertEqual(position.exit_pending, "趋势破位" if basis == "raw" else "")
                self.set_bar(ENTRY + 2, 开盘=19.60, 最低=19.50)
                trades, _ = self.run_day(ENTRY + 2, ma_basis=basis)
                if basis == "raw":
                    trade, = trades
                    self.assertEqual((trade["卖出日"], trade["卖出阶段"], trade["卖出原因"]),
                                     (self.day(ENTRY + 2), "开盘", "趋势破位"))
                    self.assertEqual(trade["卖出价"], v2.slipped(19.60, sell=True))
                else:
                    self.assertEqual(trades, [])

    def test_raw_ma_waits_for_twenty_bars_and_includes_unpaired_history(self):
        bars = self.bars[CODES[0]].iloc[:20].copy()
        bars.iloc[-2:, bars.columns.get_loc("收盘")] = 19.
        raw = prepare_raw(bars, bars.index.delete(0), "raw")
        self.assertTrue(pd.isna(raw["ma"].iloc[-2]))
        self.assertAlmostEqual(raw["ma"].iloc[-1], (18 * 20 + 2 * 19) / 20)

    def test_expiry_includes_entry_day_and_exits_at_next_open(self):
        position = self.buy()
        expiry = ENTRY + c.MAX_HOLD - 1
        for offset in range(ENTRY + 1, expiry):
            self.assertEqual(self.run_day(offset)[0], [])
            self.assertEqual(position.exit_pending, "")
        self.assertEqual(self.run_day(expiry)[0], [])
        self.assertEqual(position.exit_pending, "时间到期")
        trade, = self.run_day(expiry + 1)[0]
        self.assertEqual((trade["卖出日"], trade["卖出阶段"], trade["卖出原因"]),
                         (self.day(expiry + 1), "开盘", "时间到期"))

    def test_pending_exit_waits_through_one_price_limit_down(self):
        self.buy(ma_basis="raw")
        self.set_bar(ENTRY + 1, 收盘=19.50, 最低=19.40)
        self.run_day(ENTRY + 1, ma_basis="raw")
        position = self.book.positions[CODES[0]]
        self.assertEqual(position.exit_pending, "趋势破位")
        self.set_locked_bar(ENTRY + 2, 17.55)
        self.assertEqual(self.run_day(ENTRY + 2, ma_basis="raw")[0], [])
        self.assertEqual(position.exit_pending, "趋势破位")
        self.assertEqual(self.book.limit_down_delays, 1)
        self.set_bar(ENTRY + 3, 开盘=17.80, 最高=18., 最低=17.60, 收盘=17.80)
        trade, = self.run_day(ENTRY + 3, ma_basis="raw")[0]
        self.assertEqual((trade["卖出日"], trade["卖出阶段"], trade["卖出原因"]),
                         (self.day(ENTRY + 3), "开盘", "趋势破位"))
        self.assertEqual(trade["顺延次数"], 1)

    def test_locked_down_without_pending_exit_or_stop_hit_does_not_sell(self):
        position = self.buy()
        position.stop = 17.80
        self.set_locked_bar(ENTRY + 1, 18.)
        self.assertEqual(self.run_day(ENTRY + 1)[0], [])
        self.assertEqual(position.exit_pending, "")
        self.assertEqual(self.book.limit_down_delays, 0)
        self.assertEqual(self.run_day(ENTRY + 2)[0], [])
        self.assertIs(self.book.positions[CODES[0]], position)

    def test_locked_down_at_or_below_stop_exits_at_next_open(self):
        self.set_locked_bar(ENTRY + 1, 18.)
        self.set_bar(ENTRY + 2, 开盘=18.40, 最高=18.60, 最低=18.20, 收盘=18.40)
        for stop in (18., 18.40):
            with self.subTest(stop=stop):
                self.book = Book(c.INITIAL_CASH)
                position = self.buy()
                position.stop = stop
                self.assertEqual(self.run_day(ENTRY + 1)[0], [])
                self.assertEqual(position.exit_pending, "止损")
                trade, = self.run_day(ENTRY + 2)[0]
                self.assertEqual((trade["卖出日"], trade["卖出阶段"], trade["卖出原因"],
                                  trade["顺延次数"]), (self.day(ENTRY + 2), "开盘", "止损", 1))

    def test_intraday_limit_down_with_stop_below_floor_keeps_holding(self):
        position = self.buy()
        position.stop = 17.80
        self.set_bar(ENTRY + 1, 开盘=19., 最高=19.20, 最低=18., 收盘=18.)
        self.set_bar(ENTRY + 2, 开盘=18.40, 最高=18.60, 最低=18.20, 收盘=18.40)
        self.assertEqual(self.run_day(ENTRY + 1)[0], [])
        self.assertEqual(position.exit_pending, "")
        self.assertEqual(position.limit_down_delays, 0)
        self.assertEqual(self.book.limit_down_delays, 0)
        self.assertEqual(self.run_day(ENTRY + 2)[0], [])
        self.assertIs(self.book.positions[CODES[0]], position)

    def test_intraday_limit_down_with_stop_below_floor_allows_close_exit(self):
        for offset, ma, reason in (
            (ENTRY + 1, 9.50, "趋势破位"),
            (ENTRY + c.MAX_HOLD - 1, 5., "时间到期"),
        ):
            with self.subTest(reason=reason):
                self.book = Book(c.INITIAL_CASH)
                position = self.buy()
                position.stop = 17.80
                self.set_bar(offset, 开盘=19., 最高=19.20, 最低=18., 收盘=18.20)
                self.frames[CODES[0]].at[self.days[offset], "ma"] = ma
                # 次日开盘已低于止损，仍按已生成的收盘退出原因卖出。
                self.set_bar(offset + 1, 开盘=17.60, 最高=18., 最低=17.50, 收盘=17.80)
                self.assertEqual(self.run_day(offset)[0], [])
                self.assertEqual(position.exit_pending, reason)
                self.assertEqual(self.book.limit_down_delays, 0)
                trade, = self.run_day(offset + 1)[0]
                self.assertEqual((trade["卖出日"], trade["卖出阶段"], trade["卖出原因"],
                                  trade["顺延次数"]), (self.day(offset + 1), "开盘", reason, 0))
                self.assertEqual(trade["卖出价"], v2.slipped(17.60, sell=True))

    def test_intraday_limit_down_with_stop_below_floor_allows_take_profit(self):
        position = self.buy()
        position.stop = 17.80
        position.take = 21.
        self.set_bar(ENTRY + 1, 开盘=19., 最高=21., 最低=18., 收盘=20.)
        trade, = self.run_day(ENTRY + 1)[0]
        self.assertEqual((trade["卖出阶段"], trade["卖出原因"], trade["顺延次数"]),
                         ("盘中", "止盈", 0))

    def test_intraday_stop_at_limit_down_waits_for_next_open(self):
        position = self.buy()
        position.stop = 18.
        self.set_bar(ENTRY + 1, 开盘=19., 最高=19.20, 最低=18., 收盘=18.)
        self.set_bar(ENTRY + 2, 开盘=18.40, 最高=18.60, 最低=18.20, 收盘=18.40)
        self.assertEqual(self.run_day(ENTRY + 1)[0], [])
        self.assertEqual(position.exit_pending, "止损")
        self.assertEqual(self.book.limit_down_delays, 1)
        trade, = self.run_day(ENTRY + 2)[0]
        self.assertEqual((trade["卖出日"], trade["卖出阶段"], trade["卖出原因"],
                          trade["顺延次数"]), (self.day(ENTRY + 2), "开盘", "止损", 1))

    def test_two_locked_days_preserve_expiry_and_count_each_day(self):
        position = self.buy()
        position.exit_pending = "时间到期"
        for offset, price in ((ENTRY + 1, 18.), (ENTRY + 2, 16.20)):
            self.set_locked_bar(offset, price)
            self.assertEqual(self.run_day(offset)[0], [])
            self.assertEqual(position.exit_pending, "时间到期")
            self.assertEqual(self.book.limit_down_delays, offset - ENTRY)
        self.set_bar(ENTRY + 3, 开盘=17., 最高=17.20, 最低=16.80, 收盘=17.)
        trade, = self.run_day(ENTRY + 3)[0]
        self.assertEqual((trade["卖出日"], trade["卖出阶段"], trade["卖出原因"],
                          trade["顺延次数"]), (self.day(ENTRY + 3), "开盘", "时间到期", 2))

    def test_suspension_preserves_pending_exit_without_counting_a_delay(self):
        position = self.buy()
        position.exit_pending = "趋势破位"
        for frames in (self.bars, self.frames):
            frames[CODES[0]] = frames[CODES[0]].drop(self.days[ENTRY + 1])
        self.assertEqual(self.run_day(ENTRY + 1)[0], [])
        self.assertEqual(position.exit_pending, "趋势破位")
        self.assertEqual(self.book.limit_down_delays, 0)
        trade, = self.run_day(ENTRY + 2)[0]
        self.assertEqual((trade["卖出日"], trade["卖出阶段"], trade["卖出原因"],
                          trade["顺延次数"]), (self.day(ENTRY + 2), "开盘", "趋势破位", 0))

    def test_locked_down_without_stop_hit_still_checks_close_exit(self):
        expiry = ENTRY + c.MAX_HOLD - 1
        self.set_locked_bar(expiry, 18.)
        self.set_bar(expiry + 1, 开盘=18.40, 最高=18.60, 最低=18.20, 收盘=18.40)
        for ma, reason in ((9.50, "趋势破位"), (5., "时间到期")):
            with self.subTest(reason=reason):
                self.book = Book(c.INITIAL_CASH)
                position = self.buy()
                position.stop = 17.80
                self.frames[CODES[0]].at[self.days[expiry], "ma"] = ma
                self.assertEqual(self.run_day(expiry)[0], [])
                self.assertEqual(position.exit_pending, reason)
                self.assertEqual(self.book.limit_down_delays, 0)
                trade, = self.run_day(expiry + 1)[0]
                self.assertEqual((trade["卖出原因"], trade["顺延次数"]), (reason, 0))

    def test_intraday_stop_takes_priority_over_close_below_ma(self):
        position = self.buy(ma_basis="raw")
        self.set_bar(ENTRY + 1, 收盘=19.50, 最低=18.30)
        trade, = self.run_day(ENTRY + 1, ma_basis="raw")[0]
        self.assertEqual((trade["卖出日"], trade["卖出阶段"], trade["卖出原因"]),
                         (self.day(ENTRY + 1), "盘中", "止损"))
        self.assertEqual(trade["卖出价"], v2.slipped(position.stop, sell=True))
        self.assertNotIn(CODES[0], self.book.positions)

    def test_three_synthetic_sessions_export_skip_counts_and_v2_metrics(self):
        self.set_bar(ENTRY, 开盘=19.20, 最低=19.20)
        signals = [self.signal(atr=.2, score=10)]
        signals.extend(self.signal(code) for code in CODES[1:])
        raw, ratios = self.prepare_bars("qfq")
        index = pd.DataFrame({"收盘": [100., 102., 101.]},
                             index=self.days[ENTRY - 1:ENTRY + 2])
        pool = pd.DataFrame({"代码": CODES, "名称": CODES})
        snapshot = {"asOf": "2026-12-01", "classification": "申万一级（2021版）"}
        dest = ROOT / "results" / "合成测试" / "backtest_A"
        # 检查序列化和输出约定，整个单测不创建任何结果文件。
        with (
            patch("run_r4.signals_on", side_effect=[signals, []]),
            patch("builtins.print"),
            patch.object(Path, "mkdir"),
            patch.object(Path, "open", mock_open()) as opened,
            patch.object(pd.DataFrame, "to_csv") as to_csv,
        ):
            run("A", pool, self.frames, index, self.membership, {}, raw, ratios, dest=dest,
                variant="R1", ma_basis="qfq", industries=self.industries, industry_snapshot=snapshot)
        self.assertEqual([call.args[0].name for call in to_csv.call_args_list],
                         ["trades.csv", "equity.csv"])
        opened.assert_called_once_with("x", encoding="utf-8")
        metrics = json.loads(opened().write.call_args.args[0])
        self.assertEqual(metrics["上限跳过次数"], {"每日": 1, "行业": 0})
        self.assertEqual(metrics["预估止损跳过次数"], 1)
        self.assertEqual(metrics["一字跌停顺延次数"], 0)
        self.assertEqual(metrics["顺延后卖出笔数"], 0)
        self.assertEqual(metrics["退出原因分布"], {"回测结束平仓": 3})
        self.assertEqual(metrics["交易次数"], 3)
        self.assertEqual(set(metrics["最大回撤"]), {"值", "起日", "止日"})
        self.assertIn("沪深300夏普比率", metrics)
        self.assertIn("2026-12-01", metrics["前视偏差说明"])

    def test_export_delay_totals_include_positions_still_open_at_end(self):
        first, second = CODES[:2]
        self.set_locked_bar(ENTRY + 1, 18., first)
        self.set_locked_bar(ENTRY + 1, 18., second)
        self.set_locked_bar(ENTRY + 2, 16.20, first)
        self.set_bar(ENTRY + 2, code=second, 开盘=18.40, 最高=18.60, 最低=18.20, 收盘=18.40)
        raw, ratios = self.prepare_bars("qfq")
        index = pd.DataFrame({"收盘": [100., 102., 101., 103.]},
                             index=self.days[ENTRY - 1:ENTRY + 3])
        pool = pd.DataFrame({"代码": CODES, "名称": CODES})
        snapshot = {"asOf": "2026-12-01", "classification": "申万一级（2021版）"}
        dest = ROOT / "results" / "顺延统计测试" / "backtest_A"
        with (
            patch("run_r4.signals_on", side_effect=[[self.signal(first), self.signal(second)], [], []]),
            patch("builtins.print"),
            patch.object(Path, "mkdir"),
            patch.object(Path, "open", mock_open()) as opened,
            patch.object(pd.DataFrame, "to_csv", autospec=True) as to_csv,
        ):
            run("A", pool, self.frames, index, self.membership, {}, raw, ratios, dest=dest,
                variant="R1", ma_basis="qfq", industries=self.industries, industry_snapshot=snapshot)
        trades = to_csv.call_args_list[0].args[0]
        self.assertEqual(trades[["代码", "顺延次数"]].to_dict("records"),
                         [{"代码": second, "顺延次数": 1}])
        metrics = json.loads(opened().write.call_args.args[0])
        self.assertEqual(metrics["一字跌停顺延次数"], 3)
        self.assertEqual(metrics["顺延后卖出笔数"], 1)
        self.assertEqual(metrics["退出原因分布"], {"止损": 1})
        self.assertEqual(metrics["期末未平仓数"], 1)


class OutputPathTests(unittest.TestCase):
    def test_outside_workspace_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "--out 必须位于"):
            output_paths(ROOT / ".." / "results", ("A",))

    def test_existing_results_are_rejected(self):
        destination = ROOT / "results" / "已存在的结果"
        existing = destination / "backtest_A" / "trades.csv"
        exists = Path.exists
        with patch.object(Path, "exists", lambda path: path == existing or exists(path)):
            with self.assertRaisesRegex(ValueError, "结果文件已存在"):
                output_paths(destination, ("A",))
