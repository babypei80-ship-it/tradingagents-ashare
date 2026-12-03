import ast
from contextlib import closing, redirect_stderr, redirect_stdout
from dataclasses import asdict, replace
import io
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import pandas as pd

from strategy import indicator_backtest, paper_daily, tdxaidata_client
from strategy.indicator_strategy import Account, Parameters, fee, indicators, size_order, step
from strategy.tdx_bars import DAY_RECORD, market_for, read_day

CODE = "510300"
PARAMS = Parameters()


def day_bar(opening=10., low=9.9, *, gold=False, dead=False, filter_ok=True):
    return {"开盘": opening, "最低": low, "收盘": opening, "gold": gold, "dead": dead,
            "dif": 0.1, "dea": 0.05, "hist": 0.1, "rsi": 60., "filter_ok": filter_ok}


def write_day(root, code, days, closes, lows=None):
    market = market_for(code)
    path = root / market / "lday" / f"{market}{code}.day"
    path.parent.mkdir(parents=True, exist_ok=True)
    lows = closes if lows is None else lows
    path.write_bytes(b"".join(
        DAY_RECORD.pack(int(day.strftime("%Y%m%d")), close, close + 10, low, close,
                        1234.5, 10000, 99)
        for day, close, low in zip(days, closes, lows)
    ))
    return path


class MatchingTests(unittest.TestCase):
    def test_slippage_prices_and_fees(self):
        cases = (
            (PARAMS, 10.01, 9.99),
            (replace(PARAMS, slippage_per_share=0, slippage_pct=.01), 10.10, 9.90),
            (replace(PARAMS, slippage_pct=.01), 10.11, 9.89),
            (replace(PARAMS, slippage_pct=.0005), 10.02, 9.99),
            (replace(PARAMS, slippage_per_share=11), 21.00, 0.00),
        )
        for params, buy_price, sell_price in cases:
            with self.subTest(params=params):
                p = replace(params, commission=.001, stamp_duty_enabled=True)
                account = Account(p.initial_cash)
                step(account, "2025-02-03", {CODE: day_bar(gold=True)}, p)
                buys, _, _ = step(account, "2025-02-04", {CODE: day_bar(dead=True)}, p)
                sells, _, _ = step(account, "2025-02-05", {CODE: day_bar()}, p)
                buy, = buys
                sell, = sells
                shares = int(p.initial_cash * p.position_pct / (buy_price * 100)) * 100
                self.assertEqual((buy["shares"], sell["shares"]), (shares, shares))
                self.assertEqual((buy["price"], sell["price"]), (buy_price, sell_price))
                self.assertAlmostEqual(buy["fee"], max(5, buy_price * shares * .001))
                self.assertAlmostEqual(sell["fee"],
                                       max(5, sell_price * shares * .001) + sell_price * shares * .0005)

    def test_slippage_validation(self):
        for kwargs in ({"slippage_per_share": -.01}, {"slippage_pct": -.01}, {"slippage_pct": 1}):
            with self.subTest(kwargs=kwargs), self.assertRaisesRegex(ValueError, "滑点"):
                replace(PARAMS, **kwargs)

    def test_fee_and_stamp_duty(self):
        for amount, commission in ((1000, 5), (100000, 25)):
            self.assertEqual(fee(amount, PARAMS), commission)
            self.assertEqual(fee(amount, PARAMS, sell=True), commission)
            taxed = replace(PARAMS, stamp_duty_enabled=True)
            self.assertEqual(fee(amount, taxed), commission)
            self.assertEqual(fee(amount, taxed, sell=True), commission + amount * .0005)

    def test_lot_and_insufficient_cash_in_engine(self):
        self.assertEqual(size_order(10, 2499, 2500, PARAMS), 200)
        self.assertEqual(size_order(10, 1000, 1004, PARAMS), 0)
        p = replace(PARAMS, initial_cash=1000, position_pct=1)
        account = Account(p.initial_cash)
        step(account, "2025-02-03", {CODE: day_bar(gold=True)}, p)
        trades, _, _ = step(account, "2025-02-04", {CODE: day_bar()}, p)
        self.assertEqual(trades, [])
        self.assertEqual(account.cash, 1000)

    def test_t_plus_one_and_stop_priority(self):
        for opening, low, expected in ((9., 8.9, 8.99), (10., 9., 9.50)):
            with self.subTest(opening=opening):
                account = Account(PARAMS.initial_cash)
                step(account, "2025-02-03", {CODE: day_bar(gold=True)}, PARAMS)
                trades, _, signals = step(
                    account, "2025-02-04", {CODE: day_bar(low=8., dead=True)}, PARAMS)
                self.assertEqual([t["side"] for t in trades], ["买入"])
                self.assertEqual(trades[0]["shares"], 1900)
                self.assertEqual(account.positions[CODE]["stop"], 9.5095)
                self.assertIn("2025-02-03 金叉", trades[0]["reason"])
                self.assertEqual(signals[CODE]["side"], "卖出")
                trades, _, _ = step(
                    account, "2025-02-05", {CODE: day_bar(opening, low)}, PARAMS)
                self.assertEqual([t["side"] for t in trades], ["卖出"])
                self.assertIn("止损", trades[0]["reason"])
                self.assertEqual(trades[0]["price"], expected)

    def test_filter_controls_entry_and_next_open_exit(self):
        p = replace(PARAMS, filter_enabled=True)
        account = Account(p.initial_cash)
        step(account, "2025-02-03", {CODE: day_bar(gold=True, filter_ok=False)}, p)
        self.assertEqual(account.pending, {})
        step(account, "2025-02-04", {CODE: day_bar(gold=True)}, p)
        trades, _, _ = step(account, "2025-02-05", {CODE: day_bar(filter_ok=False)}, p)
        self.assertEqual([t["side"] for t in trades], ["买入"])
        trades, _, _ = step(account, "2025-02-06", {CODE: day_bar()}, p)
        self.assertIn("2025-02-05 过滤失效", trades[0]["reason"])
        self.assertEqual(trades[0]["price"], 9.99)

    def test_macd_and_wilder_rsi(self):
        p = replace(PARAMS, rsi_period=2, fast_ma=1, slow_ma=2)
        bars = pd.DataFrame({"收盘": [10., 12., 11., 12., 11.]})
        result = indicators(bars, p)
        self.assertAlmostEqual(result["rsi"].iloc[2], 100 * 2 / 3)
        self.assertAlmostEqual(result["rsi"].iloc[3], 80.)
        self.assertAlmostEqual(result["rsi"].iloc[4], 100 * 4 / 9)
        self.assertTrue(result["gold"].iloc[3])
        self.assertTrue(result["dead"].iloc[4])
        self.assertAlmostEqual(result["hist"].iloc[3], 2 * (result["dif"] - result["dea"]).iloc[3])


class OfflineWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.days = pd.bdate_range("2025-01-02", periods=23)
        write_day(self.root, CODE, self.days, [10000] * 20 + [11000, 11000, 10000],
                  [10000] * 20 + [11000, 9000, 10000])

    def test_day_file_format_sorting_and_missing(self):
        days = self.days[:2][::-1]
        path = write_day(self.root, "920001", days, [1012, 1003])
        self.assertEqual(path.stat().st_size, 64)
        frame = read_day("920001", self.root)
        self.assertEqual(frame.index[0], days[1])
        self.assertEqual(frame.iloc[0].to_dict(), {
            "开盘": 10.03, "最高": 10.13, "最低": 10.03, "收盘": 10.03,
            "成交额": 1234.5, "成交量": 10000.,
        })
        with self.assertLogs(level="ERROR"), self.assertRaises(FileNotFoundError):
            read_day("159915", self.root)
        path.write_bytes(path.read_bytes() + b"x")
        with self.assertRaisesRegex(ValueError, "记录长度"):
            read_day("920001", self.root)

    def test_cli_backtest_and_idempotent_paper(self):
        start, buy_day, stop_day = (stamp.date().isoformat() for stamp in self.days[-3:])
        output = self.root / "backtest"
        dest = self.root / "paper"
        shared = ["--symbol", CODE, "--vipdoc", str(self.root)]
        with redirect_stdout(io.StringIO()), patch("sys.argv", [
            "indicator_backtest", *shared, "--start", start, "--end", stop_day,
            "--output-dir", str(output),
        ]):
            indicator_backtest.main()
        metrics = json.loads((output / CODE / "metrics.json").read_text())
        self.assertEqual(metrics["trades"], 1)
        shares = 9000
        expected_nav = (100000 - 11.01 * shares * 1.00025 + 9.99 * shares * .99975) / 100000
        self.assertAlmostEqual(metrics["buy_hold"]["total_return"], expected_nav - 1)
        self.assertTrue((output / CODE / "equity.png").read_bytes().startswith(b"\x89PNG"))
        self.assertEqual(pd.read_csv(output / "summary.csv").loc[0, "buy_hold_total_return"],
                         metrics["buy_hold"]["total_return"])
        self.assertTrue((output / "summary.md").exists())

        with patch.object(paper_daily, "LEDGER_DIR", dest), redirect_stdout(io.StringIO()):
            def run(day):
                with patch("sys.argv", ["paper_daily", *shared, "--date", day]):
                    paper_daily.main()
            run(start)
            run(stop_day)
            files = ["ledger.sqlite", "trades.csv", "nav.csv", "positions.csv",
                     f"reports/{stop_day}.md"]
            before = [(dest / name).read_bytes() for name in files]
            run(stop_day)
            run(buy_day)
            self.assertEqual(before, [(dest / name).read_bytes() for name in files])
        with closing(sqlite3.connect(dest / "ledger.sqlite")) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 3)
        fills = pd.read_csv(dest / "trades.csv")
        self.assertEqual(fills["date"].to_list(), [buy_day, stop_day])
        pd.testing.assert_frame_equal(fills, pd.read_csv(output / CODE / "trades.csv"))
        pd.testing.assert_series_equal(pd.read_csv(dest / "nav.csv")["nav"],
                                       pd.read_csv(output / CODE / "equity.csv")["nav"])

    def test_paper_refuses_mismatched_slippage_without_writing(self):
        start, next_day = (stamp.date().isoformat() for stamp in self.days[-3:-1])
        frames = {CODE: read_day(CODE, self.root)}
        legacy = asdict(PARAMS)
        del legacy["slippage_per_share"], legacy["slippage_pct"]
        legacy["slippage"] = .01
        for label, parameters in (("legacy", legacy),
                                  ("different", asdict(replace(PARAMS, slippage_per_share=.02)))):
            with self.subTest(label=label):
                dest = self.root / label
                paper_daily.run(frames, start, PARAMS, dest)
                with closing(sqlite3.connect(dest / "ledger.sqlite")) as db, db:
                    db.execute("UPDATE settings SET value=? WHERE id=1",
                               (json.dumps({"symbols": [CODE], "parameters": parameters}),))
                before = {path: path.read_bytes() for path in dest.rglob("*") if path.is_file()}
                args = ["paper_daily", "--symbol", CODE, "--vipdoc", str(self.root), "--date", next_day]
                with patch.object(paper_daily, "LEDGER_DIR", dest), patch("sys.argv", args), \
                        redirect_stderr(io.StringIO()) as stderr, self.assertRaises(SystemExit) as error:
                    paper_daily.main()
                self.assertEqual(error.exception.code, 1)
                self.assertIn("已有账本是旧滑点口径，不要混用", stderr.getvalue())
                self.assertIn("改名归档", stderr.getvalue())
                self.assertEqual(before, {path: path.read_bytes()
                                          for path in dest.rglob("*") if path.is_file()})


