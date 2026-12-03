# 沪深 A 股市场选股

使用 Python 3.13、AKShare 和 pandas。接口列名和分页行为按 AKShare 1.20.70 核实。选股脚本独立运行，WebUI 读取本地结果。仅供研究，不保证收益。

## 运行

先用已有运行的原始表离线重算。将 `原运行ID` 和日期替换为实际值。

```bash
./screener/run-screener.sh --from-raw screener/output/2026-11-30/raw/原运行ID --offline
./screener/run-screener.sh
./screener/run-screener.sh --top 50
./screener/run-screener.sh --price-source tdx
```

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\screener\run-screener.ps1 --from-raw .\screener\output\2026-11-30\raw\原运行ID --offline
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\screener\run-screener.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\screener\run-screener.ps1 --price-source tdx
```

两个入口依次尝试 `TA_SCREENER_PYTHON`、`TA_AKSHARE_PYTHON`。Linux 接着查找用户主目录的 `invest/.venv/bin/python`、脚本目录的 `../../.venv/bin/python`、`python3`。Windows 接着查找安装目录上一级的 `.venv\Scripts\python.exe`、`python`。

`INVEST_MODE=local` 在选股 Python 进程内清除 HTTP、HTTPS 和 SOCKS 代理环境变量，直接连接。Windows 默认 `local`，其他系统默认 `proxy`。`proxy` 检查本机 1080 端口已有可用的本地代理后，配置 `socks5h://127.0.0.1:1080`，并为回环地址保留代理例外；不会代为启动代理。代理变量的改动限于选股 Python 进程及其启动的子进程，两个启动脚本都保留调用方 shell 的代理环境。

默认在北京时间交易日 15:10 起运行。启动时先检查周末和时间，满足条件后读取 AKShare 随包提供的本地交易日历。周末、15:10 之前和已知休市日直接跳过。交易日历超出覆盖范围时，更新 AKShare 的本地日历后再运行。`--force` 跳过这三项检查。数据日期为启动时的北京日期。实时快照在收盘后用作当日收盘数据，整表无有效成交时仍按非交易日退出。强制运行时可能取到盘中价或上一交易日的数据。

成功取得的原始表各自保存在 `output/cache/<接口名>/<日期或报告期>/<参数摘要>.csv` 和同名 `.json`。行情、交易所名单和资金流按北京时间交易日分键，财报按报告期分键。JSON 记录行数、获取时间、来源及实际参数。通达信快照按实际行情日和本地资料目录分键；仅当日快照可供常规运行直接复用，避免把滞后快照当成当日行情。有效缓存命中时标 `cached: true`，跳过请求和等待。`--refresh` 忽略缓存，仍可使用 `--from-raw` 中已有的表。首次联网请求才设置代理，连续 AKShare 请求至少间隔 2 秒，包括分页。

HTTP 429/403、疑似限流的断连、空表和 JSON 解析错误会终止当前接口的调用。资金流和财报失败后继续获取其他表并打分。三份交易所名单和可用行情是出榜必需数据。

| 退出码 | `run.json.status` | 含义 |
| --- | --- | --- |
| 0 | `success` | 所需接口均正常，已生成结果 |
| 3 | `degraded` | 部分接口缺失或行情来源回退，已生成结果，原因记录于 `degradedInterfaces` |
| 2 | `rate_limited` | 必需接口疑似限流，缺少出榜数据 |
| 1 | `failed` | 其他错误，例如必需的本地行情或名单不可用 |

常规运行因交易日或时间检查跳过时继续返回 0。在线快照整表无成交时沿用 `skipped`，并保留原始快照。两个启动脚本透传选股退出码。

