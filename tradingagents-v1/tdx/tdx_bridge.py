"""Read local Tongdaxin daily bars and expose a fixed TQ read-only API."""
import argparse
import codecs
from collections import Counter
from collections.abc import Mapping
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from dataclasses import dataclass
from datetime import date, datetime
from functools import lru_cache
import importlib
import inspect
import io
import json
import logging
import math
import os
from pathlib import Path
from queue import Empty, Queue
import re
import struct
import sys
from threading import Event, Thread
from time import monotonic

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_TDX_DIR = r"D:\new_tdx_mock"
RECORD = struct.Struct("<IIIIIfII")
MARKET_KEYS = {"sh": "XSHG", "sz": "XSHE", "bj": "XBSE"}
MARKET_ALIASES = {name.upper(): name for name in MARKET_KEYS}
MARKET_ALIASES.update({key: market for market, key in MARKET_KEYS.items()})
PRICE_SCALES = {
    "sh": ((("60", "68", "000"), 100), (("5", "11", "12", "13"), 1000)),
    "sz": ((("00", "30", "399"), 100), (("15", "16", "18", "10", "11", "12"), 1000)),
    "bj": ((("4", "8", "92"), 100),),
}
ALLOWED_FUNCTIONS = (
    "initialize", "get_market_data", "get_market_snapshot", "get_market_snapshot_batch",
    "get_stock_info", "get_stock_info_batch", "get_gb_info", "get_financial_data", "get_financial_data_by_date",
    "get_sector_list", "get_user_sector", "get_stock_list_in_sector", "get_stock_list",
    "get_trading_dates",
)
SNAPSHOT_FUNCTIONS = ("initialize", "get_market_snapshot", "get_market_snapshot_batch")
JSON_PREFIX = "@@TA-JSON@@ "
FORBIDDEN_NAMES = ("GetOrderStr", "SetMsgToMain", "order", "buy", "sell", "trade", "send_order", "cancel_order")
FORBIDDEN_PATTERN = re.compile(r"order|trade|buy|sell|setmsg", re.I)
LOGIN_HINT = "请先打开并登录通达信客户端（量化模拟），再重试。"
LOG = logging.getLogger(__name__)
SECTOR_CODE_FIELDS = ("key", "code", "stockcode", "securitycode", "symbol", "ticker", "代码", "证券代码", "股票代码")
SECTOR_NAME_FIELDS = ("name", "stockname", "securityname", "名称", "证券名称", "股票名称")
META_CODE_FIELDS = (*SECTOR_CODE_FIELDS, "index")
META_NAME_FIELDS = (*SECTOR_NAME_FIELDS, "证券简称", "股票简称", "简称")
SHARE_FIELDS = ("jzgb", "totalshare", "totalshares", "zgb", "总股本", "totalcapital")
SHARE_UNIT_FIELDS = ("totalshareunit", "totalsharesunit", "totalcapitalunit", "zgbunit",
                     "shareunit", "sharesunit", "总股本单位", "股本单位", "unit", "单位")
SHARE_UNITS = {"股": 1, "share": 1, "shares": 1, "万股": 10000, "万": 10000,
               "10kshares": 10000, "10000shares": 10000, "亿股": 100000000, "亿": 100000000}


class BridgeError(Exception):
    pass


class InputError(BridgeError):
    pass


class StockMetaError(BridgeError):
    pass


@dataclass(frozen=True)
class Config:
    directory: Path
    tqcenter: Path
    dll: Path
    cache: Path
    configured: bool
    daily_directory: Path | None = None


def load_config(tdx_dir=None, dll_path=None, tqcenter_path=None):
    home = Path(os.environ.get("TRADINGAGENTS_HOME") or ROOT / "config")
    path = home / "tdx.json"
    try:
        with path.open("rb") as source:
            settings = json.loads(source.read().decode("utf-8-sig"))
    except FileNotFoundError:
        settings = {}
    except (OSError, ValueError) as error:
        raise BridgeError("无法读取通达信配置 tdx.json。") from error
    if not isinstance(settings, dict) or any(
        key in settings and not isinstance(settings[key], str) for key in ("tdxDir", "tdxDll", "tqcenter")
    ):
        raise BridgeError("通达信配置 tdx.json 格式无效。")
    chosen = tdx_dir or os.environ.get("TA_TDX_DIR") or settings.get("tdxDir")
    directory = Path(chosen or DEFAULT_TDX_DIR).expanduser().resolve()
    tqcenter = Path(tqcenter_path or os.environ.get("TA_TDX_TQCENTER") or settings.get("tqcenter")
                    or directory / "PYPlugins" / "user" / "tqcenter.py").expanduser().resolve()
    dll = Path(dll_path or os.environ.get("TA_TDX_DLL") or settings.get("tdxDll")
               or tqcenter.parent.parent / "TPythClient.dll").expanduser().resolve()
    cache = Path(os.environ.get("TA_TDX_CACHE_DIR") or home / "cache" / "tdx").expanduser().resolve()
    return Config(directory, tqcenter, dll, cache, bool(chosen))


