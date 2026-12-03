"""用相同指标口径比较旧股票池和历史成分回测。"""
import pandas as pd

from . import config as c
from .backtest import plot_setup
from .data import atomic_save
from .hs300_hist import markdown_table, read_json
from .metrics import recalculate

FIELDS = [
    "总收益", "年化收益", "最大回撤", "最大回撤起日", "最大回撤止日",
    "最大回撤(旧口径,不含初始净值)", "夏普比率", "年化换手率", "总成交额", "回测年数",
    "胜率", "盈亏比", "交易次数", "平均持有天数", "沪深300同期收益", "沪深300年化",
    "沪深300最大回撤", "沪深300最大回撤起日", "沪深300最大回撤止日",
    "沪深300最大回撤(旧口径,不含初始净值)", "沪深300夏普比率", "超额收益",
    "跳过的涨停买入次数", "跌停顺延次数", "期末未平仓数",
]
PERCENT = {name for name in FIELDS if any(
    term in name for term in ("收益", "年化", "回撤", "胜率")) and not name.endswith(("起日", "止日"))}


def flatten(metrics):
    data = metrics.copy()
    for key, value in metrics.items():
        if "最大回撤" in key and isinstance(value, dict):
            data[key] = value["值"]
            data[key + "起日"] = value["起日"]
            data[key + "止日"] = value["止日"]
    return data


def comparison_table(frame):
    display = frame.astype(object).where(frame.notna(), "")
    for row in display.index:
        if display.at[row, "指标"] in PERCENT:
            for col in display.columns[2:]:
                value = display.at[row, col]
                if value != "":
                    display.at[row, col] = f"{float(value):.2%}"
    return markdown_table(display)


def comparison_frames(data):
    v1, v2, differences = [], [], []
    for strategy in ("A", "B"):
        original, old = data["v1", strategy]
        _, new = data["v2", strategy]
        for key in FIELDS:
            prior, current = old.get(key), new.get(key)
            difference = (current - prior if isinstance(prior, (int, float))
                          and isinstance(current, (int, float)) else None)
            v1.append((strategy, key, original.get(key), prior))
            v2.append((strategy, key, current))
            differences.append((strategy, key, prior, current, difference))
    common = ["策略", "指标"]
    return {
        "v1 指标": pd.DataFrame(v1, columns=[*common, "v1 原值", "v1 重算"]),
        "v2 指标": pd.DataFrame(v2, columns=[*common, "v2 重算"]),
        "并列差异（v2 减 v1 重算）": pd.DataFrame(
            differences, columns=[*common, "v1 重算", "v2 重算", "差值"]),
    }


def main():
    results = c.v2_results_dir()
    data, equity = {}, {}
    for version, root in (("v1", c.RESULTS_DIR), ("v2", results)):
        for strategy in ("A", "B"):
            folder = root / f"backtest_{strategy}"
            original = read_json(folder / "metrics.json")
            frame = pd.read_csv(folder / "equity.csv")
            trades = pd.read_csv(folder / "trades.csv")
            recomputed = recalculate(frame, trades, original["初始资金"],
                                     original.get("期末持仓", ()), original["期末未平仓数"])
            data[version, strategy] = flatten(original), flatten({**original, **recomputed})
            equity[version, strategy] = frame

    tables = comparison_frames(data)
    atomic_save(pd.concat([table.assign(分表=name) for name, table in tables.items()],
                          ignore_index=True)[["分表", "策略", "指标", "v1 原值", "v1 重算",
                                              "v2 重算", "差值"]], results / "comparison.csv")
    sections = ["# 新旧回测比较", "",
                "沪深300为指数基准，成交额和换手率仅适用于策略。"
                "v1 若有未平仓买入且缺少成交价格和股数，成交额与换手率留空。"
                "差值采用原始单位，日期仅并列展示。"]
    for name, table in tables.items():
        sections.extend(["", f"## {name}", "", comparison_table(table)])
    (results / "comparison.md").write_text("\n".join(sections) + "\n", encoding="utf-8")

    plt, params = plot_setup(results / "matplotlib")
    with plt.rc_context(params):
        fig, ax = plt.subplots(figsize=(10, 5))
        for (version, strategy), frame in equity.items():
            ax.plot(pd.to_datetime(frame["日期"]),
                    frame["总权益"] / data[version, strategy][0]["初始资金"],
                    linestyle="--" if version == "v1" else "-", label=f"{version} {strategy}")
        benchmark = equity["v2", "A"]
        ax.plot(pd.to_datetime(benchmark["日期"]), benchmark["沪深300归一化净值"],
                label="沪深300" if params else "CSI 300")
        ax.set_ylabel("净值" if params else "NAV")
        ax.grid(alpha=0.25)
        ax.legend()
        fig.tight_layout()
        fig.savefig(results / "equity_compare_v1_v2.png", dpi=150)
        plt.close(fig)


if __name__ == "__main__":
    main()
