"""TdxAiData 1.3.5 只读适配。

tqs.get_exmin_data(stock_code, type=0|1|2) 返回当日累计分时资金流向。
tqs.get_exday_data(stock_code, count) 返回扩展日线 L2 统计。
tqs.get_gpjy_value / get_gpjy_value_by_date 查询股票交易专业数据（如 GP07 陆股通市场成交净额）。
tqs.get_more_info 查询扩展信息（如主力净额 Zjl）。
tqs.get_bkjy_value 的 BK16 与 tqs.get_scjy_value 的 SC02 是陆股通资金流入。
tqs.download_file(..., down_type=3) 是通过 HTTP 下载的最新舆情信息。
tqs.get_misc_data 是个股综合信息文本。这两项只提供各自的数据能力。
get_news、资讯列表、信息地雷独立接口未核实。
"""
import configparser
from datetime import datetime
import fcntl
import hashlib
import importlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from zoneinfo import ZoneInfo

from .tdx_bars import market_for

INVEST = Path(os.environ.get("INVEST_ROOT", Path(__file__).resolve().parents[1]))
PROXY = INVEST / "tools/proxychains4/run"
PYTHON = INVEST / ".venv/bin/python"
LIB_DIR = Path(os.environ.get("TDX_AI_DATA_LIB_DIR", str(INVEST / "tdxaidata-lib")))
CACHE_DIR = INVEST / "tdx-data/cache/tdxaidata"
USAGE = INVEST / "tdx-data/tdxaidata-usage.tsv"
QUOTA = Path(os.environ["TDX_AI_DATA_QUOTA_SCRIPT"]) if os.environ.get("TDX_AI_DATA_QUOTA_SCRIPT") else None
HEADER = "时间_北京\t接口\t代码\t结果\t积分前\t积分后\t备注\n"
UNKNOWN = "未返回"
BEIJING = ZoneInfo("Asia/Shanghai")

FUND_FLOW = {
    "exmin": "get_exmin_data", "exday": "get_exday_data",
    "gpjy": "get_gpjy_value", "gpjy_by_date": "get_gpjy_value_by_date",
    "more_info": "get_more_info", "bkjy": "get_bkjy_value", "scjy": "get_scjy_value",
}
METHODS = {*FUND_FLOW.values(), "get_misc_data", "download_file"}


def wire_code(code, method):
    if method == "get_scjy_value":
        return "999999.SH"
    plain, sep, suffix = code.upper().partition(".")
    if not re.fullmatch(r"[0-9]{6}", plain) or (sep and suffix not in {"SH", "SZ", "BJ"}):
        raise ValueError("证券或板块代码无效")
    if sep:
        return f"{plain}.{suffix}"
    market = "SH" if method == "get_bkjy_value" else market_for(plain).upper()
    return f"{plain}.{market}"


def run_worker(request):
    result = subprocess.run(
        [str(PROXY), str(PYTHON), "-m", "strategy.tdxaidata_client", "--worker"],
        cwd=INVEST, input=json.dumps(request), text=True, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, timeout=630, check=False,
    )
    if result.returncode:
        raise RuntimeError("只读子进程失败")
    return json.loads(result.stdout)


def update_quota():
    subprocess.run([str(QUOTA)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=60, check=True)


def points(value):
    if type(value) in (int, float) and math.isfinite(value):
        return value
    if isinstance(value, str) and re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", value):
        return value
    return UNKNOWN


def write_cache(path, response):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                     delete=False) as handle:
        tmp = Path(handle.name)
        try:
            json.dump(response, handle, ensure_ascii=False, allow_nan=False)
            handle.close()
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)


