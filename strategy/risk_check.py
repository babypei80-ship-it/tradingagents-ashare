"""只读本地持仓与通达信日线，生成风险体检及参考权重。"""
import argparse
import math
from pathlib import Path

from arch import arch_model
import numpy as np
import pandas as pd
from scipy.special import xlogy
from scipy.stats import chi2, norm, t

from .config import CORP_ACTION_THRESHOLD, ROOT
from .position_sizing import dirichlet_weights, reference_weights
from .research_output import DIST_OUTPUT, new_destination
from .tdx_bars import VIPDOC, read_day

DEFAULT_HOLDINGS = ROOT.parent / "watchlist" / "holdings.csv"
DEFAULT_OUTPUT = DIST_OUTPUT / "holdings_risk"
LOOKBACK = 500


def adjusted_returns(bars):
    """通达信价格精确到分，以整数乘法比较含边界的开盘缺口。"""
    bars = bars.sort_index()
    previous = bars["收盘"].shift()
    scale = 10_000
    gap = (bars["开盘"].mul(100).round() - previous.mul(100).round()).abs()
    large_gap = gap * scale >= previous.mul(100).round() * round(CORP_ACTION_THRESHOLD * scale)
    return (bars["收盘"] / previous.where(~large_gap, bars["开盘"]) - 1).dropna()


def student_fit(sample):
    if len(sample) < 10 or np.ptp(sample) == 0:
        return None
    df, loc, scale = t.fit(100 * np.asarray(sample))
    if np.isfinite([df, loc, scale]).all() and df > 0 and scale > 0:
        return df, loc / 100, scale / 100
    return None


def historical_index(size, confidence):
    return size * (100 - confidence) // 100


def kupiec(violations, n, probability):
    if n <= 0 or not 0 <= violations <= n or not 0 < probability < 1:
        raise ValueError("无效的违约次数、样本数或违约概率")
    rate = violations / n
    null = xlogy(violations, probability) + xlogy(n - violations, 1 - probability)
    fitted = xlogy(violations, rate) + xlogy(n - violations, 1 - rate)
    return float(chi2.sf(max(0, 2 * (fitted - null)), 1))


def rolling_coverage(returns, window=250):
    hits = {(level, method): [] for level in (95, 99)
            for method in ("历史模拟", "参数法（正态）", "参数法（Student-t）")}
    values = returns.to_numpy()
    for i in range(window, len(values)):
        sample = values[i - window:i]
        losses = np.sort(-sample)[::-1]
        mean, sigma = sample.mean(), sample.std(ddof=1)
        fit = student_fit(sample)
        for level in (95, 99):
            alpha = (100 - level) / 100
            limits = (losses[historical_index(window, level)], -mean + sigma * norm.isf(alpha),
                      -t.ppf(alpha, *fit) if fit else np.nan)
            for method, limit in zip(("历史模拟", "参数法（正态）", "参数法（Student-t）"), limits):
                if np.isfinite(limit):
                    hits[level, method].append(-values[i] > limit)
    rows = []
    for (level, method), breaches in hits.items():
        if breaches:
            n, count = len(breaches), int(sum(breaches))
            alpha = (100 - level) / 100
            rows.append((level, method, n, count, n * alpha, count / n, kupiec(count, n, alpha)))
    return pd.DataFrame(rows, columns=["置信度（%）", "方法", "预测日数", "违约次数", "期望", "违约率", "Kupiec p值"])


