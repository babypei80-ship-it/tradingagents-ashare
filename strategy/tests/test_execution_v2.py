import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import numpy as np
import pandas as pd

from strategy import backtest, config as c, execution_v2 as v2, verify_v2
from strategy.data import Requests, atomic_save, hist_path, read_bars
from strategy.execution import Book, fee
from strategy.hs300_hist import INTERVALS, Membership, ST_COLUMNS, fetch_hist, read_csv
from strategy.metrics import recalculate
from strategy.rules import features, signals_on
from strategy.tests.test_strategy import fixture, sample_signal

CODE = "600001"


class PriceTests(unittest.TestCase):
    def test_board_and_st_limits(self):
        for code, ordinary, st in (
            ("600001", .10, .05), ("000001", .10, .05),
            ("300001", .20, .20), ("301001", .20, .20),
            ("688001", .20, .20), ("689001", .20, .20),
            ("430001", .30, .30), ("830001", .30, .30),
            ("870001", .30, .30), ("920001", .30, .30),
        ):
            with self.subTest(code=code):
                self.assertEqual(v2.limit_rate(code, False), ordinary)
                self.assertEqual(v2.limit_rate(code, True), st)

    def test_exact_limit_and_half_cent(self):
        self.assertEqual(v2.limit_price(9.99, CODE, False), 10.99)
        self.assertEqual(v2.limit_price(10.05, "300001", False), 12.06)
        self.assertEqual(v2.limit_price(10.05, CODE, False), 11.06)
        self.assertEqual(v2.limit_price(10.05, CODE, False, down=True), 9.05)
        self.assertEqual(v2.round2(1.005), 1.01)
        self.assertEqual(v2.slipped(5), 5.01)
        self.assertEqual(v2.slipped(5, sell=True), 5.00)
        signal = sample_signal()
        bar = {"开盘": 10.99, "previous_close": 9.99}
        # 分别验证涨停边界与高开门槛，10.98 低于涨停但高于 9.99 的 5% 上限。
        self.assertEqual(v2.entry_rejection(signal, bar, {"收盘": 10.50}, False), "涨停开盘")
        bar["开盘"] = 10.98
        self.assertEqual(v2.entry_rejection(signal, bar, {"收盘": 10.50}, False), "")
        self.assertEqual(v2.entry_rejection(signal, bar, {"收盘": 9.99}, False), "高开超过上限")


