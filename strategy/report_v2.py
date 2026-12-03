"""用已构建的历史成分、回测和核对结果生成中文报告。"""
import argparse
from pathlib import Path
import re

import pandas as pd

from . import config as c
from .data import column
from .hs300_hist import SNAPSHOT, ST_METHOD, code_of, markdown_table, read_csv, read_json, root

PARAMETERS = {
    "区间与资金": "START END DATA_START INITIAL_CASH MAX_POSITIONS ANNUAL_SESSIONS",
    "信号过滤": "MIN_LISTING_BARS MIN_TURNOVER",
    "费用和撮合": "COMMISSION MIN_COMMISSION STAMP_DUTY SLIPPAGE LOT MAX_GAP MAIN_LIMIT "
               "GROWTH_LIMIT BEIJING_LIMIT ST_MAIN_LIMIT MAX_HOLD CORP_ACTION_THRESHOLD",
    "共同趋势参数": "FAST_MA SLOW_MA FAST_SLOPE SLOW_SLOPE",
    "策略 A": "BREAKOUT VOLUME_MULTIPLE MAX_SIGNAL_CHANGE",
    "策略 B": "PULLBACK_TOLERANCE RSI_PERIOD RSI_LOW RSI_HIGH",
    "止损止盈": "ATR_PERIOD ATR_MULTIPLE MAX_LOSS REWARD_RISK",
}


def test_evidence(path, names):
    if path is None:
        return "见 unittest 运行日志"
    log = path.read_text(encoding="utf-8")
    total = re.search(r"^Ran (\d+) tests? in ", log, re.MULTILINE)
    if total is None:
        return "未从 unittest 日志读到运行汇总"
    passed = sum(bool(re.search(rf"^{name} .* \.\.\. ok$", log, re.MULTILINE)) for name in names)
    return f"日志运行 {total[1]} 项，本项指定测试通过 {passed}/{len(names)} 项"


def st_limit_observation():
    path = root() / "current_st.csv"
    if not path.exists():
        return "数据观察。缺少风险警示板快照，无法计算主板涨跌幅极值。"
    risk = read_csv(path.name)
    main_board = column(risk, "代码", "证券代码").map(code_of).str.startswith(("60", "00"))
    change = pd.to_numeric(
        risk.loc[main_board, "涨跌幅"],
        errors="coerce",
    ).dropna()
    if change.empty:
        return "数据观察。风险警示板快照没有有效的主板涨跌幅。"
    limit = f"{c.ST_MAIN_LIMIT:.0%}"
    return (f"数据观察。{SNAPSHOT} 风险警示板快照中，主板（60/00）涨跌幅"
            f"最大值为 {change.max():.2f}%，最小值为 {change.min():.2f}%。"
            f"如果主板 ST 实际限幅已不是 {limit}，回测中的影响预计较小，"
            f"主要发生在持仓股转 ST 后按 {limit} 判断卖出时。"
            "若股票在信号日之后、买入日开盘前转 ST，买入开盘限幅检查也使用该参数。")


