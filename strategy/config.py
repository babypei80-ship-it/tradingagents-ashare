import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("STRATEGY_DATA_DIR", ROOT / "data"))
RESULTS_DIR = Path(os.environ.get("STRATEGY_RESULTS_DIR", ROOT / "results"))
REPORT_PATH = Path(os.environ.get(
    "STRATEGY_REPORT_PATH", ROOT.parent / "reports" / "2026-11-28-A股模拟盘策略回测.md"
))
START = "2023-11-28"
END = "2026-11-27"
DATA_START = "20220601"
LISTING_CUTOFF = "2022-06-10"
INITIAL_CASH = 100_000
MAX_POSITIONS = 5
COMMISSION = 0.00025
MIN_COMMISSION = 5
STAMP_DUTY = 0.0005
SLIPPAGE = 0.001
POOL_SIZE = 300
POOL_RESERVE = 360
MIN_TURNOVER = 100_000_000
MIN_LISTING_BARS = 250
LOOKBACK_OVERLAP_DAYS = 10
RETRIES = 2
RETRY_DELAY = 5
FAST_MA = 20
SLOW_MA = 60
FAST_SLOPE = 5
SLOW_SLOPE = 10
BREAKOUT = 20
VOLUME_MULTIPLE = 1.5
MAX_SIGNAL_CHANGE = 9.5
PULLBACK_TOLERANCE = 0.01
RSI_PERIOD = 14
RSI_LOW = 40
RSI_HIGH = 65
ATR_PERIOD = 14
ATR_MULTIPLE = 2
MAX_LOSS = 0.08
REWARD_RISK = 2
MAX_GAP = 0.05
MAX_HOLD = 20
MAIN_LIMIT = 0.10
GROWTH_LIMIT = 0.20
BEIJING_LIMIT = 0.30
ST_MAIN_LIMIT = 0.05
CORP_ACTION_THRESHOLD = 0.05
PRICE_TOLERANCE = 0.001
LOT = 100
ANNUAL_SESSIONS = 252
REPORT_TRADE_ROWS = 5

V2_RESULTS_DIR = Path(os.environ.get("STRATEGY_V2_RESULTS_DIR", RESULTS_DIR / "v2_hs300_hist"))
V2_REPORT_PATH = Path(os.environ.get(
    "STRATEGY_V2_REPORT_PATH",
    ROOT.parent / "reports" / "2026-11-28-A股模拟盘策略回测-v2历史成分.md",
))


def v2_results_dir():
    target = V2_RESULTS_DIR.resolve()
    legacy_roots = {RESULTS_DIR.resolve(), (ROOT / "results").resolve()}
    for legacy in legacy_roots:
        protected = (legacy / name for name in ("backtest_A", "backtest_B", "daily", "paper"))
        if target == legacy or any(target.is_relative_to(path.resolve()) for path in protected):
            raise ValueError("历史成分结果目录不能指向旧结果目录")
    return V2_RESULTS_DIR


def v2_report_path():
    original = ROOT.parent / "reports" / "2026-11-28-A股模拟盘策略回测.md"
    if V2_REPORT_PATH.resolve() in {REPORT_PATH.resolve(), original.resolve()}:
        raise ValueError("历史成分报告不能覆盖旧报告")
    return V2_REPORT_PATH
