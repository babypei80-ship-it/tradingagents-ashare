"""独立回测诊断，夏普和试验间夏普方差均以观测频率计。"""
import math

import numpy as np
import pandas as pd
from scipy.stats import norm

from .config import ANNUAL_SESSIONS
from .metrics import with_initial


def calmar(values):
    """输入按时间排列且以初始资金归一化的期末净值。"""
    if values.empty:
        return None
    path = with_initial(values)
    maximum_loss = (1 - path / path.cummax()).max()
    annual = values.iloc[-1] ** (ANNUAL_SESSIONS / len(values)) - 1
    return float(annual / maximum_loss) if maximum_loss > 0 else None


def information_ratio(returns, benchmark):
    """对齐日期后，以日超额收益的均值和样本标准差年化。"""
    active = pd.concat([returns, benchmark], axis=1, join="inner").dropna()
    excess = active.iloc[:, 0] - active.iloc[:, 1]
    tracking_error = excess.std(ddof=1)
    return float(excess.mean() / tracking_error * math.sqrt(ANNUAL_SESSIONS)) if tracking_error > 0 else None


def expected_max_sharpe(trials, sharpe_variance):
    """Bailey & López de Prado (2014) 式 (2)，零均值原假设。"""
    if (not isinstance(trials, (int, np.integer)) or trials < 1
            or not math.isfinite(sharpe_variance) or sharpe_variance < 0):
        raise ValueError("试验数须为正整数，试验间夏普方差须有限且非负")
    if trials == 1 or sharpe_variance == 0:
        return 0.0
    gamma = 0.5772156649015329
    return math.sqrt(sharpe_variance) * (
        (1 - gamma) * norm.isf(1 / trials) + gamma * norm.isf(1 / (trials * math.e))
    )


def deflated_sharpe_ratio(sharpe, observations, skewness, kurtosis, trials, sharpe_variance):
    """计算 PSR(SR*)。峰度使用原始峰度，正态分布取 3。"""
    if observations < 2 or not all(map(math.isfinite, (observations, sharpe, skewness, kurtosis))):
        raise ValueError("DSR 需要至少两个观测及有限的夏普、偏度和峰度")
    threshold = expected_max_sharpe(trials, sharpe_variance)
    sampling_term = 1 - skewness * sharpe + (kurtosis - 1) * sharpe ** 2 / 4
    if sampling_term <= 0:
        raise ValueError("PSR 方差项须为正")
    return float(norm.cdf((sharpe - threshold) * math.sqrt((observations - 1) / sampling_term)))
