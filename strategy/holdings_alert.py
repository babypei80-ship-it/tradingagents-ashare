"""Build and check local closing-price alerts from a holdings research plan."""

import argparse
from datetime import date
import json
import os
from pathlib import Path
import re

from .tdx_bars import read_day

def env_path(name, default):
    return Path(os.path.abspath(os.environ.get(name) or default))


WEBUI_ROOT = env_path("TA_WEBUI_ROOT", Path(__file__).resolve().parents[1] / "tradingagents-v1")
ROOT = env_path("TA_INVEST_ROOT", WEBUI_ROOT.parent)
PLAN = ROOT / "reports/alert-plan.example.md"
CONFIG = env_path("TA_ALERT_CONFIG", ROOT / "tradingagents-v1/webui/config/alerts.json")
VIPDOC = env_path("TA_TDX_VIPDOC", ROOT / "tdx-data/current/vipdoc")
PRICE = r"[0-9]+(?:\.[0-9]+)?"
ZONE = rf"({PRICE})\s*[–—~～-]\s*({PRICE})"
STOP = rf"(?:跌破\s*({PRICE})|收盘\s*({PRICE})\s*(?:以下|下方))"
SHARES = r"(?:卖出|先卖|再卖|卖|减仓|减|加仓)\s*(?:剩余\s*)?([\d,]+)\s*股"


def parse_plan(markdown, source):
    overview = re.search(r"^## 一页表\s*$([\s\S]*?)(?=^## |\Z)", markdown, re.M)
    if overview is None:
        raise ValueError("找不到一页表")
    headings = list(re.finditer(r"^## \d+[.、)]\s*(\d{6})\s+(.+)$", markdown, re.M))
    sections = {
        heading[1]: (heading[0][3:].strip(), markdown[heading.end():end])
        for heading, end in zip(headings, [h.start() for h in headings[1:]] + [len(markdown)])
    }
    items = []
    for line in overview[1].splitlines():
        columns = [cell.strip() for cell in line.strip().strip("|").split("|")]
        stock = re.match(r"(\d{6})\s+([^（(]+)", columns[0])
        if not stock or len(columns) < 5:
            continue
        code, name = stock[1], stock[2].strip()
        section, body = sections.get(code, ("", ""))
        detail = [row.strip() for row in body.splitlines() if row.strip().startswith("|")]

        def rule(kind, original, anchor="一页表", shares=None, **values):
            return dict(type=kind, **values, shares=shares, description=original,
                        source=f"{source}#{anchor}")

        def quantity(fragment):
            values = re.findall(SHARES, fragment) or re.findall(r"剩余\s*([\d,]+)\s*股", fragment)
            return int(values[0].replace(",", "")) if len(values) == 1 else None

        rules, notes = [], []
        for original in columns[3:5]:
            clean = original.replace("**", "")
            for match in re.finditer(STOP, clean):
                price = float(match[1] or match[2])
                tail = re.split(r"[；;]|跌破", clean[match.end():], maxsplit=1)[0]
                shares = quantity(tail)
                original_stop, anchor = original, "一页表"
                position = re.search(r"持有\s*([\d,]+)\s*股", columns[3])
                if shares is None and "全部" in tail and position and not rules:
                    shares = int(position[1].replace(",", ""))
                if shares is None and "全部" not in tail:
                    level = re.escape(match[1] or match[2])
                    for row in detail:
                        fragments = re.findall(rf"跌破\s*{level}(?![\d.])([^；;|]*)", row)
                        for fragment in fragments:
                            tranche = re.search(r"第[一二三]笔\s*([\d,]+)\s*股立即卖出", fragment)
                            shares = quantity(fragment)
                            if tranche:
                                shares = int(tranche[1].replace(",", ""))
                            if shares is not None:
                                break
                        if shares is not None:
                            original_stop, anchor = row, section
                            break
                rules.append(rule("stop_below", original_stop, anchor, shares, price=price))
            for match in re.finditer(ZONE, clean):
                tail = re.split(r"[；;，,](?!\d{3}\b)|[：:]", clean[match.end():], maxsplit=1)[0]
                shares = quantity(tail)
                if shares is None:
                    remaining = re.split(r"[；;]|跌破", clean[match.end():], maxsplit=1)[0]
                    shares = quantity(remaining)
                if shares is None and not re.search(r"减|卖|止盈", clean):
                    continue
                extra = {}
                manual = re.search(r"站不稳（([^）]+)）", tail)
                if manual:
                    extra["manualConfirmation"] = manual[1]
                rules.append(rule("take_profit_zone", original, shares=shares,
                                  low=float(match[1]), high=float(match[2]), **extra))
            add = re.search(rf"(?:连续\s*(\d+)\s*日)?\s*收盘站上[^；;，,]*?({PRICE})(?=\s*[，,])[^；;]*?加仓", clean)
            if add:
                # MA200 / “200 日线” contains a window length as well as a price.
                price = float(add[2])
                rules.append(rule("add_above", original, shares=quantity(clean[add.end() - len("加仓"):]),
                                  price=price, consecutiveCloses=int(add[1] or 1)))
            if not any(r["description"] == original or
                       (r["type"] == "stop_below" and any(
                           float(m[1] or m[2]) == r["price"] for m in re.finditer(STOP, clean)))
                       for r in rules):
                notes.append(original)
        items.append(dict(code=code, name=name, rules=rules, note="\n".join(notes) or None))

    if not items:
        raise ValueError("一页表没有可识别的股票")
    dated = re.search(r"数据日期[^\n]*?(\d{4}-\d{2}-\d{2})", markdown)
    return dict(version=1, source=source, dataDate=dated[1] if dated else None, items=items)


