"""指标策略及回测与模拟盘共用的日线成交规则。"""
from dataclasses import asdict, dataclass, field, fields
import math
from datetime import date
from decimal import Decimal, ROUND_HALF_UP

import pandas as pd

from .tdx_bars import VIPDOC

DEFAULT_SYMBOLS = ("510300", "510500", "159915")
TRADE_COLUMNS = ["date", "symbol", "side", "shares", "price", "fee", "reason", "pnl"]
NAV_COLUMNS = ["date", "cash", "market_value", "equity", "nav"]
POSITION_COLUMNS = ["symbol", "date", "shares", "price", "fee", "stop", "mark"]


@dataclass(frozen=True)
class Parameters:
    fast_ma: int = 5
    slow_ma: int = 20
    macd_fast: int = 12
    macd_slow: int = 26
    macd_signal: int = 9
    rsi_period: int = 14
    rsi_low: float = 30
    rsi_high: float = 70
    macd_hist_min: float = 0
    filter_enabled: bool = False
    slippage_per_share: float = 0.01
    slippage_pct: float = 0.0
    commission: float = 0.00025
    min_commission: float = 5
    stamp_duty: float = 0.0005
    stamp_duty_enabled: bool = False
    initial_cash: float = 100000
    position_pct: float = 0.20
    stop_loss: float = 0.05

    def __post_init__(self):
        if not all(math.isfinite(value) for value in asdict(self).values()):
            raise ValueError("策略参数必须为有限数")
        if not (0 < self.fast_ma < self.slow_ma and 0 < self.macd_fast < self.macd_slow
                and min(self.macd_signal, self.rsi_period) > 0):
            raise ValueError("指标周期无效")
        if not (0 <= self.rsi_low <= self.rsi_high <= 100):
            raise ValueError("RSI 区间无效")
        if not (self.slippage_per_share >= 0 and 0 <= self.slippage_pct < 1):
            raise ValueError("每股滑点须大于等于 0，比例滑点须在 [0, 1) 内")
        if not (0 < self.stop_loss < 1
                and 0 < self.position_pct <= 1 and self.initial_cash > 0
                and min(self.commission, self.min_commission, self.stamp_duty) >= 0):
            raise ValueError("资金、费率或仓位参数无效")


def add_arguments(parser):
    from argparse import BooleanOptionalAction
    from pathlib import Path

    parser.add_argument("--symbol", action="append")
    parser.add_argument("--vipdoc", type=Path, default=VIPDOC)
    defaults = Parameters()
    for item in fields(defaults):
        flag = "--" + item.name.replace("_", "-")
        value = getattr(defaults, item.name)
        if isinstance(value, bool):
            parser.add_argument(flag, action=BooleanOptionalAction, default=value)
        else:
            parser.add_argument(flag, type=item.type, default=value)


def parameters_from(args):
    return Parameters(**{item.name: getattr(args, item.name) for item in fields(Parameters)})


def trading_date(value):
    return date.fromisoformat(value).isoformat()


def indicators(bars, p):
    close = bars["收盘"]
    spread = close.rolling(p.fast_ma).mean() - close.rolling(p.slow_ma).mean()
    dif = (close.ewm(span=p.macd_fast, adjust=False).mean()
           - close.ewm(span=p.macd_slow, adjust=False).mean())
    dea = dif.ewm(span=p.macd_signal, adjust=False).mean()
    change = close.diff()
    gain = change.clip(lower=0)
    loss = -change.clip(upper=0)
    # 用前 N 次涨跌的算术平均初始化 Wilder 平滑。
    period = p.rsi_period
    gain.iloc[:period + 1] = gain.rolling(period).mean().iloc[:period + 1]
    loss.iloc[:period + 1] = loss.rolling(period).mean().iloc[:period + 1]
    gain = gain.ewm(alpha=1 / period, adjust=False).mean()
    loss = loss.ewm(alpha=1 / period, adjust=False).mean()
    rsi = (100 * gain / (gain + loss)).mask(gain.eq(0) & loss.eq(0), 50)
    hist = 2 * (dif - dea)
    return bars.assign(
        gold=spread.gt(0) & spread.shift().le(0),
        dead=spread.lt(0) & spread.shift().ge(0),
        dif=dif, dea=dea, hist=hist, rsi=rsi,
        filter_ok=hist.gt(p.macd_hist_min) & rsi.between(p.rsi_low, p.rsi_high),
    )


