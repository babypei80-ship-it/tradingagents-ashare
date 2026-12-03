"""AKShare 取数封装，支持本机直连或使用已有本地代理。

环境变量 INVEST_MODE：
  local（默认）  本机直连，并清除当前进程中的 HTTP(S)/ALL 代理变量。
  proxy          使用已有本地代理，默认 socks5h://127.0.0.1:1080。
                 可用 INVEST_PROXY 覆盖代理地址。本模块不会启动任何外部代理或转发脚本。

用法：
    import ak_cn
    df = ak_cn.hist("600519", "20250101")
    df = ak_cn.spot_em()          # 全市场快照，请降频，默认缓存 5 分钟
    ak_cn.ak.<任意接口>(...)
"""
import os
import socket
import time
import pathlib
import pandas as pd

_DIR = pathlib.Path(__file__).resolve().parent
MODE = os.environ.get("INVEST_MODE", "local").strip().lower()
if MODE not in ("local", "proxy"):
    raise ValueError(f"INVEST_MODE 只能是 local 或 proxy，当前: {MODE!r}")
PROXY = os.environ.get("INVEST_PROXY", "socks5h://127.0.0.1:1080").strip()
CACHE = _DIR / "cache"
_last_call = 0.0
MIN_INTERVAL = 2.0
_PROXY_KEYS = ("ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "http_proxy", "https_proxy")


def _listening(host="127.0.0.1", port=1080):
    with socket.socket() as s:
        s.settimeout(1)
        return s.connect_ex((host, port)) == 0


def _proxy_port(url: str) -> int:
    # socks5h://127.0.0.1:1080
    try:
        return int(url.rsplit(":", 1)[-1])
    except ValueError:
        return 1080


def ensure_proxy():
    """local 清除代理后返回；proxy 检查本地端口并设置环境变量。不启动外部脚本。"""
    if MODE == "local":
        for key in _PROXY_KEYS:
            os.environ.pop(key, None)
        return
    port = _proxy_port(PROXY)
    host = "127.0.0.1"
    if not _listening(host, port):
        raise RuntimeError(
            f"INVEST_MODE=proxy，但 {host}:{port} 没有在监听。请先自行启动本地代理，或改用 INVEST_MODE=local。"
        )
    for key in _PROXY_KEYS:
        os.environ[key] = PROXY
    exceptions = {}
    for value in (os.environ.get("NO_PROXY", ""), os.environ.get("no_proxy", ""), "127.0.0.1,localhost"):
        for entry in value.split(","):
            entry = entry.strip()
            if entry:
                exceptions.setdefault(entry.casefold(), entry)
    os.environ["NO_PROXY"] = os.environ["no_proxy"] = ",".join(exceptions.values())


ensure_proxy()
import akshare as ak  # noqa: E402


def _throttle():
    global _last_call
    wait = MIN_INTERVAL - (time.time() - _last_call)
    if wait > 0:
        time.sleep(wait)
    _last_call = time.time()


def _cached(name, fn, ttl):
    CACHE.mkdir(exist_ok=True)
    p = CACHE / f"{name}.pkl"
    if ttl and p.exists() and time.time() - p.stat().st_mtime < ttl:
        return pd.read_pickle(p)
    ensure_proxy()
    _throttle()
    df = fn()
    df.to_pickle(p)
    return df


def spot_em(ttl=300):
    return _cached("spot_em", ak.stock_zh_a_spot_em, ttl)


def spot_sina(ttl=300):
    return _cached("spot_sina", ak.stock_zh_a_spot_sina, ttl)


def hist(symbol, start="20240101", end="20500101", adjust="qfq", period="daily"):
    ensure_proxy()
    _throttle()
    return ak.stock_zh_a_hist_em(symbol=symbol, period=period, start_date=start, end_date=end, adjust=adjust)


def bid_ask(symbol):
    ensure_proxy()
    _throttle()
    return ak.stock_bid_ask_em(symbol=symbol)


if __name__ == "__main__":
    print(hist("600519", "20261101").tail(3).to_string())
