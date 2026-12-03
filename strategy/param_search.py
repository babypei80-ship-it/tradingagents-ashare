"""基于本地日线的走步寻参、样本外检验与中文报告。"""
from dataclasses import replace
from datetime import timedelta

import numpy as np
import pandas as pd
from scipy.optimize import differential_evolution, dual_annealing
from scipy.stats import kurtosis, skew

from . import metrics, overfitting
from .indicator_backtest import simulate
from .indicator_strategy import DEFAULT_SYMBOLS, Parameters
from .position_sizing import beta_half_kelly
from .research_output import new_destination

SEED = 20261130
BOUNDS = ((3, 10), (15, 40), (0.03, 0.10), (0.10, 0.30))
DE_MAXITER = 12
DE_POPSIZE = 8
DA_MAXFUN = 416
DSR_THRESHOLD = 0.95


def walk_forward(start, end):
    """每个样本外窗口最长 12 个月，向前滚动取 24 个月训练。"""
    first = pd.Timestamp(start)
    last = pd.Timestamp(end)
    while first <= last:
        following = first + pd.DateOffset(months=12)
        train_start = first - pd.DateOffset(months=24)
        train_end = first - timedelta(days=1)
        test_end = min(last, following - timedelta(days=1))
        yield tuple(day.date().isoformat() for day in (train_start, train_end, first, test_end))
        first = following


def candidate(vector, base):
    if not all(np.isfinite(x) and lo <= x <= hi for x, (lo, hi) in zip(vector, BOUNDS, strict=True)):
        return None
    fast, slow = (int(round(x)) for x in vector[:2])
    if fast >= slow:
        return None
    return replace(base, fast_ma=fast, slow_ma=slow, stop_loss=float(vector[2]),
                   position_pct=float(vector[3]))


def evaluate(frames, start, end, p):
    values, closed = {}, {}
    for code in DEFAULT_SYMBOLS:
        _, equity, trades, _ = simulate(code, frames[code].loc[:end], start, end, p)
        values[code] = equity["nav"]
        closed[code] = [trade["pnl"] for trade in trades if trade["side"] == "卖出"]
    # 三个独立账户各获相同初始资金，缺失交易日沿用最近估值。
    aligned = pd.concat(values, axis=1).sort_index().ffill().fillna(1.0)
    values["合计"] = aligned.mean(axis=1)
    closed["合计"] = [pnl for trades in closed.values() for pnl in trades]
    return values, closed


def daily_returns(nav):
    return metrics.with_initial(nav).pct_change().iloc[1:]


def daily_sharpe(returns):
    volatility = returns.std(ddof=1)
    return float(returns.mean() / volatility) if volatility > 0 else None


def out_of_sample(nav, trials, variance):
    returns = daily_returns(nav)
    sharpe = daily_sharpe(returns)
    skewness = raw_kurtosis = np.nan
    dsr = None
    if sharpe is not None and len(returns) >= 4:
        skewness = float(skew(returns))
        raw_kurtosis = float(kurtosis(returns, fisher=False))
    if np.isfinite([skewness, raw_kurtosis]).all():
        dsr = overfitting.deflated_sharpe_ratio(
            sharpe=sharpe, observations=len(returns), skewness=skewness, kurtosis=raw_kurtosis,
            trials=trials, sharpe_variance=variance)
    passed = sharpe is not None and sharpe > 0 and dsr is not None and dsr >= DSR_THRESHOLD
    return (nav.index[0], nav.index[-1], float(nav.iloc[-1] - 1), sharpe,
            len(returns), skewness, raw_kurtosis, dsr, "通过" if passed else "未通过")


def search_window(frames, window, seed=SEED):
    train_start, train_end, test_start, test_end = window
    if not train_start <= train_end < test_start <= test_end:
        raise ValueError("走步窗口须先训练再测试")
    training = {code: bars.loc[:train_end] for code, bars in frames.items()}
    base = Parameters()

    def optimize(algorithm):
        scores = []
        calls = 0
        best_params, best_score = None, -np.inf

        def objective(vector):
            nonlocal calls, best_params, best_score
            calls += 1
            p = candidate(vector, base)
            if p is None:
                return 1e6
            nav, _ = evaluate(training, train_start, train_end, p)
            score = daily_sharpe(daily_returns(nav["合计"])) or 0.0
            scores.append(score)
            if score > best_score:
                best_params, best_score = p, score
            return -score

        if algorithm == "DE":
            differential_evolution(objective, BOUNDS, seed=seed, maxiter=DE_MAXITER,
                                   popsize=DE_POPSIZE, polish=False, workers=1)
        else:
            dual_annealing(objective, BOUNDS, seed=seed, maxfun=DA_MAXFUN, no_local_search=True)
        if best_params is None:
            raise ValueError(f"{algorithm} 未评估到合法参数")
        return best_params, calls, float(np.var(scores, ddof=1)) if len(scores) > 1 else 0.0, best_score

    baseline, _ = evaluate(training, train_start, train_end, base)
    selected = {"默认": (base, 1, 0.0, daily_sharpe(daily_returns(baseline["合计"])))}
    for algorithm in ("DE", "DA"):
        selected[algorithm] = optimize(algorithm)
    rows, beta_rows = [], []
    for method, (p, trials, variance, train_sharpe) in selected.items():
        values, closed = evaluate(frames, test_start, test_end, p)
        for code, nav in values.items():
            rows.append((method, code, train_start, train_end, test_start, test_end,
                         p.fast_ma, p.slow_ma, p.stop_loss, p.position_pct, trials, variance,
                         train_sharpe, *out_of_sample(nav, trials, variance)))
            if method == "默认":
                wins = [pnl for pnl in closed[code] if pnl > 0]
                losses = [-pnl for pnl in closed[code] if pnl < 0]
                payoff = np.mean(wins) / np.mean(losses) if wins and losses else None
                estimate = beta_half_kelly(len(wins), len(losses), payoff) if payoff else {}
                beta_rows.append((test_start, code, len(wins), len(losses), payoff,
                                  *(estimate.get(key) for key in (
                                      "posterior_mean", "posterior_5pct", "posterior_95pct",
                                      "half_kelly", "conservative_half_kelly", "recommended",
                                      "recommendation_basis"))))
    return rows, beta_rows


