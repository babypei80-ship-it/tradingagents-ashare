"""基于日收益协方差的多头参考权重与独立半凯利上限。"""
import math

import numpy as np
import pandas as pd
from scipy.optimize import minimize


def half_kelly_cap(edge, variance, cap=0.25):
    """收益优势和方差须同频，返回 [0, cap] 内的半凯利近似。"""
    if not all(map(math.isfinite, (edge, variance, cap))) or variance <= 0 or not 0 <= cap <= 1:
        raise ValueError("半凯利需要有限输入、正方差和 [0, 1] 内的上限")
    return min(cap, max(0.0, 0.5 * edge / variance))


def reference_weights(covariance, current):
    """返回当前权重、三组参考权重及各自与当前权重之差。"""
    covariance = covariance.loc[current.index, current.index]
    matrix = covariance.to_numpy()
    variances = np.diag(matrix)
    if not np.isfinite(matrix).all() or (variances <= 0).any():
        raise ValueError("参考权重需要有限协方差和正的个股方差")
    matrix = matrix / variances.mean()
    inverse = 1 / np.sqrt(variances)
    inverse /= inverse.sum()
    count = len(inverse)

    # 对数障碍目标的一阶条件使每只股票的方差贡献相等。
    if inverse @ matrix @ inverse <= 1e-12:
        raise ValueError("风险平价在存在零方差多头组合时可能无有限解")

    def parity_objective(weights):
        marginal = matrix @ weights
        return (0.5 * weights @ marginal - np.log(weights).mean(),
                marginal - 1 / (count * weights))

    parity = minimize(parity_objective, inverse, jac=True, method="L-BFGS-B",
                      bounds=[(1e-12, None)] * count, options={"gtol": 1e-10, "ftol": 1e-14})
    minimum = minimize(lambda w: (0.5 * w @ matrix @ w, matrix @ w), inverse,
                       jac=True, method="SLSQP", bounds=[(0, 1)] * count,
                       constraints=[{"type": "eq", "fun": lambda w: w.sum() - 1,
                                     "jac": lambda w: np.ones(count)}],
                       options={"ftol": 1e-12})
    if not parity.success or not minimum.success:
        raise ValueError(f"参考权重优化失败：{parity.message} / {minimum.message}")
    contributions = parity.x * (matrix @ parity.x)
    if not np.allclose(contributions, 1 / count, atol=1e-6, rtol=1e-4):
        raise ValueError("风险平价优化未达到等方差贡献")
    low_variance = minimum.x.clip(0, 1)
    result = pd.DataFrame({"当前市值权重": current, "波动率倒数": inverse,
                           "风险平价": parity.x / parity.x.sum(),
                           "最小方差": low_variance / low_variance.sum()})
    for column in ("波动率倒数", "风险平价", "最小方差"):
        result[f"{column}差异"] = result[column] - current
    return result


def beta_half_kelly(wins, losses, payoff, cap=0.25, prior=(1.0, 1.0)):
    """二元盈亏模型。少于 20 笔时，推荐值使用后验 5% 分位胜率。"""
    from scipy.stats import beta

    if any(not isinstance(n, (int, np.integer)) or n < 0 for n in (wins, losses)):
        raise ValueError("胜负场数须为非负整数")
    if not math.isfinite(payoff) or payoff <= 0:
        raise ValueError("盈亏比须为有限正数")
    a, b = prior
    if any(not math.isfinite(x) or x <= 0 for x in (a, b)):
        raise ValueError("Beta 先验参数须为有限正数")
    a, b = a + wins, b + losses
    mean = a / (a + b)
    low, high = map(float, beta.ppf([0.05, 0.95], a, b))
    point = half_kelly_cap(mean - (1 - mean) / payoff, 1, cap)
    conservative = half_kelly_cap(low - (1 - low) / payoff, 1, cap)
    small = wins + losses < 20
    return {"trades": wins + losses, "posterior_mean": mean, "posterior_5pct": low,
            "posterior_95pct": high, "half_kelly": point, "conservative_half_kelly": conservative,
            "recommended": conservative if small else point,
            "recommendation_basis": "后验5%分位（少于20笔）" if small else "后验均值"}


def dirichlet_weights(weights, concentration=100, samples=2000, seed=20261130):
    """在正权重中心附近抽样，alpha 为浓度乘中心权重。"""
    center = np.asarray(weights, dtype=float)
    if (center.ndim != 1 or not np.isfinite(center).all() or (center <= 0).any()
            or not np.isclose(center.sum(), 1) or not math.isfinite(concentration)
            or concentration <= 0 or samples < 1):
        raise ValueError("Dirichlet 需要和为 1 的正权重、正浓度和正样本数")
    return np.random.default_rng(seed).dirichlet(concentration * center, size=samples)
