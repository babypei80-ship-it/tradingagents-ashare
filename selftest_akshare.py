"""AKShare 取数自检：A股日线(多源)、实时快照、港股日线。每项记录成功/耗时/报错。"""
import time, datetime as dt, traceback, json
import akshare as ak

end = dt.date.today(); start = end - dt.timedelta(days=365)
s, e = start.strftime("%Y%m%d"), end.strftime("%Y%m%d")
results = []

def run(name, fn):
    t = time.time()
    try:
        df = fn()
        r = dict(name=name, ok=True, secs=round(time.time()-t, 2), rows=len(df),
                 last=str(df.iloc[-1].to_dict())[:200] if len(df) else "")
    except Exception as ex:
        r = dict(name=name, ok=False, secs=round(time.time()-t, 2), err=f"{type(ex).__name__}: {str(ex)[:200]}")
    results.append(r); print(json.dumps(r, ensure_ascii=False), flush=True)

run("A股日线 600519 东财 stock_zh_a_hist_em", lambda: ak.stock_zh_a_hist_em("600519", period="daily", start_date=s, end_date=e, adjust="qfq"))
run("A股日线 600519 新浪 stock_zh_a_hist_sina", lambda: ak.stock_zh_a_hist_sina("sh600519", start_date=s, end_date=e, adjust="qfq"))
run("A股日线 600519 腾讯 stock_zh_a_hist_tx", lambda: ak.stock_zh_a_hist_tx("sh600519", start_date=start.strftime("%Y-%m-%d"), end_date=end.strftime("%Y-%m-%d"), adjust="qfq"))
run("A股日线 000001 东财 stock_zh_a_hist_em", lambda: ak.stock_zh_a_hist_em("000001", period="daily", start_date=s, end_date=e, adjust="qfq"))
run("A股实时快照 全市场 东财 stock_zh_a_spot_em", lambda: ak.stock_zh_a_spot_em())
run("A股实时快照 全市场 新浪 stock_zh_a_spot_sina", lambda: ak.stock_zh_a_spot_sina())
run("A股个股盘口 600519 东财 stock_bid_ask_em", lambda: ak.stock_bid_ask_em("600519"))
run("港股日线 00700 东财 stock_hk_hist_em", lambda: ak.stock_hk_hist_em("00700", period="daily", start_date=s, end_date=e, adjust="qfq"))
run("港股日线 00700 新浪 stock_hk_hist_sina", lambda: ak.stock_hk_hist_sina("00700"))
print("\nSUMMARY ok=%d fail=%d" % (sum(r["ok"] for r in results), sum(not r["ok"] for r in results)))
