"""供回测显式选用的平方根冲击费用。"""
import math


def impact_cost(traded_amount, daily_turnover, k=0.0):
    """金额及当日成交额同币种，买卖金额取绝对值，结果为同币种费用。"""
    if not math.isfinite(k) or k < 0:
        raise ValueError("冲击系数须有限且非负")
    if k == 0 or traded_amount == 0:
        return 0.0
    if not math.isfinite(traded_amount) or not math.isfinite(daily_turnover) or daily_turnover <= 0:
        raise ValueError("启用冲击时需要有限成交金额和正的当日成交额")
    amount = abs(traded_amount)
    return k * amount * math.sqrt(amount / daily_turnover)