| 接口 | 核实的列 |
| --- | --- |
| `stock_zh_a_spot_em()`（仅 AKShare 行情路径） | 代码、名称、最新价、涨跌幅、成交额、换手率、市盈率-动态、市净率、总市值、60日涨跌幅、年初至今涨跌幅 |
| `stock_info_sh_name_code(symbol="主板A股")` 和 `symbol="科创板"` | 证券代码、证券简称、上市日期 |
| `stock_info_sz_name_code(symbol="A股列表")` | A股代码、A股简称、A股上市日期、A股总股本 |
| `stock_yjbb_em(date=YYYYMMDD)` | 股票代码、最新公告日期、每股收益、每股净资产、净资产收益率、销售毛利率、净利润-同比增长、营业总收入-同比增长、每股经营现金流量 |
| `stock_fund_flow_individual_rank_em(indicator="5日")`（可选备用） | 代码、5日涨跌幅、5日主力净流入-净占比 |
| `stock_fund_flow_individual_ths(symbol="5日排行")`（可选备用） | 序号、股票代码、股票简称、最新价、阶段涨跌幅、连续换手率、资金流入净额 |

报告期按完整披露期限选择。1 月 1 日至 4 月 30 日使用上年三季报。5 月 1 日起使用本年一季报，与同期限披露的上年年报相比采用更新的报告期。9 月 1 日起用半年报，11 月 1 日起用三季报。例如 2026 年 11 月 30 日取 `20260930`。财务数据只纳入公告日期不晚于行情日期的记录。每股经营现金流量保留在原始表。

## 重放原始表

`--from-raw <目录>` 读取已有 attempt 内的 UTF-8 BOM CSV，如 `tdx.csv` 或 `spot.csv`、`sh_main.csv`、`sh_star.csv`、`sz.csv`、`financial.csv` 和 `flow.csv`。优先使用对应 `runs/<运行ID>/run.json`，其次查看原始目录的上层运行记录，恢复 `reportPeriod`、`dataDate` 和 `sourceDates`。缺少运行记录时，从通达信快照取各证券日线日期的众数，并列取最新。从财报列推断报告期，旧版业绩报表省略报告期列时按常见公告月份估计。4 月年报与一季报的公告时间会重叠，精确回放应保留原 `run.json`。`reportPeriodSource` 记录取值依据。

重放跳过交易日和时间检查，把结果写到新的 attempt，并在 `run.json` 记录绝对路径 `fromRaw`。默认只读取原始表和缓存。显式指定 `--eastmoney on` 可补拉缺失的业绩报表，指定 `--fundflow-source em|ths` 可补拉缺失的指定来源资金流，仍优先使用缓存。实时资金流只补拉当前交易日，历史日期用同日期的原始表或缓存。`--offline` 禁止所有网络请求，也不查询 TQ 客户端。

## 过滤与打分

`weights.json` 的 `filters` 默认排除 TQ 标记为 ST 或退市、名称含 ST 或「退」、无有效最新价或无成交额、北交所代码（4、8、92 开头）、上市不足 365 天或无法确认上市日期、成交额低于 1 亿元的标的。每只股票按首次命中的条件计数。北交所没有接入上市日期数据，关闭北交所开关后仍须通过上市日期检查。

| 因子 | 默认权重 | 口径 |
| --- | ---: | --- |
| 趋势 | 25% | 60 日涨跌幅与年初至今涨跌幅等权 |
| 动量 | 20% | 当日涨跌幅与 60 日涨跌幅等权 |
| 估值 | 20% | 动态 PE 与 PB 等权，数值越低分越高 |
| 质量 | 25% | ROE、销售毛利率、净利润同比和营收同比等权 |
| 资金流 | 10%（启用时参与归一） | 默认关闭，启用后按所选来源的 5 日资金流打分 |

各子指标在候选池内按名次换算到 0–100，同值取平均名次，仅有一个有效观测时该观测得 50 分。缺失值不打分。非正 PE/PB 是有效观测，保留原始值、标记 `invalid`，对应子指标得 0 分。

因子取已有子指标分数的均值，最低要求是子指标数的一半（向上取整）。趋势、动量和估值各至少有 1 项，质量至少有 2 项，资金流须有 1 项。银行缺少毛利率时，其余质量指标达到门槛即可入榜。每个因子记录候选股中的有效只数和候选总数。有效覆盖为零或配置权重为零的因子剔除，其余权重按原比例重新归一。