def normalize_code(value):
    """Return the market directory and six-digit code."""
    symbol = str(value).strip().upper()
    prefix = re.fullmatch(r"(XSHG|XSHE|XBSE|SH|SZ|BJ):?([0-9]{6})", symbol)
    suffix = re.fullmatch(r"([0-9]{6})\.(XSHG|XSHE|XBSE|SH|SZ|BJ)", symbol)
    if prefix:
        return MARKET_ALIASES[prefix[1]], prefix[2]
    if suffix:
        return MARKET_ALIASES[suffix[2]], suffix[1]
    if not re.fullmatch(r"[0-9]{6}", symbol):
        raise InputError("证券代码须为六位数字，可带市场标识。")
    if symbol.startswith(("60", "68", "5", "13")):
        return "sh", symbol
    if symbol.startswith(("4", "8", "92")):
        return "bj", symbol
    if symbol.startswith(("11", "12")):
        raise InputError("该代码可能属于多个市场，请指定市场，如 113001.SH。")
    return "sz", symbol


def instrument_key(market, code):
    return f"{MARKET_KEYS[market]}:{code}"


def a_share(market, code):
    return code.startswith({"sh": ("60", "68"), "sz": ("00", "30"), "bj": ("4", "8", "92")}[market])


def price_scale(market, code):
    for prefixes, scale in PRICE_SCALES[market]:
        if code.startswith(prefixes):
            return scale, False
    return 100, True


def lday(config, market):
    return (getattr(config, "daily_directory", None) or config.directory / "vipdoc") / market / "lday"


def list_markets(config):
    available = []
    for market in MARKET_KEYS:
        try:
            next(lday(config, market).iterdir(), None)
        except OSError:
            continue
        available.append(market)
    return available


