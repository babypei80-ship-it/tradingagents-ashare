"""历史成分回测的双价格口径撮合。"""
from dataclasses import dataclass, field
from decimal import Decimal, ROUND_HALF_UP
from fractions import Fraction
import math
import pandas as pd

from . import config as c
from .execution import Position, TRADE_COLUMNS, fee, market_row, open_exit, size_order

CENT = Decimal("0.01")
TRADE_EXTRA = ["卖出股数", "复权调整次数", "卖出前持有股数", "卖出阶段"]


def decimal(value):
    return Decimal(str(value))


def round2(value):
    return float(decimal(value).quantize(CENT, rounding=ROUND_HALF_UP))


def slipped(price, sell=False):
    return round2(decimal(price) * (1 + decimal(c.SLIPPAGE) * (-1 if sell else 1)))


def limit_rate(code, is_st):
    if code.startswith(("300", "301", "688", "689")):
        # 注册制创业板、科创板的风险警示股票仍按 20%。
        return c.GROWTH_LIMIT
    if code.startswith(("4", "8", "9")):
        return c.BEIJING_LIMIT
    return c.ST_MAIN_LIMIT if is_st else c.MAIN_LIMIT


def limit_price(previous, code, is_st, down=False):
    rate = decimal(limit_rate(code, is_st))
    return round2(decimal(previous) * (1 - rate if down else 1 + rate))


def locked_down(bar, floor):
    return floor is not None and (
        round2(bar["开盘"]) <= floor
        or (bar["最高"] == bar["最低"] and round2(bar["收盘"]) <= floor)
    )


def raw_bars(frame):
    return frame.assign(previous_close=frame["收盘"].shift())


def close_ratios(qfq, raw):
    paired = qfq["收盘"].rename("qfq").to_frame().join(raw["收盘"].rename("raw"), how="inner")
    paired = paired.loc[(paired["qfq"] > 0) & (paired["raw"] > 0)
                        & (paired["qfq"] < math.inf) & (paired["raw"] < math.inf)]
    # 精确比较基于收盘价的比值，避免浮点误差影响 5% 边界。
    return pd.Series(
        [Fraction(str(adjusted)) / Fraction(str(unadjusted))
         for adjusted, unadjusted in paired.itertuples(index=False, name=None)],
        index=paired.index, dtype=object,
    )


def adjustment_factor(ratio, reference):
    if ratio is None:
        return None
    factor = ratio / reference
    # 东财双口径收盘比有日度噪声。低于默认 5% 的变动视为噪声或现金分红，
    # 不调整持股，也不把现金分红计入收益或再投资。除息缺口可能略增止损触发。
    # 10 转 10 等送转在收盘比变动达到阈值时仍会调整。
    if abs(factor - 1) >= Fraction(str(c.CORP_ACTION_THRESHOLD)):
        return factor
    return None


def corporate_action(p, ratio):
    factor = adjustment_factor(ratio, p.r_ref)
    if factor is None:
        return
    p.shares *= float(factor)
    p.stop = round2(decimal(p.stop) * factor.denominator / factor.numerator)
    p.take = round2(decimal(p.take) * factor.denominator / factor.numerator)
    p.cost_price = round2(decimal(p.cost_price) * factor.denominator / factor.numerator)
    p.r_ref = ratio
    p.adjustments += 1


@dataclass
class RawPosition(Position):
    shares: float
    bought: int = 0
    cost_price: float = 0.0
    adjustments: int = 0
    r_ref: Fraction = field(kw_only=True)


def entry_rejection(signal, bar, signal_bar, is_st):
    if (bar is None or signal_bar is None or not bar["开盘"] > 0
            or not signal_bar["收盘"] > 0 or not bar["previous_close"] > 0):
        return "无可用开盘价或前收盘"
    opening = round2(bar["开盘"])
    if opening >= limit_price(bar["previous_close"], signal.code, is_st):
        return "涨停开盘"
    if decimal(opening) > decimal(signal_bar["收盘"]) * (1 + decimal(c.MAX_GAP)):
        return "高开超过上限"
    return ""


def entry_levels(price, raw_atr):
    price = decimal(price)
    stop = round2(max(price - c.ATR_MULTIPLE * decimal(raw_atr),
                      price * (1 - decimal(c.MAX_LOSS))))
    take = round2(price + c.REWARD_RISK * (price - decimal(stop)))
    return stop, take