正式榜仅收录所有在用因子均有得分的股票。缺少在用因子的股票进入 `incomplete`，最多 topN × 3 条，按已有因子的加权和排序，权重沿用正式榜。两份榜单同分时均按六位代码升序排列。若所有因子都已剔除，正式榜为空。估值在整个候选池内比较。趋势和动量共享 60 日涨幅。

## 资金流来源

推荐使用默认的 `--fundflow-source off`。通达信本地日线和 AKShare 快照均默认关闭资金流，且此默认值独立于 `--eastmoney`。关闭时跳过资金流接口和已保存的资金流表，剔除整个资金流因子，其余在用因子的权重按原比例归一。`run.json` 的 `factorsDropped.flow` 记录为 `资金流未启用（默认 off）`。其余接口正常且出榜时，退出码为 `0`，`status` 为 `success`。

同花顺 `ths` 和东方财富 `em` 均为可选备用网页接口，仅在显式指定时使用。两个接口口径不同，可能被限流，不保证长期可用，因此不推荐用于常规运行。官方数据源，包括通达信盘后日线、专业财务包、股票数据包，以及交易所或持牌数据接口，待维护者自行核实后再接入资金流。本次未接入官方资金流数据源。

`--eastmoney` 默认 `on`，业绩报表仍使用 `stock_yjbb_em`。`--eastmoney off` 关闭业绩报表并禁止显式选择 `em` 资金流。AKShare 行情快照仍通过东方财富取得。

- `em` 使用 5 日「主力净流入-净占比」，主力口径为超大单和大单。
- `ths` 使用同花顺 5 日资金流入净额，按逐笔主动买卖划分，覆盖全部资金。解析「亿」「万」和无单位金额为元，并将代码补足六位。`flowRatio` 是净额（元）除以通达信最近 5 根有效日线的成交额之和（元），保存为小数。旧 `tdx.csv` 整表缺 `amount5d` 时用当日成交额 × 5，`run.json.approximate` 记录近似方式。缺少有效分母时，该股按净额在候选池内的市场百分位得分。有分母的股票按比例在可计算比例的候选股中排名。输出通过 `flowBasis` 标明口径。

## 结果与定时

- 每次在 `output/YYYY-MM-DD/runs/<运行ID>/` 保存 `top20.json`、`top20.csv`、`incomplete.csv`、`run.json`，并在日期目录更新同名结果。使用 `--top 50` 时文件名为 `top50.*`。原始表放在对应日期的 `raw/<运行ID>/`。
- `top20.json` 包含 `rows` 和 `incomplete` 两份名单。结果与运行记录保存 `factorsUsed`、`weightsUsed`、`factorsDropped`、`coverage` 和 `status`。CSV 为 UTF-8 BOM，并在各数据行附上这些元数据。缺失子指标、缺失因子及无效估值在 JSON 中分别列为 `missing`、`missingFactors`、`invalid`，CSV 对应列用竖线分隔。
- `latest.json` 在退出码 0（已出榜）及 3 时原子更新，记录状态并指向该 attempt 的 JSON。运行失败时旧指针仍可读取。启动入口向 `output/screener.log` 追加控制台输出。

默认不创建定时任务。Windows 任务计划程序可手动创建周一至周五触发的任务，在机器的当地时区换算北京 15:15。程序填写 `powershell.exe`，参数填写 `-NoProfile -ExecutionPolicy Bypass -File "<安装目录>\screener\run-screener.ps1"`。Linux 若 cron 使用北京时间，手动用 `crontab -e` 添加下例。其他时区请换算时间。若 cron 环境使用 `INVEST_MODE=proxy`，须先自行启动本地代理。

```cron
15 15 * * 1-5 /absolute/install/path/screener/run-screener.sh
```

## 离线测试

```bash
python -m unittest discover -s screener -v
python screener/screener.py --force --fixture-dir screener/fixtures --output "$(mktemp -d)"
```

样例为合成数据。离线命令把运行当日作为数据日期，另用模拟日期验证上市满 365 天和公告日期边界。模拟接口不访问网络，第二条命令生成的目录可以通过 `TA_WEBUI_SCREENER_DIR` 用于 WebUI 演示。

## 通达信行情