@lru_cache(maxsize=16384)
def iso_date(stamp):
    try:
        return date(stamp // 10000, stamp // 100 % 100, stamp % 100).isoformat()
    except ValueError:
        return None


def read_bars(path):
    with path.open("rb") as source:
        data = source.read()
    tail = len(data) % RECORD.size
    records = []
    skipped = int(tail != 0)
    for record in RECORD.iter_unpack(memoryview(data)[:len(data) - tail]):
        stamp, opened, high, low, close, amount, _, _ = record
        if (not iso_date(stamp) or not low or not low <= opened <= high or not low <= close <= high
                or not math.isfinite(amount) or amount < 0):
            skipped += 1
        else:
            records.append(record)
    return records, skipped


def format_bar(record, scale):
    stamp, opened, high, low, close, amount, volume, _ = record
    return {"date": iso_date(stamp), "open": opened / scale, "high": high / scale, "low": low / scale,
            "close": close / scale, "volume": volume, "amount": amount}


def daily(config, symbol, days=None):
    if days is not None and days < 1:
        raise InputError("--days 须为正整数。")
    market, code = normalize_code(symbol)
    path = lday(config, market) / f"{market}{code}.day"
    try:
        records, skipped = read_bars(path)
    except OSError as error:
        raise BridgeError("无法读取该证券的通达信本地日线，请检查安装目录与日线下载情况。") from error
    scale, guessed = price_scale(market, code)
    selected = records if days is None else records[-days:]
    return {"source": "tdx-local", "key": instrument_key(market, code),
            "dataDate": iso_date(records[-1][0]) if records else None, "skippedRecords": skipped,
            "priceScaleGuessed": guessed, "bars": [format_bar(row, scale) for row in selected]}


def percent_change(last, base):
    return (last / base - 1) * 100 if base else None


def snapshot_all(config, markets=None, *, stocks_only=False):
    available = list_markets(config)
    markets = tuple(dict.fromkeys(markets if markets is not None else available))
    if any(market not in MARKET_KEYS for market in markets):
        raise InputError("市场须为 sh、sz 或 bj。")
    if not set(markets).intersection(available):
        raise BridgeError("无法读取通达信 vipdoc 日线目录，请检查安装目录。")
    rows = []
    skipped_records = unreadable = 0
    for market in markets:
        if market not in available:
            continue
        pattern = re.compile(rf"{market}([0-9]{{6}})\.day", re.I)
        for path in sorted(lday(config, market).iterdir()):
            match = pattern.fullmatch(path.name)
            if not match or (stocks_only and not a_share(market, match[1])):
                continue
            code = match[1]
            try:
                records, skipped = read_bars(path)
            except OSError:
                unreadable += 1
                continue
            skipped_records += skipped
            if not records:
                unreadable += 1
                continue
            last = records[-1]
            cutoff = last[0] // 10000 * 10000
            year_start = next((row[4] for row in reversed(records) if row[0] < cutoff), None)
            scale, guessed = price_scale(market, code)
            rows.append({"key": instrument_key(market, code), "code": code, "market": market,
                         **format_bar(last, scale), "priceScaleGuessed": guessed,
                         "changePct": percent_change(last[4], records[-2][4] if len(records) > 1 else None),
                         "return60d": percent_change(last[4], records[-61][4] if len(records) > 60 else None),
                         "returnYtd": percent_change(last[4], year_start),
                         "amount5d": sum(row[5] for row in records[-5:]) if len(records) >= 5 else None})
    counts = Counter(row["date"] for row in rows if a_share(row["market"], row["code"]))
    if not counts:
        counts = Counter(row["date"] for row in rows)
    data_date = max(counts, key=lambda day: (counts[day], day)) if counts else None
    return {"source": "tdx-local", "dataDate": data_date, "rows": rows, "skippedRecords": skipped_records,
            "unreadableFiles": unreadable, "laggingCount": sum(
                row["date"] < data_date for row in rows
            ) if data_date else 0}


def pe_machine(path):
    with path.open("rb") as source:
        dos = source.read(64)
        if len(dos) == 64 and dos[:2] == b"MZ":
            offset, = struct.unpack_from("<I", dos, 0x3C)
            source.seek(offset)
            pe = source.read(6)
            if offset >= 64 and len(pe) == 6 and pe[:4] == b"PE\0\0":
                machine, = struct.unpack_from("<H", pe, 4)
                return machine
    raise BridgeError("通达信插件 DLL 的 PE 文件头无效。")


def tq_check(config):
    if not config.tqcenter.is_file():
        raise BridgeError("未找到通达信插件 tqcenter.py，请检查安装目录或 TA_TDX_TQCENTER。")
    if not config.dll.is_file():
        raise BridgeError("未找到通达信插件 TPythClient.dll，请检查安装目录或 TA_TDX_DLL。")
    try:
        machine = pe_machine(config.dll)
    except OSError as error:
        raise BridgeError("无法读取通达信插件 DLL 文件头。") from error
    architectures = {0x14C: (32, "x86"), 0x8664: (64, "x64"), 0xAA64: (64, "ARM64")}
    if machine not in architectures:
        raise BridgeError(f"通达信插件 DLL 的 PE 机器类型不受支持（0x{machine:04X}）。")
    bits, architecture = architectures[machine]
    python_bits = struct.calcsize("P") * 8
    if bits != python_bits:
        raise BridgeError(f"通达信插件 DLL 是 {bits} 位，当前 Python 是 {python_bits} 位，"
                          f"请安装 {bits} 位 Python 或使用 {python_bits} 位版本的通达信。")
    if sys.platform == "win32":
        import sysconfig
        python_arch = {"win32": "x86", "win-amd64": "x64", "win-arm64": "ARM64"}.get(sysconfig.get_platform())
        if python_arch and architecture != python_arch:
            raise BridgeError(f"通达信插件 DLL 架构是 {architecture}，当前 Python 是 {python_arch}，请使用相同架构。")
    return {"ok": True, "pythonBits": python_bits, "dllBits": bits, "dllArchitecture": architecture}


class TqSnapshotOnly:
    __slots__ = ("_target",)

    def __init__(self, module):
        self._target = getattr(module, "tq", module)

    def __dir__(self):
        return sorted(SNAPSHOT_FUNCTIONS)

    def initialize(self, strategy_path=None):
        path = Path(__file__).resolve() if strategy_path is None else strategy_path
        return self._target.initialize(str(path))

    def get_market_snapshot(self, *args, **kwargs):
        return self._target.get_market_snapshot(*args, **kwargs)

    def get_market_snapshot_batch(self, *args, **kwargs):
        return self._target.get_market_snapshot_batch(*args, **kwargs)


class TdxReadOnly(TqSnapshotOnly):
    __slots__ = ("__module",)

    def __init__(self, module):
        super().__init__(module)
        self.__module = self._target

    def __dir__(self):
        return sorted(ALLOWED_FUNCTIONS)

    def get_market_data(self, *args, **kwargs):
        return self.__module.get_market_data(*args, **kwargs)

    def get_stock_info(self, *args, **kwargs):
        return self.__module.get_stock_info(*args, **kwargs)

    def get_stock_info_batch(self, *args, **kwargs):
        return self.__module.get_stock_info_batch(*args, **kwargs)

    def get_gb_info(self, stock_code, date_list, count):
        return self.__module.get_gb_info(stock_code, date_list, count)

    def get_financial_data(self, *args, **kwargs):
        return self.__module.get_financial_data(*args, **kwargs)

    def get_financial_data_by_date(self, *args, **kwargs):
        return self.__module.get_financial_data_by_date(*args, **kwargs)

    def get_sector_list(self, *args, **kwargs):
        return self.__module.get_sector_list(*args, **kwargs)

    def get_user_sector(self, *args, **kwargs):
        query = self.__module.get_user_sector
        if args and not kwargs:
            try:
                signature = inspect.signature(query)
            except (TypeError, ValueError):
                pass
            else:
                try:
                    signature.bind(*args)
                except TypeError:
                    signature.bind()
                    return query()
        return query(*args, **kwargs)

    def get_stock_list_in_sector(self, *args, **kwargs):
        return self.__module.get_stock_list_in_sector(*args, **kwargs)

    def get_stock_list(self, *args, **kwargs):
        return self.__module.get_stock_list(*args, **kwargs)

    def get_trading_dates(self, *args, **kwargs):
        return self.__module.get_trading_dates(*args, **kwargs)


def load_tq(config):
    tq_check(config)
    return _import_tq(config)


def _import_tq(config, session_type=TdxReadOnly):
    directory = str(config.tqcenter.parent)
    dll_directory = None
    previous = sys.dont_write_bytecode
    name = config.tqcenter.stem
    old_module = sys.modules.pop(name, None)
    sys.path.insert(0, directory)
    sys.dont_write_bytecode = True
    try:
        if sys.platform == "win32":
            dll_directory = os.add_dll_directory(str(config.dll.parent))
            if config.dll != (config.tqcenter.parent.parent / "TPythClient.dll").resolve():
                import ctypes
                ctypes.WinDLL(str(config.dll))
        module = importlib.import_module(name)
        if Path(module.__file__).resolve() != config.tqcenter:
            raise BridgeError("导入的 tqcenter.py 与配置路径不一致。")
        # Some vendor functions load dependencies lazily during the session.
        if dll_directory is not None:
            module._ta_dll_directory = dll_directory
            dll_directory = None
    finally:
        if dll_directory is not None:
            dll_directory.close()
        sys.dont_write_bytecode = previous
        sys.path.remove(directory)
        sys.modules.pop(name, None)
        if old_module is not None:
            sys.modules[name] = old_module
    target = getattr(module, "tq", module)
    target_type = target if isinstance(target, type) else type(target)
    forbidden = sorted(name for name in set(vars(module)) | set(vars(target_type))
                       if FORBIDDEN_PATTERN.search(name)
                       or name.casefold() in {entry.casefold() for entry in FORBIDDEN_NAMES})
    if forbidden:
        log_unwrapped(config, forbidden)
    return session_type(module)


def log_unwrapped(config, names):
    try:
        path = (config.cache / "bridge.log").resolve()
        if (not path.is_relative_to(config.cache) or path.is_relative_to(config.directory)
                or path.is_relative_to(config.tqcenter.parent) or path == config.dll
                or (path.exists() and path.stat().st_nlink > 1)):
            LOG.warning("通达信插件检测到已存在但未封装的名称。")
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as target:
            target.write("已存在但未封装：" + ", ".join(names) + "\n")
    except OSError:
        LOG.warning("无法写入通达信桥日志。")


def plain(value):
    """Convert common TQ return values to JSON without dropping vendor fields."""
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if type(value).__name__ in ("NAType", "NaTType"):
        return None
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, Mapping):
        return {str(key): plain(item) for key, item in value.items()}
    if isinstance(value, (tuple, list)):
        return [plain(item) for item in value]
    if hasattr(value, "columns") and hasattr(value, "to_dict"):
        if type(value.index).__name__ != "RangeIndex":
            value = value.reset_index(allow_duplicates=True)
        return plain(value.to_dict(orient="records"))
    if hasattr(value, "to_dict"):
        return plain(value.to_dict())
    if hasattr(value, "tolist"):
        return plain(value.tolist())
    return str(value)