def sell(book, p, day, trigger, reason, held, phase):
    shares = math.floor(p.shares)
    price = slipped(trigger, sell=True)
    amount = shares * price
    commission = fee(amount, sell=True) if shares else 0
    cost = p.price * p.bought + p.fee
    profit = amount - commission - cost
    book.cash += amount - commission
    del book.positions[p.code]
    return dict(zip(TRADE_COLUMNS + TRADE_EXTRA, (
        p.code, p.name, p.strategy, p.signal_date, p.date, p.price, p.bought, p.stop, p.take,
        day, price, reason, p.fee + commission, profit, profit / cost * 100, held,
        shares, p.adjustments, p.shares, phase,
    )))


def delay(book, position):
    position.exit_pending = "跌停顺延"
    book.limit_down_delays += 1


def step(book, date, frames, raw, ratios, membership, pending, session_numbers, final=False):
    day = date.strftime("%Y-%m-%d")
    session = session_numbers[day]
    budget = (book.cash + sum(p.mark * p.shares for p in book.positions.values())) / c.MAX_POSITIONS
    trades, orders, intraday = [], [], []
    for p in list(book.positions.values()):
        held = session - session_numbers[p.date]
        bar = market_row(raw[p.code], date)
        if held < 1 or bar is None:
            continue
        corporate_action(p, ratios[p.code].get(date))
        previous = bar["previous_close"]
        floor = (limit_price(previous, p.code, membership.audit(p.code, date)[1], down=True)
                 if previous > 0 else None)
        # 开盘跌停即整日不成交，即使盘中打开跌停。
        if locked_down(bar, floor):
            delay(book, p)
            continue
        trigger = open_exit(p, bar)
        if trigger is None:
            intraday.append((p, bar, held, floor))
        else:
            trades.append(sell(book, p, day, *trigger, held, "开盘"))

    for signal in pending:
        code = signal.code
        if final:
            status = "回测最后一日，无法在区间内满足T+1"
        elif code in book.positions:
            status = "已持有"
        elif len(book.positions) >= c.MAX_POSITIONS:
            status = "仓位已满"
        else:
            bar = market_row(raw[code], date)
            signal_bar = market_row(raw[code], pd.Timestamp(signal.date))
            status = entry_rejection(signal, bar, signal_bar, membership.audit(code, date)[1])
            if status == "涨停开盘":
                book.limit_up_skips += 1
            entry_ratio = ratios[code].get(date)
            if not status and entry_ratio is None:
                status = "无有效双口径收盘价"
            if not status:
                price = slipped(bar["开盘"])
                shares = size_order(price, budget, book.cash)
                if shares:
                    commission = fee(price * shares)
                    ratio = signal.close / signal_bar["收盘"]
                    stop, take = entry_levels(price, signal.atr / ratio)
                    book.cash -= price * shares + commission
                    book.positions[code] = RawPosition(
                        code, signal.name, signal.strategy, signal.date, day, price, float(shares),
                        stop, take, signal.ma, commission, price, bought=shares, cost_price=price,
                        r_ref=entry_ratio,
                    )
                    status = "成交"
                else:
                    status = "不足一手或现金不足"
        orders.append((code, signal.strategy, status))

    for p, bar, held, floor in intraday:
        stop = max(p.stop, floor) if floor is not None else p.stop
        if bar["最低"] <= stop:
            # 止损低于跌停且最低触及跌停时，按跌停价也假定无法成交。
            if stop > p.stop:
                delay(book, p)
            else:
                trades.append(sell(book, p, day, stop, "止损", held, "盘中"))
        elif bar["最高"] >= p.take:
            trades.append(sell(book, p, day, p.take, "止盈", held, "盘中"))
        elif final:
            trades.append(sell(book, p, day, bar["收盘"], "回测结束平仓", held, "收盘"))

    for p in book.positions.values():
        bar = market_row(raw[p.code], date)
        if bar is not None:
            p.mark = bar["收盘"]
        adjusted = market_row(frames[p.code], date)
        if not p.exit_pending:
            if adjusted is not None and adjusted["收盘"] < adjusted["ma"]:
                p.exit_pending = "趋势破位"
            elif session - session_numbers[p.date] + 1 >= c.MAX_HOLD:
                p.exit_pending = "时间到期"
    return trades, orders
