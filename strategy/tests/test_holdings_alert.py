import contextlib
import io
import json
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from strategy import holdings_alert


PLAN = """# 测试方案
数据日期：2026-11-30
## 一页表
| 股票 | 风险等级 | 倾向 | 建议 | 风控价位 | 观察 |
| --- | --- | --- | --- | --- | --- |
| 000001 示例（成本 10） | 高 | 观察 | 12.0–13.0 卖 500 股；连续 3 日收盘站上 200 日线 11.25，可加仓 100 股；收盘跌破 8.75，第二笔提前卖 | 收盘 **9.00** 以下，剩余 200 股止损卖出 | 观察 |
| 000002 其他 | 中 | 观察 | 等待年报 | 由研究员判断 | 观察 |
## 1. 000001 示例
| 偏坏 | 收盘跌破 8.75（前低） | 跌破 8.75 时，第二笔 300 股立即卖出 |
"""


class HoldingsAlertTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.plan = self.root / "plan.md"
        self.plan.write_text(PLAN, encoding="utf-8")
        self.config = self.root / "config" / "alerts.json"

    def test_parses_overview_and_section_with_unparsed_notes(self):
        data = holdings_alert.parse_plan(PLAN, "plan.md")
        self.assertEqual(data["dataDate"], "2026-11-30")
        sample, other = data["items"]
        self.assertEqual(sample["code"], "000001")
        rules = {rule.get("price", rule.get("low")): rule for rule in sample["rules"]}
        self.assertEqual(rules[8.75]["shares"], 300)
        self.assertEqual(rules[8.75]["source"], "plan.md#1. 000001 示例")
        self.assertIn("第二笔 300 股", rules[8.75]["description"])
        self.assertEqual(rules[9]["shares"], 200)
        self.assertEqual(rules[12]["high"], 13)
        self.assertEqual(rules[11.25]["consecutiveCloses"], 3)
        self.assertEqual(rules[11.25]["shares"], 100)
        self.assertEqual(other["rules"], [])
        self.assertIn("由研究员判断", other["note"])

    def test_init_preserves_existing_config_unless_forced(self):
        self.assertTrue(holdings_alert.initialize(self.plan, self.config))
        self.config.write_text('{"edited": true}', encoding="utf-8")
        self.assertFalse(holdings_alert.initialize(self.plan, self.config))
        self.assertEqual(json.loads(self.config.read_text()), {"edited": True})
        self.assertTrue(holdings_alert.initialize(self.plan, self.config, force=True))
        self.assertEqual(json.loads(self.config.read_text())["version"], 1)
        self.assertFalse(self.config.with_name("alerts.json.tmp").exists())

    def test_check_rule_boundaries(self):
        stop = dict(type="stop_below", price=9)
        zone = dict(type="take_profit_zone", low=12, high=13)
        above = dict(type="add_above", price=11.25, consecutiveCloses=3)
        for rule, closes, expected in (
            (stop, [9], False), (stop, [8.99], True),
            (zone, [12], True), (zone, [13], True), (zone, [13.01], False),
            (above, [12, 12], False), (above, [12, 11.25, 12], False),
            (above, [12, 11.26, 12], True),
        ):
            with self.subTest(rule=rule, closes=closes):
                self.assertEqual(holdings_alert.triggered(rule, closes), expected)

    def test_check_cli_json_and_exact_date(self):
        holdings_alert.initialize(self.plan, self.config)
        lday = self.root / "sz" / "lday"
        lday.mkdir(parents=True)
        dates = [(20261126, 900), (20261127, 1200), (20261130, 1300), (20261201, 1200)]
        (lday / "sz000001.day").write_bytes(b"".join(
            struct.pack("<5If2I", day, price, price, price, price, 1000.0, 100, 0)
            for day, price in reversed(dates)
        ))
        with patch.object(holdings_alert, "VIPDOC", self.root):
            for day, expected_date, count in (
                ("2026-11-26", "2026-11-26", 0),
                ("2026-11-29", "2026-11-29", 0),
                ("2026-11-30", "2026-11-30", 1),
                (None, "2026-12-01", 2),
            ):
                with self.subTest(day=day), contextlib.redirect_stdout(io.StringIO()) as out:
                    args = ["check", "--json", "--config", str(self.config)]
                    self.assertEqual(holdings_alert.main(args + (["--date", day] if day else [])), 0)
                    result = json.loads(out.getvalue())
                    self.assertEqual((result["date"], result["count"]), (expected_date, count))
                    self.assertIsNone(result["items"][1]["close"])
                    if day == "2026-11-29":
                        self.assertIsNone(result["items"][0]["rules"][0]["triggered"])
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(holdings_alert.main(["check", "--date", "2026-11-26", "--config", str(self.config)]), 0)
                self.assertIn("无触发项", out.getvalue())