def tq_symbol(market, code):
    return f"{code}.{market.upper()}"


def sector_items(value, inherited=None):
    """Recognize common vendor rows, code/name mappings and nested lists."""
    if isinstance(value, (str, int)):
        candidates = [(value, None, value)]
    elif isinstance(value, list):
        if len(value) == 2 and isinstance(value[0], (str, int)) and isinstance(value[1], str) and not is_code(value[1]):
            candidates = [(value[0], value[1], value)]
        else:
            for entry in value:
                yield from sector_items(entry, inherited)
            return
    elif isinstance(value, dict):
        fields = {key.casefold().replace("_", ""): item for key, item in value.items()}
        name = next((fields[key] for key in SECTOR_NAME_FIELDS
                     if isinstance(fields.get(key), str)), None)
        market = next((MARKET_ALIASES.get(str(fields[key]).upper()) for key in ("market", "exchange", "市场")
                       if str(fields.get(key)).upper() in MARKET_ALIASES), inherited)
        code = next((fields[key] for key in SECTOR_CODE_FIELDS
                     if key in fields and is_code(fields[key], market)), None)
        code_column = next((fields[key] for key in SECTOR_CODE_FIELDS if isinstance(fields.get(key), list)), None)
        if code is None and code_column is not None:
            for index in range(len(code_column)):
                row = {key: item[index] if isinstance(item, list) and len(item) == len(code_column) else item
                       for key, item in value.items()}
                yield from sector_items(row, market)
            return
        if code is None:
            code = next((item for item in value.values() if is_code(item, market)), None)
        if code is not None:
            if name is None:
                alternatives = [item for key, item in fields.items() if key not in ("market", "exchange", "市场")
                                and isinstance(item, str) and item.strip() and not is_code(item, market)]
                if len(alternatives) == 1:
                    name = alternatives[0]
            candidates = [(code, name, value)]
            inherited = market
        else:
            for key, item in value.items():
                if is_code(key, market):
                    if isinstance(item, str):
                        yield from sector_items([key, item], market)
                    elif isinstance(item, dict):
                        for match in sector_items({**item, "key": key}, market):
                            yield {**match, "raw": item}
                    else:
                        yield from sector_items(key, market)
                else:
                    yield from sector_items(item, market)
            return
    else:
        return
    for code, name, raw in candidates:
        try:
            market, code = sector_code(code, inherited)
        except InputError:
            continue
        yield {"key": instrument_key(market, code), "name": name, "raw": raw}


def sector_code(value, market):
    if type(value) is int and 0 <= value <= 999999:
        value = f"{value:06d}"
    if market and isinstance(value, str) and re.fullmatch(r"[0-9]{6}", value.strip()):
        return market, value.strip()
    return normalize_code(value)


