import csv
import io
import json
import os
import struct
import subprocess
import sys
import tempfile
import textwrap
import unittest
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from datetime import date, datetime
from http.client import RemoteDisconnected
from pathlib import Path
from unittest.mock import Mock, patch

import pandas as pd

import screener as sc

NOW = datetime(2026, 11, 30, 15, 10, tzinfo=sc.BEIJING)
CONFIG = sc.ROOT / "weights.json"


def fixture(label, _interface=None, _params=None):
    if _interface == sc.FLOW_INTERFACES["ths"][1]:
        label = "flow_ths"
    return pd.read_csv(sc.ROOT / "fixtures" / f"{label}.csv", dtype=str)


def fake_run(output, fetch=fixture, **kwargs):
    with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
        return sc.run_screener(output, CONFIG, NOW, 20, fetch, pause=Mock(), fixture=True, **kwargs)


class ScreenerTest(unittest.TestCase):
    def test_filters_and_scores(self):
        tables = {label: fixture(label) for label, _, _ in sc.interfaces("20260930", "em")}
        filters, weights = sc.load_settings(CONFIG)
        counts = {}
        result = sc.screen(sc.prepare_spot(tables["spot"]), tables, NOW.date(), filters, weights, 20, counts,
                           flow_source="em")
        rows = result["rows"]
        self.assertEqual(counts, {
            "snapshot": 10, "invalidIdentity": 0, "duplicateIdentity": 0, "riskName": 2,
            "suspended": 1, "beijingExchange": 1, "missingListDate": 1, "tooNew": 1,
            "lowTurnover": 1, "eligible": 3,
        })
        self.assertEqual([row["key"] for row in rows], ["XSHG:600519", "XSHE:000001"])
        self.assertEqual(rows[0]["scores"], {**dict.fromkeys(sc.FACTORS, 100), "value": 75})
        self.assertEqual(rows[0]["total"], 95)
        self.assertEqual(rows[1]["pe"], -15)
        self.assertEqual(rows[1]["missing"], [])
        self.assertEqual(rows[1]["invalid"], ["pe"])
        self.assertEqual(rows[1]["scores"]["value"], 25)
        incomplete, = result["incomplete"]
        self.assertEqual(incomplete["key"], "XSHG:688001")
        self.assertEqual(incomplete["scores"], {"trend": 50, "momentum": 50, "value": 0})
        self.assertEqual(incomplete["missingFactors"], ["quality", "flow"])
        self.assertEqual(incomplete["missing"], [
            "returnYtd", "pe", "roe", "grossMargin", "profitYoy", "revenueYoy", "mainFlow5d",
        ])
        self.assertIsNone(incomplete["pe"])
        self.assertEqual(incomplete["invalid"], [])
        points = sc.percentile(pd.Series([30.0, 30.0, 10.0, None]))
        self.assertEqual(points.iloc[:3].tolist(), [75, 75, 0])
        self.assertTrue(pd.isna(points.iloc[3]))
        self.assertTrue(pd.isna(sc.percentile(pd.Series([None])).iloc[0]))

    def make_raw(self, root, metadata=True, flow=False, amount5d=False):
        day = root / "2026-11-30"
        attempt = "a" * 32
        raw = day / "raw" / attempt
        raw.mkdir(parents=True)
        prices = pd.DataFrame({
            "key": ["XSHG:600519", "XSHE:000001", "XSHG:688001"], "code": ["600519", "000001", "688001"],
            "market": ["sh", "sz", "sh"], "date": ["2026-11-27"] * 3,
            "open": [1470, 10, 60], "high": [1480, 11, 61], "low": [1460, 9, 59],
            "close": [1472.36, 10, 60], "volume": [1000] * 3, "stale": [False] * 3,
            "priceScaleGuessed": [False] * 3, "turnoverCny": [2e9, 1e9, 1e9],
            "changePct": [8, 2, 1], "return60d": [30, 20, 10], "returnYtd": [20, 15, 10],
        })
        if amount5d:
            prices["amount5d"] = [10e9, 2e9, None]
        prices.to_csv(raw / "tdx.csv", index=False, encoding="utf-8-sig")
        for label in ("sh_main", "sh_star", "sz", "financial"):
            table = fixture(label)
            if label == "sz":
                table.loc[table["A股代码"].eq("000001"), "A股上市日期"] = "1991-04-03"
            if label == "financial":
                table.loc[table["股票代码"].eq("000001"), "销售毛利率"] = None
            table.to_csv(raw / f"{label}.csv", index=False, encoding="utf-8-sig")
        if flow:
            fixture("flow_ths").to_csv(raw / "flow.csv", index=False, encoding="utf-8-sig")
        if metadata:
            run = day / "runs" / attempt / "run.json"
            sc.write_json(run, {"reportPeriod": "20260930", "dataDate": "2026-11-30", "sourceDates": {
                "price": "2026-11-27", "valuation": "2026-11-27", "financial": "2026-10-29", "flow": None,
            }, "status": "rate_limited"})
        return raw

    def test_from_raw_cli_offline_uses_baseline_tables_and_new_attempt(self):
        with tempfile.TemporaryDirectory() as temp, redirect_stdout(io.StringIO()):
            output = Path(temp)
            raw = self.make_raw(output, flow=True)
            with patch.object(sc, "configure_proxy") as connect, patch.object(sc, "no_http_retries") as network, \
                    patch.object(sc, "tdx_bridge_module") as tdx:
                self.assertEqual(sc.main(["--from-raw", str(raw), "--offline", "--output", str(output)]), 0)
                for mock in (connect, network, tdx):
                    mock.assert_not_called()
            pointer = json.loads((output / "latest.json").read_text())
            path = output / pointer["path"]
            run = json.loads(path.with_name("run.json").read_text())
            result = json.loads(path.read_text())
            self.assertNotEqual(path.parent.name, raw.name)
            self.assertEqual(run["fromRaw"], str(raw))
            self.assertEqual((run["dataDate"], run["reportPeriod"], run["reportPeriodSource"]),
                             ("2026-11-30", "20260930", "run.json"))
            self.assertEqual(run["sourceDates"]["price"], "2026-11-27")
            self.assertEqual(run["fundflowSource"], "off")
            self.assertEqual(run["status"], "success")
            self.assertEqual([entry["name"] for entry in run["interfaces"]],
                             [name for _, name, _ in sc.interfaces("20260930")[1:]])
            self.assertEqual(result["coverage"]["flow"], {"valid": 0, "candidates": 3})
            self.assertEqual(result["factorsDropped"], {"flow": "资金流未启用（默认 off）"})
            self.assertAlmostEqual(sum(result["weightsUsed"].values()), 1)
            row, bank = result["rows"]
            self.assertAlmostEqual(row["pe"], 1472.36 / 40)
            self.assertAlmostEqual(row["pb"], 1472.36 / 120)
            self.assertEqual(row["scores"]["quality"], 87.5)
            self.assertEqual(bank["code"], "000001")
            self.assertEqual(bank["scores"]["quality"], 0)
            self.assertEqual(bank["invalid"], ["pe", "pb"])
            self.assertIn("grossMargin", bank["missing"])
            excluded, = result["incomplete"]
            self.assertEqual(excluded["code"], "688001")
            self.assertEqual(excluded["missingFactors"], ["value", "quality"])
            self.assertEqual(set(excluded["scores"]), {"trend", "momentum"})
            for ranked in result["rows"]:
                self.assertEqual(set(ranked["scores"]), set(result["factorsUsed"]))
            with path.with_name("incomplete.csv").open(encoding="utf-8-sig", newline="") as source:
                self.assertEqual(next(csv.DictReader(source))["missingFactors"], "value|quality")
            self.assertEqual(run["incomplete"][0]["code"], "688001")

    def test_replay_ths_ratios_exact_approximate_and_net_fallback(self):
        for exact in (True, False):
            with self.subTest(exact=exact), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                raw = self.make_raw(root / "original", metadata=False, flow=True, amount5d=exact)
                fetch, setup = Mock(), Mock()
                self.assertEqual(fake_run(root, fetch, from_raw=raw, setup=setup, offline=True, fundflow_source="ths",
                                          pull=("flow", "financial")), 0)
                fetch.assert_not_called()
                setup.assert_not_called()
                day = root / "2026-11-27"
                run = json.loads((day / "run.json").read_text())
                result = json.loads((day / "top20.json").read_text())
                row, bank = result["rows"]
                candidate, = result["incomplete"]
                self.assertEqual(run["reportPeriod"], "20260930")
                self.assertEqual(run["reportPeriodSource"], "announcement-season")
                self.assertEqual(row["flowNetCny"], 123000000)
                self.assertAlmostEqual(row["flowRatio"], 123000000 / 10e9)
                self.assertEqual((bank["code"], bank["flowNetCny"]), ("000001", -45678000))
                self.assertAlmostEqual(bank["flowRatio"], -45678000 / (2e9 if exact else 5e9))
                self.assertEqual(candidate["flowNetCny"], 123.45)
                if exact:
                    self.assertIsNone(candidate["flowRatio"])
                    self.assertEqual(candidate["scores"]["flow"], 50)
                    self.assertEqual(run["flowBasis"], "ths-ratio-with-net-fallback")
                    self.assertNotIn("approximate", run)
                else:
                    self.assertAlmostEqual(candidate["flowRatio"], 123.45 / 5e9)
                    self.assertEqual(run["approximate"]["amount5d"], "turnoverCny×5")
                self.assertEqual(row["scores"]["flow"], 100)
                self.assertEqual(bank["scores"]["flow"], 0)

    def test_cache_hits_and_refresh_send_no_redundant_requests(self):
        with tempfile.TemporaryDirectory() as temp, redirect_stdout(io.StringIO()):
            root = Path(temp)
            fetch, pause, setup = Mock(side_effect=fixture), Mock(), Mock()
            def run(**options):
                return sc.run_screener(root, CONFIG, NOW, 20, fetch, pause=pause, setup=setup, **options)

            self.assertEqual(run(), 0)
            self.assertEqual((fetch.call_count, pause.call_count, setup.call_count), (5, 4, 1))
            fetch.reset_mock()
            pause.reset_mock()
            setup.reset_mock()
            self.assertEqual(run(offline=True), 0)
            for mock in (fetch, pause, setup):
                mock.assert_not_called()
            run_info = json.loads((root / "2026-11-30" / "run.json").read_text())
            self.assertTrue(all(entry["cached"] for entry in run_info["interfaces"]))
            cache = root / "cache"
            financial = list((cache / "stock_yjbb_em" / "20260930").glob("*.json"))
            self.assertEqual(len(financial), 1)
            self.assertEqual(json.loads(financial[0].read_text())["rows"], 3)
            listings = list((cache / "stock_info_sh_name_code" / "2026-11-30").glob("*.csv"))
            self.assertEqual(len(listings), 2)
            listings[0].unlink()
            self.assertEqual(run(), 0)
            fetch.assert_called_once()
            pause.assert_not_called()
            fetch.reset_mock()
            self.assertEqual(run(refresh=True), 0)
            self.assertEqual(fetch.call_count, 5)

    def test_tdx_snapshot_cache_uses_actual_trading_date(self):
        with self.tdx_fixture() as (root, _, _, market_fixture), redirect_stdout(io.StringIO()):
            bridge = sc.tdx_bridge_module()
            output = root / "tdx-cache"
            now = NOW.replace(day=27)
            with patch.object(bridge, "snapshot_all", wraps=bridge.snapshot_all) as snapshot:
                self.assertEqual(sc.run_screener(output, CONFIG, now, 20, market_fixture, pause=Mock(),
                                                 price_source="tdx"), 0)
                snapshot.assert_called_once()
            fetch, pause = Mock(), Mock()
            with patch.object(bridge, "snapshot_all") as snapshot:
                self.assertEqual(sc.run_screener(output, CONFIG, now, 20, fetch, pause=pause,
                                                 price_source="tdx", offline=True), 0)
                snapshot.assert_not_called()
                fetch.assert_not_called()
                pause.assert_not_called()
            run = json.loads((output / "2026-11-27" / "run.json").read_text())
            self.assertTrue(run["interfaces"][0]["cached"])
            self.assertEqual(run["sourceDates"]["price"], "2026-11-27")
            self.assertEqual(len(list((output / "cache" / "tdx.snapshot_all" / "2026-11-27").glob("*.csv"))), 1)

    def test_raw_pulls_only_explicit_missing_flow_and_can_reuse_its_cache(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            raw = self.make_raw(root / "original")
            fetch = Mock(side_effect=fixture)
            self.assertEqual(fake_run(root, fetch, from_raw=raw, fundflow_source="ths", pull=("flow", "financial")), 0)
            fetch.assert_called_once_with(*sc.FLOW_INTERFACES["ths"])
            fetch.reset_mock()
            self.assertEqual(fake_run(root, fetch, from_raw=raw, fundflow_source="ths", offline=True), 0)
            fetch.assert_not_called()
            run = json.loads((root / "2026-11-30" / "run.json").read_text())
            self.assertTrue(run["interfaces"][-1]["cached"])

    def test_required_price_missing_and_explicit_em_conflict(self):
        with tempfile.TemporaryDirectory() as temp, redirect_stderr(io.StringIO()) as errors:
            root = Path(temp)
            def no_price(label, *args):
                if label == "spot":
                    raise ConnectionError()
                return fixture(label, *args)
            fetch = Mock(side_effect=no_price)
            self.assertEqual(fake_run(root, fetch), 2)
            self.assertEqual([call.args[0] for call in fetch.call_args_list].count("spot"), 1)
            self.assertFalse((root / "latest.json").exists())
            fetch = Mock(return_value=pd.DataFrame({"其他列": [1]}))
            self.assertEqual(fake_run(root, fetch), 1)
            fetch.assert_called_once_with("spot", "stock_zh_a_spot_em", {})
            self.assertEqual(sc.main(["--eastmoney", "off", "--fundflow-source", "em"]), 1)
            self.assertIn("不能指定 --fundflow-source em", errors.getvalue())

    def test_cli_explicit_fundflow_sources_use_fixture_tables(self):
        with tempfile.TemporaryDirectory() as temp, redirect_stdout(io.StringIO()):
            for source, basis in (("em", "em-main-flow-ratio"), ("ths", "ths-net-percentile")):
                with self.subTest(source=source):
                    output = Path(temp) / source
                    self.assertEqual(sc.main(["--force", "--price-source", "akshare", "--fundflow-source", source,
                                              "--fixture-dir", str(sc.ROOT / "fixtures"), "--output", str(output)]), 0)
                    pointer = json.loads((output / "latest.json").read_text())
                    run = json.loads((output / pointer["path"]).with_name("run.json").read_text())
                    self.assertEqual((run["fundflowSource"], run["flowBasis"]), (source, basis))
                    self.assertIn("flow", run["factorsUsed"])
                    self.assertEqual(run["interfaces"][-1]["name"], sc.FLOW_INTERFACES[source][1])

    def test_weights_normalized(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "weights.json"
            config = json.loads(CONFIG.read_text())
            config["weights"] = {key: 10 * value for key, value in config["weights"].items()}
            path.write_text(json.dumps(config))
            _, weights = sc.load_settings(path)
            self.assertAlmostEqual(sum(weights.values()), 1)
            self.assertAlmostEqual(weights["trend"], 0.25)
            config["weights"]["flow"] = -1
            path.write_text(json.dumps(config))
            with self.assertRaises(sc.ScreenerError):
                sc.load_settings(path)

    def test_output_and_call_intervals(self):
        with tempfile.TemporaryDirectory() as temp, redirect_stdout(io.StringIO()):
            root = Path(temp)
            pause = Mock()
            fetch = Mock(side_effect=fixture)
            self.assertEqual(sc.run_screener(root, CONFIG, NOW, 2, fetch, pause=pause, fundflow_source="em"), 0)
            self.assertEqual(pause.call_count, 5)
            pause.assert_called_with(2)
            self.assertEqual([call.args for call in fetch.call_args_list], list(sc.interfaces("20260930", "em")))
            pointer = json.loads((root / "latest.json").read_text())
            result = json.loads((root / pointer["path"]).read_text())
            day = root / "2026-11-30"
            self.assertEqual(result, json.loads((day / "top2.json").read_text()))
            self.assertEqual(result["dataDate"], "2026-11-30")
            self.assertEqual(result["priceSource"], "akshare")
            self.assertEqual((result["fundflowSource"], result["flowBasis"]), ("em", "em-main-flow-ratio"))
            self.assertEqual(result["sourceDates"]["price"], "2026-11-30")
            self.assertEqual(result["disclaimer"], sc.DISCLAIMER)
            self.assertIn("generatedAt", result)
            self.assertEqual(list(result["rows"][0]), [*sc.FIELDS, "scores", "total", "missing", "invalid", "missingFactors"])
            self.assertEqual(len(result["rows"]), 2)
            path = day / "top2.csv"
            self.assertTrue(path.read_bytes().startswith(bytes.fromhex("efbbbf")))
            with path.open(encoding="utf-8-sig", newline="") as source:
                rows = list(csv.DictReader(source))
            self.assertEqual(rows[0]["code"], "600519")
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[1]["missing"], "|".join(result["rows"][1]["missing"]))
            self.assertEqual(rows[1]["invalid"], "pe")
            run = json.loads((day / "run.json").read_text())
            self.assertEqual(run["codeVersion"], sc.VERSION)
            self.assertTrue(run["success"])
            self.assertEqual([row["rows"] for row in run["interfaces"]], [10, 4, 1, 3, 3, 2])
            self.assertEqual(len(list((day / "raw").glob("*/*.csv"))), 6)

    @contextmanager
    def tdx_fixture(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            install = root / "tdx"
            daily = install / "vipdoc" / "sh" / "lday"
            daily.mkdir(parents=True)
            record = struct.Struct("<IIIIIfII")
            (daily / "sh600519.day").write_bytes(
                record.pack(20261126, 140000, 140001, 139999, 140000, 1e9, 4321, 0) +
                record.pack(20261127, 147230, 147250, 147200, 147236, 2e9, 5432, 0)
            )
            (daily / "sh510300.day").write_bytes(record.pack(20261127, 3000, 3010, 2990, 3000, 2e9, 5432, 0))
            for market, code, close in (("sh", "600002", 1000), ("sh", "688001", 6000), ("sz", "000001", 1000)):
                directory = install / "vipdoc" / market / "lday"
                directory.mkdir(parents=True, exist_ok=True)
                (directory / f"{market}{code}.day").write_bytes(
                    record.pack(20261127, close, close, close, close, 2e9, 5432, 0)
                )
            environment = {"TRADINGAGENTS_HOME": str(root), "TA_TDX_DIR": str(install),
                           "TA_TDX_TQCENTER": "", "TA_TDX_DLL": "", "TA_TDX_CACHE_DIR": str(root / "cache")}
            day = "2026-11-30"

            def market_fixture(label, *args):
                table = fixture(label, *args)
                if label == "sz":
                    table.loc[table["A股代码"].eq("000001"), "A股上市日期"] = "1991-04-03"
                return table

            with patch.dict(os.environ, environment):
                yield root, install, day, market_fixture

    def test_tdx_price_source_with_offline_valuation_and_no_akshare_price_fallback(self):
        with self.tdx_fixture() as (root, _, day, market_fixture):
            for choice in ("tdx", "auto", "akshare"):
                with self.subTest(choice=choice):
                    output = root / choice
                    fetch = Mock(side_effect=market_fixture)
                    self.assertEqual(fake_run(output, fetch, price_source=choice), 0)
                    path = output / day
                    result = json.loads((path / "top20.json").read_text())
                    run = json.loads((path / "run.json").read_text())
                    calls = [call.args for call in fetch.call_args_list]
                    self.assertEqual(result["priceSource"], "akshare" if choice == "akshare" else "tdx-local")
                    self.assertEqual(result["sourceDates"], run["sourceDates"])
                    if choice == "akshare":
                        self.assertEqual(calls, list(sc.interfaces("20260930")))
                        self.assertEqual(result["rows"][0]["marketCapSource"], "eastmoney-spot")
                    else:
                        self.assertEqual(calls, list(sc.interfaces("20260930"))[1:])
                        self.assertNotIn("stock_zh_a_spot_em", [interface for _, interface, _ in calls])
                        self.assertEqual(result["sourceDates"]["price"], "2026-11-27")
                        self.assertEqual(result["sourceDates"]["valuation"], "2026-11-27")
                        self.assertEqual(result["metaSource"], "exchange-list")
                        self.assertEqual(run["metaSource"], "exchange-list")
                        self.assertIn("tqcenter.py", run["metaSourceReason"])
                        rows = {row["key"]: row for row in result["rows"] + result["incomplete"]}
                        self.assertEqual(run["filterCounts"]["riskName"], 1)
                        self.assertNotIn("XSHG:600002", rows)
                        row = rows["XSHG:600519"]
                        self.assertEqual(row["close"], 1472.36)
                        self.assertAlmostEqual(row["changePct"], (147236 / 140000 - 1) * 100)
                        self.assertEqual(row["turnoverCny"], 2e9)
                        self.assertEqual(row["name"], "样例沪主板")
                        self.assertAlmostEqual(row["pe"], 1472.36 / (30 * 4 / 3))
                        self.assertAlmostEqual(row["pb"], 1472.36 / 120)
                        self.assertEqual((row["marketCap"], row["marketCapSource"], row["marketCapBasis"]),
                                         (None, "missing", "missing"))
                        sz = rows["XSHE:000001"]
                        self.assertEqual(sz["name"], "样例深主板")
                        self.assertEqual((sz["marketCap"], sz["marketCapSource"], sz["marketCapBasis"]),
                                         (2e10, "a-share-shares×close", "a-share-shares×close"))
                        self.assertAlmostEqual(sz["pe"], 10 / (-0.5 * 4 / 3))
                        self.assertEqual((sz["pb"], sz["invalid"]), (0, ["pe", "pb"]))
                        future = rows["XSHG:688001"]
                        self.assertEqual((future["pe"], future["pb"], future["invalid"]), (None, None, []))
                        self.assertTrue({"pe", "pb"} <= set(future["missing"]))
                        self.assertEqual(run["interfaces"][0]["name"], "tdx.snapshot_all")

                    self.assertEqual(run["eastmoney"], "on")
                    self.assert_default_flow_off(run, result, calls)

            empty = root / "empty" / "vipdoc" / "sh" / "lday"
            empty.mkdir(parents=True)
            with patch.dict(os.environ, {"TA_TDX_DIR": str(root / "empty")}):
                fetch = Mock(side_effect=fixture)
                self.assertEqual(fake_run(root / "empty-explicit", fetch, price_source="tdx"), 1)
                fetch.assert_not_called()
                self.assertEqual(fake_run(root / "empty-auto", fetch, price_source="auto"), 3)
                self.assertEqual([call.args for call in fetch.call_args_list], list(sc.interfaces("20260930")))
            with patch.dict(os.environ, {"TA_TDX_DIR": str(root / "missing")}):
                fetch = Mock(side_effect=fixture)
                self.assertEqual(fake_run(root / "missing-explicit", fetch, price_source="tdx"), 1)
                fetch.assert_not_called()
                self.assertEqual(fake_run(root / "missing-auto", fetch, price_source="auto"), 0)
                self.assertEqual([call.args for call in fetch.call_args_list], list(sc.interfaces("20260930")))

    def test_automatic_screening_rejects_stale_prices_before_ranking_and_freeze(self):
        with self.tdx_fixture() as (root, _, day, market_fixture):
            output = root / "automatic"
            fetch = Mock(side_effect=market_fixture)
            # 使用正式运行路径，确保测试不是被 fixture 条件意外短路。
            with patch("financial_archive.freeze") as freeze, redirect_stdout(io.StringIO()):
                result = sc.run_screener(output, CONFIG, NOW, 20, fetch, pause=Mock(),
                                         price_source="tdx", expected_price_date=day)
                freeze.assert_not_called()
            self.assertEqual(result, 1)
            fetch.assert_not_called()
            self.assertFalse((output / "latest.json").exists())
            self.assertEqual(list(output.rglob("top*.json")), [])
            self.assertEqual(list(output.rglob("financial-context.json")), [])
            run = json.loads((output / day / "run.json").read_text())
            self.assertEqual(run["sourceDates"]["price"], "2026-11-27")
            self.assertIn("已停止出榜和财报封存", run["message"])
            with patch("financial_archive.freeze", return_value="离线封存样例") as freeze, redirect_stdout(io.StringIO()):
                result = sc.run_screener(output, CONFIG, NOW.replace(day=27), 20, fetch, pause=Mock(),
                                         price_source="tdx", expected_price_date="2026-11-27")
                freeze.assert_called_once()
            self.assertEqual(result, 0)
            self.assertTrue((output / "latest.json").is_file())
            self.assertTrue((output / "2026-11-27" / "top20.json").is_file())

    def assert_default_flow_off(self, run, result, calls):
        for name in ("stock_fund_flow_individual_ths", "stock_fund_flow_individual_rank_em"):
            self.assertNotIn(name, [interface for _, interface, _ in calls])
            self.assertNotIn(name, [entry["name"] for entry in run["interfaces"]])
        for data in (run, result):
            self.assertEqual(data["fundflowSource"], "off")
            self.assertIsNone(data["sourceDates"]["flow"])
            self.assertIsNone(data["flowBasis"])
            self.assertEqual(data["status"], "success")
            self.assertEqual(data["degradedInterfaces"], [])
            self.assertEqual(data["factorsDropped"]["flow"], "资金流未启用（默认 off）")
            self.assertNotIn("flow", data["factorsUsed"])
            self.assertNotIn("flow", data["weightsUsed"])
            weight_sum = sum(data["weights"][key] for key in data["factorsUsed"])
            self.assertEqual(data["weightsUsed"], {key: data["weights"][key] / weight_sum for key in data["factorsUsed"]})

    def test_tdx_eastmoney_off_fetches_only_exchange_lists(self):
        with self.tdx_fixture() as (root, _, day, market_fixture):
            fetch = Mock(side_effect=market_fixture)
            with redirect_stdout(io.StringIO()):
                self.assertEqual(sc.main(["--force", "--price-source", "tdx", "--eastmoney", "off",
                                          "--fixture-dir", str(sc.ROOT / "fixtures"),
                                          "--output", str(root / "cli-off")]), 0)
            pause = Mock()
            with redirect_stdout(io.StringIO()):
                self.assertEqual(sc.run_screener(root / "off", CONFIG, NOW, 20, fetch, pause=pause,
                                                 price_source="tdx", eastmoney="off"), 0)
            self.assertEqual([call.args for call in fetch.call_args_list], list(sc.interfaces("20260930"))[1:4])
            self.assertEqual([call.args for call in pause.call_args_list], [(2,), (2,)])
            off = root / "off" / day
            run = json.loads((off / "run.json").read_text())
            self.assertEqual(run["eastmoney"], "off")
            self.assertTrue(all(run["sourceDates"][field] is None for field in ("financial", "valuation", "flow")))
            result = json.loads((off / "top20.json").read_text())
            self.assertEqual(result["factorsUsed"], ["momentum"])
            self.assertEqual(result["weightsUsed"], {"momentum": 1})
            self.assert_default_flow_off(run, result, [call.args for call in fetch.call_args_list])
            self.assertTrue(result["rows"])
            for row in result["rows"]:
                self.assertTrue({field for factor in ("value", "quality", "flow") for field in sc.FACTORS[factor]}
                                <= set(row["missing"]))
                self.assertEqual(set(row["scores"]), {"momentum"})

            fetch.reset_mock()
            output = root / "akshare-off"
            self.assertEqual(fake_run(output, fetch, price_source="akshare", eastmoney="off"), 0)
            self.assertEqual([call.args for call in fetch.call_args_list], list(sc.interfaces("20260930"))[:-1])
            run = json.loads((output / day / "run.json").read_text())
            result = json.loads((output / day / "top20.json").read_text())
            self.assert_default_flow_off(run, result, [call.args for call in fetch.call_args_list])

    def test_tdx_eastmoney_rate_limit_stops_without_retry(self):
        with self.tdx_fixture() as (root, _, _, _):
            for label in ("financial", "flow"):
                def limited(current, *args):
                    if current == label:
                        raise RemoteDisconnected()
                    return fixture(current, *args)

                fetch = Mock(side_effect=limited)
                output = root / f"limited-{label}"
                self.assertEqual(fake_run(output, fetch, price_source="tdx", fundflow_source="ths"), 3)
                self.assertEqual([call.args[0] for call in fetch.call_args_list],
                                 ["sh_main", "sh_star", "sz", "financial", "flow"])
                latest = json.loads((output / "latest.json").read_text())
                result = json.loads((output / latest["path"]).read_text())
                run = json.loads((output / latest["path"]).with_name("run.json").read_text())
                self.assertEqual(latest["status"], "degraded")
                self.assertEqual(run["status"], "degraded")
                self.assertEqual(run["degradedInterfaces"][0]["reason"], "rate_limited")
                self.assertEqual(result["factorsDropped"]["quality" if label == "financial" else label], "unavailable")
                self.assertAlmostEqual(sum(result["weightsUsed"].values()), 1)
                self.assertTrue(result["rows"])

    def test_tq_metadata_success_and_initialization_fallback(self):
        with self.tdx_fixture() as (root, install, day, market_fixture):
            plugin = install / "PYPlugins" / "user" / "tqcenter.py"
            plugin.parent.mkdir(parents=True)
            dll = plugin.parent.parent / "TPythClient.dll"
            machine = 0x8664 if struct.calcsize("P") == 8 else 0x14C
            dll.write_bytes(b"MZ" + bytes(58) + struct.pack("<I", 64) + b"PE\0\0" + struct.pack("<H", machine))
            marker = root / "forbidden-called"
            vendor = textwrap.dedent(f"""
                from pathlib import Path
                def get_stock_info_batch(symbols):
                    assert "600519.SH" in symbols
                    return {{"600519.SH": {{"Name": "TQ名称", "J_zgb": "125619.78", "IsSTGP": "0"}},
                            "000001.SZ": {{"name": "通达信", "IsSTGP": "1", "总股本(股)": 42}}}}
                def get_gb_info(stock_code, date_list, count):
                    assert stock_code in ("688001.SH", "600002.SH") and date_list == ["20261127"] and count == 1
                    return [{{"Date": 20261127, "Zgb": 256119392.0}}] if stock_code == "688001.SH" else []
                def order_stock():
                    Path({str(marker)!r}).touch()
                def GetOrderStr():
                    Path({str(marker)!r}).touch()
                def SetMsgToMain():
                    Path({str(marker)!r}).touch()
            """)
            for init, source in (("return True", "tq"),
                                 ("raise RuntimeError('synthetic private path')", "exchange-list")):
                plugin.write_text(vendor + f"\ndef initialize(strategy_path):\n    {init}\n", encoding="utf-8")
                output = root / f"plugin-{source}"
                fetch = Mock(side_effect=market_fixture)
                self.assertEqual(fake_run(output, fetch, price_source="tdx"), 0)
                self.assertEqual([call.args for call in fetch.call_args_list], list(sc.interfaces("20260930"))[1:])
                result = json.loads((output / day / "top20.json").read_text())
                run = json.loads((output / day / "run.json").read_text())
                self.assertEqual((run["metaSource"], result["metaSource"]), (source, source))
                row = next(row for row in result["rows"] if row["code"] == "600519")
                if source == "tq":
                    self.assertEqual((row["name"], row["marketCapSource"], row["marketCapBasis"]),
                                     ("TQ名称", "tq-stock-info", "total-shares×close"))
                    self.assertAlmostEqual(row["marketCap"], 125619.78 * 10000 * row["close"])
                    gb = next(row for row in result["incomplete"] if row["code"] == "688001")
                    self.assertEqual(gb["marketCapSource"], "tq-gb-info")
                    self.assertEqual(gb["marketCap"], 256119392.0 * gb["close"])
                    self.assertEqual(run["filterCounts"]["riskName"], 2)
                    self.assertIn("部分证券", run["metaSourceReason"])
                else:
                    self.assertEqual((row["name"], row["marketCapSource"]), ("样例沪主板", "missing"))
                    self.assertIn("初始化失败", run["metaSourceReason"])
                    self.assertNotIn("synthetic private path", json.dumps(run))
                    self.assertLessEqual(len(run["metaSourceReason"]), 200)
                self.assertFalse(marker.exists())

    def test_nonpositive_valuations_and_cross_exchange_score_ties(self):
        tables = {label: fixture(label) for label, _, _ in sc.interfaces("20260930", "em")}
        snapshot = tables["spot"]
        snapshot.loc[snapshot["代码"].eq("000001"), "市净率"] = "0"
        filters, weights = sc.load_settings(CONFIG)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            self.assertEqual(fake_run(root, lambda label, *_: tables[label], fundflow_source="em"), 0)
            pointer = json.loads((root / "latest.json").read_text())
            result = json.loads((root / pointer["path"]).read_text())
            deep = next(row for row in result["rows"] if row["code"] == "000001")
            self.assertEqual((deep["pe"], deep["pb"], deep["scores"]["value"]), (-15, 0, 0))
            self.assertEqual((deep["missing"], deep["invalid"]), ([], ["pe", "pb"]))
            with (root / pointer["dataDate"] / "top20.csv").open(encoding="utf-8-sig", newline="") as source:
                deep_csv = next(row for row in csv.DictReader(source) if row["code"] == "000001")
            self.assertEqual((float(deep_csv["pe"]), float(deep_csv["pb"])), (-15, 0))
            self.assertEqual((deep_csv["missing"], deep_csv["invalid"]), ("", "pe|pb"))

        # Equal factor inputs give equal totals. Use Shanghai first in the input to test the tie-break.
        spot = sc.prepare_spot(snapshot[snapshot["代码"].isin(["600519", "000001"])])
        for column in spot.columns.difference(["code", "name"]):
            spot[column] = spot[column].iloc[0]
        for label in ("financial", "flow"):
            tables[label] = tables[label].iloc[:0]
        rows = sc.screen(spot, tables, NOW.date(), filters, weights, 20, {}, flow_source="em")["rows"]
        self.assertEqual(rows[0]["total"], rows[1]["total"])
        self.assertEqual([row["key"] for row in rows], ["XSHE:000001", "XSHG:600519"])

    def test_first_matching_filter_with_duplicate_dataframe_indices(self):
        tables = {label: fixture(label) for label, _, _ in sc.interfaces("20260930")}
        spot = sc.prepare_spot(tables["spot"])
        spot.index = [0] * len(spot)
        # This ST stock would also fail the suspension and turnover checks.
        spot.loc[spot["code"].eq("600002"), "turnoverCny"] = 0
        spot = pd.concat([spot, spot.iloc[[0]]])
        filters, weights = sc.load_settings(CONFIG)
        counts = {}
        result = sc.screen(spot, tables, NOW.date(), filters, weights, 20, counts)
        self.assertEqual(len(result["rows"]) + len(result["incomplete"]), 3)
        self.assertEqual([counts[key] for key in ("duplicateIdentity", "riskName", "suspended", "lowTurnover")],
                         [1, 2, 1, 1])

    def test_rate_limit_stops_and_preserves_previous_result(self):
        http_error = RuntimeError("HTTP error")
        http_error.response = Mock(status_code=429)
        forbidden = RuntimeError("HTTP error")
        forbidden.response = Mock(status_code=403)
        for failure in (RemoteDisconnected(), ConnectionError(), http_error, forbidden,
                        json.JSONDecodeError("bad JSON", "", 0), pd.DataFrame()):
            with self.subTest(failure=type(failure).__name__), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                self.assertEqual(fake_run(root), 0)
                before = (root / "latest.json").read_bytes()
                def limited_list(label, *args):
                    if label == "sh_main":
                        if isinstance(failure, Exception):
                            raise failure
                        return failure
                    return fixture(label, *args)

                fetch = Mock(side_effect=limited_list)
                self.assertEqual(fake_run(root, fetch, refresh=True), 2)
                self.assertEqual([call.args[0] for call in fetch.call_args_list],
                                 ["spot", "sh_main", "sh_star", "sz", "financial"])
                self.assertEqual((root / "latest.json").read_bytes(), before)
                day = root / "2026-11-30"
                run = json.loads((day / "run.json").read_text())
                self.assertEqual(run["status"], "rate_limited")
                self.assertEqual(run["message"], sc.LIMIT_MESSAGE)
                self.assertFalse(run["success"])
                self.assertEqual(sorted(len(list(raw.glob("*.csv"))) for raw in (day / "raw").iterdir()), [4, 5])

    def test_akshare_pagination_no_http_retry(self):
        from akshare.utils import http
        from akshare import stock_zh_a_spot_em

        get_page = stock_zh_a_spot_em.__globals__["fetch_paginated_data"].__globals__["_get_page"]
        response = Mock(status_code=429)
        response.raise_for_status.side_effect = RemoteDisconnected()
        with patch.object(http, "request", return_value=response) as transport, sc.no_http_retries():
            with self.assertRaises(RemoteDisconnected):
                get_page("https://82.push2.eastmoney.com/api/qt/clist/get", {})
            transport.assert_called_once_with("get", "https://82.push2.eastmoney.com/api/qt/clist/get", params={})
            response.raise_for_status.assert_called_once()
            response.json.assert_not_called()

        response = Mock()
        response.json.return_value = {"data": {"total": 0, "diff": []}}
        with patch.object(http, "request", return_value=response) as transport, sc.no_http_retries():
            with self.assertRaisesRegex(sc.RateLimited, sc.LIMIT_MESSAGE):
                get_page("https://82.push2.eastmoney.com/api/qt/clist/get", {})
            transport.assert_called_once()

    def test_empty_trading_snapshot_skips_remaining_calls_even_if_forced(self):
        snapshot = fixture("spot")
        snapshot["成交额"] = 0
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            fetch = Mock(return_value=snapshot)
            self.assertEqual(fake_run(root, fetch), 0)
            fetch.assert_called_once()
            self.assertFalse((root / "latest.json").exists())
            run = json.loads((root / "2026-11-30" / "run.json").read_text())
            self.assertEqual(run["status"], "skipped")

    def test_proxy_modes_without_a_real_connection(self):
        env = {"INVEST_MODE": "local", "HTTP_PROXY": "unused", "https_proxy": "unused"}
        with patch.object(sc.os, "environ", env), patch.object(sc.socket, "create_connection") as connect:
            sc.configure_proxy()
            self.assertEqual(env, {"INVEST_MODE": "local"})
            connect.assert_not_called()
            env.update(INVEST_MODE="proxy")
            sc.configure_proxy()
            connect.assert_called_once_with(("127.0.0.1", 1080), timeout=1)
            self.assertEqual(env["HTTPS_PROXY"], "socks5h://127.0.0.1:1080")
            self.assertIn("localhost", env["NO_PROXY"])
            connect.side_effect = OSError()
            with self.assertRaisesRegex(sc.ScreenerError, "1080"):
                sc.configure_proxy()

    def test_child_proxy_setup_preserves_parent_environment(self):
        sentinels = {"INVEST_MODE": "proxy", "HTTP_PROXY": "parent-http", "https_proxy": "parent-https",
                     "NO_PROXY": "parent-example"}
        if os.name != "nt":
            sentinels["no_proxy"] = "another-parent-example"
        script = textwrap.dedent("""
            import os
            from unittest.mock import patch
            import screener

            with patch.object(screener.socket, "create_connection") as connect:
                screener.configure_proxy()
                connect.assert_called_once_with(("127.0.0.1", 1080), timeout=1)
            for key in ("ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "http_proxy", "https_proxy"):
                assert os.environ[key] == "socks5h://127.0.0.1:1080"
            expected = {"parent-example", "127.0.0.1", "localhost"}
            if os.name != "nt":
                expected.add("another-parent-example")
            assert set(os.environ["NO_PROXY"].split(",")) == expected
            assert os.environ["NO_PROXY"] == os.environ["no_proxy"]
        """)
        with patch.dict(os.environ, sentinels):
            before = dict(os.environ)
            subprocess.run([sys.executable, "-B", "-c", script], cwd=sc.ROOT, check=True)
            self.assertEqual(dict(os.environ), before)

    def test_trade_date_and_report_deadlines(self):
        with patch.object(sc, "load_calendar", return_value=["20261130"]) as calendar:
            sc.check_time(NOW, False)
            calendar.assert_called_once_with()
            calendar.reset_mock()
            for moment, expected in ((NOW.replace(minute=9), "15:10"), (NOW.replace(day=29), "非交易日")):
                with self.assertRaisesRegex(sc.SkipRun, expected):
                    sc.check_time(moment, False)
                sc.check_time(moment, True)
            sc.check_time(NOW, True)
            calendar.assert_not_called()
            calendar.return_value = ["20261127", "20261201"]
            with self.assertRaisesRegex(sc.SkipRun, "非交易日"):
                sc.check_time(NOW, False)
            calendar.return_value = ["20261126", "20261127"]
            with self.assertRaisesRegex(sc.ScreenerError, "交易日历未覆盖"):
                sc.check_time(NOW, False)
        for day, period in {
            date(2026, 4, 30): "20250930", date(2026, 5, 1): "20260331",
            date(2026, 8, 31): "20260331", date(2026, 9, 1): "20260630",
            date(2026, 10, 31): "20260630", date(2026, 11, 1): "20260930",
            date(2026, 12, 31): "20260930", date(2027, 1, 1): "20260930",
        }.items():
            with self.subTest(day=day):
                self.assertEqual(sc.report_period(day), period)


if __name__ == "__main__":
    unittest.main()