def fee(amount, p, *, sell=False):
    tax = amount * p.stamp_duty if sell and p.stamp_duty_enabled else 0
    return max(amount * p.commission, p.min_commission) + tax


def fill_price(raw_price, p, *, sell=False):
    price = Decimal(str(raw_price))
    per_share = Decimal(str(p.slippage_per_share))
    pct = Decimal(str(p.slippage_pct))
    if sell:
        price = max(Decimal(0), price * (1 - pct) - per_share)
    else:
        price = price * (1 + pct) + per_share
    return float(price.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def size_order(price, budget, cash, p):
    if price <= 0:
        return 0
    lot_value = price * 100
    return 100 * max(0, math.floor(min(
        budget / lot_value,
        (cash - p.min_commission) / lot_value,
        cash / (lot_value * (1 + p.commission)),
    )))


@dataclass
class Account:
    cash: float
    positions: dict = field(default_factory=dict)
    pending: dict = field(default_factory=dict)


def details(bar):
    rsi = f"{bar['rsi']:.4f}" if pd.notna(bar["rsi"]) else "未就绪"
    return f"DIF={bar['dif']:.4f} DEA={bar['dea']:.4f} MACD柱={bar['hist']:.4f} RSI={rsi}"


def valuation(book, day, p):
    market_value = sum(pos["shares"] * pos["mark"] for pos in book.positions.values())
    equity = book.cash + market_value
    return dict(zip(NAV_COLUMNS, (day, book.cash, market_value, equity, equity / p.initial_cash)))


def sell(book, code, day, raw_price, reason, p):
    pos = book.positions.pop(code)
    shares = pos["shares"]
    price = fill_price(raw_price, p, sell=True)
    charge = fee(price * shares, p, sell=True)
    net = price * shares - charge
    book.cash += net
    pnl = net - pos["price"] * shares - pos["fee"]
    return dict(zip(TRADE_COLUMNS, (day, code, "卖出", shares, price, charge, reason, pnl)))


def step(book, day, bars, p):
    """先处理开盘成交，再处理盘中止损和收盘信号。"""
    opening_equity = book.cash + sum(
        pos["shares"] * (float(bars[code]["开盘"]) if code in bars else pos["mark"])
        for code, pos in book.positions.items()
    )
    trades, intraday, signals = [], [], {}
    for code, pos in list(book.positions.items()):
        if code not in bars or pos["date"] >= day:
            continue
        bar = bars[code]
        opening = float(bar["开盘"])
        pending = book.pending.get(code)
        if opening <= pos["stop"]:
            trades.append(sell(book, code, day, opening, f"开盘止损 {details(bar)}", p))
        elif bar["最低"] <= pos["stop"]:
            intraday.append((code, pos["stop"], "盘中止损"))
        elif pending and pending["side"] == "卖出":
            trades.append(sell(book, code, day, opening, pending["reason"], p))
    for code, bar in bars.items():
        pending = book.pending.pop(code, None)
        if not pending or pending["side"] != "买入" or code in book.positions:
            continue
        price = fill_price(bar["开盘"], p)
        shares = size_order(price, opening_equity * p.position_pct, book.cash, p)
        if shares:
            charge = fee(price * shares, p)
            book.cash -= price * shares + charge
            stop = float(Decimal(str(price)) * (1 - Decimal(str(p.stop_loss))))
            book.positions[code] = dict(symbol=code, date=day, shares=shares, price=price,
                                        fee=charge, stop=stop, mark=price)
            trades.append(dict(zip(TRADE_COLUMNS, (
                day, code, "买入", shares, price, charge, pending["reason"], None,
            ))))
    for code, price, reason in intraday:
        trades.append(sell(book, code, day, price, f"{reason} {details(bars[code])}", p))
    for code, bar in bars.items():
        held = code in book.positions
        side, reason = "", "观望"
        if held:
            book.positions[code]["mark"] = float(bar["收盘"])
            if bar["dead"] or (p.filter_enabled and not bar["filter_ok"]):
                side, reason = "卖出", "死叉" if bar["dead"] else "过滤失效"
        elif bar["gold"]:
            if not p.filter_enabled or bar["filter_ok"]:
                side, reason = "买入", "金叉"
            else:
                reason = "金叉未通过过滤"
        signals[code] = dict(side=side, reason=f"{day} {reason} {details(bar)}")
        if side:
            book.pending[code] = signals[code]
    return trades, valuation(book, day, p), signals