def review_checklist(metrics, verification, test_log):
    def result(field, formatter=str):
        return "；".join(f"{strategy} {formatter(row[field])}" for strategy, row in metrics.items())

    def verified(field):
        return "；".join(
            f"{strategy} {row['检查'][field]['通过']} 通过、{row['检查'][field]['失败']} 失败"
            for strategy, row in verification.items())

    rows = [
        ("H1 固定股票池偏差", "按生效日重建成分，信号日过滤成分和 ST",
         "`hs300_hist.Membership.members_on`、`backtest.run`",
         verified("信号日为成分且非ST") + "；持仓期间调出 " + result("持仓期间被调出的笔数"),
         "依赖调整公告覆盖和 ST 时段质量，原板块交易范围沿用 v1"),
        ("M1 板块和 ST 限幅", "主板 10%，ST/*ST 主板 5%，北交所 30%。注册制创业板和科创板均为 20%，包括 ST。按成交当天的 ST 状态取限幅",
         "`execution_v2.limit_rate`、`hs300_hist.Membership.audit`",
         verified("买入开盘未涨停"), "按板块配置限幅，ST 日期及覆盖见构建报告"),
        ("M2 分位价格", "前收乘以限幅系数后按分四舍五入。开盘价到分后精确比较。滑点后的买入、卖出和止损止盈统一用 ROUND_HALF_UP",
         "`execution_v2.limit_price`、`slipped`、`entry_levels`",
         "涨停跳过 " + result("跳过的涨停买入次数") + "；卖价 " + verified("卖价精确到分"),
         "按不复权前收估算涨跌停，未纳入交易所逐日参考价与无涨跌幅限制日"),
        ("M3 复权价成交及除权缺口",
         "以前复权计算信号和趋势，用信号日复权比换算 ATR。不复权价决定成交、整手、费用、盈亏和盯市。"
         "买入时锁定前复权与不复权收盘比 R_ref；只用当日配对的正收盘价计算 R_t。"
         f"|R_t / R_ref − 1| 达到阈值（当前 {c.CORP_ACTION_THRESHOLD:.2%}，默认 5%，含边界）时，"
         "持股数乘以 g = R_t / R_ref，止损、止盈和记录成本价除以 g 并四舍五入到分，随后更新 R_ref。"
         "大型送转（如 10 转 10，或每股送转达到 5% 且收盘比变动达到阈值）仍会调整。"
         "卖出允许零股，舍去不足一股的零头，盈亏按卖出净额减原买入总成本。",
         "`data.hist_path`、`execution_v2.close_ratios`、`corporate_action`、`sell`",
         "复权调整 " + result("复权调整总次数") + "；费用及盈亏 " + verified("费用及盈亏一致"),
         "东财双口径收盘比存在日度噪声。低于阈值的变动视作噪声或现金分红，持股和价格记录维持原值。"
         "现金分红不加回，收益不含现金分红再投资，除息日价格缺口可能略微增加止损触发。"
         "缺少配对日线时跳过撮合，恢复配对后仍与锁定基准比较。"),
        ("M4 开盘跌停卖出", "T+1 后遇开盘跌停或一字跌停整日顺延，即使盘中回升也不卖。"
         "盘中止损触发价取止损与跌停价较高者；止损低于跌停且盘中触及跌停时也顺延",
         "`execution_v2.locked_down`、`step`",
         "顺延 " + result("跌停顺延次数") + "；" + verified("跌停日无卖出"),
         "日线无法还原排队与盘中流动性，采用保守成交假设"),
        ("夏普、换手率、回撤起点", "含首日相对初始资金的收益，夏普用样本标准差和 252 日年化，无风险利率为 0。"
         "换手用双边成交额的一半除以日均权益，再除以交易日数/252。策略及指数回撤均从初始净值 1.0 起算并保留旧口径",
         "`metrics.recalculate`、`compare_v2.comparison_frames`",
         "夏普 " + result("夏普比率") + "；换手 " + result(
             "年化换手率", lambda value: f"{value:.2%}" if value is not None else "NA")
         + "；回撤 " + result("最大回撤", lambda value: f"{value['值']:.2%}")
         + "；沪深300夏普 " + result("沪深300夏普比率")
         + "；沪深300回撤 " + result("沪深300最大回撤", lambda value: f"{value['值']:.2%}"),
         "沪深300无成交账本，换手率仅计算策略"),
        ("tempfile 测试整改", "缓存与 CLI 测试均使用系统临时目录，保留原断言",
         "`tests/test_strategy.py`、`tests/test_hs300_hist.py`、`tests/test_execution_v2.py`",
         test_evidence(test_log, ("test_incremental_overlap_and_full_refresh", "test_offline_workflow")),
         "回测产物不记录测试运行状态，测试统计取自单独提供的日志"),
        ("截断未来数据测试", "在多种子、多个时点比较全量与截断的特征及信号，"
         "并验证历史成分和 ST allowed 过滤",
         "`tests/test_execution_v2.py`、`rules.features`、`rules.signals_on`",
         test_evidence(test_log, ("test_truncated_and_perturbed_future_with_membership",)),
         "验证给定行情序列上的因果计算，"
         "前复权数据源可能在未来事件发生后重写历史价格"),
    ]
    return markdown_table(pd.DataFrame(rows, columns=["问题", "处理", "文件与函数", "结果", "残留限制"]))