def tail_risk(returns, value):
    """历史分位取经验分布逆 CDF，CVaR 取尾部质量的平均损失。"""
    if len(returns) < 2 or not np.isfinite(returns).all():
        raise ValueError("尾部风险需要至少两个有限日收益")
    rows = []
    for horizon in (1, 10):
        historical = returns if horizon == 1 else (
            (1 + returns).rolling(horizon).apply(np.prod, raw=True).dropna() - 1
        )
        losses = np.sort(-historical.to_numpy())[::-1]
        mean = returns.mean() * horizon
        sigma = returns.std(ddof=1) * math.sqrt(horizon)
        fit = student_fit(historical)
        for confidence in (95, 99):
            tail = (100 - confidence) / 100
            var = cvar = np.nan
            if len(losses):
                mass = len(losses) * (100 - confidence)
                full, remainder = divmod(mass, 100)
                var = losses[full]
                cvar = (losses[:full].sum() + remainder / 100 * var) / (mass / 100)
            rows.append(("历史模拟", horizon, confidence, len(losses), var, cvar))
            z = norm.isf(tail)
            rows.append(("参数法（正态）", horizon, confidence, len(returns),
                         -mean + sigma * z, -mean + sigma * norm.pdf(z) / tail))
            if confidence == 99:
                var = cvar = np.nan
                if fit:
                    df, loc, scale = fit
                    q = t.ppf(tail, df)
                    var = -loc - scale * q
                    if df > 1:
                        factor = (df + q * q) / (df - 1)
                        cvar = -loc + scale * factor * math.exp(t.logpdf(q, df) - math.log(tail))
                    else:
                        empirical_tail = losses[losses >= var]
                        if len(empirical_tail):
                            cvar = empirical_tail.mean()
                rows.append(("参数法（Student-t）", horizon, confidence, len(losses), var, cvar))
    table = pd.DataFrame(rows, columns=["方法", "期限（日）", "置信度（%）", "样本量",
                                        "VaR比例", "CVaR比例"])
    table["VaR金额（元）"] = table["VaR比例"] * value
    table["CVaR金额（元）"] = table["CVaR比例"] * value
    return table


def next_day_volatility(returns, dist="t"):
    """GARCH(1,1) 常数均值与可选误差分布，输入缩放到百分数拟合。"""
    if dist not in ("t", "skewt", "normal"):
        raise ValueError("GARCH 误差分布须为 t、skewt 或 normal")
    observed = returns.tail(60).std(ddof=1) if len(returns) >= 60 else np.nan
    forecast, status = np.nan, "样本不足60日"
    if len(returns) >= 60:
        status = "收益无波动"
        if returns.std(ddof=1) > 0:
            fitted = arch_model(100 * returns, p=1, q=1, rescale=False, dist=dist).fit(
                disp="off", show_warning=False
            )
            status = "拟合未收敛或预测无效"
            if fitted.convergence_flag == 0:
                variance = fitted.forecast(horizon=1, reindex=False).variance.iloc[-1, 0]
                if np.isfinite(variance) and variance >= 0:
                    forecast = math.sqrt(variance) / 100
                    status = "波动放大" if forecast > observed else "未见放大"
    return forecast, observed, status


def risk_contributions(covariance, weights):
    marginal_variance = covariance @ weights
    variance = weights @ marginal_variance
    if variance <= 0:
        raise ValueError("组合方差须大于零")
    return pd.DataFrame({"方差贡献占比": weights * marginal_variance / variance,
                         "边际日波动贡献": marginal_variance / math.sqrt(variance)})


def concentration_check(returns, weights, concentration=100, samples=2000, symbol="000601"):
    covariance = returns.cov().to_numpy()
    current = weights["当前市值权重"].to_numpy()
    rows = []

    def measures(draws):
        marginal = draws @ covariance
        variance = (draws * marginal).sum(axis=1)
        losses = -(returns.to_numpy() @ draws.T)
        rank = len(returns) - 1 - historical_index(len(returns), 95)
        result = {"组合日波动": np.sqrt(variance),
                  "1日95%历史VaR": np.partition(losses, rank, axis=0)[rank],
                  "最大单股权重": draws.max(axis=1)}
        if symbol in returns.columns:
            i = returns.columns.get_loc(symbol)
            result[f"{symbol}权重"] = draws[:, i]
            result[f"{symbol}方差贡献"] = draws[:, i] * marginal[:, i] / variance
        return result

    point = measures(current[None, :])
    for center in ("当前市值权重", "风险平价"):
        draws = dirichlet_weights(weights[center], concentration, samples)
        for metric, values in measures(draws).items():
            value = point[metric][0]
            rows.append((center, metric, *np.quantile(values, [.05, .50, .95]),
                         value, float(np.mean(values <= value))))
    return pd.DataFrame(rows, columns=["抽样中心", "指标", "5%分位", "50%分位", "95%分位",
                                        "当前点估计", "当前点经验百分位"])