class MatchingTests(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(c, "V2_RESULTS_DIR", Path(temp)))
        self.days = pd.bdate_range("2026-11-23", periods=5)
        self.calendar = backtest.sessions_for(pd.DataFrame(index=self.days))
        self.bars = pd.DataFrame({
            "开盘": 20.05, "收盘": 20.05, "最高": 20.3, "最低": 19.9,
        }, index=self.days)
        self.qfq = self.bars * .5
        self.qfq["ma"] = 5
        self.book = Book(c.INITIAL_CASH)
        self.membership = Membership(pd.DataFrame(columns=INTERVALS), pd.DataFrame(columns=ST_COLUMNS))

    def run_day(self, day, signals=(), *, final=False):
        return v2.step(
            self.book, self.days[day], {CODE: self.qfq}, {CODE: v2.raw_bars(self.bars)},
            {CODE: v2.close_ratios(self.qfq, self.bars)}, self.membership,
            signals, self.calendar, final=final,
        )

    def buy(self, atr=.21625):
        signal = sample_signal()
        signal.close, signal.atr = 10.025, atr
        trades, orders = self.run_day(1, [signal])
        self.assertEqual(trades, [])
        self.assertEqual(orders[0][-1], "成交")
        return self.book.positions[CODE]

    def test_raw_entry_cent_lot_atr_and_commission(self):
        self.book.cash = 200000
        p = self.buy()
        self.assertEqual((p.price, p.bought, p.stop, p.take), (20.07, 1900, 19.21, 21.79))
        self.assertEqual(p.fee, fee(20.07 * 1900))
        self.assertGreater(p.fee, 5)
        self.assertAlmostEqual(self.book.cash, 200000 - 20.07 * 1900 - p.fee)
        self.bars.at[self.days[2], "最低"] = 19
        trade, = self.run_day(2)[0]
        self.assertEqual(trade["卖出价"], 19.19)
        self.assertEqual(trade["卖出股数"], 1900)
        self.assertEqual(trade["复权调整次数"], 0)

    def test_split_adjusts_before_locked_down(self):
        p = self.buy()
        shares, stop, take = p.shares, p.stop, p.take
        self.bars.loc[self.days[2]:] /= 2
        self.assertEqual(self.run_day(2)[0], [])
        self.assertEqual(p.shares, shares * 2)
        self.assertEqual((p.stop, p.take, p.cost_price), (9.61, 10.90, 10.04))
        self.assertEqual((p.adjustments, p.mark), (1, 10.025))
        self.assertEqual((stop, take), (19.21, 21.79))
        trade, = self.run_day(3)[0]
        self.assertEqual((trade["股数"], trade["卖出股数"], trade["复权调整次数"]), (900, 1800, 1))

    def test_small_cash_dividend_does_not_adjust_position(self):
        p = self.buy()
        cash = self.book.cash
        self.bars.loc[self.days[2]:] -= .30
        self.assertEqual(self.run_day(2)[0], [])
        self.assertEqual(p.shares, p.bought)
        self.assertEqual((p.stop, p.take, p.cost_price), (19.21, 21.79, 20.07))
        self.assertEqual(p.adjustments, 0)
        self.assertEqual(self.book.cash, cash)
        p.exit_pending = "时间到期"
        trade, = self.run_day(3)[0]
        self.assertEqual(trade["卖出股数"], trade["股数"])
        proceeds = 19.73 * 900
        self.assertAlmostEqual(trade["盈亏金额"], proceeds - fee(proceeds, sell=True) - 20.07 * 900 - p.fee)

    def test_daily_ratio_noise_over_ten_sessions_does_not_adjust_shares(self):
        self.days = pd.bdate_range(self.days[0], periods=12)
        self.calendar = backtest.sessions_for(pd.DataFrame(index=self.days))
        self.bars = self.bars.reindex(self.days).ffill()
        self.qfq = self.qfq.reindex(self.days).ffill()
        p = self.buy()
        for day, noise in enumerate([.001, -.002, .003, -.004, .002] * 2, start=2):
            self.qfq.at[self.days[day], "收盘"] = 10.025 * (1 + noise)
            trades, _ = self.run_day(day, final=day == 11)
            if day < 11:
                self.assertEqual(trades, [])
        trade, = trades
        self.assertEqual(trade["持有天数"], 10)
        self.assertEqual((trade["卖出股数"], trade["复权调整次数"]), (p.bought, 0))

    def test_four_percent_skipped_and_exact_five_percent_adjusted(self):
        self.bars.loc[self.days[1]:, "收盘"] = 20
        self.qfq["收盘"] = [10, 10, 10.4, 10.5, 10.5]
        p = self.buy()
        self.assertEqual(self.run_day(2)[0], [])
        self.assertEqual((p.shares, p.adjustments), (p.bought, 0))
        self.assertEqual(self.run_day(3)[0], [])
        self.assertEqual((p.shares, p.adjustments), (945, 1))
        self.assertEqual((p.stop, p.take, p.cost_price), (18.30, 20.75, 19.11))
        trade, = self.run_day(4, final=True)[0]
        self.assertEqual((trade["卖出股数"], trade["复权调整次数"]), (945, 1))
        audit = verify_v2.verify(
            pd.DataFrame([trade]), self.calendar, self.membership, {CODE: self.bars},
            {"区间": ["2026-11-23", "2026-11-27"], "期末持仓": []}, {CODE: self.qfq},
        )
        self.assertEqual(audit["检查"]["卖出股数与复权一致"]["通过"], 1)

    def test_consecutive_non_flat_limit_down_uses_sale_date_st(self):
        self.buy()
        self.membership = Membership(pd.DataFrame(columns=INTERVALS), pd.DataFrame(
            [(CODE, "2026-11-25", "2026-11-26", "合成")], columns=ST_COLUMNS))
        # 开盘等于当日 5% 跌停价，盘中回升也顺延。
        self.bars.loc[self.days[2], ["开盘", "最高", "最低"]] = [19.05, 20.30, 19.05]
        self.bars.loc[self.days[3], ["开盘", "最高", "最低"]] = [19.05, 20.30, 19.05]
        self.assertEqual(self.run_day(2)[0], [])
        self.assertEqual(self.run_day(3)[0], [])
        trade, = self.run_day(4)[0]
        self.assertEqual(trade["卖出日"], "2026-11-27")
        self.assertEqual(trade["卖出原因"], "跌停顺延")
        self.assertEqual(self.book.limit_down_delays, 2)

    def test_one_price_limit_down_delays(self):
        self.buy()
        self.bars.loc[self.days[2]] = 18.05
        self.qfq.loc[self.days[2], self.bars.columns] = self.bars.loc[self.days[2]] * .5
        self.assertEqual(self.run_day(2)[0], [])
        self.assertEqual(self.book.limit_down_delays, 1)
        trade, = self.run_day(3)[0]
        self.assertEqual(trade["卖出原因"], "跌停顺延")

    def test_intraday_stop_below_limit_delays(self):
        p = self.buy()
        p.stop = 17
        self.bars.at[self.days[2], "最低"] = 18.05
        self.assertEqual(self.run_day(2)[0], [])
        self.assertEqual(self.book.limit_down_delays, 1)
        trade, = self.run_day(3)[0]
        self.assertEqual((trade["卖出原因"], trade["卖出阶段"]), ("跌停顺延", "开盘"))

    def test_verifier_rejects_locked_open_sale_and_excess_shares(self):
        p = self.buy()
        self.bars.loc[self.days[2], ["开盘", "最低"]] = 18.05
        self.membership = Membership(pd.DataFrame([
            (CODE, "示例", "2026-11-23", "", "合成"),
        ], columns=INTERVALS), pd.DataFrame(columns=ST_COLUMNS))
        trade = v2.sell(self.book, p, "2026-11-25", 18.05, "止损", 1, "开盘")
        trade["卖出股数"] += 1
        audit = verify_v2.verify(
            pd.DataFrame([trade]), self.calendar, self.membership, {CODE: self.bars},
            {"区间": ["2026-11-23", "2026-11-27"], "期末持仓": []}, {CODE: self.qfq},
        )
        self.assertEqual(audit["检查"]["跌停日无卖出"]["失败"], 1)
        self.assertEqual(audit["检查"]["卖出股数与复权一致"]["失败"], 1)


