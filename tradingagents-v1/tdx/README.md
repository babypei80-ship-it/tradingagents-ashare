# 通达信只读桥

`tdx_bridge.py` 可作为 Python 模块导入，也可直接运行。日线模式读取已经下载的 `.day` 文件，关闭客户端也能使用。TQ 查询在 Windows 上运行通达信安装自带的 `tqcenter.py`，查询前需打开并登录客户端（量化模拟）。桥暴露的 TQ 入口限于 `ALLOWED_FUNCTIONS` 中的初始化和查询函数。

## 配置和启动

安装目录依次取 `--tdx-dir`、`TA_TDX_DIR`、`<TRADINGAGENTS_HOME>/tdx.json` 中的 `tdxDir`，默认 `D:\new_tdx_mock`。未设置 `TRADINGAGENTS_HOME` 时使用项目或安装根目录下的 `config`。Windows 路径在 JSON 中需转义反斜杠。

```json
{"tdxDir":"D:\\new_tdx_mock"}
```

- 默认插件位置为安装目录下的 `PYPlugins/user/tqcenter.py`。可用 `--tqcenter`、`TA_TDX_TQCENTER` 或配置中的 `tqcenter` 覆盖。
- 默认 DLL 为 `tqcenter.py` 所在目录的上一级内的 `TPythClient.dll`。可用 `--dll`、`TA_TDX_DLL` 或配置中的 `tdxDll` 覆盖。桥检查配置指向的 DLL，Windows 加载时将其目录加入搜索范围，并预载显式指定的非默认 DLL。若供应商脚本内部硬编码了 DLL 的绝对路径，该脚本仍按自身逻辑加载，实际路径应在用户电脑上核对。
- 包装脚本先取 `TA_TDX_PYTHON`，其次取 `TA_AKSHARE_PYTHON`。Windows 在安装目录的上一级查找 `.venv\Scripts\python.exe`，随后尝试 PATH 中的 `python`。Linux 对应 `.venv/bin/python` 和 `python3`。使用 Python 3.9 或更高版本。
- 发现供应商模块含有禁止名称时，桥把名称记到 `<TRADINGAGENTS_HOME>/cache/tdx/bridge.log`，可用 `TA_TDX_CACHE_DIR` 覆盖。日志目录须在通达信安装和插件目录之外，也可放到 `webui/data` 下。桥以只读方式打开通达信数据文件，并在导入期间禁用 Python 字节码写入。

CLI 查询输出一行 UTF-8 JSON。退出码 `0` 表示成功，`1` 表示读取、初始化或查询失败，`2` 表示参数错误。TQ CLI 默认给插件导入、初始化和一次查询共 10 秒，可通过 `--timeout` 调整。模块调用方可用 `with_timeout` 对完整的同步 TQ 会话设置超时，使初始化和查询留在同一线程。超时后 CLI 退出，模块调用方不应在仍在运行的会话上重试。

`tq-diagnose 000601 510300` 输出插件检查、导入、初始化和快照阶段的毫秒耗时，以及 Python 版本、位数、标的数、`Now` 和 `LastClose` 的存在状态和打码后的插件输出摘要。加 `--json-prefix` 或设置 `TA_BRIDGE_MARKER=1` 可让结果行带 `@@TA-JSON@@ ` 前缀。PowerShell 包装脚本会透传这些参数。

`tq-serve` 供 WebUI 使用。它从 stdin 逐行接收带整数 `id` 的 `snapshot`（带 `codes`）和 `ping` 请求。响应始终带协议前缀及 `id`、`elapsedMs`。EOF 或 `{"op":"exit"}` 结束会话，单次超时会先返回错误再退出。

| 命令 | 输出及用途 |
| --- | --- |
| `daily 600519 --days 60` | 一只证券最近 60 根有效日线。也支持 `600519.SH`、`sh600519` 和 `XSHG:600519`。沪指 `000001.SH` 和沪深可能重叠的债券代码须带市场限定。 |
| `snapshot-all --markets sh,sz` | 市场最新日线及涨跌幅。省略市场参数时读取可用的沪、深、北市场。 |
| `list-markets` | 列出可读的日线市场目录。 |
| `tq-check` | 读取 PE 头、比对 Python 与 DLL 位数，Windows 上也校验架构。此命令不导入插件或初始化客户端。 |
| `tq-snapshot 600519 000001` | 行情快照，保留供应商字段。 |
| `tq-financial 600519 --fields EPS` | 查询财务字段，字段名由本机 TQ 插件版本决定。 |
| `tq-sectors` | 查询板块列表。 |
| `tq-user-sector --name 自选股` | 查询自选股，输出含规范代码、名称和原始数据的 `items`。 |

## 日线格式

