import io
from contextlib import redirect_stdout
from pathlib import Path
import shutil
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import pandas as pd

from strategy import backtest, compare_v2, config as c, report_v2, verify_v2
from strategy.data import Requests, atomic_save, read_bars
from strategy.hs300_hist import (
    FT_CSV, FT_META, FT_URL, Event, INTERVALS, REGULAR, Membership, SNAPSHOT, ST_COLUMNS,
    attachments, build, build_st, fetch_st_history, read_csv,
    load_candidates, load_membership, make_events, next_session, parse_pdf, read_json,
    reconstruct, root, sz_periods, write_json,
)
from strategy.rules import features, signals_on
from test_strategy import fixture


class MembershipTests(unittest.TestCase):
    def test_pdf_preserves_full_names_and_kcb_codes(self):
        sample = """沪深 300 指数样本调整名单：
            调出名单                  调入名单
        000540   *ST 中天      688223   晶科 能源
        中证500指数样本调整名单：
        000062   深圳华强       000066   中国长城
        """
        self.assertEqual(parse_pdf(sample, 1), ({"000540": "*ST 中天"}, {"688223": "晶科 能源"}))
        with self.assertRaisesRegex(ValueError, "公告 2 只"):
            parse_pdf(sample, 2)

    def test_reverse_session_and_failure(self):
        calendar = pd.to_datetime(["2026-11-20", "2026-11-23", "2026-11-24", "2026-11-25"])
        first = next_session(calendar, "2026-11-20")
        self.assertEqual(first, "2026-11-23")
        events = [Event(1, first, {"600001": "首期"}, {"600002": "第二期"}),
                  Event(2, "2026-11-24", {"600002": "第二期"}, {"600001": "复入"})]
        table = []
        intervals = reconstruct({"600001": "复入"}, events, calendar, table, size=1)
        index = Membership(intervals, pd.DataFrame(columns=ST_COLUMNS))
        self.assertEqual(index.members_on("2026-11-20"), {"600001"})
        self.assertEqual(index.members_on(first), {"600002"})
        self.assertEqual(index.members_on("2026-11-24"), {"600001"})
        self.assertEqual(len(intervals), 3)
        self.assertTrue(all("通过" in row for row in table))
        with self.assertRaisesRegex(ValueError, "倒推校验失败"):
            reconstruct({"600002": "仍在"}, events, calendar, table, size=1)
        self.assertIn("调入缺失 ['600001']，调出仍在 ['600002']", table[-1])

    def test_sz_name_changes_and_member_filters(self):
        changes = pd.DataFrame([
            ("2026-11-23", "000001", "*ST 示例", "示例", "*ST 示例"),
            ("2026-11-25", "000001", "示例", "*ST 示例", "示例"),
        ], columns=["变更日期", "证券代码", "证券简称", "变更前简称", "变更后简称"])
        st = sz_periods(changes, "000001", "示例")
        self.assertEqual(st, [("000001", "2026-11-23", "2026-11-24", "SZSE名称变更")])
        intervals = [(code, code, "2026-11-20", "", "快照")
                     for code in ("000001", "600002", "688003", "689005", "920001")]
        membership = Membership(pd.DataFrame(intervals, columns=INTERVALS),
                                pd.DataFrame(st, columns=ST_COLUMNS))
        self.assertEqual(membership.members_on("2026-11-20"), {"000001", "600002"})
        self.assertEqual(membership.members_on("2026-11-23"), {"600002"})
        self.assertEqual(membership.audit("000001", "2026-11-24")[:2], (True, True))
        self.assertEqual(membership.members_on("2026-11-25"), {"000001", "600002"})
        self.assertEqual(membership.audit("688003", "2026-11-25")[:2], (True, False))

    def test_ft_cache_batches_boundaries_and_fallback(self):
        def event(symbol, kind, start, end):
            return {"symbol": symbol, "st_type": kind, "st_name": kind + "示例",
                    "start_date": start, "end_date": end, "delist_end": kind == "退市整理期",
                    "publish_date": start, "reason": "风险" * 50}

        payload = [
            event("000001.SZ", "ST", 20241230, 20250102),
            event("000002.SZ", "退市整理期", 20250603, 20250605),
            event("600001.SH", "*ST", 20260506, None),
        ]
        # The last batch fails, while successful zero-row responses are still covered.
        codes = {"000001", "000002", "600001", "600002", "600003", "300001"}
        codes.update(f"001{i:03d}" for i in range(46))
        codes.add("600004")

        def respond(url, params):
            self.assertEqual(url, FT_URL)
            symbols = params["symbol"].split(",")
            if "600003.SH" in symbols:
                raise OSError("合成批次错误")
            return SimpleNamespace(json=lambda: {"code": 200, "data": [
                row for row in payload if row["symbol"] in symbols]})

        with tempfile.TemporaryDirectory() as tmp, patch.object(c, "DATA_DIR", Path(tmp)), \
                patch("strategy.data.time.sleep"):
            root().mkdir()
            get = Mock(side_effect=respond)
            fetch_st_history(codes, get, Requests())
            calls = [call.args[1]["symbol"].split(",") for call in get.call_args_list]
            self.assertEqual([len(batch) for batch in calls], [50, 3, 3, 3])
            self.assertEqual(calls[1:], [calls[1]] * 3)
            meta = read_json(root() / FT_META)
            self.assertEqual(meta["batch_count"], 2)
            self.assertEqual(meta["failed_batches"][0]["codes"], ["600002", "600003", "600004"])
            self.assertEqual(len(meta["covered_codes"]), 50)
            cached = read_csv(FT_CSV)
            self.assertEqual(cached["end_date"].tolist(), ["20250102", "20250605", ""])
            self.assertTrue(cached["reason_head"].str.len().eq(80).all())
            self.assertEqual(cached.iloc[1]["st_type"], "退市整理期")

            failed_sz = Mock(side_effect=OSError("合成深市失败"))
            fetch_st_history(["300002"], failed_sz, Requests())
            codes.add("300002")
            changes = pd.DataFrame([
                ("2024-12-31", "000001", "示例", "ST示例"),
                ("2026-11-23", "300002", "示例", "*ST示例"),
            ], columns=["变更日期", "证券代码", "变更前简称", "变更后简称"])
            atomic_save(changes, root() / "sz_name_changes.csv")
            atomic_save(pd.DataFrame({"代码": ["600001", "600003"]}), root() / "current_st.csv")
            candidates = pd.DataFrame([(code, "示例") for code in sorted(codes)], columns=["代码", "名称"])
            report = []
            st = build_st(candidates, report)
            intervals = [(code, "示例", "2023-06-01", "", "快照") for code in codes]
            membership = Membership(pd.DataFrame(intervals, columns=INTERVALS), st)
            for code, start, end, before, after in (
                ("000001", "2024-12-30", "2025-01-02", "2024-12-27", "2025-01-03"),
                ("000002", "2025-06-03", "2025-06-05", "2025-06-02", "2025-06-06"),
            ):
                self.assertIn(code, membership.members_on(before))
                self.assertNotIn(code, membership.members_on(start))
                self.assertNotIn(code, membership.members_on(end))
                self.assertIn(code, membership.members_on(after))
                self.assertIn(f"{start} 至 {end}（ft.tech）", membership.audit(code, end)[2])
            self.assertNotIn("600001", membership.members_on("2026-11-30"))
            self.assertIn("600003", membership.members_on(SNAPSHOT))
            self.assertIn("ST 数据缺失、未过滤", membership.audit("600003", SNAPSHOT)[2])
            self.assertIn("300001", membership.members_on(SNAPSHOT))
            self.assertNotIn("300002", membership.members_on(SNAPSHOT))
            self.assertIn("SZSE名称变更(回退)", membership.audit("300002", SNAPSHOT)[2])
            body = "\n".join(report)
            self.assertIn("| 000001 | 2024-12-30 | 2024-12-30 | 仅 ft.tech |", body)
            self.assertIn("ft.tech 无进行中区间：600003", body)

            get.reset_mock()
            get.side_effect = None
            get.return_value = SimpleNamespace(json=lambda: {"code": 200, "data": []})
            fetch_st_history(codes, get, Requests())
            get.assert_called_once_with(FT_URL, {"symbol": "300002.SZ,600002.SH,600003.SH,600004.SH"})
            fetch_st_history(codes, get, Requests())
            self.assertEqual(get.call_count, 1)
            self.assertEqual(read_json(root() / FT_META)["covered_codes"], sorted(codes))

    def test_real_attachments_and_build_with_synthetic_missing_inputs(self):
        actual = c.ROOT / "data" / "hs300_hist"
        notes = read_json(actual / "announcements.json")
        details = []
        with patch.object(c, "DATA_DIR", actual.parent):
            parsed = attachments(notes, details)
        self.assertEqual([len(parsed[note["id"]][0]) for note in notes if note["id"] in REGULAR],
                         [9, 14, 12, 16, 7, 11, 19, 30])
        for identifier, outgoing, incoming in ((15546, "600837", "601058"),
                                                (1006022, "601989", "601298"),
                                                (3006227, "601059", "002294")):
            self.assertEqual(tuple(map(set, parsed[identifier])), ({outgoing}, {incoming}))
        print("\n真实附件核对\n" + "\n".join(details))
        with tempfile.TemporaryDirectory() as tmp, patch.object(c, "DATA_DIR", Path(tmp)):
            root().mkdir()
            (root() / "pdf").symlink_to(actual / "pdf")
            shutil.copyfile(actual / "announcements.json", root() / "announcements.json")
            index = read_bars(actual.parent / "index_000300.parquet", index=True)
            index.reset_index().to_parquet(c.DATA_DIR / "index_000300.parquet", index=False)
            # These are synthetic event dates used only to exercise apply/fallback handling.
            fallback = {"600837": "2025-03-04", "601989": "2025-09-01", "601059": "2026-09-01"}
            atomic_save(pd.DataFrame(list(fallback.items()), columns=["公司代码", "暂停上市日期"]),
                        root() / "sh_delist.csv")
            final_hist_date = index.index[index.index.get_loc(pd.Timestamp(fallback["600837"])) - 1]
            bars = pd.DataFrame({"日期": [final_hist_date], "开盘": [10], "收盘": [10], "最高": [10],
                                 "最低": [10], "成交量": [1e7], "成交额": [1e8], "涨跌幅": [1]})
            from strategy.data import hist_path
            atomic_save(bars, hist_path("600837"), parquet=True)
            events = sorted(make_events(notes, parsed, index.index, fallback), key=lambda event: event.day)
            self.assertEqual(len(events), 10)
            self.assertEqual(next(e.day for e in events if e.identifier == 15546), fallback["600837"])
            first_changes = {}
            for event in events:
                for code, name in event.outgoing.items():
                    first_changes.setdefault(code, (True, name))
                for code, name in event.incoming.items():
                    first_changes.setdefault(code, (False, name))
            initial = {code: name for code, (present, name) in first_changes.items() if present}
            for code in (f"609{i:03d}" for i in range(300 - len(initial))):
                initial[code] = "合成样本"
            terminal = initial.copy()
            for event in events:
                for code in event.outgoing:
                    del terminal[code]
                self.assertFalse(set(terminal) & event.incoming.keys())
                terminal.update(event.incoming)
            atomic_save(pd.DataFrame([(SNAPSHOT, code, name) for code, name in terminal.items()],
                                     columns=["日期", "成分券代码", "成分券名称"]), root() / "current_cons.csv")
            atomic_save(pd.DataFrame(columns=["证券代码", "变更日期", "变更前简称", "变更后简称"]),
                        root() / "sz_name_changes.csv")
            atomic_save(pd.DataFrame(columns=["代码"]), root() / "current_st.csv")
            build()
            result = (root() / "build_report.md").read_text()
            self.assertIn("## 构建状态：通过", result)
            self.assertIn("3006324", result)
            self.assertIn("600837 最后日线", result)
            self.assertIn("601989 缺日线", result)
            self.assertEqual(result.count("| 通过 |"), len(events))
            self.assertGreater(len(load_candidates()), c.POOL_SIZE)
            snapshot_members = load_membership()
            self.assertEqual({code for code in snapshot_members.intervals
                              if snapshot_members.audit(code, SNAPSHOT)[0]}, set(terminal))
            before = {path.name: path.read_bytes() for path in root().glob("*.csv")}
            build()
            self.assertEqual(before, {path.name: path.read_bytes() for path in root().glob("*.csv")})
            bad = pd.read_csv(root() / "current_cons.csv", dtype=str)
            broken = next(iter(events[-1].incoming))
            bad.loc[bad["成分券代码"].eq(broken), "成分券代码"] = "609999"
            atomic_save(bad, root() / "current_cons.csv")
            output = io.StringIO()
            with redirect_stdout(output), self.assertRaisesRegex(ValueError, "倒推校验失败"):
                build()
            self.assertIn("构建失败", output.getvalue())
            self.assertIn("调入缺失", (root() / "build_report.md").read_text())
            with self.assertRaisesRegex(ValueError, "最近一次历史成分构建失败"):
                load_membership()


