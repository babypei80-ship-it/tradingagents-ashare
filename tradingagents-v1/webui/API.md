# TradingAgents 1.0.1 本地网页 API

## 连接与费用确认

服务只监听 IPv4 回环地址 `127.0.0.1`。默认端口为 8787，`--port` 优先于 `TA_WEBUI_PORT`。每个请求的 `Host` 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`。非 GET 请求还必须带对应的 HTTP `Origin`、`Content-Type: application/json` 和本次启动的 `X-TA-Token`。所有 OPTIONS 返回 403，响应均无 CORS 允许头。

会话、SSE、日线、自选股、批次和市场选股 GET 接口仅接受 `Sec-Fetch-Site: same-origin`、`none` 或缺省。服务每次启动生成新 token，通过 `GET /api/session` 返回。响应使用 `no-store`、`nosniff`、`no-referrer`、`DENY` 和限制资源来源的 CSP。首页 `/`、调试页 `/debug.html` 及所需的 CSS 和脚本由静态白名单提供。CSP 仅允许同源脚本、样式和连接，禁止内联脚本和样式。

`POST /api/cost-check` 返回费用确认信息。`POST /api/analyze` 和 `POST /api/batch` 必须携带 JSON 布尔值 `confirmCost: true`。服务仅在实际启动的 CLI 子进程环境中授权模型调用。费用由 DeepSeek 账户承担。用户可通过 CLI 的 `key deepseek` 保存密钥。

## 接口

下面请求示例中的 `id` 是 `POST /api/analyze` 返回的任务 UUID。JSON 响应为 UTF-8。

### GET /api/health

```json
{"ok":true,"version":"1.0.1","port":8787,"features":["spider-dashboard"]}
```

### GET /api/session

```json
{"token":"<本次启动的 token>","models":["deepseek/deepseek-flash","deepseek/deepseek-v4-pro"],"defaultModel":"deepseek/deepseek-flash","costNotice":"发起分析会调用大模型并按模型计费，费用由 DeepSeek 账户承担。请确认后再发起分析。"}
```

### GET /api/lookup?q=贵州茅台

传入 URL 编码的名称或代码，最长 32 字符。搜索走 TradingAgents 数据层，AKShare 的调用间隔由数据层控制。示例响应如下，`serves` 随数据源返回。

```json
{"query":"贵州茅台","matches":[{"key":"XSHG:600519","name":"贵州茅台","type":"stock","serves":["quotes","priceHistory","statements","profiles","news"]}],"source":"AKShare","note":null}
```

数据源对该市场返回 `not_configured` 时，响应保留输入原样，如下。

```json
{"query":"AAPL","matches":[{"key":"AAPL","name":null,"type":null,"serves":[]}],"source":null,"note":"当前数据源未配置该市场的代码查询，已按输入原样返回。"}
```

查询成功但无匹配时返回空数组。调用失败返回 502 及脱敏后的错误。查询使用 `dataProviders({})`。

### GET /api/kline?symbol=600519.SS&days=60

`symbol` 必填，按分析入口的规则规范化。`days` 为 1 至 250 的整数，默认 60。服务使用已构建数据层的 `route(dataProviders({})).capabilities.priceHistory.daily(symbol, { from, to })` 获取日线，按交易日期从旧到新返回最近可用的记录。成功响应在内存中缓存 5 分钟，缓存键由规范代码和 `days` 组成。接口不调用模型。

下面是 `days=2` 的响应结构示例。缺失的开、高、低、收、量字段返回 `null`。涨跌和涨跌幅使用最后两条记录的收盘价计算，即使只请求一条，也会读取上一条可用记录。缺少上一条或任一收盘价时返回 `null`，上一条收盘价为零时涨跌幅返回 `null`。涨跌幅的单位为百分比。`asOf` 优先采用数据源覆盖日期。

```json
{
  "symbol": "XSHG:600519",
  "key": "XSHG:600519",
  "name": "贵州茅台",
  "bars": [
    {"date":"2026-11-26","open":1443.9,"high":1457.8,"low":1438.2,"close":1450,"volume":2908100},
    {"date":"2026-11-27","open":1452.2,"high":1465.5,"low":1449.6,"close":1464.5,"volume":3214300}
  ],
  "last": {"close":1464.5,"change":14.5,"changePct":1,"date":"2026-11-27"},
  "source": "示例数据源",
  "asOf": "2026-11-27"
}
```

`TA_WEBUI_KLINE_FIXTURE` 可指定本地 JSON 文件。启用时只读取该文件，跳过数据源。文件使用上述结构，`last` 可省略，由接口根据 `bars` 计算。服务校验文件标的与请求标的一致。数据源或样例读取失败时返回 502 和脱敏后的中文错误。

### GET /api/screener/latest

读取 `TA_WEBUI_SCREENER_DIR` 下的 `latest.json` 及其指向的 `YYYY-MM-DD/runs/<运行ID>/topN.json`。默认目录为 `webui/../screener/output`。服务校验真实路径并拒绝符号链接。没有指针时返回 404 和 `{"error":"尚无选股结果，请先运行 run-screener"}`。指针或结果文件无效时返回 500。

当指针指向北京时间当天，日线未就绪或榜单的实际行情日期与当天不符时，返回 HTTP 503、中文 `error`、`status: "waiting"` 和日线核对详情 `readiness`。此时 `/api/dashboard` 的 `scan` 为 `null`，`/api/screener/runs` 仍可查历史运行摘要。

正式榜 `rows` 最多返回 N 条（N ≤ 10,000），`incomplete` 最多返回 N × 3 条。字段按白名单输出，名称最长 100 字符，声明最长 200 字符，分数均为 0 至 100 的有限数。新版结果包含以下字段。

| 字段 | 类型与含义 |
| --- | --- |
| `dataDate`、`generatedAt`、`disclaimer` | 数据日期、带时区的生成时间、研究声明 |
| `status` | `success` 或 `degraded`，与 `latest.json` 一致 |
| `weights` | 五个因子的配置权重 |
| `factorsUsed`、`weightsUsed` | 在用因子名称数组与归一后的权重对象 |
| `factorsDropped` | 因子到原因的映射。原因可为 `zero_coverage`、`zero_weight`、`unavailable` 或 `资金流未启用（默认 off）`，旧结果仍可使用 `disabled` |
| `coverage` | 五个因子的覆盖对象，如 `{"flow":{"valid":0,"candidates":5000}}` 中的单项 |
| `degradedInterfaces` | 最多八个接口记录，每项含 `name` 与 `reason`（`rate_limited` 或 `unavailable`） |
| `rows`、`incomplete` | 正式榜与数据不全名单，各自按分数排序 |
| `fundflowSource`、`flowBasis` | 资金流来源为 `off`（默认）、`em` 或 `ths`。口径为 `em-main-flow-ratio`、`ths-ratio`、`ths-ratio-with-net-fallback`、`ths-net-percentile` 或 `null` |

通达信和 AKShare 行情均推荐使用默认的 `off`。资金流因子剔除后，其余在用因子权重按比例归一。其余接口正常且出榜时，`status` 为 `success`。东方财富 `em` 和同花顺 `ths` 仅为显式选择的备用网页接口，口径不同，可能被限流，不保证长期可用，因此不推荐用于常规运行。官方数据源，包括通达信盘后日线、专业财务包、股票数据包，以及交易所或持牌数据接口，待维护者自行核实后再接入资金流。本次未接入官方资金流数据源。

每行包含 `rank`、`key`、`code`、`name`、`listDate`、`close`、`changePct`、`turnoverCny`、`pe`、`pb`、`marketCap`、市值来源、`scores`、`total` 和缺失标记。使用同花顺资金流时可含 `flowNetCny`（元）与 `flowRatio`（小数），无法计算的数值为 `null`。`changePct` 单位为百分比，`turnoverCny` 和 `marketCap` 单位为元。

`missing` 列出缺失子指标，`missingFactors` 列出缺失的在用因子。因子至少需要一半子指标有效（向上取整），有数据的子指标等权。非正 PE/PB 保留原值、子指标得 0 分，并列入 `invalid`。正式榜的 `scores` 覆盖所有在用因子。数据不全名单的 `scores` 只列已有得分，`total` 为这些因子按 `weightsUsed` 计算的部分分数。旧结果仍可读取，服务可根据原始估值值补出 `invalid`，旧结果可能省略新版字段。

`priceSource` 支持 `tdx-local` 和 `akshare`。`sourceDates` 的 `price`、`valuation`、`financial`、`flow` 为 `YYYY-MM-DD` 或 `null`。通达信模式的 `metaSource` 支持 `tq` 和 `exchange-list`。

| `marketCapSource` | `marketCapBasis` |
| --- | --- |
| `tq-stock-info`、`tq-gb-info` | `total-shares×close` |
| `a-share-shares×close` | `a-share-shares×close` |
| `eastmoney-spot` | `reported` |
| `missing` | `missing`，市值为 `null` |

读取旧结果时也接受 `tq` 与 `total-shares×close`、`exchange-list` 与 `a-share-shares×close` 的组合。

### GET /api/screener/runs

按北京数据日期和启动时间从新到旧返回最多 10 次运行记录。按目录名称倒序检查最多 30 个日期目录，每天最多检查 20 个运行 ID。无记录时返回 `{"runs":[]}`。

每条记录含 `dataDate`、`startedAt`、`count`（正式榜只数）和 `success`（是否已生成结果）。新记录还含上述因子、降级和行情元数据，`incomplete` 为最多 30,000 条摘要，每条含 `code`、`total`、`missingFactors`、`missing`。`eastmoney` 为 `on` 或 `off`，TQ 回退说明 `metaSourceReason` 最长 200 字符。

| 选股退出码 | `status` | 结果指针 |
| --- | --- | --- |
| 0 | `success` | 更新 |
| 3 | `degraded` | 更新，`success` 为 `true` |
| 2 | `rate_limited` | 保留旧指针，必需接口疑似限流 |
| 1 | `failed` | 保留旧指针，其他错误 |

按日历、时间或在线无成交快照跳过的退出码为 0，已写运行记录时其状态为 `skipped`，指针保留。


### GET /api/heatmap

只读。默认 `view=industry`（通达信行业，按 `tdxhy.cfg` 的叶子 T 码分组）。可改为 `concept`（`infoharbor_block.dat` 中 `GN_` 概念）或 `region`（`base.dbf` 的 `DY` 对照 `tdxzs.cfg` 类型 3 的地区）。非法 `view` 返回 400。缓存目录缺失或无法读取时返回 503。非 GET 返回 405。与其他研究 GET 接口一样，仅接受 `Sec-Fetch-Site: same-origin`、`none` 或缺省。

板块成分、中文名和流通A股只来自 `TA_TDX_HQ_CACHE`（默认投资根目录下的 `tdx-hq-cache`），不使用 `config/industry-map.json`，也不访问外网。涨跌幅来自本地日线（`TA_TDX_VIPDOC`），为不复权收盘相对上一根收盘的涨跌幅。格子对应的流通A股市值（元）为 `LTAG（万股）× 10000 × 不复权收盘`。缺少 LTAG 或日线的股票列入 `incomplete`，不估算。

```json
{"view":"industry","quoteDate":"2026-12-02","quoteDateNote":"日线数据日期为 2026-12-02。","ltagAsOf":{"min":"2026-10-21","max":"2026-12-02","note":"流通A股 LTAG 资料日期来自 base.dbf 的 GXRQ……"},"disclaimer":"仅供研究，不保证收益","sectors":[{"id":"T1001","name":"银行","indexCode":"880471","marketCap":0,"changePct":0,"stocks":[{"code":"000001","name":"平安银行","market":"sz","close":12.11,"changePct":-0.0041,"marketCap":0,"sectorId":"T1001","sectorName":"银行","gxrq":"2026-10-24","date":"2026-12-02","ltag":1940568.5}]}],"incomplete":[{"code":"002710","name":"……","reason":"无行业分类"}]}
```

`quoteDate` 取纳入统计的股票中出现最多的日线日期；若有个股日期不一致，`quoteDateNote` 会说明只数。`ltagAsOf` 给出样本中有效 GXRQ 的最小和最大日期。板块 `changePct` 按流通A股市值加权。概念视图中同一只股票可以出现在多个板块。

### POST /api/cost-check

```json
{"model":"deepseek/deepseek-flash","symbol":"600519.SS"}
```

```json
{"needsConfirm":true,"notice":"发起分析会调用大模型并按模型计费，费用由 DeepSeek 账户承担。请确认后再发起分析。","model":"deepseek/deepseek-flash","confirmPhrase":"我确认本次分析会产生模型费用"}
```

批量估算时传 `symbols` 代替 `symbol`。按规范化代码去重，保留首次出现的顺序，去重后须为 1 至 20 只。模型须在允许列表中。

```json
{"symbols":["600519.SS","0700.HK"],"model":"deepseek/deepseek-flash"}
```

```json
{"needsConfirm":true,"notice":"发起分析会调用大模型并按模型计费，费用由 DeepSeek 账户承担。请确认后再发起分析。","model":"deepseek/deepseek-flash","count":2,"estimate":{"perRunUsd":0.114,"totalUsd":0.228,"inputTokensPerRun":300000,"outputTokensPerRun":20000,"basis":"按官方高峰价粗估，实际以 DeepSeek 账单为准；缓存命中和非高峰会更低"},"confirmPhrase":"我确认本次批量分析会产生模型费用"}
```

`count` 是去重后的只数。`estimate` 为美元估算，输入输出分别按 300000 和 20000 token 计，可用 `TA_WEBUI_EST_INPUT_TOKENS` 和 `TA_WEBUI_EST_OUTPUT_TOKENS` 覆盖。默认使用 2026 年 11 月 DeepSeek 官方高峰价，Flash 每百万输入/输出 token 为 0.30 / 1.20 美元，V4 Pro 为 1.32 / 3.96 美元。非高峰为高峰价的一半。允许列表中的模型缺少报价时，`estimate` 为 `null`，`notice` 说明无法估算。

启动时可用 `webui/data/pricing.json` 覆盖默认报价。若配置了独立的 `TA_WEBUI_DATA` 目录，该目录中的同名文件优先。报价使用模型 ID 作为键，两个价格字段均为非负数，单位是美元/百万 token。

```json
{"deepseek/deepseek-flash":{"inputUsdPerMillion":0.30,"outputUsdPerMillion":1.20}}
```

### POST /api/analyze

```json
{"symbol":"600519.SS","model":"deepseek/deepseek-flash","reasoning":"low","confirmCost":true}
```

`symbol` 最长 32 字符。分析入口用已构建的 `parseInstrument` 规范化，例如 `600519.SS` 转为 `XSHG:600519`，`0700.HK` 转为 `XHKG:700`。默认问题询问基本面、估值、技术面、新闻、买入/持有/卖出建议、理由及主要风险。最近一次查询已取得证券名称时，默认问题也包含名称。可传入最多 2000 字的 `question`。可选的 `reasoning` 支持 CLI 的 `provider-default`、`none`、`minimal`、`low`、`medium`、`high`、`xhigh` 和 `max`，具体级别由模型决定。模型必须在会话接口返回的允许列表中。

成功返回 HTTP 202。

```json
{"jobId":"<id>","streamUrl":"/api/jobs/<id>/stream"}
```

已有单任务运行或批次正在运行或等待时返回 409。

### GET /api/watchlist

按保存顺序返回自选股。字段 `key` 是规范化代码，`name` 是名称或 `null`，`addedAt` 是 ISO 时间。

```json
{"items":[{"key":"XSHG:600519","name":"贵州茅台","addedAt":"2026-11-30T10:00:00.000Z"}]}
```

### POST /api/watchlist

提交 `{"symbol":"600519.SS","name":"贵州茅台"}`。代码最长 32 字符，按分析接口规则规范化。名称可省略，省略时采用已查询的名称或 `null`。名称最长 100 字符。新增成功返回 201 和更新后的 `{items}`。重复代码返回 409，超过 200 只返回 400。

### POST /api/watchlist/import-tdx

发送 JSON 对象 `{}`，使用现有 Host、Origin、Content-Type 和 `X-TA-Token` 校验。服务调用本地通达信只读桥查询“自选股”，成功返回 200 和 `{items, added, skipped}`。按桥返回顺序追加，保留已有记录与顺序，重复项及超出自选列表 200 只容量的有效项计入跳过数。一次请求最多接收 500 只，超限或有无效证券代码、名称时返回 400。插件或客户端不可用时返回已脱敏的中文提示，子进程超过 20 秒时返回 504。

### DELETE /api/watchlist/:key

将代码用 `encodeURIComponent` 编码，例如 `/api/watchlist/XSHG%3A600519`。请求可带 `{}`。删除成功返回 200 和更新后的 `{items}`，代码不存在返回 404。

### PUT /api/watchlist/order

提交 `{"keys":["XHKG:700","XSHG:600519"]}`。规范化后，`keys` 必须是现有所有代码的一个排列，否则返回 400。成功返回 200 和更新后的 `{items}`。

### GET /api/watchlist/quotes

按自选顺序逐只读取日线。同一列表的并发刷新合并处理。每只股票的成功结果按规范代码和固定的两根日线窗口缓存 5 分钟，增删或排序后仍可复用。日期 `date` 取最后一根日线的交易日，`changePct` 单位为百分比。获取某只行情失败时，该项的行情和来源字段为 `null`，`error` 为脱敏后的中文说明，其他项继续获取，响应仍为 200。失败结果可在下次刷新时立即重试。设置 `TA_WEBUI_KLINE_FIXTURE` 时，只有样例包含的标的会返回行情。

```json
{"items":[{"key":"XSHG:600519","name":"贵州茅台","close":1464.5,"change":14.5,"changePct":1,"date":"2026-11-27","source":"本地模拟行情","error":null}]}
```

### POST /api/batch

```json
{"symbols":["600519.SS","0700.HK"],"model":"deepseek/deepseek-flash","reasoning":"low","confirmCost":true,"confirmCount":2}
```

按 `cost-check` 的规则规范化并去重。`confirmCost` 缺失或值不为布尔值 `true` 时返回 428。`confirmCount` 须为整数且等于去重后的数量，否则返回 400。`reasoning` 可省略，允许值同单任务。成功返回 202 和 `{"batchId":"<批次 UUID>"}`。已有单任务或批次占用分析位置时返回 409，服务正在关闭时返回 503。批次内按顺序分析，每只标的运行时创建普通任务，使用默认研究问题，结果、事件和 SSE 与单任务一致。

### GET /api/batches

返回从新到旧排列的批次记录数组。各条结构同详情接口。

### GET /api/batches/:id

返回一条批次记录。批次不存在时返回 404。

```json
{"id":"<批次 UUID>","model":"deepseek/deepseek-flash","createdAt":"2026-11-30T10:00:00.000Z","items":[{"symbol":"XSHG:600519","name":"贵州茅台","jobId":"<任务 UUID>","status":"running"},{"symbol":"XHKG:700","name":null,"jobId":null,"status":"queued"}],"status":"running"}
```

条目和批次均使用 `queued`、`running`、`completed`、`failed`、`cancelled`、`interrupted`。单只失败或超时后继续处理剩余条目，超时条目记为 `failed`，其普通任务仍保留 `timed_out`。全部结束后，有取消条目的批次状态为 `cancelled`，其次是有失败条目的 `failed`，全部成功时为 `completed`。可以每 2 秒轮询详情，运行项取得 `jobId` 后可连接 `/api/jobs/:id/stream`。

### POST /api/batches/:id/cancel

请求可带 `{}`。尚未开始的条目立即改为 `cancelled`，运行中的条目由服务终止对应 CLI，待其退出后更新状态。返回 202 和批次快照，可继续轮询详情。不存在返回 404，已结束返回 409。

### GET /api/jobs

从新到旧返回数组。进行中的 `endedAt` 和 `exitCode` 为 `null`。无结论时 `resultPreview` 为 `null`，有结论时最多 300 个字符。

```json
[{"id":"<id>","symbol":"XSHG:600519","name":"贵州茅台","model":"deepseek/deepseek-flash","status":"completed","startedAt":"2026-11-29T10:00:00.000Z","endedAt":"2026-11-29T10:00:30.000Z","exitCode":0,"resultPreview":"最终结论：持有。"}]
```

### GET /api/jobs/:id?after=0&limit=100

`after` 是排他的网页事件序号，默认 0。`limit` 是正整数，省略时返回所有剩余事件。`meta` 的字段与列表相同，省去 `resultPreview`；`result` 为完整答案或 `null`。`events` 保留每条原始 delta 的位置与信封序号。

```json
{"meta":{"id":"<id>","symbol":"XSHG:600519","name":null,"model":"deepseek/deepseek-flash","status":"running","startedAt":"2026-11-29T10:00:00.000Z","endedAt":null,"exitCode":null},"graph":{"nodes":[],"edges":[]},"result":null,"events":[]}
```

### POST /api/jobs/:id/cancel

请求体可用 `{}`。已受理时返回 HTTP 202。最终状态以 SSE `done` 或历史详情为准。

```json
{"jobId":"<id>","status":"cancelling"}
```

### DELETE /api/jobs/:id

请求可带 `{}`。删除已结束任务的历史文件和列表记录。

```json
{"ok":true}
```

### GET /api/jobs/:id/stream

使用 `EventSource` 或支持 SSE 的客户端。服务以 `text/event-stream` 返回事件，每 15 秒发一次 `: ping` 注释。用于重连的 `Last-Event-ID` 是最后收到的 `ta` 帧的十进制 `id:` 行（即网页序号）。服务补发更大的序号并给出当前状态和图快照。任务结束时发送 `done` 后关闭连接，浏览器收到 `done` 后应关闭 `EventSource`。

| 事件名 | 数据 |
| --- | --- |
| `ta` | 规范化事件。连续且同智能体、同类型的 delta 按约 200 毫秒合并，遇到其他事件会立即冲刷。合并帧的 ID 为最后一条 delta 的网页序号。 |
| `status` | `{jobId,status,startedAt,endedAt,exitCode}`，连接时及状态结束时发送。 |
| `graph` | 完整图快照，节点变化约每 500 毫秒推送一次，结束时冲刷待发送快照。 |
| `done` | `{jobId,status,exitCode,result}`，包含最终状态、CLI 退出码或 `null`、答案或 `null`。 |

任务状态为 `running`、`completed`、`failed`、`cancelled`、`timed_out` 或 `interrupted`。退出码 3 伴随“被费用保护拒绝”的错误事件。`turn.completed.answer` 优先作为结论，其次取顶层 `agent.completed.report`。

## 事件和工作流图

```json
{"id":"<id>:8","jobId":"<id>","seq":8,"ts":"2026-11-29T10:00:04.000Z","kind":"event","type":"model.text.delta","agent":{"id":"t1.equity.1","parentId":"t1.main","name":"基本面","role":"quick"},"stage":"model","data":{"text":"研究完成。","envelope":{"v":1,"seq":7,"session":"s1","turn":"t1"}}}
```

| 字段 | 含义 |
| --- | --- |
| `id`、`jobId`、`seq` | 事件字符串 ID（任务 UUID 加序号）、任务 UUID、从 1 递增的网页序号。 |
| `ts` | 事件的 ISO 时间戳。CLI 输出行和服务错误使用收到时的时间。 |
| `kind` | `event`（CLI 信封）、`stdout`（普通输出行）、`stderr` 或 `error`（服务捕获的执行错误）。 |
| `type` | CLI 原始事件类型。普通行和执行错误使用各自的 `kind`。 |
| `agent` | `id` 来自信封的 `run`，`parentId` 来自 `parent`。名称优先用 `label`，其次是 `agent`。角色来自 `tier`（`deep` 或 `quick`）。未知角色、顶层父 ID 及无智能体事件的 `agent` 为 `null`。 |
| `stage` | 下表中的阶段。 |
| `data` | 原始事件中除 `type` 外的字段，加上 `envelope`（`v`、CLI 原序号 `seq`、`session`、`turn`）。普通行和执行错误用 `{text}`。 |

| stage | 原始类型 |
| --- | --- |
| `session` | `session.started`、`session.resumed`、`compaction.started`、`compaction.completed`、`compaction.failed`、`memory.recalled`、`memory.written` |
| `turn` | `turn.started`、`turn.completed`、`turn.cancelled`、`turn.failed` |
| `agent` | `agent.started`、`agent.completed`、`agent.failed`、`agent.capped` |
| `model` | `model.text.delta`、`model.reasoning.delta`、`model.step.completed` |
| `tool` | `tool.called`、`tool.completed`、`tool.failed` |
| `plan` | `plan.updated` |
| `question` | `question.asked` |
| `notice` | `notice` |
| `usage` | `usage.updated` |
| `output` | stdout、stderr、使用未知前缀的 CLI 事件 |
| `error` | 启动、费用保护、超时等服务捕获的执行错误 |

`graph.nodes` 中每个节点包含 `id`、`name`、`role`、`parentId`、`status`、`startedAt`、`endedAt`、`report` 和 `toolCalls`。节点状态为 `running`、`completed`、`failed` 或 `capped`。报告最多 300 个字符，未收到报告时为 `null`。`toolCalls` 是该节点的 `tool.called` 次数。进程结束时仍在运行的节点记为 `failed`。`graph.edges` 的每条边为 `{source,target}`，分别是父和子智能体 ID。

## 工作流节点映射

首页用同一个纯函数处理 SSE 和历史详情。智能体按 `agent.started` 中的 `agent` 及信封的 `run`、`parent` 识别。工具以 `run` 和 `call` 关联 `tool.called` 与 `tool.completed` 或 `tool.failed`，详情显示最近六条调用。报告优先取事件中的完整脱敏文本，图快照用于补齐已有的运行信息。原型中的连线用于说明各项研究在界面中的位置，节点按收到的事件各自更新。

| 节点 | 真实事件来源 | 类型 |
| --- | --- | --- |
| 行情数据源 | `kind=data` 的 `quote`、`price_history`、`markets`、`corporate_actions`、`find_instrument`、`screen` | 真实工具事件 |
| 财报数据源 | `kind=data` 的 `statements`、`filings`、`filing_section`、`profile`、`estimates`、`ownership` | 真实工具事件 |
| 因子计算 | 所有 `kind=compute` 的调用，包括 `indicators`、`returns_risk`、`beta`、`correlation`、`dcf`、`portfolio_risk`、`optimize_portfolio`、`calc` | 近似，1.0.1 无独立因子步骤 |
| 市场分析师 | `agent=quant` 的子智能体运行和工具调用 | 真实运行 |
| 基本面分析师 | `agent=equity` 的子智能体运行和工具调用 | 真实运行 |
| 宏观/新闻分析师 | `agent=macro` 的子智能体运行。详情还收录其他运行中的 `news`、`article`、`macro_series` 数据调用 | 真实运行与工具事件 |
| 情绪分析师 | `agent=sentiment` 运行，以及 `kind=data`、`name=sentiment` 的工具调用 | 真实事件 |
| 个股诊断 | `agent=diagnosis` 子智能体运行及其 `kind=data`、`name=tdx_diagnostics` 调用 | 真实事件 |
| 多空辩论 | `agent=bull` 和 `agent=bear` 运行，详情按轮次显示看多、看空报告 | 真实事件 |
| 风控卫士 | `agent=riskguard` 子智能体运行及其 `kind=data`、`name=tdx_diagnostics` 调用 | 真实事件 |
| 风控 | `agent=risk` 的子智能体运行和工具调用 | 真实运行 |
| 交易员 | 顶层 `main` 运行及 `turn.completed.answer`，缺少答复时取顶层 `agent.completed.report` | 真实主智能体综合结论，非独立交易员，不下单 |

1.0.1 将 `technicals`、`comps`、`prediction_markets`、`tauric_view` 注册为 `data`。这些调用在所属智能体详情中可见。未映射的运行按原名称和运行 ID 列在「其他智能体」。

只要有对应运行或调用仍在执行，节点显示「进行中」。全部结束后，有失败或达到限制的节点显示「失败」，其余显示「已完成」。任务结束时仍无结束事件的执行项视为失败。从未出现对应事件的节点由「等待」转为「本次未调用」。情绪分析师和多空辩论由 0003 引入，个股诊断和风控卫士由 0004 引入。是否执行以事件为准。

模型用量优先展示 `turn.completed.usage`。执行中以 `usage.updated` 累计快照为基准，后续 `model.step.completed` 的 `usage` 和 `setAside` 作为增量，下一条快照覆盖该累计值。界面按事件返回的字段显示。任务耗时从任务元信息中的开始时间计至当前时间或结束时间。

## 错误响应

HTTP 错误使用 `{"error":"中文说明"}`。

| 状态 | 情况 |
| --- | --- |
| 400 | JSON、模型、代码、问题、推理等级、分页、续传序号、列表排序或确认只数无效，或超过自选股或批次容量。 |
| 403 | Host、Origin、token 或 Fetch Metadata 校验失败，或请求为 OPTIONS。 |
| 404 | 路径、资源、自选股条目、任务或批次不存在。 |
| 409 | 重复加入自选股，已有分析运行，试图删除运行中任务，或取消已结束任务或批次。 |
| 413 | JSON 请求体超过 32 KiB。 |
| 415 | 非 GET 请求的 Content-Type 错误。 |
| 428 | 发起分析前未确认费用。 |
| 500 | 内部错误。 |
| 502 | 代码查询或日线获取失败。 |
| 503 | 服务正在关闭。 |

## 本地历史和脱敏

`TA_WEBUI_DATA` 默认是 `webui/data`。`jobs/<id>.json` 保存完整的 `{meta,graph,result,events}`，`index.json` 保存任务列表。先写临时文件，再重命名替换。运行中有新事件时每 2 秒或每积累 200 条保存，任务结束时再保存一次。服务重启将上次未完成的 `running` 任务改为 `interrupted`。默认最多保留 200 条，可由 `TA_WEBUI_HISTORY_MAX` 设置。

`watchlist.json` 保存 `{version:1,items}`，按列表顺序存放。文件损坏时尝试重命名为 `watchlist.json.bad-<时间戳>` 并从空列表开始。备份失败时记录日志并保留原文件，本次运行中的自选股写入返回 503。`batches/<id>.json` 保存批次详情。自选股和批次均使用临时文件加重命名的原子写入方式。重启时把未完成批次的 `queued` 和 `running` 条目标记为 `interrupted`，已结束的条目保留原状态。批次文件的 `error` 字段在读取、写入和响应时都按下述规则脱敏。

事件、输出行、错误、日志及历史中的长 `sk-` 串、Bearer 令牌、敏感键值（`api_key`、`apikey`、`token`、`secret`、`password`、`authorization` 和 `x-ta-token`）、名称含 KEY/TOKEN/SECRET/PASSWORD 且长度至少为 8 的环境变量值、本次服务 token，均替换为 `[已打码]`。服务 token 通过同源会话接口发放，正式页和调试页都仅保存在内存中。

## 前端接入

1. 同源请求 `GET /api/session`，在页面内存保留 token 和模型列表。
2. 用 `GET /api/lookup?q=...` 显示候选，取得代码。随后用 `GET /api/kline` 获取该代码的日线及最近收盘价。
3. 用 `POST /api/cost-check` 显示费用提示，等用户确认。
4. 用 `POST /api/analyze` 提交代码、模型和 `confirmCost: true`。每个非 GET 请求附带 token 和 JSON Content-Type，Origin 由浏览器设置。
5. 打开响应中的 `streamUrl`，订阅 `ta`、`graph`、`status` 和 `done`。用任务列表和详情恢复历史。

## 额外 token 消耗预估

这是新增智能体的单次研究估算，按输入未命中缓存计价。以英文约 4 字符/token、中文约 1–2 字符/token 粗算。本地统计情绪、看多、看空的 Markdown 正文分别为 735、420、408 字符，加上引擎通用指令和日历后约为 2,042、1,727、1,715 字符。下表把工具定义、简报、证据和重复发送的上下文也计入输入。

| 新增运行 | 估算口径 | 输入 token | 输出 token |
| --- | --- | ---: | ---: |
| 情绪分析 | 两次模型请求，每次提示词、工具定义与简报约 700 token，工具调用和一次典型结果合计约 800 token | 2,200 | 350 |
| 辩论第 1 轮 | 每方一次模型请求，共约 1,100 token 的提示词、工具定义和简报，另加约 1,200 token 的情绪及其他证据和当轮多方报告。看多约 1,000 输入 / 250 输出，看空约 1,300 输入 / 250 输出 | 2,300 | 500 |
| 辩论第 2 轮 | 在首轮用量基础上，两方各多读约 500 token 的上一轮报告 | 3,300 | 500 |
| 辩论第 3 轮 | 两方各多读约 1,000 token 的前两轮报告 | 4,300 | 500 |

| rounds | 总输入 token | 总输出 token | deepseek-flash 高峰 / 非高峰（美元） | deepseek-v4-pro 高峰 / 非高峰（美元） |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 4,500 | 850 | 0.002370 / 0.001185 | 0.009306 / 0.004653 |
| 2 | 7,800 | 1,350 | 0.003960 / 0.001980 | 0.015642 / 0.007821 |
| 3 | 12,100 | 1,850 | 0.005850 / 0.002925 | 0.023298 / 0.011649 |

按指定的每百万 token 官方高峰价计算，deepseek-flash 输入 0.30 美元、输出 1.20 美元，deepseek-v4-pro 输入 1.32 美元、输出 3.96 美元，非高峰按一半估算。报价为本次任务指定口径。主智能体调度、风控读入新增报告、额外工具调用与推理 token 会增加实际用量。

## 赛博蜘蛛只读研究接口

以下接口只接受 `GET`，经过 Host 与 Fetch Metadata 同源校验。有完整鉴权的非 GET 请求返回 405。日期使用 `YYYY-MM-DD`，缺值返回 `null` 或空数组。金额单位是元。持仓盈亏率、权重和 `changePct` 都以比例表示，例如 `0.05` 表示 5%。

| 接口 | 参数与返回 |
| --- | --- |
| `/api/dashboard` | 返回 `holdings`（成本、股数、市值、浮盈亏、权重、风险和价位规则）、`watchlist`（最近收盘、涨跌与迷你走势）、`portfolio`、`risk`、`alerts`、`counts`、`scan`、`paper`。`counts` 与 `alerts.counts` 相同。组合回放最多 250 个所有持仓均有收盘的交易日，股份数量固定为当前持仓。个股估值保留各自的行情日期。持仓和自选均无有效行情时，返回 `empty: true` 和 `message: "无本地日线数据"`。 |
| `/api/trade-plans` | 返回选股候选 `items`、信号日 `dataDate`、有效开盘日 `validOn`、状态及观察上限 `tradeLimits`。 |
| `/api/trade-monitor` | 返回后台检查状态、近期 `events`、模拟 `observations` 和观察仓组合汇总 `portfolio`。 |
| `/api/quotes` | 汇总持仓、配置的 ETF 和网页自选的最新行情。可加 `?debug=1` 查看桥接和云端快照诊断。 |
| `/api/lday?code=000601&days=250` | 六位代码，`days` 取 0–1500，默认 250。可指定 `date=YYYY-MM-DD` 为最后一根日线的日期，须精确匹配。返回 `file`、`priceScale`（通达信原始价格除数）、`bars`（含 OHLC、成交额和成交量）、`last`、`averages`（20/60/200，使用可用的前置日线）、`alerts`、`alertNote`、`markers`（成交来源组及真实日期与方向）和 `empty`。空文件或筛选结果为空时返回 200、`bars: []`、`last: null`、`empty: true` 及中文 `message`。文件缺失返回 404，日线数据损坏返回 422。 |
| `/api/alerts?date=2026-11-30` | `date` 可省略。未指定日期时，有效的 TQ 现价或新鲜的盘中云端快照用于止损，其他价位检查按最近收盘。指定日必须精确匹配该股的日线日期。返回配置日期、检查日期、触发条数及逐股收盘与规则。无对应行情的 `triggered` 为 `null`。 |
| `/api/backtests` | 返回 `items`，包括安全的结果 ID、显示名、是否有资金曲线和汇总表。子目录使用 `~` 拼接，例如 `indicator_etf_2025~510300`。 |
| `/api/backtests/:id` | 仅接受目录列表里的 ID。返回汇总 CSV、指标 JSON、资金曲线和历史成交。单个文件损坏时仍返回 200，保留其余数据。损坏字段返回 `null`（`metrics`）或空数组（`summary`、`equity`、`trades`），对应的 `metricsError`、`summaryError`、`equityError` 或 `tradesError` 给出中文原因。 |
| `/api/paper` | 返回 `date`、`nav`、`equity`、`positions`、`trades`、`tradesAvailable`、`positionsAvailable` 及最新本地报告 `report`（文件名、日期、Markdown）。 |

回测白名单文件为 `summary.csv`、`metrics.json`、`equity.csv`、`trades.csv`。模拟盘白名单为 `nav.csv`、`positions.csv`、`trades.csv` 及 `reports/` 内的 Markdown 文件。服务端校验解析后的真实路径，允许投资工作区通过软链接指定，拒绝路径穿越和指向数据根目录外的链接。CSV 数值原样保留给明细表，曲线坐标另行解析为数值。

### GET /api/trade-plans

当日盘后日线未就绪时返回 `status: "waiting"`、`validOn: null` 和 `items: []`。尚无当天榜单时，`refresh` 单独汇报数据状态，历史计划可继续查看。等待消息为「等待 Invest-TDX-Daily-Fetch 数据就绪（北京时间 20:00）」。`readiness` 或 `refresh.readiness` 含信号日 `date`、`ready`、指数的 `file` 与 `lastDate`、各市场的 `market`、`count` 与 `min`、待补项 `issues` 及配置回退提示 `configNote`。无法读取的日期或数量为 `null`。选股失败后 `refresh.detail` 保存最多 300 字的脱敏错误，十分钟后可重试。

日历文件损坏或缺失时，服务仍返回 HTTP 200，计划为 `status: "unavailable"`，`calendar.status` 为 `unavailable` 并提示已暂停生成计划。无法确定次日所属年份的交易日时，`calendar.status` 为 `missing-year`，`calendar.year` 为待补年份，`message` 同时给出信号日和未生成次日计划的原因。

每条候选附 `industry` 和 `note`。`industry` 取自 `config/industry-map.json` 的申万一级（2021 版）映射，无法读取或匹配时返回「行业未知」。顶层 `industrySource` 含 `file`、`classification`、`source`、`asOf`、`count`。`research.industry` 和 `contextSummary.industryCounts` 采用财报「所处行业」口径，仅用于展示。`note` 由 `config/strategy-notes.json` 生成，含 `source`、`period: {start, end}`、`universe`、`benchmark: {name, cumulativeReturn}`、`cumulativeReturn`、`maxDrawdown`、`sharpe`、`trades`、`label`、`negative` 和可直接显示的 `text`。无策略或无有效说明时，`note` 为 `null`。有策略且缺少有效说明时，`noteText` 包含「回测说明配置缺失」。

`tradeLimits` 来自 `config/trade-limits.json`，含 `maxDailyEntries`、`maxPerIndustry`、`maxOpenPositions` 和 `positionWeight`，每项包含 `value`、`status: "待验证"`、`note`。缺失或损坏时 `fallback: true`，返回中文 `message`，依次使用默认值 3、2、5、0.2。

技术指标以信号日为前复权基准，计划项的 `adjustment` 含 `status`、`events`、`reason`。状态为 `ok` 时，事件含日期、原始前收、每股派现、每股送转和因子。窗口内无事件时为 `none`。数据缺失或无效时为 `unavailable`，整个窗口回退至未复权，有已知事件时保留事件日期。进入技术计算前已被筛除的条目可返回 `null`。

### GET /api/trade-monitor

- 新建观察在有效交易日开盘核对通过时计入当日额度。先按触发轮次，轮内按候选榜位 `rank` 升序。同行业额度统计未平仓和该日已新建的观察，同一仓只计一次，行业未知统一计数，同时在仓上限统计全部未平仓观察。
- 超限时写入 `kind: "limit-skip"`、`title: "因上限未建观察"` 和 `delivery: "recorded"`。事件的 `limits` 数组逐项给出 `key`、触发时的 `count`、`cap` 和中文 `label`。同股当日只记一次，无单独通知。同轮正常建仓事件的 `batchLimitSkipped` 可在原通知和重试中显示超限只数。买点事件的 `strategyNote` 用于 Windows 通知，合并通知时按策略附回测区间和数字。
- `observations[].weight` 是建仓时固定的模拟权重，缺字段的历史仓按 0.2 计算。`portfolio` 含 `openCount`、`openWeight`、`realizedWeightedReturn`。已退出累计收益按各笔 `weight × changePct` 求和，含本地归档的退出贡献，使用比例单位。
- 买入日计为第 1 个持仓交易日。原有盘中或收盘止损、目标优先于当日收盘的新信号。以检查日为前复权基准，收盘低于含当日在内的 MA20 或第 20 日收盘到期后，写入 `pendingExit`，含 `signalDate` 及 `reason`（`ma20-break` 或 `expiry`）。同日满足两项时记 `ma20-break`，并带 `alsoExpired: true`。完成 MA20 检查时，观察记录及后续退出信号和事件附 `adjustment`。新建观察的 `entryAdjustment` 记录入场所用的复权状态。
- 已有 `pendingExit` 时优先检查次一可交易日的正式开盘价。在线要求新鲜逐股行情与前收一致，离线使用有成交的完整通达信日线。当开盘触及止损或目标时仍保留待退出原因及 `exitBasis: "open"`。开盘触及涨跌停边界时顺延。缺失或零成交日线保留 `suspensionGap`，经人工确认全天停牌后继续。最近一次顺延记入 `exitBlocked: {date, reason}`。行情口径异常触发 `reviewRequired`。
- 退出事件的 `kind` 为 `paper-ma20-break` 或 `paper-expiry`，对应中文 `exitReason`「趋势破位，次日开盘退出」与「持满20个交易日到期，次日开盘退出」。观察仓关闭后，`pendingExit` 清空，原信号保存在 `exitSignal`。离线确认的开盘退出仅记入提醒中心。

### GET /api/candles

读取本地通达信日线并计算指标。接口只读，使用本页其他研究接口的同源校验。

| 参数 | 默认值与范围 |
| --- | --- |
| `symbol` | 必填。可用 `000001.SH`（上证指数）、`000001.SZ`（平安银行）、`510300.SH`、`000601.SZ`。带后缀时按所选交易所取文件。六位代码仅按原规则推断非指数标的，例如 `000001` 解析为 `000001.SZ`。指数须带后缀。 |
| `period` | `day`，P1 仅支持日线。 |
| `adjust` | `none` 或 `front`，默认 `none`。P1 对 `front` 返回 `applied: "none"` 及原因。 |
| `days` | 1–1500，默认 250。 |
| `tail` | 可选，1–1500，在 `days` 窗口内只返回最后 N 根。 |
| `live` | `0` 或 `1`，默认 `1`。P1 的 `live.included` 始终为 false，原因是「P1 未接入盘中拼接」。 |
| `indicators` | 逗号分隔，默认 `ma,boll,vol,macd,kdj,rsi`，可选子集。 |
| `ma` | 默认 `5,10,20,60`。可给 1–5 个不同周期，每个 1–250，例如加上 200。 |
| `boll`、`stdMode` | 默认 `20,2` 和 `sample`。窗口 2–250，倍数 0.1–10，标准差可选 `population`。 |
| `macd`、`kdj`、`rsi` | 默认分别是 `12,26,9`、`9,3,3`、`6,12,24`。MACD 和 KDJ 各填 3 个周期，MACD 快线周期须小于慢线。RSI 可给 1–3 个不同周期。每个周期 1–250。 |

返回 `symbol`（含交易所后缀）、`name`、`kind`（`index/stock/etf`）、`priceScale`（原始价格除数）、`precision`、`adjust`（`requested/applied`，回退时含 `reason`）、`bars`、`live`、`indicators`、`params`、`markers`、`source`、`notice`。指数名称来自本地配置，其他标的在缺少已保存的名称时显示代码。

- `bars` 按日期升序。每根含 `date`、`open/high/low/close`、原始 `volume`、`amount`（元）、`live: false`、`changePct`（相对上一有效日线收盘的比例，历史首根为 null）。指数成交量单位待核对。
- `live` 含 `included`、`reason`、`source`、`dataTime`、`delayMs`、`stale`。
- 指标组包含 `computedFrom` 和 `computedBars`，与 `source` 一致。各条线返回等长的 `{time, value}` 数组，`time` 对齐 `bars[].date`。MA、RSI 按周期取线，BOLL 返回 `stdMode/mid/ub/lb`，VOL 返回 `mavol5/mavol10`，MACD 返回 `dif/dea/macd`，KDJ 返回 `k/d/j`。
- `source` 含相对 vipdoc 的 `file`、`lastLocalDate`、全历史计算首日 `computedFrom` 和根数 `computedBars`。指数遇到早期坏记录时从最后一个坏记录的下一根起连续使用，返回保留首日 `truncatedBefore` 和舍弃根数 `droppedBars`，正常文件的这两项分别为 null 和 0。
- `markers` 为本地历史成交来源组，结构同 `/api/lday`。指数的数组为空。所有指标先按全历史计算，再裁到返回区间。

P1 暂定口径为 BOLL 默认样本标准差（除以 N−1），总体模式除以 N。MA、BOLL、MAVOL 和 KDJ 的窗口不足时返回 null。`SMA(X,N,M)` 以首个有效值起算，`EMA(X,N)=SMA(X,N+1,2)`。MACD 柱为 `2 × (DIF − DEA)`。KDJ 平窗的 RSV 为 0，RSI 首日缺昨收为 null，之后分母为 0 时返回 0。通达信客户端逐值核对在 P2 进行。

| HTTP | 含义 |
| --- | --- |
| 400 | 代码格式或参数无效。 |
| 404 | 本地日线文件缺失。 |
| 422 | 日线文件为空或损坏。指数坏记录之后不足 250 根时视为损坏，个股和 ETF 有坏记录即损坏。 |

`GET /api/index-catalog` 返回 `{items: [{symbol, name}]}`。从 `config/indices.json` 读取，最多 12 个指数。该接口仅提供日 K 下拉目录，同样只读并校验同源。

### 行情快照

服务按持仓、ETF、自选的顺序去重，最多返回 50 只沪深京标的。响应字段如下。

| 字段 | 含义 |
| --- | --- |
| `mode`、`realtime`、`adapter` | 保留 `mode`。多来源时为 `mixed`，单一来源继续使用 `realtime`、`cloud-snapshot`、`local` 或 `fake`。至少一只有实时行情时，`realtime` 为 `true`，包括 `mixed` 模式。`adapter` 为最高优先级来源。 |
| `live` | `{ tq, cloud }` 分别统计采用 TQ 和云快照的盘中实时行，逐只以 `items[].source` 和 `basis` 为准。 |
| `session` | `open` 和 `reason`。按上海时间周一至周五 09:30–11:30、13:00–15:00 判定，包含结束分钟。未判断节假日。 |
| `refreshSeconds`、`asOf`、`dataDate`、`notice` | 盘中刷新秒数、批次时间（UTC ISO 8601，规则见下）、最新有效行情日期、提示或回退原因。 |
| `basis`、`closeDate` | `intraday` 表示本批至少有一只实时标的，`close` 表示本批无实时行情。`closeDate` 是各条目的最新 `closeDate`，均缺失时为 `null`。 |
| `items` | 每项含 `code`、`name`、`price`、`prevClose`、`change`、`changePct`、`volume`、`volumeUnit`、`amount`、`time`、`date`、`source`、`dataTime`、`valid`、`realtime`、`basis`、`closeDate`、`fallbackReason`。`source` 为 `tdx-tq`、`cloud-snapshot`、`local` 或 `fake`。只有云快照项包含 `delayMs`。成交量单位为快照的手或本地日线的股／份。`time` 为上海时间 HHMMSS 整数，缺失返回 `null`。`dataTime` 为带时区的 ISO 时间，云快照采用原始 `fetched_at`，日线采用交易日 15:00（+08:00），缺少快照时间的 TQ 或模拟行情返回 `null`。非实时云快照另含 `localCloseDate`，表示止损所用的本地收盘日期。 |
| `sources` | 按上述四个来源统计最终返回的条目数，包含 `valid: false` 的条目，忽略未知来源。重复的 TQ 代码取第一条有效行情。 |
| `cloud` | `available` 表示有可用结构的云快照，`fetchedAt`、`pulledAt` 为原始时间戳，`delayMs` 为可由已知时间戳计算的延迟。`stale` 标记过期，`usedCache` 标记重读失败后是否复用历史快照。`ageMsAbnormal` 标记缓存年龄超限，`ageMsInvalid` 标记缺失或非法的缓存年龄。`reason` 提供对应说明。快照不可用时，时间戳、延迟和 `stale` 均为 `null`。 |
| `debug` | 仅在 `debug=1` 时返回，沿用回环地址与同源限制。包含桥模式 `mode`（`persistent` 或 `oneshot`）、解释器文件名 `python`、最近尝试的 `elapsedMs`、`exitCode`、`signal`、`timedOut`、`lastError`、累计重启次数 `restarts`，以及忽略的非空输出行数 `unparsedLineCount` 和摘要 `unparsedLines`。摘要最多五行，每行最多 120 字符，路径和凭证会打码。从常驻切到单次时可有 `fallbackReason`。缓存命中或休市时可显示上一次桥接尝试。 |
| `debug.cloudSnapshot` | 包含 `file`（仅文件名）、`exists`、`parseResult`（`ok`、`missing`、`corrupt`、`structure`、`symlink`）、`usedCache`、`ageMs`、`ageMsAbnormal`、`cloud` 中各状态字段，以及逐只 `items` 的 `code`、`source`、`dataTime`。`anomalies` 每条含 `code`、`field`（`volume` 或 `amount`）、`reason`（`negative` 或 `invalid-number`）。缓存年龄超限时 `ageMsAbnormal: true`、`ageMs: null`。未开启云快照读取时，`exists` 和 `parseResult` 为 `null`。 |

纯云快照批次的 `asOf` 取 `fetched_at`。混合批次只要包含云快照项，就取各项数据时间的最早值。云快照项用 `fetched_at`，TQ 项用行情时间，缺失时用本次服务端取样时间，本地日线用交易日北京时间 15:00，缺少日期的日线项跳过。没有云快照项或 `fetched_at` 无效时，沿用服务端取样时间，包括适用的 TQ 缓存时间。

当有标的需要云端快照时，`notice` 优先显示行情延迟，其次是快照不可用或读取失败，再次是 TQ 失败原因，最后是其他提示。同级的逐只回退原因按证券代码取第一条。

`auto` 逐只按本机 TQ → 云端快照 → 本地日线取价。自动模式仅在 Windows 盘中且桥接脚本存在时尝试 TQ。`tq` 保留盘中显式桥接，超时或缺价时同样逐只尝试云快照和本地日线。`cloud-snapshot` 只用云快照和本地日线。`local` 只用本地日线。`fake` 使用测试 fixture 展示价格，止损使用本地收盘。可通过 `TA_QUOTES_ADAPTER` 覆盖配置。无可用价格时返回 `valid: false`、`price: null` 和 `closeDate: null`。

默认只读加载投资工作区的 `tdx-data/snapshot-latest.json`，可用 `TA_QUOTES_CLOUD_SNAPSHOT` 覆盖，上限 1048576 字节。数据按 `data` 内的交易所后缀代码索引，`Now` 和 `LastClose` 须可解析为正数，股票和 ETF 快照价格已是元。云端成交量和成交额为负数或无法解析成有限数时置为 `null`，仅在调试响应中记录异常。缺失值与空字符串也返回 `null`。首次 JSON 解析失败时隔 50 毫秒重读一次。重读结果为损坏、缺失、结构无效或符号链接时，有缓存则使用最后一次有效快照，诊断记录重读结果及缓存回退原因。首次读取即缺失、结构无效或遇到符号链接时，云快照直接不可用。

`pulled_at` 来自拉取端本机时钟，`fetched_at` 和 `age_ms` 来自服务器。`fetchedDelay = max(0, now - fetched_at)` 把未来时间的延迟计为 0。拉取端记录的拉取时间可用时，`localDelay = now - pulled_at + age_ms`。`delayMs` 取 `fetchedDelay` 与可用的非负 `localDelay` 的较大值。`fetched_at` 必须是带时区的 ISO 时间，换算到上海时间得到行情日期和时刻。交易时段内，`delayMs > cloudStaleMs` 为过期。该阈值在 `config/quotes.json` 中默认 30000 毫秒，允许 10000–300000 毫秒的整数，越界或非整数配置会被拒绝。

`age_ms` 缺失、为负数、字符串或其他非安全整数时，`delayMs` 只使用可用的时间戳，实际延迟未知。盘中设置 `stale: true` 并提示按过期处理，休市提示年龄无效。安全整数 `age_ms > 600000` 同样不参与延迟计算，直接标记过期并提示「云端快照 age_ms 异常」。缓存快照按自身时间判定过期，过期时 `cloud.reason` 和 `notice` 同时提示「行情延迟」、缓存回退及延迟秒数。

盘中云快照过期或处于非交易时段时，先逐只比较上海行情日期。云端早于本地日线时显示本地日线，同日或云端更新时显示云端价，更新时附本地日线截至日期。本地日线缺失时也可显示云价。非实时云端行返回 `realtime: false` 和 `basis: "close"`。该行 `closeDate` 取 `fetched_at` 的上海日期，`dataTime` 取原始 `fetched_at`，`localCloseDate` 为本地日线日期或 `null`。非实时云端价在预警中回退到本地收盘并附 `fallbackReason`。TQ 快照按标的集合缓存 3 秒，桥接调用串行。K 线、均线、日线回退和持仓估值共用通达信日线解析，基金、ETF、LOF 和债券按千分之一元读取，A 股和指数按百分之一元读取。

TQ 桥按标的数量选择单只或批量快照接口。[get_market_snapshot](https://help.tdx.com.cn/quant/docs/markdown/mindoc-1ctuhthaq5qmg/mindoc-1h10iig4pb6e0.html)、[get_market_snapshot_batch](https://help.tdx.com.cn/quant/docs/markdown/mindoc-1ctuhthaq5qmg/mindoc-1hlnpjm512efk.html)。

### 价位配置

默认路径为投资工作区下的 `tradingagents-v1/webui/config/alerts.json`，可用 `TA_ALERT_CONFIG` 覆盖。WebUI 读取上限为 1 MB，无效 JSON 或配置结构返回 422 与中文错误。根对象含 `version: 1`、可选方案 `source`、可选 `dataDate` 和 `items`。每只标的包含六位 `code`、`name`、`rules` 和可选 `note`。手工编辑时用 JSON 正数填写价位。每条规则可附 `shares`（建议股数，`null` 时见原文）、`description` 和 `source`。

| 类型 | 字段 | 触发规则 |
| --- | --- | --- |
| `stop_below` | `price` | 检查价严格小于价位。WebUI 盘中使用有效 TQ 或未过期云快照现价，触发时为「盘中现价触发（收盘确认）」。无有效盘中价格时按本地收盘检查。 |
| `take_profit_zone` | `low`、`high` | 收盘位于闭区间。可附 `manualConfirmation` 保留需人工确认的后续条件，命中区间只触发价位提醒。 |
| `add_above` | `price`、可选 `consecutiveCloses` | 最近指定个交易日的收盘都严格大于价位。默认一个交易日。 |

WebUI 返回的每条规则附带 `basis` 和 `basisDate`。`intraday` 表示用盘中现价检查，`close` 表示按日线收盘检查。缺少所需行情时 `basisDate` 为 `null`。未指定历史日期的止损因现价不可用改用收盘时，规则附带 `fallbackReason`。盘中检查附带标的的 `intradayPrice`、`intradayDate`，规则附带 `basisTime`（上海时间 HHMMSS 整数，可为空）和 `basisAsOf`（服务端取样时间）。`counts: { close, intraday }` 分别统计收盘触发与盘中预警，`count` 始终为 `counts.close + counts.intraday`。Python `check --json` 始终按收盘检查，返回 `date`、`count` 和 `items`。

## 候选台账、财务说明和提醒投递

- `GET /api/trade-plans` 给出已验证的批次编号、每只股票的 `research` 和行业计划计数。年化 PE 采用当期累计 EPS，滚动 PE 用信号日估算市值除以近四季归母利润。披露日期、行情日期和封存时刻各自记录。并行评分 `shadowRanking` 仅供比较。
- `GET /api/plan-ledger` 返回最近归档有效日的全部候选。可用 `date=YYYY-MM-DD` 选择有效日、用 `review=1` 添加扣除情景费用的 1、5、10 日收盘比较。交易日 09:35 至 09:44:59 的行情仅进入对照台账。未到期、缺行情和未观测分别列示。超限计划的 `official` 为 `limit-skip`，`items[].limitSkip` 记入上限和计数，`summary.limitSkipped` 汇总只数。其合格报价仍参与窗口比较。正式建仓的 `items[].observationExit` 保存待退出、停牌复核、顺延和已退出原因。复盘正式观察组的 `review.items[].observationExit` 和 `realizedNet` 给出当前时点可用的退出状态和扣费模拟变动。
- `GET /api/trade-monitor` 的 `deliveryHealth`、`failedDeliveries`、每个事件的 `delivery` 和 `deliveryAttempts` 反映本机通知提交情况。桌面已提交表示 Windows 接收，阅读状态未知。确认失败可在原有效期内有限重试；进程中断导致是否提交未知时记录 `uncertain`。
- `POST /api/trade-monitor/confirm-suspension` 接收 `observationId`、`date`、`evidence`。仅可确认当前模拟观察记录正在等待复核的停牌日期。正常提交需要现有会话令牌及本机同源 JSON 请求。确认后后台按顺序检查后续行情。