def is_code(value, market=None):
    if not isinstance(value, (str, int)):
        return False
    try:
        sector_code(value, market)
        return True
    except InputError:
        return False


def total_shares(fields):
    unit = next((fields[key] for key in SHARE_UNIT_FIELDS if fields.get(key) not in (None, "")), None)
    for field in SHARE_FIELDS:
        for suffix in ("万股", "亿股", "股", ""):
            value = fields.get(f"{field}{suffix}")
            if isinstance(value, bool) or not isinstance(value, (str, int, float)):
                continue
            match = re.fullmatch(r"\s*([+-]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(.*?)\s*",
                                 str(value), re.ASCII)
            if not match:
                continue
            declared = [str(item).casefold().replace(" ", "") for item in (suffix, match[2], unit) if item]
            scales = {SHARE_UNITS.get(item) for item in declared}
            if None in scales or len(scales) > 1:
                continue
            shares = float(match[1].replace(",", "")) * next(iter(scales), 10000 if field == "jzgb" else 1)
            if math.isfinite(shares) and shares > 0:
                return shares
    return None


def stock_meta_rows(value, inherited=None):
    if isinstance(value, list):
        for item in value:
            yield from stock_meta_rows(item, inherited)
    elif isinstance(value, dict):
        fields = {re.sub(r"[_\s()（）]", "", key.casefold()): item for key, item in value.items()}
        column = next((fields[key] for key in META_CODE_FIELDS if isinstance(fields.get(key), list)), None)
        if column is not None:
            for index in range(len(column)):
                yield from stock_meta_rows({
                    key: item[index] if isinstance(item, list) and len(item) == len(column) else item
                    for key, item in value.items()
                })
            return
        code = next((fields[key] for key in META_CODE_FIELDS if is_code(fields.get(key))), inherited)
        names = (fields[key].strip() for key in META_NAME_FIELDS if isinstance(fields.get(key), str))
        name = next((name for name in names if 0 < len(name) <= 100 and "\0" not in name), None)
        shares = total_shares(fields)
        is_risk = any(str(fields.get(field)).strip().casefold() in {"1", "1.0", "true", "yes"}
                      for field in ("isstgp", "isquitgp"))
        if code is not None and (name or shares is not None or is_risk):
            yield instrument_key(*sector_code(code, None)), {
                "name": name, "totalShares": shares, "isRisk": is_risk,
                "shareSource": "tq-stock-info" if shares is not None else "missing",
            }
        else:
            for key, item in value.items():
                yield from stock_meta_rows(item, key if is_code(key) else code)


def share_records(data, stamp):
    if isinstance(data, list):
        for item in data:
            yield from share_records(item, stamp)
    elif isinstance(data, dict):
        fields = {key.casefold(): value for key, value in data.items()}
        if "zgb" in fields and str(fields.get("date", stamp)) == stamp:
            shares = total_shares({"zgb": fields["zgb"]})
            if shares is not None:
                yield shares
        else:
            for item in data.values():
                yield from share_records(item, stamp)


def stock_meta(config, keys, timeout=10, *, market_date=None):
    """Read metadata with one timeout covering import, login and all batches."""
    codes = [normalize_code(key) for key in keys]
    symbols = [tq_symbol(*code) for code in codes]
    requested = dict(zip(symbols, (instrument_key(*code) for code in codes)))
    requested_keys = set(requested.values())
    stop = Event()

    def read():
        if not config.tqcenter.is_file():
            raise StockMetaError("未找到通达信插件 tqcenter.py。")
        try:
            session = load_tq(config)
        except (Exception, SystemExit) as error:
            raise StockMetaError("通达信插件加载失败，请检查安装与 DLL 配置。") from error
        try:
            ready = initialize_ok(session.initialize())
        except (Exception, SystemExit) as error:
            raise StockMetaError("通达信插件初始化失败，请确认客户端已打开并登录。") from error
        if not ready:
            raise StockMetaError(LOGIN_HINT)
        result = {}
        try:
            for start in range(0, len(symbols), 500):
                if stop.is_set():
                    break
                batch = symbols[start:start + 500]
                try:
                    raw = session.get_stock_info_batch(batch)
                except (AttributeError, NotImplementedError):
                    responses = ((session.get_stock_info(symbol), symbol) for symbol in batch)
                else:
                    if raw is False or raw is None:
                        raise StockMetaError(LOGIN_HINT)
                    responses = ((raw, batch[0] if len(batch) == 1 else None),)
                for data, fallback in responses:
                    for key, row in stock_meta_rows(plain(data), fallback):
                        if key in requested_keys:
                            result[key] = row
        except StockMetaError:
            raise
        except (Exception, SystemExit) as error:
            raise StockMetaError("通达信股票信息读取失败，请确认客户端已打开并登录。") from error
        if market_date and not stop.is_set():
            stamp = market_date.replace("-", "")
            missing = [(symbol, key) for symbol, key in requested.items()
                       if result.get(key, {}).get("totalShares") is None]
            for symbol, key in missing[:300]:
                if stop.is_set():
                    break
                try:
                    data = session.get_gb_info(symbol, [stamp], 1)
                    shares = next(share_records(plain(data), stamp), None)
                except (AttributeError, NotImplementedError):
                    break
                except (Exception, SystemExit):
                    continue
                if shares is not None:
                    row = result.setdefault(key, {"name": None, "isRisk": False})
                    row.update(totalShares=shares, shareSource="tq-gb-info")
        return result

    with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
        try:
            return with_timeout(read, timeout)
        except StockMetaError:
            raise
        except BridgeError as error:
            stop.set()
            reason = ("通达信股票信息读取超时。" if isinstance(error.__cause__, Empty)
                      else "通达信股票信息读取失败。")
            raise StockMetaError(reason) from error