数据位于 `vipdoc/{sh,sz,bj}/lday/{sh,sz,bj}<代码>.day`。每条 32 字节，按小端 `<IIIIIfII` 读取，依次为 YYYYMMDD、开盘、最高、最低、收盘、成交额、成交量、保留字段。成交额按元读取，成交量按股或份读取，基金为份，原整数不乘手数倍数。

| 品种 | 目录和代码前缀 | 价格除数 |
| --- | --- | --- |
| 沪深北 A 股 | 沪 `60/68`、深 `00/30`、北 `4/8/92` | 100 |
| 基金、ETF 和 LOF | 沪 `5x`、深 `15/16/18` | 1000 |
| 债券和可转债 | 沪 `11/12/13`、深 `10/11/12` | 1000 |
| 指数 | 沪目录 `000xxx`、深目录 `399xxx` | 100 |
| 其他 | 未匹配到的前缀 | 100，同时返回 `priceScaleGuessed: true` |

日线的 `dataDate` 取文件中最后一条有效记录。非法日期、零价、开盘或收盘越过最高最低区间、成交额异常及不足 32 字节的末尾都跳过并计入 `skippedRecords`。快照以 A 股中最新一根日线的众数日期为 `dataDate`，并列取最新日期。没有 A 股记录时以其余可用证券计数。`laggingCount` 为快照中早于该日的记录数。`unreadableFiles` 为无法读取或没有有效记录的文件数。60 日涨跌幅以向前 60 根有效日线的收盘为基准，年初至今涨跌幅以前一年末最后一根为基准，基准缺失时返回 `null`。`amount5d` 为最近五根有效日线成交额之和（元），少于五根时为 `null`。本地原始价格没有经过复权处理。

## Windows 实测命令清单

在已安装通达信金融终端（量化模拟）的 Windows 电脑上，从安装根目录的 PowerShell 逐条执行。Linux 验证使用伪造日线与模拟插件。

| 步骤 | 命令或操作 | 期望结果 |
| --- | --- | --- |
| 1 | `powershell -ExecutionPolicy Bypass -File .\screener\run-screener.ps1 --from-raw .\screener\output\2026-11-30\raw\原运行ID --offline`，将日期和运行 ID 替换为已有原始表的实际值 | 离线重算写入新的运行目录，`fundflowSource` 为 `off`。 |
| 2 | `powershell -ExecutionPolicy Bypass -File .\tdx\run-tdx.ps1 tq-check` | JSON 含 `ok: true`，Python 和 DLL 位数匹配。 |
| 3 | `powershell -ExecutionPolicy Bypass -File .\tdx\run-tdx.ps1 daily 600519 --days 5` | 返回已下载日线的最近五根有效记录，可对照终端日期与收盘价。 |
| 4 | `powershell -ExecutionPolicy Bypass -File .\tdx\run-tdx.ps1 snapshot-all --markets sh,sz` | 输出沪深日线的共同日期、行情、滞后只数及错误计数。 |
| 5 | 打开并登录通达信，然后运行 `powershell -ExecutionPolicy Bypass -File .\tdx\run-tdx.ps1 tq-user-sector` | 返回自选股，例如 `XSHG:600519`，核对名称和终端内的自选股。 |
| 6 | 使用现有网页启动方式打开网页，在自选股面板点“从通达信导入”，随后再点一次 | 第一次显示新增和跳过数，第二次跳过同一批已有代码。 |
| 7 | 交易日北京时间 15:10 后运行 `powershell -ExecutionPolicy Bypass -File .\screener\run-screener.ps1 --price-source tdx --eastmoney off` | `run.json`、`top20.json` 中的 `priceSource` 为 `tdx-local`，`sourceDates.price` 与日线快照一致。此命令通过 AKShare 请求交易所名单，客户端可用时优先使用 TQ 名称和总股本。 |

选股推荐使用默认的 `--fundflow-source off`。同花顺 `ths` 和东方财富 `em` 网页接口仅为显式选择的备用来源，口径不同，可能被限流，不保证长期可用，因此不推荐用于常规运行。官方数据源，包括通达信盘后日线、专业财务包、股票数据包，以及交易所或持牌数据接口，官方资金流需另行核实后再接入。本次未接入官方资金流数据源。

离线测试可在 `tdx` 目录运行 `python -m unittest -v test_tdx_bridge.py`。测试在临时目录动态创建日线样本、PE 文件头和 TQ 模拟模块。

## 选股的 TQ 股票资料

选股通过桥接的 `stock_meta()` 读取已登录客户端的股票名称和总股本。它经 `load_tq` 和 `TdxReadOnly` 调用 `initialize`、`get_stock_info_batch`，批量方法缺失或未实现时调用 `get_stock_info`。导入、初始化和所有查询共用 10 秒线程超时。桥接通过 `plain()` 转换 DataFrame，并支持字典列表、单记录字典、按代码索引的字典和字典列。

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