class Client:
    def __init__(self, cache_dir=CACHE_DIR, usage=USAGE, *, runner=run_worker, quota_hook=update_quota):
        self.cache_dir = Path(cache_dir)
        self.usage = Path(usage)
        self.runner = runner
        self.quota_hook = quota_hook

    def get_fund_flow(self, code, kind="exmin", *, force=False, **params):
        if kind not in FUND_FLOW:
            raise ValueError("资金流类型无效")
        return self._fetch(FUND_FLOW[kind], code, params, force)

    def get_sentiment(self, code, *, force=False):
        return self._fetch("download_file", code, {"down_type": 3}, force)

    def get_misc(self, code, *, force=False, field_list=None):
        return self._fetch("get_misc_data", code, {"field_list": field_list}, force)

    def _fetch(self, method, code, params, force):
        code = wire_code(code, method)
        arguments(method, code, params)
        request = {"method": method, "code": code, "params": params}
        now = datetime.now(BEIJING)
        cache_key = {"request": request}
        if method in ("get_exmin_data", "download_file"):
            cache_key["date"] = now.date().isoformat()
        digest = hashlib.sha256(json.dumps(cache_key, sort_keys=True).encode()).hexdigest()
        path = self.cache_dir / f"{method}-{code}-{digest}.json"

        def cached():
            try:
                hit = json.loads(path.read_text(encoding="utf-8"))
                if hit["ok"] is True:
                    return {**hit, "cached": True, "quota_update": "缓存命中，已跳过"}
            except (FileNotFoundError, ValueError, KeyError, TypeError):
                pass
            return None

        if not force and (hit := cached()) is not None:
            return hit
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.usage.parent.mkdir(parents=True, exist_ok=True)
        with self.usage.with_name(self.usage.name + ".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if not force and (hit := cached()) is not None:
                return hit
            try:
                reply = self.runner(request)
                ok = reply["ok"] is True
                data = reply.get("data") if ok else None
                before, after = (points(reply.get(key)) for key in ("points_before", "points_after"))
            except Exception:
                ok, data, before, after = False, None, UNKNOWN, UNKNOWN
            note = "已返回数据" if ok else "调用失败或未返回数据"
            if after == UNKNOWN:
                note += "，积分后未返回，跳过积分更新"
            with self.usage.open("a", encoding="utf-8") as log:
                if log.tell() == 0:
                    log.write(HEADER)
                done = datetime.now(BEIJING).strftime("%Y-%m-%d %H:%M:%S")
                log.write("\t".join(map(str, (done, method, code, "成功" if ok else "失败",
                                              before, after, note))) + "\n")
            quota = "积分后未返回，已跳过"
            if after != UNKNOWN:
                try:
                    self.quota_hook()
                    quota = "已更新"
                except Exception:
                    quota = "积分更新失败"
            response = {"ok": ok, "data": data, "interface": method, "code": code,
                        "points_before": before, "points_after": after, "note": note,
                        "quota_update": quota, "cached": False}
            if ok:
                write_cache(path, response)
            return response


def arguments(method, code, params):
    values = params.copy()
    professional = {"get_gpjy_value", "get_gpjy_value_by_date", "get_bkjy_value", "get_scjy_value"}
    if method in professional:
        default = {"get_bkjy_value": "BK16", "get_scjy_value": "SC02"}.get(method, "GP07")
        values.setdefault("field_list", [default])
        date_fields = {"year", "mmdd"} if method == "get_gpjy_value_by_date" else {"start_time", "end_time"}
        allowed = {"field_list"} | date_fields
    else:
        allowed = {
            "get_misc_data": {"field_list"}, "get_more_info": {"field_list"},
            "get_exmin_data": {"type"}, "get_exday_data": {"count"},
            "download_file": {"down_type"},
        }[method]
    if values.keys() - allowed:
        raise ValueError("接口参数无效")
    if method == "get_exmin_data" and values.get("type", 0) not in (0, 1, 2):
        raise ValueError("分时资金流 type 必须是 0、1 或 2")
    if method == "get_exday_data" and (type(values.get("count", 1)) is not int or values.get("count", 1) < 1):
        raise ValueError("日线统计 count 必须是正整数")
    if method == "download_file" and values.get("down_type") != 3:
        raise ValueError("只允许下载最新舆情")
    if method in professional and method != "get_scjy_value":
        values["stock_list"] = [code]
    elif method != "get_scjy_value":
        values["stock_code"] = code
    return values


def configure_native(temp):
    """仅在代理子进程内配置原生库的 ini 查找目录。"""
    library = Path(os.environ.get("TDX_AI_DATA_LIB") or LIB_DIR / "libTdxAiData.so").absolute()
    ini = Path(os.environ.get("TDX_AIDATA_INI") or LIB_DIR / "TdxAiData.ini").absolute()
    key = os.environ.get("TDX_AIDATA_KEY")
    config = configparser.ConfigParser(interpolation=None)
    config.read(ini, encoding="utf-8-sig")
    original = config.get("Token", "token", fallback="")
    if not (key or original):
        raise ValueError("缺少原生库认证配置")
    if key or ini != library.parent / "TdxAiData.ini":
        if not config.has_section("Token"):
            config.add_section("Token")
        config.set("Token", "token", key or original)
        with (temp / "TdxAiData.ini").open("w", encoding="utf-8") as handle:
            config.write(handle)
        for name in (library.name, "NewTc.dat"):
            source = library.parent / name
            if source.exists():
                (temp / name).symlink_to(source)
        library = temp / library.name
    os.environ["TDX_AI_DATA_LIB"] = str(library)
    return {secret for secret in (key, original) if secret}


def redact(value, secrets):
    if isinstance(value, str):
        for secret in sorted(secrets, key=len, reverse=True):
            value = value.replace(secret, "")
        return value
    if isinstance(value, dict):
        return {redact(key, secrets): redact(item, secrets) for key, item in value.items()}
    if isinstance(value, list):
        return [redact(item, secrets) for item in value]
    return None if str(value) in secrets else value


def fetch_in_worker(request):
    method = request["method"]
    if method not in METHODS:
        raise ValueError("接口不在只读范围内")
    kwargs = arguments(method, wire_code(request["code"], method), request["params"])
    with tempfile.TemporaryDirectory() as directory:
        temp = Path(directory)
        if method == "download_file":
            # 1.3.5 将下载目录相对模块文件定位，子进程内将产物留在临时目录。
            sdk = importlib.import_module("tdxaidata.tdxaidata")
            sdk.__file__ = str(temp / "tdxaidata.py")
            receipt = sdk.tqs.download_file(**kwargs)
            data = json.loads((temp / "data" / "sentiment.json").read_text(encoding="utf-8-sig")) if receipt else None
            secrets = set()
        else:
            secrets = configure_native(temp)
            from tdxaidata import tqs

            data = getattr(tqs, method)(**kwargs)
            if method == "get_exmin_data":
                data = json.loads(data.to_json(orient="split", force_ascii=False)) if not data.empty else None
            elif "stock_list" in kwargs and isinstance(data, dict) and not data.get(request["code"]):
                data = None
        # 这些 SDK 接口的文档未定义积分返回字段。
        return {"ok": bool(data), "data": redact(data, secrets)}


def worker_main():
    # 保留协议输出，丢弃 SDK 和代理的诊断文本。
    with os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8") as output:
        with open(os.devnull, "w") as quiet:
            os.dup2(quiet.fileno(), sys.stdout.fileno())
            os.dup2(quiet.fileno(), sys.stderr.fileno())
        try:
            if os.environ.get("PROXYCHAINS_CONF_FILE") != str(PROXY.with_name("proxychains.conf")):
                raise RuntimeError("缺少指定代理配置")
            response = json.dumps(fetch_in_worker(json.load(sys.stdin)), ensure_ascii=True, allow_nan=False)
        except Exception:
            response = '{"ok": false}'
        output.write(response)


if __name__ == "__main__" and sys.argv[1:] == ["--worker"]:
    worker_main()
