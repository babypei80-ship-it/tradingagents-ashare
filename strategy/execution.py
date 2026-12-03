"""回测与模拟盘共用的逐日撮合与账务。"""
from dataclasses import dataclass, field
import math

from . import config as c
from .rules import levels

LIMIT_RETURN_TOLERANCE = 0.002
ONE_PRICE_REL_TOLERANCE = 1e-6

TRADE_COLUMNS = [
    "代码", "名称", "策略", "信号日", "买入日", "买入价", "股数", "止损价", "止盈价",
    "卖出日", "卖出价", "卖出原因", "手续费合计", "盈亏金额", "盈亏百分比", "持有天数",
]
NAV_COLUMNS = ["日期", "现金", "市值", "总权益", "沪深300归一化净值"]
POSITION_COLUMNS = [
    "代码", "名称", "策略", "信号日", "买入日", "买入价", "股数", "止损价", "止盈价",
    "信号日MA20", "买入手续费", "最近收盘", "待卖原因",
]


@dataclass
class Position:
    code: str
    name: str
    strategy: str
    signal_date: str
    date: str
    price: float
    shares: int
    stop: float
    take: float
    ma: float
    fee: float
    mark: float
    exit_pending: str = ""

    def record(self):
        return dict(zip(POSITION_COLUMNS, (
            self.code, self.name, self.strategy, self.signal_date, self.date, self.price,
            self.shares, self.stop, self.take, self.ma, self.fee, self.mark, self.exit_pending,
        )))


@dataclass
class Book:
    cash: float
    positions: dict[str, Position] = field(default_factory=dict)
    limit_up_skips: int = 0
    limit_down_delays: int = 0


def fee(amount, sell=False):
    return max(amount * c.COMMISSION, c.MIN_COMMISSION) + (amount * c.STAMP_DUTY if sell else 0)


def size_order(price, budget, cash):
    lot_value = price * c.LOT
    lots = int(min(budget, cash) // lot_value)
    if lots and lots * lot_value + fee(lots * lot_value) > cash:
        # With either commission branch, both bounds must hold.
        lots = max(0, min(lots, math.floor((cash - c.MIN_COMMISSION) / lot_value),
                          math.floor(cash / (lot_value * (1 + c.COMMISSION)))))
    return lots * c.LOT


def limit_rate(code):
    return c.GROWTH_LIMIT if code.startswith(("300", "301")) else c.MAIN_LIMIT


def buy_rejection(signal, bar):
    if bar is None or not bar["开盘"] > 0:
        return "无可用开盘价"
    previous = bar["previous_close"]
    if previous > 0 and bar["开盘"] / previous >= 1 + (limit_rate(signal.code) - LIMIT_RETURN_TOLERANCE):
        return "涨停开盘"
    if bar["开盘"] > signal.close * (1 + c.MAX_GAP) + 1e-10:
        return "高开超过上限"
    return ""


def locked_down(code, bar):
    prev = bar["previous_close"]
    return (prev > 0 and math.isclose(bar["最高"], bar["最低"], rel_tol=ONE_PRICE_REL_TOLERANCE)
            and bar["收盘"] / prev <= 1 - (limit_rate(code) - LIMIT_RETURN_TOLERANCE))


def open_exit(position, bar):
    if position.exit_pending:
        return bar["开盘"], position.exit_pending
    if bar["开盘"] <= position.stop:
        return bar["开盘"], "止损"
    if bar["开盘"] >= position.take:
        return bar["开盘"], "止盈"
    return None


def market_row(frame, date):
    return frame.loc[date] if date in frame.index else None


def sell(book, position, date, raw_price, reason, held):
    price = raw_price * (1 - c.SLIPPAGE)
    amount = price * position.shares
    sell_fee = fee(amount, sell=True)
    book.cash += amount - sell_fee
    del book.positions[position.code]
    cost = position.price * position.shares + position.fee
    profit = amount - sell_fee - cost
    return dict(zip(TRADE_COLUMNS, (
        position.code, position.name, position.strategy, position.signal_date,
        position.date, position.price, position.shares, position.stop, position.take,
        date, price, reason, position.fee + sell_fee, profit, profit / cost * 100, held,
    )))


def step(book, date, frames, pending, session_numbers, final=False):
    day = date.strftime("%Y-%m-%d")
    session = session_numbers[day]
    budget = (book.cash + sum(p.mark * p.shares for p in book.positions.values())) / c.MAX_POSITIONS
    trades, orders = [], []
    intraday = []
    for p in list(book.positions.values()):
        held = session - session_numbers[p.date]
        bar = market_row(frames[p.code], date)
        if held < 1 or bar is None:
            continue
        if locked_down(p.code, bar):
            p.exit_pending = "跌停顺延"
            book.limit_down_delays += 1
            continue
        trigger = open_exit(p, bar)
        if trigger is None:
            intraday.append((p, bar, held))
        else:
            trades.append(sell(book, p, day, *trigger, held))

    for s in pending:
        bar = market_row(frames[s.code], date)
        if final:
            status = "回测最后一日，无法在区间内满足T+1"
        elif s.code in book.positions:
            status = "已持有"
        elif len(book.positions) >= c.MAX_POSITIONS:
            status = "仓位已满"
        else:
            status = buy_rejection(s, bar)
            if status == "涨停开盘":
                book.limit_up_skips += 1
            if not status:
                price = bar["开盘"] * (1 + c.SLIPPAGE)
                shares = size_order(price, budget, book.cash)
                if shares:
                    amount = price * shares
                    commission = fee(amount)
                    stop, take = levels(price, s.atr)
                    book.cash -= amount + commission
                    book.positions[s.code] = Position(
                        s.code, s.name, s.strategy, s.date, day, price, shares,
                        stop, take, s.ma, commission, price,
                    )
                    status = "成交"
                else:
                    status = "不足一手或现金不足"
        orders.append((s.code, s.strategy, status))

    for p, bar, held in intraday:
        if bar["最低"] <= p.stop:
            trades.append(sell(book, p, day, p.stop, "止损", held))
        elif bar["最高"] >= p.take:
            trades.append(sell(book, p, day, p.take, "止盈", held))
        elif final:
            trades.append(sell(book, p, day, bar["收盘"], "回测结束平仓", held))

    for p in book.positions.values():
        bar = market_row(frames[p.code], date)
        if bar is not None:
            p.mark = bar["收盘"]
        if not p.exit_pending:
            if bar is not None and p.mark < bar["ma"]:
                p.exit_pending = "趋势破位"
            elif session - session_numbers[p.date] + 1 >= c.MAX_HOLD:
                p.exit_pending = "时间到期"
    return trades, orders


def nav(book, day, benchmark):
    market_value = sum(p.mark * p.shares for p in book.positions.values())
    return dict(zip(NAV_COLUMNS, (day, book.cash, market_value, book.cash + market_value, benchmark)))
