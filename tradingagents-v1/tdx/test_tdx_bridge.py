import ast
from contextlib import redirect_stdout
from datetime import date, timedelta
import io
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import textwrap
import time
import unittest
from unittest.mock import patch

import tdx_bridge as bridge


def bar(day, close, amount=123456.0, volume=4321):
    return struct.pack("<IIIIIfII", day, close - 1, close + 2, close - 3, close, amount, volume, 0)


def pe_header(machine):
    return b"MZ" + bytes(58) + struct.pack("<I", 64) + b"PE\0\0" + struct.pack("<H", machine)


class BridgeTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.tdx = self.root / "install"
        self.home = self.root / "home"
        self.home.mkdir()
        environment = patch.dict(os.environ, {"TRADINGAGENTS_HOME": str(self.home)}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.config = bridge.load_config(self.tdx)
        self.marker = self.root / "forbidden-called"

    def dayfile(self, market, code, data):
        path = self.tdx / "vipdoc" / market / "lday" / f"{market}{code}.day"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def mock_tq(self, init="return True", sector_by_name=True):
        self.config.tqcenter.parent.mkdir(parents=True, exist_ok=True)
        signature = "name" if sector_by_name else ""
        sector = ('return [{"证券代码": "600519.SH", "证券名称": "贵州茅台", "extra": 2}]'
                  if sector_by_name else 'return [{"名称": "自选股", "id": "zxg"}]')
        src = f"""
            from pathlib import Path
            def initialize(strategy_path):
                assert Path(strategy_path).is_absolute()
                {init}
            def get_market_data(*args):
                return args
            def get_market_snapshot(code):
                return {{"ticker": code, "vendorPrice": 1472.36}}
            def get_market_snapshot_batch(codes):
                return [get_market_snapshot(code) for code in codes]
            def get_stock_info(code):
                return {{"code": code, "name": "平安银行"}}
            def get_stock_info_batch(codes):
                return [get_stock_info(code) for code in codes]
            def get_financial_data(code, fields=None):
                return {{"symbol": code, "requested": fields, "EPS": 8, "vendorMissing": float("nan")}}
            def get_financial_data_by_date(*args):
                return args
            def get_sector_list():
                print("模拟插件输出")
                return {{"板块": ["自选股"], "extra": 1}}
            def get_user_sector({signature}):
                {sector}
            def get_stock_list_in_sector(sector):
                assert sector == "zxg"
                return {{"XSHE:000001": {{"extra": 1}}}}
            def get_stock_list(*args):
                return args
            def get_trading_dates(*args):
                return args
            def GetOrderStr():
                Path({str(self.marker)!r}).touch()
            def SetMsgToMain():
                Path({str(self.marker)!r}).touch()
            def order_stock():
                Path({str(self.marker)!r}).touch()
            def BUY_stock():
                Path({str(self.marker)!r}).touch()
            def someTRADE():
                Path({str(self.marker)!r}).touch()
        """
        self.config.tqcenter.write_text(textwrap.dedent(src), encoding="utf-8")
        self.config.dll.write_bytes(pe_header(0x8664 if struct.calcsize("P") == 8 else 0x14C))

    def cli(self, *args):
        output = io.StringIO()
        with redirect_stdout(output):
            result = bridge.main([*args, "--tdx-dir", str(self.tdx)])
        payload, = output.getvalue().splitlines()
        return result, json.loads(payload)

    def fake_daily(self):
        last = date(2026, 11, 27)
        start = last - timedelta(days=1289)
        dates = [int((start + timedelta(days=i)).strftime("%Y%m%d")) for i in range(1290)]
        normal = b"".join(bar(day, 147236 - 1289 + i) for i, day in enumerate(dates))
        self.dayfile("sh", "600519", normal + bar(20261131, 100) + bytes(32)
                     + struct.pack("<IIIIIfII", 20261128, 10, 2, 8, 10, 1, 1, 0) + b"tail")
        self.dayfile("sz", "000001", bar(20251128, 1001) + bar(20261127, 1002))
        self.dayfile("sh", "510300", bar(20261127, 3840))
        self.dayfile("sh", "113001", bar(20261127, 120123))
        self.dayfile("sz", "399001", bar(20261127, 987654))
        self.dayfile("sh", "000001", bar(20261127, 321234))
        self.dayfile("sh", "601398", bar(20261126, 601))
        self.dayfile("bj", "920001", bar(20261127, 1100))
        self.dayfile("sh", "990001", bar(20261127, 1000))
        self.dayfile("sh", "600000", bytes(32))

    def test_daily_scales_and_anomalies(self):
        self.fake_daily()
        for symbol in ("600519", "600519.SH", "sh600519", "XSHG:600519"):
            payload = bridge.daily(self.config, symbol)
            self.assertEqual((len(payload["bars"]), payload["skippedRecords"]), (1290, 4))
            self.assertEqual(payload["dataDate"], "2026-11-27")
            self.assertEqual(payload["bars"][-1], {
                "date": "2026-11-27", "open": 1472.35, "high": 1472.38, "low": 1472.33,
                "close": 1472.36, "volume": 4321, "amount": 123456.0,
            })
        for symbol, close in (("000001", 10.02), ("510300", 3.84), ("sh113001", 120.123),
                              ("sz399001", 9876.54), ("000001.SH", 3212.34), ("920001", 11)):
            self.assertEqual(bridge.daily(self.config, symbol)["bars"][-1]["close"], close)
        self.assertTrue(bridge.daily(self.config, "990001.SH")["priceScaleGuessed"])
        status, payload = self.cli("daily", "600519", "--days", "2")
        self.assertEqual((status, len(payload["bars"])), (0, 2))
        self.assertEqual(self.cli("daily", "600519", "--days", "0")[0], 2)
        self.assertEqual(self.cli("daily", "../600519")[0], 2)
        self.assertEqual(self.cli("daily", "600520")[0], 1)

    def test_market_snapshot_and_tie(self):
        self.fake_daily()
        self.assertEqual(self.cli("list-markets")[1]["markets"], ["sh", "sz", "bj"])
        status, snapshot = self.cli("snapshot-all", "--markets", "sh,sz")
        self.assertEqual(status, 0)
        self.assertEqual(snapshot["dataDate"], "2026-11-27")
        self.assertEqual(snapshot["laggingCount"], 1)
        self.assertEqual(snapshot["skippedRecords"], 5)
        self.assertEqual(snapshot["unreadableFiles"], 1)
        by_key = {record["key"]: record for record in snapshot["rows"]}
        last = by_key["XSHG:600519"]
        self.assertAlmostEqual(last["return60d"], (147236 / (147236 - 60) - 1) * 100)
        self.assertAlmostEqual(last["returnYtd"], (147236 / (147236 - 331) - 1) * 100)
        self.assertEqual(last["amount"], 123456.0)
        self.assertEqual(last["amount5d"], 123456.0 * 5)
        self.assertIsNone(by_key["XSHE:399001"]["amount5d"])
        self.assertIsNone(by_key["XSHE:399001"]["return60d"])
        self.dayfile("sh", "600515", bar(20261129, 1001))
        self.dayfile("sh", "600519", bar(20261127, 1001))
        tie = bridge.snapshot_all(self.config, ["sh"], stocks_only=True)
        self.assertEqual(tie["dataDate"], "2026-11-29")
        self.assertEqual(tie["laggingCount"], 2)
        self.assertEqual(self.cli("snapshot-all", "--markets", "zz")[0], 2)

    def test_config_priority_and_pe_check_without_import(self):
        (self.home / "tdx.json").write_text(json.dumps({"tdxDir": str(self.tdx)}), encoding="utf-8")
        self.assertEqual(bridge.load_config().directory, self.tdx)
        with patch.dict(os.environ, {"TA_TDX_DIR": str(self.root / "env")}):
            self.assertEqual(bridge.load_config().directory, self.root / "env")
            self.assertEqual(bridge.load_config(self.tdx).directory, self.tdx)
        self.assertEqual(self.cli("tq-check")[0], 1)
        self.mock_tq()
        self.config.tqcenter.write_text("raise RuntimeError('must not import')", encoding="utf-8")
        bits = struct.calcsize("P") * 8
        for machine, dll_bits in ((0x14C, 32), (0x8664, 64), (0xAA64, 64)):
            custom = self.root / f"{machine}.dll"
            custom.write_bytes(pe_header(machine))
            status, result = self.cli("tq-check", "--dll", str(custom))
            if dll_bits == bits and (machine != 0xAA64 or sys.platform != "win32"):
                self.assertEqual((status, result["dllBits"]), (0, bits))
            else:
                self.assertEqual(status, 1)
                if dll_bits != bits:
                    self.assertIn(f"DLL 是 {dll_bits} 位，当前 Python 是 {bits} 位", result["error"])
        self.config.dll.write_bytes(b"MZ")
        self.assertIn("PE 文件头无效", self.cli("tq-check")[1]["error"])
        self.config.dll.unlink()
        self.assertIn("未找到通达信插件 TPythClient.dll", self.cli("tq-check")[1]["error"])

    def test_read_only_tq_and_conversions(self):
        self.mock_tq()
        client = bridge.load_tq(self.config)
        self.assertEqual(set(dir(client)), set(bridge.ALLOWED_FUNCTIONS))
        self.assertFalse(hasattr(client, "__getattr__"))
        self.assertFalse(hasattr(client, "module"))
        for name in (*bridge.FORBIDDEN_NAMES, "order_stock", "BUY_stock", "someTRADE"):
            self.assertFalse(hasattr(client, name))
        self.assertTrue(client.initialize())
        self.assertEqual(self.cli("tq-snapshot", "600519")[1]["data"]["vendorPrice"], 1472.36)
        self.assertEqual(len(self.cli("tq-snapshot", "600519", "000001")[1]["data"]), 2)
        self.assertEqual(self.cli("tq-financial", "600519", "--fields", "EPS")[1]["data"], {
            "symbol": "600519.SH", "requested": ["EPS"], "EPS": 8, "vendorMissing": None,
        })
        self.assertEqual(self.cli("tq-sectors")[1]["data"], {"板块": ["自选股"], "extra": 1})
        self.assertEqual(self.cli("tq-user-sector")[1]["items"], [{
            "key": "XSHG:600519", "name": "贵州茅台",
            "raw": {"证券代码": "600519.SH", "证券名称": "贵州茅台", "extra": 2},
        }])
        self.mock_tq(sector_by_name=False)
        self.assertEqual(self.cli("tq-user-sector")[1]["items"], [{
            "key": "XSHE:000001", "name": "平安银行", "raw": {"extra": 1},
        }])
        self.assertIn("已存在但未封装", (self.config.cache / "bridge.log").read_text(encoding="utf-8"))
        self.assertFalse(self.marker.exists())
        self.assertFalse((self.config.tqcenter.parent / "__pycache__").exists())
        with patch.dict(os.environ, {"TA_TDX_CACHE_DIR": str(self.tdx / "no-log")}):
            with self.assertLogs(bridge.LOG, "WARNING"):
                bridge.load_tq(bridge.load_config(self.tdx))
        self.assertFalse((self.tdx / "no-log").exists())

    def test_dataframe_preserves_vendor_columns_and_index(self):
        try:
            import pandas as pd
        except ImportError:
            self.skipTest("pandas is optional")
        frame = pd.DataFrame({"vendorLabel": ["贵州茅台"], "extra": [pd.NA]},
                             index=pd.Index(["600519.SH"], name="code"))
        self.assertEqual(bridge.plain(frame), [{"code": "600519.SH", "vendorLabel": "贵州茅台", "extra": None}])
        items = list(bridge.sector_items({"stock_code": ["600519.SH", 1], "stock_name": ["贵州茅台", "平安银行"]}))
        self.assertEqual([(item["key"], item["name"]) for item in items],
                         [("XSHG:600519", "贵州茅台"), ("XSHE:000001", "平安银行")])

    def test_client_unavailable_or_times_out(self):
        for init in ('raise RuntimeError("not logged in")', 'return False', 'return {"success": False}'):
            self.mock_tq(init)
            status, payload = self.cli("tq-sectors")
            self.assertEqual(status, 1)
            self.assertIn(bridge.LOGIN_HINT, payload["error"])
        self.mock_tq('import time; time.sleep(5)')
        proc = subprocess.run(
            [sys.executable, "-B", bridge.__file__, "--tdx-dir", str(self.tdx), "tq-sectors", "--timeout", ".05"],
            capture_output=True, encoding="utf-8", timeout=3,
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("通达信插件调用超时", json.loads(proc.stdout)["error"])
        self.assertFalse(self.marker.exists())

    def test_stock_meta_whitelist_unit_normalization_and_return_shapes(self):
        import pandas as pd

        self.mock_tq()
        keys = ["XSHG:600519", "XSHE:000001"]
        values = [
            [{"Code": "600519.SH", "stock_name": "上海样例", "zgb": 300, "ZGBUnit": "万股"},
             {"代码": 1, "简称": "深圳样例", "totalCapital": "12,000股"}],
            {"600519.SH": {"证券简称": "上海样例", "总股本（万股）": "300"},
             "000001.SZ": {"名称": "深圳样例", "total_share": 12000}},
            pd.DataFrame({"Name": ["上海样例", "深圳样例"], "TotalShare": [300, 1.2],
                          "share_unit": ["万股", "万股"]},
                         index=pd.Index(["600519.SH", "000001.SZ"])),
            {"stock_code": ["600519.SH", 1], "stock_name": ["上海样例", "深圳样例"],
             "total_share": ["300万股", 12000]},
        ]
        for value in values:
            with self.subTest(shape=type(value).__name__), patch.object(
                bridge.TdxReadOnly, "get_stock_info_batch", return_value=value
            ) as query:
                self.assertEqual(bridge.stock_meta(self.config, keys), {
                    keys[0]: {"name": "上海样例", "totalShares": 3000000, "isRisk": False, "shareSource": "tq-stock-info"},
                    keys[1]: {"name": "深圳样例", "totalShares": 12000, "isRisk": False, "shareSource": "tq-stock-info"},
                })
                query.assert_called_once_with(["600519.SH", "000001.SZ"])
        with patch.object(bridge.TdxReadOnly, "get_stock_info_batch", side_effect=AttributeError):
            self.assertEqual(bridge.stock_meta(self.config, keys)[keys[1]]["name"], "平安银行")
        self.assertEqual(dict(bridge.stock_meta_rows({"Code": "000001", "Name": "深圳样例", "zgb": 300,
                                                     "unit": "未知"}))[keys[1]]["totalShares"], None)
        self.assertFalse(self.marker.exists())
        self.assertFalse((self.config.tqcenter.parent / "__pycache__").exists())

    def test_official_tq_class_gets_stock_info_and_fills_share_capital(self):
        self.mock_tq()
        self.config.tqcenter.write_text(textwrap.dedent(f"""
            from pathlib import Path
            class tq:
                @classmethod
                def initialize(cls, strategy_path):
                    assert strategy_path in ({str(Path(bridge.__file__).resolve())!r}, "/tmp/strategy.py")
                    return True
                @classmethod
                def get_stock_info_batch(cls, stock_list=[], field_list=[], return_df=False):
                    assert stock_list == ["600519.SH", "000001.SZ", "920001.BJ"]
                    assert not return_df
                    return {{
                        "600519.SH": {{"Name": "贵州茅台", "J_zgb": "125619.78", "ActiveCapital": "100",
                                       "IsSTGP": "0", "IsQuitGP": "0", "HSStockKind": "1"}},
                        "000001.SZ": {{"Name": "平安银行", "J_zgb": "", "IsSTGP": "1"}},
                    }}
                @classmethod
                def get_gb_info(cls, stock_code, date_list, count):
                    assert stock_code in ("000001.SZ", "920001.BJ")
                    assert date_list == ["20261127"] and count == 1
                    return [{{"Date": 20261126, "Zgb": 1}}, {{"Date": 20261127, "Zgb": 256119392.0, "Ltgb": 50}}]
                @classmethod
                def GetOrderStr(cls):
                    Path({str(self.marker)!r}).touch()
                @classmethod
                def SetMsgToMain(cls):
                    Path({str(self.marker)!r}).touch()
                @classmethod
                def order_stock(cls):
                    Path({str(self.marker)!r}).touch()
            """), encoding="utf-8")
        client = bridge.load_tq(self.config)
        self.assertTrue(client.initialize("/tmp/strategy.py"))
        self.assertEqual(set(dir(client)), set(bridge.ALLOWED_FUNCTIONS))
        for name in ("tq", "module", "__getattr__", "GetOrderStr", "SetMsgToMain", "order_stock"):
            self.assertFalse(hasattr(client, name))
        keys = ["XSHG:600519", "XSHE:000001", "XBSE:920001"]
        meta = bridge.stock_meta(self.config, keys, market_date="2026-11-27")
        self.assertAlmostEqual(meta[keys[0]]["totalShares"] * 1472.36, 125619.78 * 10000 * 1472.36)
        self.assertEqual(meta[keys[0]]["shareSource"], "tq-stock-info")
        self.assertEqual(meta[keys[1]], {"name": "平安银行", "totalShares": 256119392.0,
                                        "isRisk": True, "shareSource": "tq-gb-info"})
        self.assertEqual(meta[keys[2]]["shareSource"], "tq-gb-info")
        self.assertFalse(self.marker.exists())

    def test_share_capital_fallback_is_bounded_and_uses_session_timeout(self):
        self.mock_tq()
        keys = [f"XSHE:{number:06}" for number in range(1, 303)]
        with patch.object(bridge.TdxReadOnly, "get_stock_info_batch", return_value={}), patch.object(
            bridge.TdxReadOnly, "get_gb_info", return_value=[{"Date": 20261127, "Zgb": 123}]
        ) as query:
            result = bridge.stock_meta(self.config, keys, market_date="2026-11-27")
            self.assertEqual(query.call_count, 300)
            self.assertEqual(set(result), set(keys[:300]))
        with patch.object(bridge.TdxReadOnly, "get_gb_info", side_effect=lambda *_: time.sleep(0.2)) as query:
            with self.assertRaisesRegex(bridge.StockMetaError, "超时"):
                bridge.stock_meta(self.config, keys[:2], timeout=0.05, market_date="2026-11-27")
            query.assert_called_once()
        self.assertFalse(self.marker.exists())

    def test_stock_meta_reports_sanitized_failures_and_timeout(self):
        keys = ["XSHG:600519"]
        with self.assertRaisesRegex(bridge.StockMetaError, r"未找到.*tqcenter\.py"):
            bridge.stock_meta(self.config, keys)
        for init, reason in [('raise RuntimeError("private details")', "初始化失败"),
                             ("return False", "登录"), ("import time; time.sleep(0.2)", "超时")]:
            self.mock_tq(init)
            with self.assertRaisesRegex(bridge.StockMetaError, reason) as failure:
                bridge.stock_meta(self.config, keys, timeout=0.1)
            self.assertNotIn("private details", str(failure.exception))
        self.assertFalse(self.marker.exists())

    def test_source_has_no_forbidden_access_or_vendor_writes(self):
        source = Path(bridge.__file__).read_text(encoding="utf-8")
        tree = ast.parse(source)
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute):
                self.assertIsNone(bridge.FORBIDDEN_PATTERN.search(node.attr))
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                self.assertIsNone(bridge.FORBIDDEN_PATTERN.search(node.func.id))
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "open":
                mode = node.args[0]
                self.assertIsInstance(mode, ast.Constant)
                if mode.value != "rb":
                    self.assertEqual(ast.unparse(node.func.value), "path")
                    logging_node = next(part for part in tree.body if getattr(part, "name", "") == "log_unwrapped")
                    self.assertIn(node, list(ast.walk(logging_node)))
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                names = [node.module] if isinstance(node, ast.ImportFrom) else [alias.name for alias in node.names]
                self.assertFalse({"pytdx", "mootdx"}.intersection(name.split(".")[0] for name in names if name))

    def bridge_process(self, *args, requests=None):
        return subprocess.run([sys.executable, "-B", bridge.__file__, *args, "--tdx-dir", str(self.tdx)],
                              input=requests, capture_output=True, encoding="utf-8", timeout=5)

    def test_serve_retries_initialize_only_and_keeps_import_and_queries_on_one_thread(self):
        self.mock_tq()
        with self.config.tqcenter.open("a", encoding="utf-8") as plugin:
            plugin.write(textwrap.dedent(f"""
                import atexit
                from threading import get_ident
                atexit.register(lambda: print("模拟插件退出"))
                thread_id = get_ident()
                marker = Path({str(self.root / "initialize")!r})
                def initialize(strategy_path):
                    assert get_ident() == thread_id
                    print("模拟初始化")
                    if not marker.exists():
                        marker.touch()
                        return False
                    return True
                def get_market_snapshot(code):
                    assert get_ident() == thread_id
                    print("模拟快照")
                    os_data = "模拟原生输出\\n".encode("utf-8")
                    import os
                    os.write(1, os_data)
                    return {{"Now": 10, "LastClose": 9}}
            """))
        requests = [{"id": 1, "op": "ping"}, {"id": 2, "op": bridge.FORBIDDEN_NAMES[0]},
                    {"id": 3, "op": "snapshot", "codes": ["600000"]},
                    {"id": 4, "op": "snapshot", "codes": ["600000"]},
                    {"id": 5, "op": "snapshot", "codes": ["600000", "510300"]},
                    {"op": "exit"}, {"id": 6, "op": "ping"}]
        completed = self.bridge_process("tq-serve", requests="\n".join(map(json.dumps, requests)) + "\n")
        self.assertEqual(completed.returncode, 0, completed.stderr)
        lines = completed.stdout.splitlines()
        self.assertTrue(all(line.startswith(bridge.JSON_PREFIX) for line in lines))
        rows = [json.loads(line[len(bridge.JSON_PREFIX):]) for line in lines]
        self.assertEqual([row["id"] for row in rows], [1, 2, 3, 4, 5])
        self.assertTrue(all(row["elapsedMs"] >= 0 for row in rows))
        self.assertTrue(rows[0]["ok"])
        self.assertIn("error", rows[1])
        self.assertIn("error", rows[2])
        self.assertEqual(rows[3]["data"]["Now"], 10)
        self.assertEqual(len(rows[4]["data"]), 2)
        self.assertEqual(completed.stderr.count("模拟初始化"), 2)
        self.assertIn("模拟原生输出", completed.stderr)
        self.assertIn("模拟插件退出", completed.stderr)
        self.assertFalse(self.marker.exists())

    def test_serve_times_out_and_exits_without_reading_another_request(self):
        self.mock_tq(init="__import__('time').sleep(2)")
        request = '{"id":1,"op":"snapshot","codes":["600000"]}\n{"id":2,"op":"ping"}\n'
        completed = self.bridge_process("tq-serve", "--timeout", "0.05", requests=request)
        self.assertEqual(completed.returncode, 1)
        line, = completed.stdout.splitlines()
        payload = json.loads(line.removeprefix(bridge.JSON_PREFIX))
        self.assertEqual(payload["id"], 1)
        self.assertEqual(payload["errorCode"], "timeout")
        self.assertLess(payload["elapsedMs"], 1000)

    def test_diagnose_reports_stages_fields_and_redacted_python_and_native_output(self):
        self.mock_tq()
        with self.config.tqcenter.open("a", encoding="utf-8") as plugin:
            plugin.write(textwrap.dedent("""
                import atexit, os, sys
                atexit.register(lambda: print("模拟插件退出"))
                def get_market_snapshot_batch(codes):
                    print("password='fake password' key=private-key")
                    for index in range(6):
                        print("长" * 180, file=sys.stderr)
                    os.write(2, b"token=fake-token\\n")
                    return {codes[0]: {"Now": 17}, codes[1]: {"LastClose": 15}}
            """))
        completed = self.bridge_process("tq-diagnose", "000601", "510300", "--json-prefix")
        self.assertEqual(completed.returncode, 0, completed.stderr)
        line, = completed.stdout.splitlines()
        self.assertTrue(line.startswith(bridge.JSON_PREFIX))
        result = json.loads(line.removeprefix(bridge.JSON_PREFIX))
        self.assertEqual(set(result["phasesMs"]), {"tqCheck", "import", "initialize", "snapshot"})
        self.assertEqual(result["tqcenter"], "tqcenter.py")
        self.assertEqual(result["requestedCount"], 2)
        self.assertEqual(result["returnedCount"], 2)
        self.assertEqual(result["items"], [{"code": "000601.SZ", "hasNow": True, "hasLastClose": False},
                                           {"code": "510300.SH", "hasNow": False, "hasLastClose": True}])
        self.assertEqual(result["stdout"]["lineCount"], 1)
        self.assertEqual(result["stderr"]["lineCount"], 7)
        self.assertEqual(len(result["stderr"]["lines"]), 5)
        self.assertTrue(all(len(line) <= 120 for line in result["stderr"]["lines"]))
        self.assertNotRegex(completed.stdout, r"fake password|private-key|fake-token")

    def test_snapshot_json_prefix_is_optional(self):
        self.mock_tq()
        with patch.dict(os.environ, {"TA_BRIDGE_MARKER": "1"}):
            completed = self.bridge_process("tq-snapshot", "000601")
        self.assertEqual(completed.returncode, 0)
        self.assertTrue(completed.stdout.startswith(bridge.JSON_PREFIX))
        self.assertEqual(json.loads(completed.stdout.removeprefix(bridge.JSON_PREFIX))["source"], "tdx-tq")
        completed = self.bridge_process("tq-snapshot", "000601")
        self.assertTrue(completed.stdout.startswith("{"))


if __name__ == "__main__":
    unittest.main()
