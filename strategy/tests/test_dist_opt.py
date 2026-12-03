import io
import math
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd
from scipy.stats import beta, chi2

from strategy import indicator_backtest, param_search, risk_check
from strategy.indicator_strategy import DEFAULT_SYMBOLS
from strategy.position_sizing import beta_half_kelly, dirichlet_weights, half_kelly_cap
from strategy.research_output import new_destination

from strategy.tests.test_risk_research import write_day


class DistributionTests(unittest.TestCase):
    def test_report_historical_default_and_student_tail(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            dates = pd.bdate_range("2025-01-01", periods=35)
            rng = np.random.default_rng(20261130)
            closes = np.round(1200 * np.cumprod(1 + rng.normal(0, .01, len(dates)))).astype(int)
            write_day(root, "sz", "000601", dates, closes)
            holdings = root / "holdings.csv"
            holdings.write_text("代码,名称,股数\n000601,甲,100\n", encoding="utf-8")
            report = risk_check.write_report(holdings, root, root / "output", samples=10)
            body = report.read_text()
            self.assertIn("报告默认采用历史模拟法", body)
            self.assertIn("样本不足，至少需要 251", body)
            self.assertIn("95% Student-t 的覆盖比历史法差", body)
            table = pd.read_csv(report.parent / "var_cvar.csv")
            for horizon in (1, 10):
                for level in (95, 99):
                    section = table[(table["期限（日）"] == horizon) & (table["置信度（%）"] == level)]
                    self.assertEqual(section["方法"].iloc[0], "历史模拟")
                    self.assertIn("参数法（正态）", section["方法"].tolist())
                    self.assertEqual("参数法（Student-t）" in section["方法"].tolist(), level == 99)
            student = table[table["方法"] == "参数法（Student-t）"]
            self.assertTrue((student["CVaR比例"] >= student["VaR比例"]).all())
            np.testing.assert_allclose(student["VaR金额（元）"], student["VaR比例"] * closes[-1])

    def test_kupiec_formula_and_causal_forecasts(self):
        expected_lr = 2 * (19 * math.log(.076 / .05) + 231 * math.log(.924 / .95))
        self.assertAlmostEqual(risk_check.kupiec(19, 250, .05), chi2.sf(expected_lr, 1))
        self.assertAlmostEqual(risk_check.kupiec(0, 20, .05), chi2.sf(-40 * math.log(.95), 1))
        sample = pd.Series(np.r_[np.linspace(-.02, .02, 250), -.5])
        with patch.object(risk_check, "student_fit", return_value=(5, 0, .01)) as fit:
            table = risk_check.rolling_coverage(sample)
        np.testing.assert_array_equal(fit.call_args.args[0], sample.iloc[:250])
        self.assertEqual(len(table), 6)
        self.assertTrue((table["违约次数"] == 1).all())

    def test_garch_distribution_forwarded(self):
        returns = pd.Series(np.tile([-.01, .01], 30))
        with patch.object(risk_check, "arch_model") as model:
            for dist in ("t", "skewt", "normal"):
                risk_check.next_day_volatility(returns, dist)
                self.assertEqual(model.call_args.kwargs["dist"], dist)
            risk_check.next_day_volatility(returns)
            self.assertEqual(model.call_args.kwargs["dist"], "t")
        with self.assertRaises(ValueError):
            risk_check.next_day_volatility(returns, "invalid")

    def test_beta_posterior_and_legacy_half_kelly(self):
        result = beta_half_kelly(5, 3, 3)
        self.assertAlmostEqual(result["posterior_mean"], .6)
        self.assertAlmostEqual(result["posterior_5pct"], beta.ppf(.05, 6, 4))
        self.assertAlmostEqual(result["posterior_95pct"], beta.ppf(.95, 6, 4))
        self.assertLessEqual(result["conservative_half_kelly"], result["half_kelly"])
        self.assertEqual(result["recommended"], result["conservative_half_kelly"])
        self.assertEqual(beta_half_kelly(1, 10, 1)["recommended"], 0)
        self.assertAlmostEqual(half_kelly_cap(.02, .1), .1)

    def test_dirichlet_rows_and_quantiles(self):
        draws = dirichlet_weights([.58, .42])
        self.assertTrue((draws >= 0).all())
        np.testing.assert_allclose(draws.sum(axis=1), 1)
        returns = pd.DataFrame(np.random.default_rng(20261130).normal(0, .01, (50, 2)),
                               columns=["000601", "000001"])
        weights = pd.DataFrame({"当前市值权重": [.58, .42], "风险平价": [.42, .58]},
                               index=returns.columns)
        first = risk_check.concentration_check(returns, weights, samples=32)
        pd.testing.assert_frame_equal(first, risk_check.concentration_check(returns, weights, samples=32))
        self.assertEqual(len(first), 10)
        self.assertTrue((first["5%分位"] <= first["95%分位"]).all())


class SearchTests(unittest.TestCase):
    def test_walk_forward_windows(self):
        windows = list(param_search.walk_forward("2025-01-01", "2026-03-31"))
        self.assertEqual(windows, [
            ("2023-01-01", "2024-12-31", "2025-01-01", "2025-12-31"),
            ("2024-01-01", "2025-12-31", "2026-01-01", "2026-03-31"),
        ])

    def test_pass_requires_both_positive_sharpe_and_dsr(self):
        gains = pd.Series([1.01, 1.03, 1.02, 1.05, 1.08])
        losses = 1 / gains
        with patch.object(param_search.overfitting, "deflated_sharpe_ratio", return_value=.949) as dsr:
            self.assertEqual(param_search.out_of_sample(gains, 15, .1)[-1], "未通过")
            self.assertEqual(dsr.call_args.kwargs["trials"], 15)
            dsr.return_value = .95
            self.assertEqual(param_search.out_of_sample(gains, 15, .1)[-1], "通过")
            self.assertEqual(param_search.out_of_sample(losses, 15, .1)[-1], "未通过")

    def test_cli_default_search_off(self):
        with TemporaryDirectory() as folder:
            args = ["indicator_backtest", "--output-dir", folder]
            with patch("sys.argv", args), patch.object(indicator_backtest, "read_day"), \
                    patch.object(indicator_backtest, "run") as run, \
                    patch.object(indicator_backtest, "write_summary"), \
                    patch.object(param_search, "search_report") as search, redirect_stdout(io.StringIO()):
                indicator_backtest.main()
            self.assertEqual(run.call_count, 3)
            search.assert_not_called()

    def test_search_reports_actual_calls_and_protects_outputs(self):
        dates = pd.bdate_range("2024-06-01", "2025-03-01")
        closes = 4 + .15 * np.sin(np.arange(len(dates)) / 3)
        bars = pd.DataFrame({"开盘": closes, "收盘": closes, "最高": closes, "最低": closes}, index=dates)

        def tiny_optimizer(count):
            def optimize(objective, bounds, **kwargs):
                self.assertEqual(kwargs["seed"], 20261130)
                for i in range(count):
                    objective([5 + i, 20, .05, .2])
            return optimize

        with TemporaryDirectory() as folder:
            root = Path(folder) / "strategy"
            old = root / "results" / "indicator_etf_2025_slippage_tick001"
            paper = root.parent / "paper"
            for path in (old, paper):
                path.mkdir(parents=True)
                (path / "sentinel").write_text("original")
            dest = root / "results" / "dist_opt_20261130" / "search"
            args = ["indicator_backtest", "--search", "--end", "2025-02-28",
                    "--output-dir", str(dest)]

            def checked_simulate(code, frame, start, end, params):
                self.assertLessEqual(frame.index.max(), pd.Timestamp(end))
                self.assertFalse(dest.exists())
                return indicator_backtest.simulate(code, frame, start, end, params)

            with patch("strategy.research_output.ROOT", root), patch("sys.argv", args), \
                    patch.object(indicator_backtest, "read_day", return_value=bars) as read, \
                    patch.object(param_search, "simulate", side_effect=checked_simulate), \
                    patch.object(param_search, "differential_evolution", side_effect=tiny_optimizer(2)), \
                    patch.object(param_search, "dual_annealing", side_effect=tiny_optimizer(3)), \
                    patch.object(param_search.overfitting, "deflated_sharpe_ratio", return_value=.9) as dsr, \
                    redirect_stdout(io.StringIO()):
                for protected in (old / "nested", paper / "nested"):
                    with self.assertRaises(ValueError):
                        new_destination(protected)
                indicator_backtest.main()
                with self.assertRaises(FileExistsError):
                    new_destination(dest)
            self.assertEqual(tuple(call.args[0] for call in read.call_args_list), DEFAULT_SYMBOLS)
            table = pd.read_csv(dest / "search.csv")
            self.assertEqual(table.groupby("方法")["试验次数N"].first().to_dict(),
                             {"DE": 2, "DA": 3, "默认": 1})
            self.assertEqual([call.kwargs["trials"] for call in dsr.call_args_list],
                             table.loc[table["DSR"].notna(), "试验次数N"].tolist())
            self.assertTrue(dsr.called)
            self.assertTrue((table["结果"] == "未通过").all())
            self.assertEqual({path.name for path in dest.iterdir()},
                             {"report.md", "search.csv", "beta_kelly.csv"})
            for path in (old, paper):
                self.assertEqual([item.name for item in path.iterdir()], ["sentinel"])
                self.assertEqual((path / "sentinel").read_text(), "original")

    def test_no_prohibited_symbols(self):
        root = Path(param_search.__file__).parent
        banned = ("py" + "tdx", "moo" + "tdx", "GetOrder" + "Str", "SetMsg" + "ToMain",
                  "order_" + "stock", "Tdx" + "AiData", "ak" + "share", "ak_" + "cn")
        for filename in ("param_search.py", "research_output.py", "test_dist_opt.py"):
            file = root / ("tests" if filename.startswith("test_") else "") / filename
            for symbol in banned:
                self.assertNotIn(symbol, file.read_text())
