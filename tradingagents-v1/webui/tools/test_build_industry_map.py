"""用假 AKShare 模块离线检验申万行业映射。"""

from contextlib import redirect_stderr, redirect_stdout
from datetime import date
import importlib.util
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import ModuleType
import unittest
from unittest.mock import Mock, patch


spec = importlib.util.spec_from_file_location(
    "build_industry_map", Path(__file__).with_name("build-industry-map.py")
)
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)
AS_OF = date(2026, 12, 1)


class Frame:
    def __init__(self, *rows):
        self.rows = list(rows)
        self.columns = rows[0].keys() if rows else []

    def to_dict(self, orient):
        assert orient == "records"
        return self.rows


def component(code, start="2025-01-01"):
    return {"证券代码": code, "证券名称": "示例", "计入日期": start}


def classification(symbol, code, start="2025-01-01", update="2025-01-02"):
    return {"symbol": symbol, "industry_code": code, "start_date": start, "update_time": update}


def fake_akshare():
    ak = ModuleType("akshare")
    industries = {"801780": "银行", "801080": "电子"}
    industries.update({f"802{i:03d}": f"测试行业{i}" for i in range(29)})
    ak.index_first_info_sw = Mock(return_value=Frame(*(
        {"行业代码": code + ".SI", "行业名称": name} for code, name in industries.items()
    )))
    groups = {code: Frame(component(str(601100 + i))) for i, code in enumerate(industries)}
    groups["801780"] = Frame(component("600000.SH"), component(1), component("600002"))
    groups["801080"] = Frame(component("600010"), component("600011"))
    ak.index_component_sw = Mock(side_effect=lambda symbol: groups[symbol])
    ak.stock_industry_clf_hist_sw = Mock(return_value=Frame(
        classification("600000", "480301"),
        classification("000001.SZ", 480302),
        classification("600002", "990101"),
        classification("600010", "480309"),
        classification("600011", "990202"),
        classification("600099", "990301", "2025-06-10", "2025-06-11"),
        classification("600099", "480399", "2025-06-10", "2025-06-12"),
        classification("600099", "990399", "2025-05-01", "2025-07-01"),
        classification("600099", "990399", "2027-01-01", "2027-01-02"),
        classification("600098", "990301"),
        classification("600097", "880301"),
    ))
    return ak


class BuildIndustryMapTest(unittest.TestCase):
    def test_components_and_history_are_combined_with_learned_prefixes(self):
        ak = fake_akshare()
        pause = Mock()
        result = builder.build(ak, AS_OF, pause)
        self.assertEqual(result["asOf"], "2026-12-01")
        self.assertEqual(result["classification"], "申万一级（2021版）")
        self.assertIn("申万宏源研究所", result["source"])
        self.assertEqual(len(result["industries"]), 31)
        self.assertEqual(result["count"], 35)
        self.assertEqual(result["map"]["600000"],
                         {"industry": "银行", "code": "801780", "via": "index_component_sw"})
        self.assertIn("000001", result["map"])
        self.assertEqual(result["map"]["600099"],
                         {"industry": "银行", "code": "801780", "via": "clf_hist_sw"})
        self.assertEqual(result["map"]["600010"]["industry"], "电子")
        self.assertNotIn("600098", result["map"])
        self.assertNotIn("600097", result["map"])
        self.assertEqual(ak.index_component_sw.call_count, 31)
        self.assertTrue(all(wait.args[0] >= 2.5 for wait in pause.call_args_list))
        self.assertEqual(pause.call_count, 32)

    def run_cli(self, ak, arguments):
        build = builder.build
        pause = Mock()
        with patch.dict("sys.modules", {"akshare": ak}), patch.object(
            builder, "build", side_effect=lambda module, _: build(module, AS_OF, pause)
        ), redirect_stdout(StringIO()) as stdout, redirect_stderr(StringIO()) as stderr:
            status = builder.main(arguments)
        return status, stdout.getvalue(), stderr.getvalue()

    def test_dry_run_preserves_existing_file_and_success_replaces_it(self):
        ak = fake_akshare()
        with TemporaryDirectory() as directory:
            out = Path(directory) / "industry-map.json"
            out.write_text("旧映射", encoding="utf-8")
            status, stdout, _ = self.run_cli(ak, ["--out", str(out), "--dry-run"])
            self.assertEqual(status, 0)
            self.assertIn("历史分类补全 1 只", stdout)
            self.assertEqual(out.read_text(encoding="utf-8"), "旧映射")
            self.assertEqual(self.run_cli(ak, ["--out", str(out)])[0], 0)
            self.assertEqual(json.loads(out.read_text(encoding="utf-8"))["count"], 35)
            self.assertEqual(list(out.parent.iterdir()), [out])

    def test_rate_limit_and_malformed_response_abort_without_replacing_existing_file(self):
        for failure in (TimeoutError("限流"), Frame({"错误列": "限流"})):
            with self.subTest(failure=type(failure).__name__), TemporaryDirectory() as directory:
                ak = fake_akshare()
                out = Path(directory) / "industry-map.json"
                out.write_text("已有数据", encoding="utf-8")
                ak.index_component_sw.side_effect = [Frame(component("600000")), failure]
                status, stdout, stderr = self.run_cli(ak, ["--out", str(out)])
                self.assertEqual(status, 1)
                self.assertEqual(stdout, "")
                self.assertIn("原文件保留", stderr)
                self.assertEqual(ak.index_component_sw.call_count, 2)
                ak.stock_industry_clf_hist_sw.assert_not_called()
                self.assertEqual(out.read_text(encoding="utf-8"), "已有数据")
                self.assertEqual(list(out.parent.iterdir()), [out])

    def test_replace_failure_cleans_the_temporary_file(self):
        with TemporaryDirectory() as directory:
            out = Path(directory) / "industry-map.json"
            out.write_text("已有数据", encoding="utf-8")
            with patch.object(Path, "replace", side_effect=OSError), self.assertRaises(OSError):
                builder.write_atomic(out, {"map": {}})
            self.assertEqual(out.read_text(encoding="utf-8"), "已有数据")
            self.assertEqual(list(out.parent.iterdir()), [out])


if __name__ == "__main__":
    unittest.main()