class MetricsAndDataTests(unittest.TestCase):
    def test_hand_calculated_metrics(self):
        equity = pd.DataFrame({
            "日期": ["d1", "d2"], "总权益": [90000, 99000], "沪深300归一化净值": [.8, .76],
        })
        trades = pd.DataFrame({"买入价": [10.], "股数": [100], "卖出价": [11.], "卖出股数": [120]})
        values = recalculate(equity, trades, 100000, [{"买入价": 5, "股数": 100}], 1)
        self.assertAlmostEqual(values["夏普比率"], 0)
        self.assertAlmostEqual(values["沪深300夏普比率"], -.125 / (.15 / np.sqrt(2)) * np.sqrt(252))
        self.assertEqual(values["总成交额"], 2820)
        self.assertEqual(values["回测年数"], 2 / 252)
        self.assertAlmostEqual(values["年化换手率"], 2820 / 2 / 94500 / (2 / 252))
        self.assertEqual(values["最大回撤"]["起日"], "初始")
        self.assertEqual(values["最大回撤"]["止日"], "d1")
        self.assertAlmostEqual(values["最大回撤"]["值"], -.10)
        self.assertEqual(values["最大回撤(旧口径,不含初始净值)"]["值"], 0)
        self.assertEqual(values["沪深300最大回撤"]["起日"], "初始")
        self.assertAlmostEqual(values["沪深300最大回撤"]["值"], -.24)

    def test_raw_fetch_incremental_overlap_and_missing(self):
        old = fixture().tail(4)
        fresh = old.iloc[1:].copy()
        fresh.iloc[0, fresh.columns.get_loc("收盘")] = 99
        with tempfile.TemporaryDirectory() as temp, patch.object(c, "DATA_DIR", Path(temp)):
            atomic_save(old.iloc[:3].reset_index(), hist_path(CODE, raw=True), parquet=True)
            ak = SimpleNamespace(hist=Mock(side_effect=[fresh.reset_index(), pd.DataFrame()]))
            fetch_hist(ak, [CODE, "600002"], c.END, Requests(), raw=True)
            self.assertEqual(ak.hist.call_count, 2)
            self.assertTrue(all(call.kwargs == {"adjust": ""} for call in ak.hist.call_args_list))
            raw = read_bars(hist_path(CODE, raw=True))
            self.assertEqual(len(raw), 4)
            self.assertEqual(raw["收盘"].iloc[1], 99)
            self.assertEqual(read_csv("missing_hist_raw.csv")["代码"].tolist(), ["600002"])
            fetch_hist(ak, [CODE], c.END, Requests(), raw=True)
            self.assertEqual(ak.hist.call_count, 2)

    def test_legacy_metrics_match_prechange_fixture(self):
        bars = fixture()
        pool = pd.DataFrame({"代码": [CODE], "名称": ["示例"]})
        expected = {
            "A": (-0.016145789940000155, -0.013402609440176239, -0.01627790381751748,
                  "2026-11-24", "2026-11-25", 1, 0.0, 1.0, -0.2223957899400002),
            "B": (0.0, 0.0, 0.0, "2025-09-30", "2025-09-30", 0, None, None, -0.20625000000000004),
        }
        with tempfile.TemporaryDirectory() as temp, patch.object(c, "RESULTS_DIR", Path(temp)), \
                patch.object(backtest, "plot"):
            for strategy, reference in expected.items():
                backtest.run(strategy, pool, {CODE: features(bars)}, bars)
                row = json.loads((Path(temp) / f"backtest_{strategy}" / "metrics.json").read_text())
                self.assertEqual(row["交易日数"], 304)
                dd = row["最大回撤"]
                self.assertEqual((row["总收益"], row["年化收益"], dd["值"], dd["起日"], dd["止日"],
                                  row["交易次数"], row["胜率"], row["平均持有天数"], row["超额收益"]),
                                 reference)
                self.assertEqual(row["沪深300同期收益"], 0.20625000000000004)
                self.assertEqual(row["沪深300年化"], 0.16817325070659672)
                self.assertEqual(row["沪深300最大回撤"],
                                 {"值": -0.0794573643410853, "起日": "2026-11-24", "止日": "2026-11-25"})

    def test_truncated_and_perturbed_future_with_membership(self):
        pool = pd.DataFrame({"代码": [CODE, "600002", "600003"], "名称": ["成分", "已调出", "ST"]})
        end = "2026-11-27"
        member = Membership(pd.DataFrame([
            (CODE, "成分", "2023-11-28", end, "合成"),
            ("600002", "已调出", "2023-11-28", "2026-11-20", "合成"),
            ("600003", "ST", "2023-11-28", end, "合成"),
        ], columns=INTERVALS), pd.DataFrame(
            [("600003", "2026-11-23", end, "合成")], columns=ST_COLUMNS))
        for seed in range(5):
            rng = np.random.default_rng(seed)
            bars = fixture()
            price_columns = ["开盘", "最高", "最低", "收盘"]
            bars[price_columns] = bars[price_columns].mul(rng.uniform(.999, 1.001, len(bars)), axis=0)
            full = features(bars)
            for offset in (260, 285, 299, 301):
                with self.subTest(seed=seed, offset=offset):
                    day = bars.index[offset]
                    changed = bars.copy()
                    changed.iloc[offset + 1:] *= rng.uniform(.3, 3)
                    allowed = member.members_on(day)
                    expected = signals_on(day, pool, dict.fromkeys(pool["代码"], full), allowed=allowed)
                    for alternative in (features(bars.loc[:day]), features(changed)):
                        pd.testing.assert_series_equal(alternative.loc[day], full.loc[day])
                        self.assertEqual(
                            signals_on(day, pool, dict.fromkeys(pool["代码"], alternative), allowed=allowed),
                            expected,
                        )
                    if offset == 299:
                        self.assertEqual({signal.code for signal in expected}, {CODE})
                        unfiltered = signals_on(day, pool, dict.fromkeys(pool["代码"], full))
                        self.assertEqual({signal.code for signal in unfiltered}, set(pool["代码"]))