def initialize(plan, config, force=False):
    if config.exists() and not force:
        return False
    source = f"reports/{plan.name}"
    data = parse_plan(plan.read_text(encoding="utf-8-sig"), source)
    config.parent.mkdir(parents=True, exist_ok=True)
    temporary = config.with_name(config.name + ".tmp")
    with temporary.open("x", encoding="utf-8") as handle:
        try:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.close()
            if config.exists() and not force:
                return False
            temporary.replace(config)
            return True
        finally:
            temporary.unlink(missing_ok=True)


def triggered(rule, closes):
    close = closes[-1]
    kind = rule["type"]
    price = rule.get("price")
    if kind == "stop_below":
        return type(price) in (int, float) and close < price
    if kind == "take_profit_zone":
        low, high = rule.get("low"), rule.get("high")
        return type(low) in (int, float) and type(high) in (int, float) and low <= close <= high
    if kind == "add_above":
        count = rule.get("consecutiveCloses", 1)
        if type(price) not in (int, float) or type(count) not in (int, float):
            return False
        return 0 < count <= len(closes) and count == int(count) and all(
            value > price for value in closes[-int(count):]
        )
    return False


def check(config, vipdoc, day=None):
    data = json.loads(config.read_text(encoding="utf-8-sig"))
    items = []
    for item in data["items"]:
        try:
            daily = read_day(item["code"], root=vipdoc)
            if day:
                daily = daily.loc[:day]
                if daily.empty or daily.index[-1].strftime("%Y-%m-%d") != day:
                    daily = daily.iloc[:0]
            closes = daily["收盘"].tolist()
            as_of = daily.index[-1].strftime("%Y-%m-%d") if closes else None
        except (OSError, ValueError):
            closes, as_of = [], None
        rules = [dict(rule, triggered=triggered(rule, closes) if closes else None)
                 for rule in item["rules"]]
        items.append(dict(item, date=as_of, close=closes[-1] if closes else None, rules=rules))
    return dict(date=day or max((i["date"] for i in items if i["date"]), default=None),
                count=sum(r["triggered"] is True for i in items for r in i["rules"]), items=items)


def calendar_date(value):
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise argparse.ArgumentTypeError("日期须为 YYYY-MM-DD")
    try:
        return date.fromisoformat(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("无效的日历日期") from error


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    init = commands.add_parser("init")
    init.add_argument("--force", action="store_true")
    init.add_argument("--plan", type=Path, default=PLAN)
    init.add_argument("--config", type=Path, default=CONFIG)
    verify = commands.add_parser("check")
    verify.add_argument("--date", type=calendar_date)
    verify.add_argument("--json", action="store_true")
    verify.add_argument("--config", type=Path, default=CONFIG)
    args = parser.parse_args(argv)
    if args.command == "init":
        result = initialize(args.plan, args.config, args.force)
        print(f"{'已生成' if result else '配置已存在，保留原文件'}：{args.config}")
        return 0
    result = check(args.config, VIPDOC, args.date.isoformat() if args.date else None)
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
        return 0
    print(f"{result['date'] or '无行情日期'}｜本地日线收盘检查｜{result['count']} 条触发")
    if not result["count"]:
        print("无触发项。")
    for item in result["items"]:
        if item["date"] is None:
            print(f"{item['code']} {item['name']}｜无对应日线，未检查")
        for rule in item["rules"]:
            if rule["triggered"]:
                level = (f"{rule['price']:.2f}" if "price" in rule else
                         f"{rule['low']:.2f}–{rule['high']:.2f}")
                shares = f"｜参考 {rule['shares']:,} 股" if rule.get("shares") is not None else ""
                manual = f"｜待人工确认：{rule['manualConfirmation']}" if rule.get("manualConfirmation") else ""
                print(f"{item['code']} {item['name']}｜{item['date']} 收盘 {item['close']:.2f}"
                      f"｜{rule['type']} {level}{shares}{manual}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
