"""Freeze the dated financial fields consumed by the plan cards and historical diagnostics."""
import argparse
from datetime import datetime, timedelta, timezone
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile

BEIJING = timezone(timedelta(hours=8))


def freeze(attempt, vipdoc, period):
    target = attempt / "financial-context.json"
    if target.is_file():
        return "already-captured"
    if not re.fullmatch(r"[0-9]{8}", str(period)):
        raise ValueError("缺少有效财报期")
    script = Path(__file__).resolve().parents[1] / "repo/src/data/tdxfin/tdx_fin.py"
    spec = spec_from_file_location("plan_finance_reader", script)
    reader = module_from_spec(spec)
    spec.loader.exec_module(reader)
    directory = Path(vipdoc)
    cw = directory / "cw" if directory.name.lower() == "vipdoc" else directory / "vipdoc/cw"
    captured = reader.capture_report(cw, period, attempt.name, datetime.now(BEIJING).isoformat())
    # The timestamp bounds when all these bytes had actually been read.
    captured["capturedAt"] = datetime.now(BEIJING).isoformat()
    attempt.mkdir(parents=True, exist_ok=True)
    tmp = None
    try:
        with NamedTemporaryFile(dir=attempt, mode="w", encoding="utf8", delete=False) as stream:
            tmp = Path(stream.name)
            json.dump(captured, stream, allow_nan=False, ensure_ascii=False, separators=(",", ":"))
        try:
            if os.name == "nt":
                tmp.rename(target)  # Windows rename fails atomically when target already exists.
            else:
                os.link(tmp, target)
        except FileExistsError:
            return "already-captured"
    finally:
        if tmp:
            tmp.unlink(missing_ok=True)
    return "captured"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--vipdoc", type=Path, required=True)
    args = parser.parse_args()
    pointer = json.loads((args.output / "latest.json").read_text(encoding="utf8"))
    today = datetime.now(BEIJING).date().isoformat()
    match = re.fullmatch(re.escape(today) + r"/runs/([0-9a-f]{32})/top[0-9]+\.json", pointer["path"])
    if not match or pointer.get("dataDate") != today or pointer.get("status") != "success":
        raise SystemExit("仅可为当天的正式成功批次补录当前观察版本")
    attempt = args.output / today / "runs" / match[1]
    run = json.loads((attempt / "run.json").read_text(encoding="utf8"))
    if (run.get("fixture") is not False or not run.get("success") or run.get("dataDate") != today
            or run.get("generatedAt") != pointer.get("generatedAt")):
        raise SystemExit("正式批次验证失败")
    print(freeze(attempt, args.vipdoc, run["reportPeriod"]))