def initialize_ok(value):
    if value is False or (isinstance(value, (int, float)) and not isinstance(value, bool) and value <= 0):
        return False
    if isinstance(value, Mapping):
        fields = {str(key).lower().replace("_", ""): item for key, item in value.items()}
        return (all(fields.get(key) not in (False, 0, "false", "False", "failed", "error")
                    for key in ("ok", "success", "initialized", "status"))
                and fields.get("errorcode", 0) in (0, "0", None) and not fields.get("error"))
    return not isinstance(value, str) or value.strip().casefold() not in ("false", "failed", "error", "失败")


def user_sector(session, name):
    raw = plain(session.get_user_sector(name))
    if raw is None or raw is False:
        raise BridgeError(LOGIN_HINT)
    data = raw.get(name, raw) if isinstance(raw, dict) else raw
    items = list(sector_items(data))
    extra = {}
    if data and not items:
        # A no-argument vendor function may return sector metadata instead of constituents.
        entries = data if isinstance(data, list) else [data]
        chosen = next((entry for entry in entries if entry == name or
                       isinstance(entry, dict) and name in entry.values()), None)
        if chosen is None and not isinstance(raw, dict):
            raise BridgeError("无法识别通达信自选股数据格式。")
        sector = name
        if isinstance(chosen, dict):
            sector = next((chosen[key] for key in ("id", "sector_id", "sectorId", "code")
                           if isinstance(chosen.get(key), (str, int))), name)
        data = plain(session.get_stock_list_in_sector(sector))
        if data is None or data is False:
            raise BridgeError(LOGIN_HINT)
        extra["constituents"] = data
        items = list(sector_items(data))
        if data and not items:
            raise BridgeError("无法识别通达信自选股数据格式。")
    missing = {item["key"] for item in items if not item["name"]}
    if missing:
        symbols = [tq_symbol(*normalize_code(key)) for key in sorted(missing)[:500]]
        try:
            details = list(sector_items(plain(session.get_stock_info_batch(symbols))))
        except Exception:
            details = []
        names = {item["key"]: item["name"] for item in details if item["name"]}
        for item in items:
            item["name"] = item["name"] or names.get(item["key"])
    return {"source": "tdx-tq", "items": items, "data": raw, **extra}


def tq_operation(config, args):
    if args.command == "tq-snapshot":
        codes = [tq_symbol(*normalize_code(code)) for code in args.codes]
    elif args.command == "tq-financial":
        code = tq_symbol(*normalize_code(args.code))
    tq_check(config)
    session = _import_tq(config)
    if not initialize_ok(session.initialize()):
        raise BridgeError(LOGIN_HINT)
    if args.command == "tq-snapshot":
        return tq_snapshot(session, codes)
    elif args.command == "tq-financial":
        data = session.get_financial_data(code, fields=args.fields) if args.fields else session.get_financial_data(code)
    elif args.command == "tq-sectors":
        data = session.get_sector_list()
    else:
        return user_sector(session, args.name)
    if data is False or data is None:
        raise BridgeError(LOGIN_HINT)
    return {"source": "tdx-tq", "data": plain(data)}


def tq_snapshot(session, codes):
    data = session.get_market_snapshot_batch(codes) if len(codes) > 1 else session.get_market_snapshot(codes[0])
    if data is False or data is None:
        raise BridgeError(LOGIN_HINT)
    return {"source": "tdx-tq", "data": plain(data)}


def elapsed_ms(start):
    return round((monotonic() - start) * 1000)


def json_result(output, result, prefix=""):
    print(prefix + json.dumps(result, ensure_ascii=False, allow_nan=False), file=output, flush=True)


def tq_serve(config, args, source, output):
    requests, results = Queue(maxsize=1), Queue(maxsize=1)
    timeout = getattr(args, "timeout", 10)
    startup_timeout = args.startup_timeout or timeout

    def worker():
        session = None
        while True:
            codes = requests.get()
            if codes is None:
                return
            try:
                if session is None:
                    tq_check(config)
                    candidate = _import_tq(config, TqSnapshotOnly)
                    if not initialize_ok(candidate.initialize()):
                        raise BridgeError(LOGIN_HINT)
                    session = candidate
                payload = tq_snapshot(session, codes)
            except BridgeError as error:
                payload = {"error": str(error)}
            except (Exception, SystemExit):
                payload = {"error": f"通达信插件调用失败。{LOGIN_HINT}"}
            results.put((payload, session is not None))

    thread = Thread(target=worker, daemon=True)
    thread.start()
    ready = False
    for line in source:
        start = monotonic()
        request_id = None
        timed_out = False
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise InputError("通达信桥请求须为 JSON 对象。")
            op = request.get("op")
            if op == "exit":
                break
            if type(request.get("id")) is not int:
                raise InputError("通达信桥请求缺少整数 id。")
            request_id = request["id"]
            if op == "ping":
                payload = {"ok": True}
            elif op == "snapshot":
                codes = request.get("codes")
                if not isinstance(codes, list) or not 1 <= len(codes) <= 50:
                    raise InputError("行情请求须包含 1 至 50 只标的。")
                requests.put([tq_symbol(*normalize_code(code)) for code in codes])
                payload, ready = results.get(timeout=timeout if ready else startup_timeout)
            else:
                raise InputError("通达信桥不支持该操作。")
        except (InputError, ValueError):
            payload = {"error": "通达信桥请求无效或操作不受支持。"}
        except Empty:
            timed_out = True
            payload = {"error": f"通达信插件调用超时。{LOGIN_HINT}", "errorCode": "timeout"}
        json_result(output, {**payload, "id": request_id, "elapsedMs": elapsed_ms(start)}, JSON_PREFIX)
        if timed_out:
            return 1
    requests.put(None)
    thread.join(timeout=2)
    return 0


