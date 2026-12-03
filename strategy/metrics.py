"""用于历史成分回测与新旧对比的公共指标。"""
import math

import pandas as pd

from . import config as c

SHARPE_BASIS = ("日收益为相邻总权益比减一，含首日相对初始资金的收益。"
                "无风险利率为0，日标准差ddof=1，按sqrt(252)年化。")
TURNOVER_BASIS = "买卖成交额合计除以2，再除以日均总权益和回测年数。回测年数为交易日数/252。"


def with_initial(values):
    return pd.concat([pd.Series([1.0], index=["初始"]), values])


def drawdown(values):
    losses = values / values.cummax() - 1
    end = losses.idxmin()
    start = values.loc[:end].idxmax()
    return {"值": float(losses.loc[end]), "起日": str(start), "止日": str(end)}


def sharpe(values):
    returns = with_initial(values).pct_change().iloc[1:]
    deviation = returns.std(ddof=1)
    return (float(returns.mean() / deviation * math.sqrt(c.ANNUAL_SESSIONS))
            if deviation > 0 else None)


def recalculate(equity, trades, initial_cash, open_positions=(), open_count=0):
    equity = equity.set_index("日期")
    account = equity["总权益"] / initial_cash
    benchmark = equity["沪深300归一化净值"]
    shares_sold = trades.get("卖出股数", trades["股数"])
    traded = float((trades["买入价"] * trades["股数"]).sum()
                   + (trades["卖出价"] * shares_sold).sum())
    traded += sum(p["买入价"] * p["股数"] for p in open_positions)
    years = len(equity) / c.ANNUAL_SESSIONS
    average = equity["总权益"].mean()
    complete = len(open_positions) == open_count
    return {
        "夏普比率": sharpe(account), "沪深300夏普比率": sharpe(benchmark),
        "夏普口径": SHARPE_BASIS,
        "总成交额": traded if complete else None, "回测年数": years,
        "年化换手率": float(traded / 2 / average / years) if complete and average > 0 else None,
        "换手口径": TURNOVER_BASIS,
        "最大回撤": drawdown(with_initial(account)),
        "沪深300最大回撤": drawdown(with_initial(benchmark)),
        "最大回撤(旧口径,不含初始净值)": drawdown(account),
        "沪深300最大回撤(旧口径,不含初始净值)": drawdown(benchmark),
    }