class BacktestTests(unittest.TestCase):
    def test_allowed_filter(self):
        bars = fixture()
        day = pd.Timestamp("2026-11-23")
        pool = pd.DataFrame({"代码": ["600001"], "名称": ["示例"]})
        frames = {"600001": features(bars)}
        default = signals_on(day, pool, frames, ("A",))
        self.assertEqual(len(default), 1)
        self.assertEqual(default, signals_on(day, pool, frames, ("A",), allowed={"600001"}))
        self.assertEqual(signals_on(day, pool, frames, ("A",), allowed=set()), [])

    def test_legacy_cli_default(self):
        with patch.object(sys, "argv", ["backtest", "--strategy", "A"]), \
                patch.object(backtest, "load_market", return_value=(None, {}, None)) as market, \
                patch.object(backtest, "run") as run:
            backtest.main()
        market.assert_called_once_with()
        run.assert_called_once_with("A", None, {}, None)

    def test_delisted_constituent_keeps_position_and_offline_outputs(self):
        raw = fixture()
        pool = pd.DataFrame({"代码": ["600001"], "名称": ["示例"]})
        st = pd.DataFrame(columns=ST_COLUMNS)
        index = raw[["开盘", "收盘", "最高", "最低"]]
        # The first position is bought on the 24th and exits by its ordinary stop on the 25th.
        intervals = pd.DataFrame([("600001", "示例", "2023-11-28", "2026-11-24", "合成")],
                                 columns=INTERVALS)
        with tempfile.TemporaryDirectory() as tmp, patch.multiple(
            c, DATA_DIR=Path(tmp) / "data", RESULTS_DIR=Path(tmp) / "legacy",
            V2_RESULTS_DIR=Path(tmp) / "v2", V2_REPORT_PATH=Path(tmp) / "report.md",
        ), patch.dict("os.environ", {"MPLCONFIGDIR": f"{tmp}/mpl"}):
            atomic_save(raw.reset_index(), c.DATA_DIR / "hist" / "600001.parquet", parquet=True)
            atomic_save(raw.reset_index(), c.DATA_DIR / "hist_raw" / "600001.parquet", parquet=True)
            atomic_save(index.reset_index(), c.DATA_DIR / "index_000300.parquet", parquet=True)
            atomic_save(intervals, root() / "membership_intervals.csv")
            atomic_save(st, root() / "st_periods.csv")
            atomic_save(pool.assign(可交易=True, 科创板=False), root() / "candidates.csv")
            write_json(root() / "announcements.json", [])
            (root() / "build_report.md").write_text("## 构建状态：通过\n")
            frames = {"600001": features(raw)}
            for strategy in ("A", "B"):
                backtest.run(strategy, pool, frames, index)
            legacy = (c.RESULTS_DIR / "backtest_A" / "trades.csv").read_bytes()
            with patch.object(sys, "argv", ["backtest", "--universe", "hs300_hist"]):
                backtest.main()
            self.assertEqual(legacy, (c.RESULTS_DIR / "backtest_A" / "trades.csv").read_bytes())
            folder = c.V2_RESULTS_DIR / "backtest_A"
            trades = pd.read_csv(folder / "trades.csv")
            self.assertEqual(len(trades), 1)
            self.assertEqual(trades.at[0, "买入日"], "2026-11-24")
            self.assertEqual(trades.at[0, "卖出日"], "2026-11-25")
            self.assertEqual(trades.at[0, "卖出原因"], "止损")
            self.assertFalse(trades.at[0, "卖出时是否仍在成分内"])
            self.assertEqual(read_json(folder / "metrics.json")["持仓期间被调出的笔数"], 1)
            self.assertTrue((folder / "equity.png").is_file())
            verify_v2.main()
            compare_v2.main()
            test_log = Path(tmp) / "unittest.log"
            test_log.write_text(
                "test_truncated_and_perturbed_future_with_membership (example) ... ok\n"
                "Ran 1 test in 0.001s\n\nOK\n", encoding="utf-8")
            atomic_save(pd.DataFrame({"代码": ["600001", "000001", "300001"],
                                      "涨跌幅": [9.98, -8.75, 20]}), root() / "current_st.csv")
            report_v2.main(test_log)
            self.assertIn("最大值为 9.98%，最小值为 -8.75%", c.V2_REPORT_PATH.read_text())
            self.assertTrue((c.V2_RESULTS_DIR / "equity_compare_v1_v2.png").is_file())
            self.assertIn("## 核对摘要", c.V2_REPORT_PATH.read_text())
            self.assertIn("## DeepSeek 复核问题处理清单", c.V2_REPORT_PATH.read_text())
            self.assertIn("日志运行 1 项，本项指定测试通过 1/1 项", c.V2_REPORT_PATH.read_text())
            comparison = pd.read_csv(c.V2_RESULTS_DIR / "comparison.csv")
            self.assertEqual(comparison["分表"].unique().tolist(), [
                "v1 指标", "v2 指标", "并列差异（v2 减 v1 重算）"])
            row = comparison.query("分表 == 'v1 指标' and 策略 == 'A' and 指标 == '夏普比率'").iloc[0]
            self.assertTrue(pd.isna(row["v1 原值"]))
            self.assertTrue(pd.notna(row["v1 重算"]))
