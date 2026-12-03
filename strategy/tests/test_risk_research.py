import math
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import numpy as np
import pandas as pd

from strategy.factor_analysis import (
    attribute_returns, feature_pca, load_local_factors, read_financial_snapshot,
)
from strategy.impact_cost import impact_cost
from strategy.overfitting import calmar, deflated_sharpe_ratio, information_ratio
from strategy.position_sizing import half_kelly_cap, reference_weights
from strategy.risk_check import adjusted_returns, next_day_volatility, risk_contributions, tail_risk, write_report
from strategy.tdx_bars import DAY_RECORD, read_day, read_index


def write_day(root, market, code, dates, closes):
    path = root / market / "lday" / f"{market}{code}.day"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"".join(
        DAY_RECORD.pack(int(day.strftime("%Y%m%d")), close, close, close, close, 100.0, 10, 0)
        for day, close in zip(dates, closes)
    ))


def write_finance(path, date, snapshot):
    start = 20 + 11 * len(snapshot)
    header = struct.pack("<hIhIII", 1, date, len(snapshot), 720896,
                         2632 if len(snapshot) else 2**32 - 4, 0)
    entries, records = [], []
    for i, (code, book, shares) in enumerate(snapshot.itertuples()):
        entries.append(struct.pack("<6sxI", code.encode("ascii"), start + i * 2632))
        values = bytearray(2632)
        struct.pack_into("<f", values, 12, book)
        struct.pack_into("<f", values, 252, shares)
        records.append(values)
    path.write_bytes(header + b"".join(entries + records))