def search_report(frames, start, end, output_dir, seed=SEED):
    from .risk_check import _markdown

    destination = new_destination(output_dir)
    rows, beta_rows = [], []
    for window in walk_forward(start, end):
        results, sizing = search_window(frames, window, seed)
        rows.extend(results)
        beta_rows.extend(sizing)
    if not rows:
        raise ValueError("寻参需要至少一个样本外窗口")
    table = pd.DataFrame(rows, columns=[
        "方法", "标的", "训练起日", "训练止日", "测试起日", "测试止日",
        "快均线", "慢均线", "止损", "仓位", "试验次数N", "试验夏普方差", "训练合计日夏普",
        "实际首日", "实际末日", "总收益", "样本外日夏普", "观测数T", "偏度", "原始峰度", "DSR", "结果",
    ])
    sizing = pd.DataFrame(beta_rows, columns=[
        "测试起日", "标的", "胜场", "负场", "盈亏比", "后验均值", "5%分位", "95%分位",
        "点估计半凯利", "保守半凯利", "研究参考值", "参考口径",
    ])
    summary = (table.loc[table["标的"] == "合计"].groupby("方法", sort=False)["结果"]
               .apply(lambda results: "通过" if (results == "通过").all() else "未通过"))
    lines = [
        "# 指标 ETF 走步寻参",
        f"样本外请求日期为 {start} 至 {end}。各窗口实际交易日期见结果表。数据来自本地通达信不复权日线。",
        "每个窗口取样本外起点前连续 24 个月训练，随后最多 12 个月测试。训练和测试各自从现金起步，"
        "指标可用窗口开始前的日线预热，输入截止于各自窗口末日。三个账户等额起步，合计净值逐日取平均，"
        "缺失交易日沿用上次估值。窗口末日未平仓部分按策略收盘估值。",
        f"快均线 3–10、慢均线 15–40（按最近整数取整且快线小于慢线），止损 3%–10%，仓位 10%–30%。"
        f"其余参数沿用策略默认值。随机种子 {seed}。DE maxiter={DE_MAXITER}、popsize={DE_POPSIZE}、"
        f"workers=1、无末端精修。DA maxfun={DA_MAXFUN}、无局部搜索。",
        "搜索最大化样本内合计日夏普。N 记录目标函数实际调用次数，含重复和非法候选。"
        "DSR 的试验间夏普方差来自对应算法的有效样本内合计日夏普，无波动的候选按零计；默认参数 N=1。"
        "样本外日收益含相对初始净值的首日收益，无风险利率为零。偏度和原始峰度用样本中心矩计算，正态峰度为 3。",
        "通过标准为样本外日夏普 > 0 且 DSR ≥ 0.95。指标不可计算或低于门槛均标记「未通过」。"
        "算法总评要求所有窗口的合计结果均通过。单只结果为诊断，使用同一轮的 N 与试验间方差。",
        "## 算法总评",
        _markdown(summary.rename_axis("方法").reset_index()),
        "## 参数与样本外检验",
        _markdown(table, ("止损", "仓位", "总收益")),
        "## Beta 后验半凯利",
        "示例取同一走步回测中默认参数的样本外已平仓交易，盈亏比为平均盈利除以平均亏损绝对值。"
        "排除零盈亏，缺少胜场或负场时无法估计盈亏比，留空。Beta(1,1) 后验按均值和 5% 分位"
        "分别代入二元凯利公式，取半后截断到 0%–25%。少于 20 笔时优先采用保守值。",
        _markdown(sizing, tuple(sizing.columns[5:11])),
        "模拟盘不自动换参。未通过结果不得用于模拟盘参数推荐。历史样本有限，研究结果不构成投资建议。",
    ]
    destination.mkdir(parents=True, exist_ok=False)
    table.to_csv(destination / "search.csv", index=False, encoding="utf-8-sig")
    sizing.to_csv(destination / "beta_kelly.csv", index=False, encoding="utf-8-sig")
    report = destination / "report.md"
    report.write_text("\n\n".join(lines) + "\n", encoding="utf-8")
    return report
