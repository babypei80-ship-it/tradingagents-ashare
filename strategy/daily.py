"""用已缓存的日线生成收盘候选。"""
import argparse
from dataclasses import fields

import pandas as pd

from . import config as c
from .data import as_date, atomic_save, load_market
from .rules import Signal, features, levels, signals_on

SIGNAL_COLUMNS = {
    "code": "代码", "name": "名称", "strategy": "策略", "date": "信号日", "close": "信号日收盘",
    "atr": "ATR14", "ma": "信号日MA20", "score": "分数", "reason": "理由",
}
DISPLAY = [
    "代码", "名称", "策略", "信号日收盘", "参考买入价", "开盘上限", "估算止损价", "估算止盈价",
    "放弃条件", "分数", "理由",
]
COLUMNS = [*DISPLAY, "信号日", "ATR14", "信号日MA20"]


def candidate_path(day):
    return c.RESULTS_DIR / "daily" / f"{day}-candidates.csv"


def candidate_row(signal):
    stop, take = levels(signal.close, signal.atr)
    return {**{label: getattr(signal, key) for key, label in SIGNAL_COLUMNS.items()},
            "参考买入价": "次日开盘", "开盘上限": signal.close * (1 + c.MAX_GAP),
            "估算止损价": stop, "估算止盈价": take,
            "放弃条件": f"涨停开盘或高开>{c.MAX_GAP:.0%}"}


def markdown_table(frame):
    def cell(value):
        if pd.isna(value):
            return "—"
        if isinstance(value, float):
            value = f"{value:.8f}".rstrip("0").rstrip(".")
        return str(value).replace("|", "\\|").replace("\n", " ")

    def row(values):
        return "| " + " | ".join(map(cell, values)) + " |"

    return "\n".join([row(frame.columns), row(["---"] * len(frame.columns)),
                       *(row(values) for values in frame.itertuples(index=False, name=None))])


def write_candidates(day, signals):
    frame = pd.DataFrame([candidate_row(signal) for signal in signals], columns=COLUMNS)
    path = candidate_path(day)
    atomic_save(frame, path)
    summary = markdown_table(frame[DISPLAY]) if len(frame) else "当日无符合条件的候选。"
    path.with_suffix(".md").write_text(
        f"# {day} 收盘候选\n\n次日开盘不高于信号日收盘 × {1 + c.MAX_GAP:g} 才买。"
        f"止损与止盈按信号日收盘估算，模拟成交后按含滑点的成交价重算。\n\n{summary}\n",
        encoding="utf-8",
    )
    return path


def read_candidates(day):
    path = candidate_path(day)
    frame = pd.read_csv(path, dtype={"代码": str, "名称": str, "信号日": str})
    signals = [Signal(**{field.name: row[SIGNAL_COLUMNS[field.name]] for field in fields(Signal)})
               for row in frame.to_dict("records")]
    if any(signal.date != day for signal in signals):
        raise ValueError(f"候选文件的信号日与文件名不一致 {path}")
    return sorted(signals, key=lambda signal: (-signal.score, signal.code, signal.strategy))


def market():
    pool, bars, index = load_market()
    if index.empty:
        raise SystemExit("沪深300缓存没有交易日")
    return pool, {code: features(frame) for code, frame in bars.items()}, index


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--date", type=as_date)
    args = parser.parse_args()
    pool, frames, index = market()
    date = pd.Timestamp(args.date) if args.date else index.index[-1]
    if date not in index.index:
        raise SystemExit(f"{date:%Y-%m-%d} 不在缓存交易日历")
    candidates = signals_on(date, pool, frames)
    path = write_candidates(date.strftime("%Y-%m-%d"), candidates)
    print(f"{len(candidates)} 个候选，结果 {path}")


if __name__ == "__main__":
    main()
