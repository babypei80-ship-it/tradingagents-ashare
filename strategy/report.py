"""从离线缓存与结果文件生成简体中文研究报告。"""
import argparse
import json

import pandas as pd

from . import config as c
from .daily import DISPLAY, markdown_table
from .data import DATE, hist_path, index_path, read_bars, read_pool
from .execution import LIMIT_RETURN_TOLERANCE, ONE_PRICE_REL_TOLERANCE


def pct(value):
    return "—" if value is None else f"{value:.2%}"


def decimal(value):
    return "—" if value is None else f"{value:.2f}"


def drawdown_text(value):
    return f"{pct(value['值'])}（{value['起日']} 至 {value['止日']}）"


def report():
    index = read_bars(index_path(), index=True)
    if index.empty:
        raise SystemExit("沪深300缓存没有交易日")
    cutoff = index.index[-1].strftime("%Y-%m-%d")
    pool = read_pool()
    latest_stock = [
        pd.to_datetime(pd.read_parquet(path, columns=[DATE])[DATE]).max()
        for code in pool["代码"] if (path := hist_path(code)).exists()
    ]
    stock_cutoff = max((day for day in latest_stock if pd.notna(day)), default=None)
    stock_cutoff = stock_cutoff.strftime("%Y-%m-%d") if stock_cutoff is not None else "无数据"
    stamps = pool["快照时间"].dropna().astype(str).unique()
    snapshot = "、".join(stamps) or "无快照时间"
    lines = [
        "# A 股模拟盘策略回测", "",
        f"日线来自 AKShare 经 ak_cn 转发的东方财富行情。股票使用前复权价格，"
        f"交易日历及基准使用沪深300。沪深300缓存最新交易日为 {cutoff}，"
        f"股票池日线缓存最新日期为 {stock_cutoff}。", "",
        f"股票池快照时间为 {snapshot}，最终纳入 {len(pool)} 只。按快照成交额降序选取"
        f"至多 {c.POOL_RESERVE} 只备选，限沪深主板和创业板，排除 ST、退市标记及无有效开盘价或"
        f"成交额的股票（含停牌），以及科创板和北交所。截至 {c.END} 至少有 {c.MIN_LISTING_BARS} 根缓存日线的备选中取前 "
        f"{c.POOL_SIZE} 只。回测逐日还要求当日有 K 线、此前日线数量和均额达标。"
        f"使用快照时点的成交额排名和非 ST 名单重做历史，存在幸存者偏差和前视偏差。", "",
        "## 策略规则", "",
        f"- A 趋势与放量突破。收盘高于 MA{c.FAST_MA}，MA{c.FAST_MA} 高于 MA{c.SLOW_MA} "
        f"且高于 {c.FAST_SLOPE} 日前。收盘突破此前 {c.BREAKOUT} 日最高价，"
        f"成交量至少为均量的 {c.VOLUME_MULTIPLE:g} 倍，涨幅低于 {c.MAX_SIGNAL_CHANGE:g}%。"
        f"按量比乘 {c.FAST_MA} 日涨幅排序。",
        f"- B 趋势回踩反弹。MA{c.FAST_MA} 高于 MA{c.SLOW_MA}，后者高于 {c.SLOW_SLOPE} 日前。"
        f"前一日低点不高于同日 MA{c.FAST_MA} 的 {1 + c.PULLBACK_TOLERANCE:.0%}，"
        f"当日收盘回到均线上并收阳，RSI{c.RSI_PERIOD} 介于 {c.RSI_LOW} 和 {c.RSI_HIGH}，"
        f"按收盘相对 MA{c.FAST_MA} 的比例排序。",
        f"- 两种策略均在次日开盘尝试买入，涨停开盘或高开超过 {c.MAX_GAP:.0%} 时放弃。"
        f"成交后以信号日 ATR{c.ATR_PERIOD} 固定止损和止盈，以每个交易日的 MA{c.FAST_MA} 判断收盘破位。"
        f"收盘破位或持有满 {c.MAX_HOLD} 个交易日后，下一个可交易日开盘卖出。"
        "先处理开盘卖出再用剩余现金和空位买入，单笔按昨收盯市净值的等份预算下单。"
        "开盘触及止损或止盈按开盘价，盘中触价按止损或止盈价，盘中两者均触及则优先止损。"
        "买入当日禁止卖出，一字跌停或停牌时顺延，停牌按最近收盘盯市并继续计时。"
        "期末停止开仓，按常规规则成交后仍可卖的持仓按收盘平仓。", "",
        "## 参数", "",
    ]
    params = [
        ("配置回测区间", f"{c.START} 至 {c.END}"), ("日线预热起点", c.DATA_START),
        ("初始资金", f"{c.INITIAL_CASH:,} 元"), ("最多持仓", c.MAX_POSITIONS),
        ("之前至少已有日线", c.MIN_LISTING_BARS),
        (f"{c.FAST_MA} 日均成交额下限", f"{c.MIN_TURNOVER:,} 元"),
        ("买卖各边佣金", f"{c.COMMISSION:.3%}，最低 {c.MIN_COMMISSION} 元"),
        ("卖出印花税", f"{c.STAMP_DUTY:.3%}"), ("单边滑点", f"{c.SLIPPAGE:.2%}"),
        ("每手股数", c.LOT), ("止损距离", f"取 {c.ATR_MULTIPLE:g} 倍 ATR 与成交价的 {c.MAX_LOSS:.0%} 中较小者"),
        ("止盈距离", f"止损距离的 {c.REWARD_RISK:g} 倍"),
        ("主板／创业板涨跌幅近似", f"{c.MAIN_LIMIT:.0%}／{c.GROWTH_LIMIT:.0%}"),
        ("涨跌停相对前收收益率容差", f"{LIMIT_RETURN_TOLERANCE:.2%}"),
        ("一字板高低价相对容差", f"{ONE_PRICE_REL_TOLERANCE:g}"),
        ("趋势均线", f"MA{c.FAST_MA}、MA{c.SLOW_MA}"),
        ("两均线斜率比较间隔", f"{c.FAST_SLOPE}／{c.SLOW_SLOPE} 日"),
        ("突破窗口／最低量比／信号日涨幅上限",
         f"{c.BREAKOUT} 日／{c.VOLUME_MULTIPLE:g}／{c.MAX_SIGNAL_CHANGE:g}%"),
        ("回踩容差／RSI 周期及区间",
         f"{c.PULLBACK_TOLERANCE:.0%}／{c.RSI_PERIOD} 日、{c.RSI_LOW}–{c.RSI_HIGH}"),
        ("ATR 周期", c.ATR_PERIOD),
        ("开盘高开上限／持有到期", f"{c.MAX_GAP:.0%}／{c.MAX_HOLD} 个交易日"),
        ("年化口径", f"按每年 {c.ANNUAL_SESSIONS} 个交易日复利折算"),
    ]
    lines += [markdown_table(pd.DataFrame(params, columns=["参数", "取值"])), "", "## 回测结果", ""]
    results, sections, benchmarks = [], [], {}
    for strategy in ("A", "B"):
        folder = c.RESULTS_DIR / f"backtest_{strategy}"
        path = folder / "metrics.json"
        if not path.exists():
            sections.extend([f"### 策略 {strategy}", "", "尚无回测结果。", ""])
            continue
        metrics = json.loads(path.read_text(encoding="utf-8"))
        period = tuple(metrics["区间"])
        date_range = " 至 ".join(period)
        results.append([strategy, date_range, pct(metrics["总收益"]), pct(metrics["年化收益"]),
                        drawdown_text(metrics["最大回撤"]), pct(metrics["胜率"]),
                        decimal(metrics["盈亏比"]), metrics["交易次数"],
                        decimal(metrics["平均持有天数"]), f"{metrics['超额收益'] * 100:.2f} 个百分点",
                        metrics["跳过的涨停买入次数"], metrics["跌停顺延次数"]])
        benchmarks[period] = ["沪深300", date_range, pct(metrics["沪深300同期收益"]),
                              pct(metrics["沪深300年化"]), drawdown_text(metrics["沪深300最大回撤"]),
                              "—", "—", "—", "—", "—", "—", "—"]
        trades_path = folder / "trades.csv"
        trades = pd.read_csv(trades_path, dtype={"代码": str})
        sample_columns = ["代码", "名称", "信号日", "买入日", "买入价", "股数", "卖出日",
                          "卖出价", "卖出原因", "手续费合计", "盈亏金额", "盈亏百分比", "持有天数"]
        sample = (markdown_table(trades[sample_columns].head(10))
                  if len(trades) else "区间内无已闭合交易。")
        reasons = trades["卖出原因"].value_counts().rename_axis("卖出原因").reset_index(name="笔数")
        sections.extend([
            f"### 策略 {strategy}", "",
            f"涨停开盘跳过 {metrics['跳过的涨停买入次数']} 次，跌停顺延 "
            f"{metrics['跌停顺延次数']} 次，期末未平仓 {metrics['期末未平仓数']} 只。", "",
            sample, "", f"完整明细 `{trades_path}`", "",
            markdown_table(reasons) if len(reasons) else "无卖出原因记录。", "",
            f"净值及回撤图 `{folder / 'equity.png'}`", "",
        ])
    headers = ["策略", "实际区间", "总收益", "年化收益", "最大回撤", "胜率", "盈亏比",
               "交易次数", "平均持有天数", "超额收益", "涨停跳过", "跌停顺延"]
    lines += [markdown_table(pd.DataFrame([*results, *benchmarks.values()], columns=headers)) if results else "尚无回测结果。", ""]
    compare = c.RESULTS_DIR / "equity_compare.png"
    if compare.exists():
        lines += [f"三条净值曲线对比图 `{compare}`", ""]
    lines += sections
    spotcheck = c.RESULTS_DIR / "spotcheck.md"
    if spotcheck.exists():
        summary = spotcheck.read_text(encoding="utf-8").split("\n\n")[1]
        lines += ["## 成交抽查", "", f"{summary} [完整抽查]({spotcheck})", "",
                  f"抽查文件 `{spotcheck}`", ""]
    candidates = sorted((c.RESULTS_DIR / "daily").glob("*-candidates.csv"))
    today = c.RESULTS_DIR / "daily" / f"{cutoff}-candidates.csv"
    candidate_path = today if today.exists() else (candidates[-1] if candidates else None)
    lines += ["## 今日候选", ""]
    if candidate_path:
        candidate_date = candidate_path.name.removesuffix("-candidates.csv")
        frame = pd.read_csv(candidate_path, dtype={"代码": str})
        lines += [f"候选文件日期 {candidate_date}，共 {len(frame)} 条。", ""]
        if candidate_date != cutoff:
            lines += ["最新缓存交易日尚无候选文件，下面展示最近已生成的候选。", ""]
        lines += [markdown_table(frame[DISPLAY].head(20)) if len(frame) else "当日无符合条件的候选。", "",
                  f"完整候选 `{candidate_path}`、`{candidate_path.with_suffix('.md')}`", ""]
    else:
        lines += ["尚无候选文件。", ""]
    lines += [
        "## 模拟盘", "",
        "在投资工作目录使用 `.venv/bin/python -m strategy.paper init` 建账。"
        "先运行 `.venv/bin/python -m strategy.daily --date <信号日>`，"
        "再运行 `.venv/bin/python -m strategy.paper plan --date <信号日>`。"
        "此后每个交易日收盘后更新缓存，运行 `.venv/bin/python -m strategy.paper update --date <交易日>`。"
        "SQLite 持久化计划、成交、持仓及净值，CSV 导出为 positions.csv、trades.csv、nav.csv 和 pending.csv。", "",
        "## 风险提示", "",
        "回测不代表未来。参数未经优化，仍可能过拟合。使用当前成交额排名前列和当前非 ST 名单，历史上被 ST、退市或成交萎缩的股票可能已从池中消失，造成幸存者偏差与前视偏差，结果很可能偏乐观。"
        "撮合以日线近似，盘中先后顺序和真实流动性未知。"
        "涨跌停按前复权价近似。模型未计分红税和冲击成本，数据源也可能有误。"
        "本工具只用于研究与模拟，不构成投资建议，不保证收益。", "",
    ]
    c.REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    c.REPORT_PATH.write_text("\n".join(lines), encoding="utf-8")
    print(f"报告 {c.REPORT_PATH}")


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    report()


if __name__ == "__main__":
    main()
