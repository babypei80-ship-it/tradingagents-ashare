"""读取本地 vipdoc 日线。"""
from datetime import datetime
import logging
import os
from pathlib import Path
import re
import struct

import pandas as pd

VIPDOC = Path(os.environ.get("TA_TDX_VIPDOC", "tdx-data/vipdoc"))
DAY_RECORD = struct.Struct("<5If2I")
BAR_COLUMNS = ["开盘", "最高", "最低", "收盘", "成交额", "成交量"]
THOUSANDTH_PRICE_PREFIXES = {
    "sh": ("5", "11", "12", "13"),
    "sz": ("15", "16", "18", "10", "11", "12"),
}


def market_for(code):
    """按代码推断默认市场。11/12 开头的债券代码沪深重叠，读取时应显式传 market。"""
    if not re.fullmatch(r"[0-9]{6}", code):
        raise ValueError("证券代码须为六位数字")
    if code.startswith(("60", "68", "5", "11", "13")):
        return "sh"
    if code.startswith(("00", "30", "399", "10", "12", "15", "16", "18")):
        return "sz"
    if code.startswith(("4", "8", "9")):
        return "bj"
    raise ValueError(f"无法识别证券市场：{code}")


def price_scale(market, code):
    """按市场和代码取通达信只读桥的价格除数。11/12 开头的债券应显式传 market。"""
    return 1000 if code.startswith(THOUSANDTH_PRICE_PREFIXES.get(market, ())) else 100


def read_day(code, root=VIPDOC, *, market=None):
    """读取证券日线，沪深代码重叠时可明确指定市场。"""
    if market is None:
        market = market_for(code)
    elif not re.fullmatch(r"[0-9]{6}", code) or market not in {"sh", "sz", "bj"}:
        raise ValueError("证券代码或市场无效")
    return _read_day(code, root, market)


def read_index(code, market="sh", root=VIPDOC):
    """读取指定市场的指数日线，避免与同代码股票混淆。"""
    if not re.fullmatch(r"[0-9]{6}", code) or market not in {"sh", "sz", "bj"}:
        raise ValueError("指数代码或市场无效")
    return _read_day(code, root, market)


def _read_day(code, root, market):
    path = Path(root) / market / "lday" / f"{market}{code}.day"
    try:
        payload = path.read_bytes()
    except FileNotFoundError:
        logging.error("缺少本地日线 %s，未配置经过核实的网络备用源", path)
        raise FileNotFoundError(f"缺少本地日线：{path}") from None
    if not payload or len(payload) % DAY_RECORD.size:
        raise ValueError(f"日线为空或记录长度无效：{path}")
    dates, rows = [], []
    scale = price_scale(market, code)
    for day, opening, high, low, close, amount, volume, _ in DAY_RECORD.iter_unpack(payload):
        dates.append(datetime.strptime(str(day), "%Y%m%d"))
        if not (0 < low <= min(opening, close) <= max(opening, close) <= high):
            raise ValueError(f"日线价格无效：{path} {day}")
        rows.append((opening / scale, high / scale, low / scale, close / scale, amount, volume))
    index = pd.DatetimeIndex(dates, name="日期")
    if index.has_duplicates:
        raise ValueError(f"日线日期重复：{path}")
    return pd.DataFrame(rows, index=index, columns=BAR_COLUMNS).sort_index()