def diagnostic_line(line):
    line = re.sub(r"""(?i)(\b[\w.-]*(?:key|token|password|secret|authorization|credential)[\w.-]*["']?\s*[:=]).*""",
                  r"\1[已打码]", line)
    line = re.sub(r"""(?i)(\b[\w.-]+["']?\s*[:=]\s*)(?:\[已打码\]|"[^"]*"|'[^']*'|(?:Bearer\s+)?[^\s,;}\]]+)""",
                  r"\1[已打码]", line)
    line = re.sub(r"(?i)\bBearer\s+\S+|\bsk-[\w-]+", "[已打码]", line)
    line = re.sub(r"""(?i)(?:[a-z]:[\\/]|\\\\|(?<!\w)/)[^\r\n"'<>|]*""", "[路径]", line)
    return line[:120]


class DiagnosticOutput:
    def __init__(self):
        self.count = 0
        self.lines = []
        self.pending = ""

    def write(self, value):
        parts = value.split("\n")
        for index, part in enumerate(parts):
            if self.pending is not None:
                self.pending = self.pending + part if len(self.pending) + len(part) <= 4096 else None
            if index < len(parts) - 1:
                self.finish()
        return len(value)

    def flush(self):
        pass

    def finish(self):
        if self.pending is None or self.pending.strip():
            self.count += 1
            if len(self.lines) < 5:
                self.lines.append(diagnostic_line(self.pending.strip()) if self.pending is not None else "[长行已省略]")
        self.pending = ""


@contextmanager
def diagnostic_stream(stream, redirect, capture):
    if __name__ != "__main__":
        with redirect(capture):
            yield
        return
    stream.flush()
    fd = stream.fileno()
    saved = os.dup(fd)
    read_fd, write_fd = os.pipe()

    def drain():
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        with os.fdopen(read_fd, "rb") as source:
            while chunk := source.read1(4096):
                capture.write(decoder.decode(chunk))
            capture.write(decoder.decode(b"", final=True))

    reader = Thread(target=drain, daemon=True)
    reader.start()
    try:
        os.dup2(write_fd, fd)
        with os.fdopen(os.dup(write_fd), "w", encoding="utf-8", buffering=1) as target, redirect(target):
            yield
    finally:
        os.dup2(saved, fd)
        os.close(saved)
        os.close(write_fd)
        reader.join()


def tq_diagnose(config, args):
    codes = [tq_symbol(*normalize_code(code)) for code in args.codes]
    phases = {}
    active = None
    stdout, stderr = DiagnosticOutput(), DiagnosticOutput()
    result = {"source": "tdx-tq", "pythonVersion": sys.version.split()[0],
              "pythonBits": struct.calcsize("P") * 8, "python": Path(sys.executable).name,
              "tqcenter": config.tqcenter.name, "dll": config.dll.name,
              "requestedCount": len(codes), "returnedCount": 0, "items": [], "phasesMs": phases}

    def measure(name, action):
        nonlocal active
        start = monotonic()
        active = (name, start)
        try:
            return action()
        finally:
            phases[name] = elapsed_ms(start)
            active = None

    def diagnose():
        measure("tqCheck", lambda: tq_check(config))
        session = measure("import", lambda: _import_tq(config, TqSnapshotOnly))
        if not measure("initialize", lambda: initialize_ok(session.initialize())):
            raise BridgeError(LOGIN_HINT)
        return measure("snapshot", lambda: tq_snapshot(session, codes)["data"])

    data = None
    with diagnostic_stream(sys.stdout, redirect_stdout, stdout), diagnostic_stream(sys.stderr, redirect_stderr, stderr):
        try:
            data = with_timeout(diagnose, getattr(args, "timeout", 10))
        except BridgeError as error:
            result["error"] = str(error)
            phase = active
            if phase:
                result["phasesMs"] = {**phases, phase[0]: elapsed_ms(phase[1])}
    if isinstance(data, dict) and len(codes) == 1 and codes[0] not in data:
        data = {codes[0]: data} if data else {}
    if isinstance(data, list):
        data = {row.get("ticker", row.get("Code")): row for row in data if isinstance(row, dict)
                and isinstance(row.get("ticker", row.get("Code")), str)}
    for code in codes:
        row = data.get(code) if isinstance(data, dict) else None
        if isinstance(row, dict):
            result["returnedCount"] += 1
        result["items"].append({"code": code, "hasNow": isinstance(row, dict) and "Now" in row,
                                "hasLastClose": isinstance(row, dict) and "LastClose" in row})
    for name, capture in (("stdout", stdout), ("stderr", stderr)):
        capture.finish()
        result[name] = {"lineCount": capture.count, "lines": capture.lines}
    return result