class ClientTests(unittest.TestCase):
    def test_cache_force_usage_and_quota_hook(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        usage = root / "usage.tsv"
        usage.write_text(tdxaidata_client.HEADER, encoding="utf-8")
        runner = Mock(side_effect=[
            {"ok": True, "data": [123]},
            {"ok": False, "points_before": 100, "points_after": "99"},
            RuntimeError("stub"),
        ])
        quota = Mock()
        client = tdxaidata_client.Client(root / "cache", usage, runner=runner, quota_hook=quota)
        self.assertFalse(client.get_fund_flow(CODE)["cached"])
        content = usage.read_bytes()
        self.assertTrue(client.get_fund_flow(CODE)["cached"])
        self.assertEqual(runner.call_count, 1)
        self.assertEqual(usage.read_bytes(), content)
        quota.assert_not_called()
        self.assertFalse(client.get_fund_flow(CODE, force=True)["ok"])
        self.assertFalse(client.get_misc(CODE)["ok"])
        self.assertEqual(runner.call_count, 3)
        quota.assert_called_once_with()
        lines = usage.read_text().splitlines()
        self.assertEqual(lines[0] + "\n", tdxaidata_client.HEADER)
        self.assertEqual(len(lines), 4)
        for line in lines:
            self.assertEqual(line.count("\t"), 6)
        time, method, code, status, before, after, note = lines[1].split("\t")
        self.assertRegex(time, r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$")
        self.assertEqual((method, code, status, before, after),
                         ("get_exmin_data", "510300.SH", "成功", "未返回", "未返回"))
        self.assertIn("跳过", note)
        self.assertEqual(lines[2].split("\t")[3:6], ["失败", "100", "99"])

    def test_worker_command_uses_proxy_and_venv(self):
        request = {"method": "get_misc_data", "code": "510300.SH", "params": {}}
        completed = subprocess.CompletedProcess([], 0, stdout='{"ok": true}')
        with patch.object(tdxaidata_client.subprocess, "run", return_value=completed) as run:
            self.assertTrue(tdxaidata_client.run_worker(request)["ok"])
        command, = run.call_args.args
        self.assertEqual(command[:2], [str(tdxaidata_client.PROXY), str(tdxaidata_client.PYTHON)])
        self.assertEqual(json.loads(run.call_args.kwargs["input"]), request)

    def test_worker_native_and_sentiment_use_only_verified_read_methods(self):
        from types import SimpleNamespace
        import sys

        sample = "synthetic-placeholder"
        sdk = SimpleNamespace(tqs=Mock())
        sdk.tqs.get_bkjy_value.return_value = {"880201.SH": {"BK16": [42], "text": sample}}
        request = {"method": "get_bkjy_value", "code": "880201.SH", "params": {}}
        with patch.dict(sys.modules, {"tdxaidata": sdk}), patch.object(
                tdxaidata_client, "configure_native", return_value={sample}):
            reply = tdxaidata_client.fetch_in_worker(request)
        sdk.tqs.get_bkjy_value.assert_called_once_with(stock_list=["880201.SH"], field_list=["BK16"])
        self.assertNotIn(sample, json.dumps(reply))
        self.assertEqual(reply["data"]["880201.SH"]["BK16"], [42])

        def download(**kwargs):
            data = Path(sdk.__file__).parent / "data"
            data.mkdir()
            (data / "sentiment.json").write_text('{"text": "sample"}')
            return "downloaded"

        sdk.tqs.download_file.side_effect = download
        request = {"method": "download_file", "code": "510300.SH", "params": {"down_type": 3}}
        with patch.object(tdxaidata_client.importlib, "import_module", return_value=sdk), patch.object(
                tdxaidata_client, "configure_native") as native:
            reply = tdxaidata_client.fetch_in_worker(request)
        native.assert_not_called()
        sdk.tqs.download_file.assert_called_once_with(stock_code="510300.SH", down_type=3)
        self.assertEqual(reply, {"ok": True, "data": {"text": "sample"}})

    def test_forbidden_symbols_absent_from_new_modules(self):
        root = Path(indicator_backtest.__file__).parent
        forbidden = ("py" + "tdx", "moo" + "tdx", "GetOrder" + "Str", "SetMsg" + "ToMain",
                     "stock" + "_account", "query_stock_" + "orders", "query_stock_" + "positions",
                     "query_stock_" + "asset", "order_" + "stock", "cancel_order_" + "stock",
                     "send_" + "message", "exec_to_" + "tdx", "stock_zh_a_hist_" + "em",
                     "spot_" + "em", "ak_cn" + ".hist")
        for filename in ("tdx_bars.py", "indicator_strategy.py", "indicator_backtest.py",
                         "tdxaidata_client.py", "paper_daily.py"):
            source = (root / filename).read_text()
            ast.parse(source)
            for name in forbidden:
                self.assertNotIn(name, source, filename)