class RiskTests(unittest.TestCase):
    def test_day_price_scale_matches_market_and_product(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            for market, code, raw, expected in [
                ("sh", "510300", 4183, 4.183), ("sz", "159915", 2557, 2.557),
                ("sz", "000601", 531, 5.31), ("sh", "600519", 150001, 1500.01),
                ("sh", "110001", 101123, 101.123),
            ]:
                with self.subTest(market=market, code=code):
                    write_day(root, market, code, [pd.Timestamp("2026-11-30")], [raw])
                    self.assertEqual(read_day(code, root).iloc[0].tolist(), [expected] * 4 + [100., 10.])
            for market, code in [("sh", "000001"), ("sz", "399001")]:
                write_day(root, market, code, [pd.Timestamp("2026-11-30")], [300123])
                self.assertEqual(read_index(code, market, root)["收盘"].iloc[0], 3001.23)
            write_day(root, "sz", "110001", [pd.Timestamp("2026-11-30")], [99321])
            self.assertEqual(read_day("110001", root, market="sz")["收盘"].iloc[0], 99.321)

    def test_inclusive_gap_and_small_gap(self):
        bars = pd.DataFrame({"开盘": [10, 10.5, 9.5, 9.51], "收盘": [10, 10, 10, 10.2]})
        np.testing.assert_allclose(adjusted_returns(bars), [10 / 10.5 - 1, 10 / 9.5 - 1, .02])

    def test_tail_methods(self):
        returns = pd.Series(np.arange(-10, 10) / 100)
        table = tail_risk(returns, 1000).set_index(["方法", "期限（日）", "置信度（%）"])
        one = table.loc["历史模拟", 1, 95]
        self.assertAlmostEqual(one["VaR比例"], .09)
        self.assertAlmostEqual(one["CVaR金额（元）"], 100)
        ten = table.loc["历史模拟", 10, 99]
        self.assertEqual(ten["样本量"], 11)
        self.assertAlmostEqual(ten["CVaR比例"], 1 - np.prod(1 + returns.iloc[:10]))
        one_normal = table.loc["参数法（正态）", 1, 95]
        self.assertAlmostEqual(one_normal["VaR比例"], -returns.mean() + 1.64485362695 * returns.std())
        normal = table.loc["参数法（正态）", 10, 95]
        self.assertAlmostEqual(normal["VaR比例"], -10 * returns.mean() + 1.64485362695 * returns.std() * math.sqrt(10))
        self.assertAlmostEqual(normal["CVaR比例"], -10 * returns.mean() + 2.0627128075 * returns.std() * math.sqrt(10))

    def test_short_history_leaves_ten_day_historical_estimates_blank(self):
        table = tail_risk(pd.Series([-.02, .01, .03]), 1000)
        historical = table.loc[(table["方法"] == "历史模拟") & (table["期限（日）"] == 10)]
        self.assertTrue(historical[["VaR比例", "CVaR比例"]].isna().all().all())
        self.assertTrue((historical["样本量"] == 0).all())

    def test_garch_flag_and_failed_fit(self):
        returns = pd.Series(np.tile([-.01, .01], 40))
        with patch("strategy.risk_check.arch_model") as model:
            result = model.return_value.fit.return_value
            result.convergence_flag = 0
            for variance, expected in ((4, "波动放大"), (.25, "未见放大")):
                result.forecast.return_value = Mock(variance=pd.DataFrame([[variance]]))
                forecast, observed, flag = next_day_volatility(returns)
                self.assertAlmostEqual(forecast, math.sqrt(variance) / 100)
                self.assertAlmostEqual(observed, returns.tail(60).std())
                self.assertEqual(flag, expected)
            result.convergence_flag = 1
            self.assertTrue(math.isnan(next_day_volatility(returns)[0]))
        self.assertEqual(next_day_volatility(returns.head(59))[2], "样本不足60日")

    def test_contributions(self):
        covariance = pd.DataFrame([[2, .2], [.2, 1]])
        weights = pd.Series([.8, .2])
        result = risk_contributions(covariance, weights)
        self.assertAlmostEqual(result["方差贡献占比"].sum(), 1)
        self.assertAlmostEqual(weights @ result["边际日波动贡献"],
                               math.sqrt(weights @ covariance @ weights))

    def test_offline_report_weights_and_index_market(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            dates = pd.bdate_range("2024-01-01", periods=31)
            write_day(root, "sz", "000001", dates, 1000 + np.arange(31) * 5)
            write_day(root, "sh", "600001", dates[1:], 2000 - np.arange(30)**2)
            write_day(root, "sh", "000001", dates, np.repeat(3000, 31))
            self.assertEqual(read_index("000001", root=root)["收盘"].iloc[-1], 30)
            shares = pd.Series({"000001": 300, "600001": 100})
            histories = {code: read_day(code, root) for code in shares.index}
            marks = pd.Series({code: bars["收盘"].iloc[-1] for code, bars in histories.items()}) * shares
            returns = pd.concat({code: adjusted_returns(bars) for code, bars in histories.items()},
                                axis=1, join="inner")
            holdings = root / "holdings.csv"
            holdings.write_text("代码,名称,股数\n000001,甲,300\n600001,乙,100\n", encoding="utf-8-sig")
            output = root / "report"
            report = write_report(holdings, root, output)
            self.assertIn("实际使用 29 个共同收益观测", report.read_text())
            tables = pd.read_csv(output / "var_cvar.csv")
            expected = tail_risk(returns @ (marks / marks.sum()), marks.sum())
            np.testing.assert_allclose(tables["CVaR金额（元）"], expected["CVaR金额（元）"])
            with self.assertRaises(FileExistsError):
                write_report(holdings, root, output)


class SizingTests(unittest.TestCase):
    def test_long_only_weights_and_differences(self):
        covariance = pd.DataFrame([[1, .3, .1], [.3, 4, .6], [.1, .6, 9]])
        current = pd.Series([.6, .3, .1])
        table = reference_weights(covariance, current)
        for name in ("波动率倒数", "风险平价", "最小方差"):
            self.assertAlmostEqual(table[name].sum(), 1)
            self.assertTrue((table[name] >= 0).all())
            np.testing.assert_allclose(table[name] - current, table[f"{name}差异"])
        parity = table["风险平价"]
        np.testing.assert_allclose(parity * (covariance @ parity) / (parity @ covariance @ parity),
                                   [1 / 3] * 3, rtol=1e-5)
        self.assertLess(table["最小方差"] @ covariance @ table["最小方差"],
                        current @ covariance @ current)

    def test_half_kelly_and_cap(self):
        self.assertAlmostEqual(half_kelly_cap(.02, .1), .1)
        self.assertEqual(half_kelly_cap(.06, .1), .25)
        self.assertEqual(half_kelly_cap(.06, .1, cap=.2), .2)
        self.assertEqual(half_kelly_cap(-.02, .1), 0)
        with self.assertRaises(ValueError):
            half_kelly_cap(.02, 0)


class OverfittingTests(unittest.TestCase):
    def test_published_dsr_example(self):
        # Bailey & López de Prado (2014), A Numerical Example, Exhibit 2.
        # T=1250, SR=2.5/sqrt(250), trial Sharpe variance=0.5/250,
        # skew=-3, raw kurtosis=10: N=100 -> .9004, N=46 -> .9505.
        # Normal moments (skew=0, raw kurtosis=3): N=88 -> .9505.
        for n, skew, kurtosis, expected in ((100, -3, 10, .9004), (46, -3, 10, .9505),
                                            (88, 0, 3, .9505)):
            dsr = deflated_sharpe_ratio(2.5 / math.sqrt(250), 1250, skew, kurtosis, n, .5 / 250)
            self.assertAlmostEqual(dsr, expected, delta=1e-4)

    def test_calmar_and_information_ratio(self):
        values = pd.Series(np.linspace(.9, 1.2, 252))
        self.assertAlmostEqual(calmar(values), 2)
        returns = pd.Series([.02, .04, .9], index=[1, 2, 3])
        benchmark = pd.Series([.01, .01, .1], index=[1, 2, 4])
        self.assertAlmostEqual(information_ratio(returns, benchmark), math.sqrt(252) * .02 / math.sqrt(.0002))


class ImpactTests(unittest.TestCase):
    def test_impact_disabled_and_enabled(self):
        self.assertEqual(impact_cost(200, 0), 0)
        self.assertEqual(impact_cost(-200, 800, .1), 10)
        self.assertEqual(impact_cost(200, 800, .1), 10)


class FactorTests(unittest.TestCase):
    def test_finance_snapshot_and_lagged_factors(self):
        codes = [f"60000{i}" for i in range(6)]
        snapshot = pd.DataFrame({"每股净资产": [1., 2., 3.] * 2,
                                 "总股本": [100.] * 3 + [1000.] * 3}, index=codes)
        dates = pd.to_datetime(["2026-03-30", "2026-03-31", "2026-04-01", "2026-04-02"])
        with TemporaryDirectory() as folder:
            root = Path(folder)
            finance = root / "cw"
            finance.mkdir()
            path = finance / "gpcw20250930.dat"
            write_finance(path, 20250930, snapshot)
            period, parsed = read_financial_snapshot(path)
            self.assertEqual(period, pd.Timestamp("2025-09-30"))
            pd.testing.assert_frame_equal(parsed, snapshot.rename_axis("代码"))
            # A more recent snapshot would reverse HML, but is unavailable on April 1.
            write_finance(finance / "gpcw20260331.dat", 20260331,
                          snapshot.assign(每股净资产=[3., 2., 1.] * 2))
            write_finance(finance / "gpcw20261231.dat", 20261231, snapshot.iloc[:0])
            write_day(root, "sh", "000300", dates, [1000, 1000, 1010, 1010])
            for code, last in zip(codes, [1020, 1030, 1040, 990, 1000, 1010]):
                write_day(root, "sh", code, dates, [1000, 1000, last, last])
            factors = load_local_factors(root, "2026-04-01", codes=codes)
            np.testing.assert_allclose(factors.iloc[0], [.01, .03, .02])
            self.assertEqual(len(factors), 2)

    def test_attribution_and_pca(self):
        random = np.random.default_rng(71)
        factors = pd.DataFrame(random.normal(size=(30, 3)), columns=["MKT", "SMB", "HML"])
        returns = .001 + factors @ pd.Series([.7, .5, -.1], index=factors.columns)
        np.testing.assert_allclose(attribute_returns(returns, factors).params, [.001, .7, .5, -.1])
        a = [-1, -1, 1, 1]
        b = [-1, 1, -1, 1]
        frame = pd.DataFrame({"a": a, "clone": a, "third": a, "fourth": a,
                              "fifth": a, "b": b})
        scores, loadings, explained = feature_pca(frame, columns=tuple(frame))
        self.assertEqual(scores.shape, (4, 1))
        self.assertEqual(loadings.shape, (6, 1))
        self.assertAlmostEqual(explained.sum(), 5 / 6)

    def test_research_modules_have_no_prohibited_calls(self):
        root = Path(__file__).resolve().parents[1]
        banned = ("Get" + "OrderStr", "SetMsg" + "ToMain", "order_" + "stock",
                  "py" + "tdx", "moo" + "tdx", "Tdx" + "AiData", "ak" + "share", "ak_" + "cn")
        for file in ("risk_check.py", "factor_analysis.py", "position_sizing.py",
                     "impact_cost.py", "overfitting.py", "tdx_bars.py"):
            source = (root / file).read_text()
            for term in banned:
                self.assertNotIn(term, source, file)