def with_timeout(action, seconds):
    results = Queue(maxsize=1)

    def worker():
        try:
            results.put((True, action()))
        except (Exception, SystemExit) as error:
            results.put((False, error))

    Thread(target=worker, daemon=True).start()
    try:
        ok, value = results.get(timeout=seconds)
    except Empty as error:
        raise BridgeError(f"通达信插件调用超时。{LOGIN_HINT}") from error
    if ok:
        return value
    if isinstance(value, BridgeError):
        raise value
    raise BridgeError(f"通达信插件调用失败。{LOGIN_HINT}") from value


class JsonParser(argparse.ArgumentParser):
    def error(self, message):
        raise InputError(message)

    def print_help(self, file=None):
        print(json.dumps({"help": self.format_help()}, ensure_ascii=False), file=file)


def positive_days(text):
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError("须为正整数")
    return value


def timeout_seconds(text):
    value = float(text)
    if not math.isfinite(value) or value <= 0:
        raise argparse.ArgumentTypeError("须为有限正数")
    return value


def parse_args(argv):
    common = JsonParser(add_help=False, argument_default=argparse.SUPPRESS)
    common.add_argument("--tdx-dir")
    common.add_argument("--dll")
    common.add_argument("--tqcenter")
    common.add_argument("--timeout", type=timeout_seconds)
    common.add_argument("--json-prefix", action="store_true")
    parser = JsonParser(description=__doc__, parents=[common])
    commands = parser.add_subparsers(dest="command", required=True)
    daily_parser = commands.add_parser("daily", parents=[common])
    daily_parser.add_argument("code")
    daily_parser.add_argument("--days", type=positive_days)
    snapshot = commands.add_parser("snapshot-all", parents=[common])
    snapshot.add_argument("--markets", type=lambda value: [market.strip().lower() for market in value.split(",")])
    for command in ("list-markets", "tq-check", "tq-sectors"):
        commands.add_parser(command, parents=[common])
    commands.add_parser("tq-snapshot", parents=[common]).add_argument("codes", nargs="+")
    commands.add_parser("tq-diagnose", parents=[common]).add_argument("codes", nargs="+")
    commands.add_parser("tq-serve", parents=[common]).add_argument("--startup-timeout", type=timeout_seconds)
    financial = commands.add_parser("tq-financial", parents=[common])
    financial.add_argument("code")
    financial.add_argument("--fields", nargs="+")
    commands.add_parser("tq-user-sector", parents=[common]).add_argument("--name", default="自选股")
    return parser.parse_args(argv)


def main(argv=None):
    output = sys.stdout
    args = None
    argv = sys.argv[1:] if argv is None else argv
    prefix = JSON_PREFIX if os.environ.get("TA_BRIDGE_MARKER") == "1" or "--json-prefix" in argv else ""
    try:
        args = parse_args(argv)
        if args.command == "tq-serve":
            prefix = JSON_PREFIX
        config = load_config(getattr(args, "tdx_dir", None), getattr(args, "dll", None), getattr(args, "tqcenter", None))
        if args.command == "tq-serve":
            if __name__ == "__main__":
                # Keep native writes and shutdown callbacks off the protocol descriptor.
                output = os.fdopen(os.dup(output.fileno()), "w", encoding="utf-8")
                os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
                sys.stdout = sys.stderr
                sys.stdin.reconfigure(encoding="utf-8", errors="replace")
                with output:
                    return tq_serve(config, args, sys.stdin, output)
            with redirect_stdout(sys.stderr):
                return tq_serve(config, args, sys.stdin, output)
        elif args.command == "tq-diagnose":
            result = tq_diagnose(config, args)
        elif args.command == "daily":
            result = daily(config, args.code, args.days)
        elif args.command == "snapshot-all":
            result = snapshot_all(config, args.markets)
        elif args.command == "list-markets":
            result = {"source": "tdx-local", "markets": list_markets(config)}
        elif args.command == "tq-check":
            result = tq_check(config)
        else:
            # Keep import, initialization and the query on the same thread.
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                result = with_timeout(lambda: tq_operation(config, args), getattr(args, "timeout", 10))
        status = 1 if args.command == "tq-diagnose" and "error" in result else 0
    except InputError as error:
        result, status = {"error": str(error)}, 2
    except (BridgeError, OSError, ValueError) as error:
        result, status = {"error": str(error)}, 1
    json_result(output, result, prefix)
    if __name__ == "__main__" and args is not None and args.command == "tq-diagnose":
        # The stage report has already been sent. Suppress vendor shutdown prints.
        with io.FileIO(os.devnull, "wb") as sink:
            os.dup2(sink.fileno(), sys.stdout.fileno())
            os.dup2(sink.fileno(), sys.stderr.fileno())
    return status


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