def _markdown(table, percentages=()):
    table = table.copy()
    for column in table:
        table[column] = table[column].map(
            lambda value: "—" if pd.isna(value) else
            (format(value, ".2%" if column in percentages else ",.4f")
             if isinstance(value, float) else str(value)).replace("|", r"\|")
        )
    rows = [list(table.columns), ["---"] * len(table.columns), *table.to_numpy().tolist()]
    return "\n".join("| " + " | ".join(row) + " |" for row in rows)


def write_report(holdings_path, vipdoc, output_dir, lookback=LOOKBACK, garch_dist="t",
                 concentration=100, samples=2000, concentration_symbol="000601"):
    destination = new_destination(output_dir)
    if lookback < 2:
        raise ValueError("回望窗口至少 2 日")
    holdings = pd.read_csv(holdings_path, encoding="utf-8-sig", dtype={"代码": str})
    holdings = holdings.set_index("代码")
    if not holdings.index.is_unique:
        raise ValueError("持仓代码重复")
    shares = pd.to_numeric(holdings["股数"])
    if holdings.empty or not np.isfinite(shares).all() or (shares <= 0).any():
        raise ValueError("持仓须非空且股数须为有限正数")
    bars = {code: read_day(code, vipdoc) for code in holdings.index}
    histories = {code: adjusted_returns(frame) for code, frame in bars.items()}
    returns = pd.concat(histories, axis=1, join="inner").sort_index().tail(lookback)
    marks = pd.Series({code: frame["收盘"].iloc[-1] for code, frame in bars.items()})
    mark_dates = pd.Series({code: frame.index[-1].date().isoformat()
                            for code, frame in bars.items()})
    values = marks * shares
    total = values.sum()
    weights = values / total
    tables = {"var_cvar": tail_risk(returns @ weights, total)}
    covariance = returns.cov()
    tables["volatility"] = holdings[["名称"]].assign(估值日=mark_dates, 最新收盘=marks, 市值=values)
    tables["volatility"][["GARCH预测日波动", "近60日已实现日波动", "状态"]] = pd.DataFrame.from_dict(
        {code: next_day_volatility(series.tail(lookback), garch_dist) for code, series in histories.items()},
        orient="index",
    )
    tables["correlation"] = returns.corr()
    tables["contributions"] = risk_contributions(covariance, weights)
    tables["weights"] = reference_weights(covariance, weights)
    headings = ("VaR 与 CVaR", "个股波动与最新估值", "相关系数矩阵", "组合风险贡献", "参考权重与差异")
    percentages = (("VaR比例", "CVaR比例"), ("GARCH预测日波动", "近60日已实现日波动"),
                   (), ("方差贡献占比", "边际日波动贡献"), tuple(tables["weights"].columns))
    report = [
        "# 持仓风险体检",
        f"数据截止日期为 {mark_dates.max()}（所读持仓日线的最后一日）。各股估值日见波动表。"
        f"组合共同收益样本截至 {returns.index[-1].date()}，起于 {returns.index[0].date()}。"
        f"请求回望 {lookback} 日，实际使用 {len(returns)} 个共同收益观测。"
        + ("样本不足，采用可用的完整日期交集。" if len(returns) < lookback else ""),
        f"当前股票总市值为 {total:,.2f} 元。用清单股数乘各股最新不复权收盘，"
        "将所得市值权重固定后回望历史。先按各股自身前一根日线计算收益，再取共同日期，"
        "停牌后复牌的前收可能跨多个市场交易日。相关、方差贡献和参考权重使用同一共同样本。"
        "各股 GARCH 用该股最近可用收益，近60日波动为同一收益口径的样本标准差，"
        "两者均为未年化日波动。边际日波动贡献为组合波动对单个权重的偏导。",
        f"本地日线不复权。开盘相对前收跳空绝对值达到 {CORP_ACTION_THRESHOLD:.0%}（含边界）时，"
        "用收盘除以开盘减一，否则用收盘除以前收减一。该近似不是官方复权因子，"
        "也会剔除达到阈值的交易性跳空。阈值以下的小额现金分红不调整，与 v2 小额分红不调仓一致。",
        f"GARCH(1,1) 的误差分布为 {garch_dist}。",
        "报告默认采用历史模拟法。方案实证中 95% Student-t 的覆盖比历史法差，"
        "95% 继续采用历史法。正态法不能单独用于 99% 风险估计。",
        "Student-t 分别拟合 1 日收益与 10 日复利收益的 99% 尾部，CVaR 使用解析尾部期望。"
        "自由度 ≤ 1 时用超过拟合 VaR 的样本平均损失。少于 10 个收益观测、收益恒定，"
        "或解析期望不存在且没有超阈值样本时，相应指标留空。",
        "历史法使用经验分位和尾部概率加权均值，10 日窗口滚动复利且相互重叠。"
        "正态法按 10 倍日均值和 √10 倍日样本标准差推算 10 日损失。"
        "比例乘当前总市值得到金额，负损失表示收益。"
        + ("共同样本不足 10 日，历史法 10 日指标留空。" if len(returns) < 10 else ""),
    ]
    for (key, table), title, columns in zip(tables.items(), headings, percentages):
        table.index.name = "代码"
        display = table if key == "var_cvar" else table.reset_index()
        report.extend((f"## {title}", _markdown(display, columns)))
    dispersion = concentration_check(returns, tables["weights"], concentration, samples,
                                     concentration_symbol)
    tables["concentration"] = dispersion
    report.extend(("## Dirichlet 集中度稳健性检验",
                   f"每个中心抽样 {samples} 次，种子 20261130，alpha = {concentration:g} × 中心权重。"
                   "当前点经验百分位为抽样指标不高于当前点的比例。抽样用于检验权重扰动下的风险，"
                   "不用于确定目标持仓。"
                   + (f"组合未持有 {concentration_symbol}，省略该股指标。"
                      if concentration_symbol not in returns else ""),
                   _markdown(dispersion, tuple(dispersion.columns[2:]))))
    coverage = rolling_coverage(returns @ weights)
    tables["coverage"] = coverage
    report.extend(("## 1 日 VaR 滚动覆盖回测",
                   "逐日使用之前 250 个观测估计下一日 VaR，实际损失严格超过 VaR 计为违约。"
                   "历史分位与主表同口径。Student-t 仅计入可拟合的窗口。Kupiec 检验无条件覆盖，99% 的违约期望较低，"
                   "检验力有限，违约聚集需另行分析。",
                   "样本不足，至少需要 251 个共同收益观测。" if coverage.empty else
                   _markdown(coverage, ("违约率",))))
    report.append("模拟研究，不构成投资建议。历史风险不代表未来。")

    destination.mkdir(parents=True, exist_ok=False)
    for key, table in tables.items():
        table.to_csv(destination / f"{key}.csv", index=key not in ("var_cvar", "coverage", "concentration"), encoding="utf-8-sig")
    (destination / "report.md").write_text("\n\n".join(report) + "\n", encoding="utf-8")
    return destination / "report.md"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--holdings", type=Path, default=DEFAULT_HOLDINGS)
    parser.add_argument("--vipdoc", type=Path, default=VIPDOC)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--lookback", type=int, default=LOOKBACK)
    parser.add_argument("--garch-dist", choices=("t", "skewt", "normal"), default="t")
    parser.add_argument("--concentration", type=float, default=100)
    parser.add_argument("--dirichlet-samples", type=int, default=2000)
    parser.add_argument("--concentration-symbol", default="000601")
    args = parser.parse_args()
    try:
        report = write_report(args.holdings, args.vipdoc, args.output_dir, args.lookback,
                              args.garch_dist, args.concentration, args.dirichlet_samples,
                              args.concentration_symbol)
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"持仓体检失败：{error}\n")
    print(report)


if __name__ == "__main__":
    main()