def main(test_log=None):
    results = c.v2_results_dir()
    destination = c.v2_report_path()
    metrics = {strategy: read_json(results / f"backtest_{strategy}" / "metrics.json")
               for strategy in ("A", "B")}
    verification = read_json(results / "verification.json")
    notes = read_json(root() / "announcements.json")
    build = (root() / "build_report.md").read_text(encoding="utf-8")
    if "## 构建状态：通过" not in build:
        raise ValueError("历史成分构建尚未通过")
    comparison = (results / "comparison.md").read_text(encoding="utf-8").splitlines()[1:]
    comparison = "\n".join("#" + line if line.startswith("## ") else line for line in comparison)
    building = "\n".join(
        "##" + line if line.startswith("# ") else "#" + line if line.startswith("## ") else line
        for line in build.splitlines())
    source_table = markdown_table(pd.DataFrame(
        [(note["id"], note["type"], note["title"], note["publish"],
          note.get("effective_after_close", "见构建中的适用首日"), note["url"]) for note in notes],
        columns=["ID", "类型", "公告", "发布日期", "收市后生效日", "附件 URL"]))
    params = markdown_table(pd.DataFrame(
        [(group, key, getattr(c, key)) for group, keys in PARAMETERS.items() for key in keys.split()],
        columns=["类别", "配置参数", "值"]))
    checks = []
    for strategy, result in verification.items():
        checks.extend((strategy, key, row["通过"], row["失败"])
                      for key, row in result["检查"].items())
    coverage = markdown_table(pd.DataFrame(
        [(strategy, row["候选只数"], row["排除688只数"], row["排除科创板只数"], row["缺失hist只数"],
          "、".join(row["缺失hist代码"]) or "无", row["缺失hist_raw只数"],
          "、".join(row["缺失hist_raw代码"]) or "无", row["双口径不配对日线数"],
          row["持仓期间被调出的笔数"],
          verification[strategy]["买入日成分统计"]["已不在成分内"])
         for strategy, row in metrics.items()],
        columns=["策略", "候选", "排除688", "排除科创板", "缺前复权", "缺前复权代码",
                 "缺不复权", "缺不复权代码", "双口径未配对日线", "持仓期间调出", "买入日已不在成分"]))
    lines = [
        "# A股模拟盘策略回测 · 沪深300历史成分", "",
        "## 目的", "",
        "使用信号日适用的沪深300成分，减轻固定终点股票池造成的幸存者偏差和前视偏差。"
        "策略参数和选股门槛沿用旧回测，成交使用 v2 双价格口径。", "",
        "## 数据与重建", "",
        f"终点成分快照日期为 {SNAPSHOT}，来源为中证指数官网，经 AKShare 的 "
        "`index_stock_cons_csindex` 获取。该接口和 `index_stock_cons_weight_csindex` "
        "只返回最新一期，无法直接查询这段回测区间的历史成分。", "",
        "定期调整来自中证指数公告 PDF，临时吸收合并来自公告 XLSX。"
        "行情为经 ak_cn 取得的东方财富前复权与不复权日线，交易日历取沪深300指数日线。"
        "退市状态使用上交所和深交所终止上市名单。", "", source_table, "", ST_METHOD, "",
        "逐事件倒推。生效前名单 = 生效后名单 − 调入 + 调出。收市后生效的公告从下一交易日适用。"
        "临时调整按被吸收股票最后一根日线的下一交易日适用，缺日线时以终止上市日兜底。"
        "逐事件检查调入已在、调出已离开、名单规模不变及公告换入换出数量。", "",
        building, "", "## 回测覆盖与持仓", "", coverage, "",
        "仅在信号日按成分、板块和 ST 过滤。已生成的买入信号仍按下一交易日开盘规则处理。"
        "已持仓股票调出后沿用原退出规则。", "", "## 策略参数", "",
        "策略参数沿用旧版，v2 撮合参数也列于下表。", "", params, "", "## 新旧结果对比", "",
        comparison, "", "## DeepSeek 复核问题处理清单", "",
        review_checklist(metrics, verification, test_log), "", "### M1 数据观察", "",
        st_limit_observation(), "", "## 核对摘要", "",
        markdown_table(pd.DataFrame(checks, columns=["策略", "核对项目", "通过", "失败"])), "",
        f"净值对比图：`{results / 'equity_compare_v1_v2.png'}`", "",
        "## 残留偏差与局限", "",
        f"重建依赖公告完整性，仅覆盖定期调整和所列 {sum(n['type'] == '临时调整' for n in notes)} 次吸收合并。"
        "遗漏临时调整可能使历史成分有误。科创板等排除项及 ST 过滤使可交易股票池小于完整指数。"
        "第三方 ST 历史可能有遗漏或延迟，建议抽样核对交易所公告。缺行情的标的无法产生信号或执行交易。", "",
        "前复权价格可能随复权因子变化，日线撮合与涨跌停判断都是近似。模拟未计分红税和冲击成本。"
        "参数沿用旧值，本次未优化，仍可能过拟合。回测不代表未来，不构成投资建议。", "",
    ]
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text("\n".join(lines), encoding="utf-8")
    print(destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--test-log", type=Path, help="可选的 unittest -v 运行日志")
    main(parser.parse_args().test_log)