`--price-source auto` 为默认值。设置 `TA_TDX_DIR` 或在 `<TRADINGAGENTS_HOME>/tdx.json` 中配置 `tdxDir` 后，优先使用 `vipdoc` 本地 A 股日线计算收盘价、日涨跌幅、60 日涨跌幅、年初至今涨跌幅和成交额。日线不可读或没有有效记录时，`auto` 回退至 AKShare 东方财富快照，`--price-source tdx` 退出码为 1。`--price-source akshare` 直接走原快照路径。

通达信快照包含 `amount5d`，即最近五根有效日线的成交额之和，少于五根时留空。动态 PE = 本地收盘价 ÷（每股收益 × 4 ÷ 报告期季度数），PB = 本地收盘价 ÷ 每股净资产。负分母保留负比值，零分母以 0 表示无效。AKShare 行情路径直接使用快照估值。

选股优先从已登录客户端读取股票名称、总股本和风险标记。名称缺失时回退交易所简称，上市日期来自交易所名单。`metaSource` 为 `tq` 或 `exchange-list`，`run.json.metaSourceReason` 说明回退原因。总股本转成股后乘本地收盘价，市值源为 `tq-stock-info` 或 `tq-gb-info`。未取得 TQ 股本时，深市使用深交所「A股总股本」（股）× 收盘价，标为 `a-share-shares×close`，代表 A 股股本口径。仍缺市值时标为 `missing`。AKShare 快照总市值标为 `eastmoney-spot`。

`sourceDates.price` 是行情日期，`financial` 是截至行情日使用的报表最新公告日，`valuation` 为本地行情日或 AKShare 快照日期，`flow` 是资金流数据的北京时间交易日。缺少来源时返回 `null`。较早的本地行情由停牌筛选处理，晚于通达信快照共同日期的记录不参与打分。

### TQ 接入与字段（待 Windows 核对）

桥优先使用 `tqcenter.tq` 的显式只读方法，也兼容模块级函数。插件导入、初始化、批量查询和补股本共用 10 秒超时。参数为带市场后缀的代码，例如 `600000.SH`、`688318.SH`、`000001.SZ`、`920001.BJ`。

| 接口或字段 | 签名、单位与用途 |
| --- | --- |
| 初始化 | `from tqcenter import tq` 后调用 `tq.initialize(strategy_path)`。默认传 `tdx_bridge.py` 的绝对路径，也可由调用者传入路径。 |
| 个股资料 | `get_stock_info(stock_code: str, field_list: List = []) -> Dict`，批量方法缺失或未实现时使用。 |
| 批量资料 | `get_stock_info_batch(stock_list: list[str] = [], field_list: list[str] = [], return_df: bool = False)`，返回 `{证券代码: {字段: 值}}`，字段值可为字符串。 |
| `Name` | 名称。 |
| `J_zgb` | 总股本，万股，乘 10,000 转为股。例 `"125619.78"`。 |
| `ActiveCapital` | 流通股本，万股，供实机核对。 |
| `IsSTGP`、`IsQuitGP` | ST、退市标记，核对 `"0"`、`"1"`。标记为真或名称含 ST／退时按风险股处理。 |
| `HSStockKind` | 0 指数、1 主板 A、2 北证 A、3 创业板、4 科创板、5 B 股、6 债券、7 基金，供实机核对。 |
| `get_gb_info` | `get_gb_info(stock_code: str, date_list: list[str], count: int)`。日期为 `YYYYMMDD` 升序，缺总股本时传 `[行情日期]` 和 `1`，最多补查 300 只。 |
| `Date`、`Zgb`、`Ltgb` | 股本记录日期、总股本、流通股本。股本单位为股，例 `{"Date": 20260105, "Zgb": 256119392.0}`。 |
| `get_gb_info_by_date` | `get_gb_info_by_date(stock_code, start_date, end_date)` 同为官方日期范围查询。本流程使用单日查询。 |

兼容 `TotalShare`、`total_shares`、`zgb`、`totalCapital` 和「总股本」等旧字段，忽略大小写、下划线、空白和括号。旧字段未声明单位时默认股。识别股、万股、亿股和对应列名或值后缀，冲突或无法识别的单位按缺失处理。
