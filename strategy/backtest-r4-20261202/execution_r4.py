"""r4 双价格撮合，支持买入限制、不同均线口径和跌停顺延。"""

from collections import Counter
from dataclasses import dataclass

import pandas as pd

from strategy import config as c, execution_v2 as v2
from strategy.execution import fee, market_row, open_exit, size_order

from r4_config import MAX_DAILY_ENTRIES, MAX_PER_INDUSTRY, UNKNOWN_INDUSTRY

DAILY_SKIP = "因上限未建观察-每日上限"
INDUSTRY_SKIP = "因上限未建观察-行业上限"
ESTIMATED_STOP_SKIP = "开盘已到达或跌破预估止损"
DELAY_COLUMN = "顺延次数"


@dataclass
class RawPosition(v2.RawPosition):
    limit_down_delays: int = 0


def record_delay(book, position):
    position.limit_down_delays += 1
    book.limit_down_delays += 1


def sell(book, position, day, trigger, reason, held, phase):
    trade = v2.sell(book, position, day, trigger, reason, held, phase)
    trade[DELAY_COLUMN] = position.limit_down_delays
    return trade


def prepare_raw(bars, paired_dates, ma_basis):
    raw = v2.raw_bars(bars)
    if ma_basis == "raw":
        # 先用完整的未复权日线计算均线，再筛选双口径配对的撮合日期。
        raw["ma"] = raw["收盘"].rolling(c.FAST_MA).mean()
    return raw.loc[paired_dates]


def step(book, date, frames, raw, ratios, membership, pending, session_numbers,
         final=False, *, industries, ma_basis="qfq"):
    day = date.strftime("%Y-%m-%d")
    session = session_numbers[day]
    budget = (book.cash + sum(p.mark * p.shares for p in book.positions.values())) / c.MAX_POSITIONS
    trades, orders, intraday = [], [], []
    for p in list(book.positions.values()):
        held = session - session_numbers[p.date]
        bar = market_row(raw[p.code], date)
        if held < 1 or bar is None:
            continue
        v2.corporate_action(p, ratios[p.code].get(date))
        previous = bar["previous_close"]
        floor = (v2.limit_price(previous, p.code, membership.audit(p.code, date)[1], down=True)
                 if previous > 0 else None)
        # 开盘跌停即整日不成交，即使盘中打开跌停。
        if v2.locked_down(bar, floor):
            if not p.exit_pending and p.stop >= floor:
                p.exit_pending = "止损"
            if p.exit_pending:
                record_delay(book, p)
            # 持仓仍进入收盘检查，可在收盘后产生破位或到期信号。
            continue
        trigger = open_exit(p, bar)
        if trigger is None:
            intraday.append((p, bar, held, floor))
        else:
            trades.append(sell(book, p, day, *trigger, held, "开盘"))

    # 开盘已卖出的仓位释放名额，待退出或盘中才卖出的仓位仍占名额。
    industry_counts = Counter(industries.get(code, UNKNOWN_INDUSTRY) for code in book.positions)
    daily_entries = 0
    for signal in sorted(pending, key=lambda s: (-s.score, s.code, s.strategy)):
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
            status = v2.entry_rejection(signal, bar, signal_bar, membership.audit(code, date)[1])
            if status == "涨停开盘":
                book.limit_up_skips += 1
            entry_ratio = ratios[code].get(date)
            if not status and entry_ratio is None:
                status = "无有效双口径收盘价"
            if not status:
                ratio = signal.close / signal_bar["收盘"]
                raw_atr = signal.atr / ratio
                # 信号收盘除以复权比例等于缓存原价，直接取原价避免浮点往返误差。
                raw_close = v2.decimal(signal_bar["收盘"])
                estimated_atr = v2.decimal(signal.atr) * raw_close / v2.decimal(signal.close)
                estimated_stop = raw_close - min(c.ATR_MULTIPLE * estimated_atr,
                                                 v2.decimal(c.MAX_LOSS) * raw_close)
                industry = industries.get(code, UNKNOWN_INDUSTRY)
                if v2.decimal(bar["开盘"]) <= estimated_stop:
                    status = ESTIMATED_STOP_SKIP
                elif daily_entries >= MAX_DAILY_ENTRIES:
                    status = DAILY_SKIP
                elif industry_counts[industry] >= MAX_PER_INDUSTRY:
                    status = INDUSTRY_SKIP
                else:
                    price = v2.slipped(bar["开盘"])
                    shares = size_order(price, budget, book.cash)
                    if shares:
                        commission = fee(price * shares)
                        stop, take = v2.entry_levels(price, raw_atr)
                        book.cash -= price * shares + commission
                        book.positions[code] = RawPosition(
                            code, signal.name, signal.strategy, signal.date, day, price, float(shares),
                            stop, take, signal.ma, commission, price, bought=shares, cost_price=price,
                            r_ref=entry_ratio,
                        )
                        daily_entries += 1
                        industry_counts[industry] += 1
                        status = "成交"
                    else:
                        status = "不足一手或现金不足"
        orders.append((code, signal.strategy, status))

    for p, bar, held, floor in intraday:
        if bar["最低"] <= p.stop:
            # 先确认触及止损，再检查止损价能否成交。
            if floor is not None and p.stop <= floor:
                p.exit_pending = "止损"
                record_delay(book, p)
            else:
                trades.append(sell(book, p, day, p.stop, "止损", held, "盘中"))
        elif bar["最高"] >= p.take:
            trades.append(sell(book, p, day, p.take, "止盈", held, "盘中"))
        elif final:
            trades.append(sell(book, p, day, bar["收盘"], "回测结束平仓", held, "收盘"))

    for p in book.positions.values():
        bar = market_row(raw[p.code], date)
        if bar is not None:
            p.mark = bar["收盘"]
        if not p.exit_pending:
            close_row = bar if ma_basis == "raw" else market_row(frames[p.code], date)
            if close_row is not None and close_row["收盘"] < close_row["ma"]:
                p.exit_pending = "趋势破位"
            elif session - session_numbers[p.date] + 1 >= c.MAX_HOLD:
                p.exit_pending = "时间到期"
    return trades, orders
