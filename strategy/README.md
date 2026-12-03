# A 股日线选股、模拟盘与回测

仅用于研究和模拟。回测、每日候选、模拟盘、报告和测试都只读本地缓存。取数默认由 `ak_cn` 按 `INVEST_MODE=local` 本机直连；若要走已启动的本地代理，设置 `INVEST_MODE=proxy`（可用 `INVEST_PROXY` 覆盖代理地址）。

## 1. 取数

所有命令从 `<repo>` 执行，使用现有虚拟环境。

```bash
cd <repo>
.venv/bin/python -m strategy.data all
```

也可以分步执行。首条命令的快照取自实际运行时，接口无法指定历史快照日期。

```bash
.venv/bin/python -m strategy.data universe
.venv/bin/python -m strategy.data hist
.venv/bin/python -m strategy.data index
```

脚本形式同样可用，例如 `.venv/bin/python strategy/data.py all`。取数默认截止 2026-11-27。此后每日收盘若保留原快照股票池，用 `hist --end YYYY-MM-DD` 和 `index --end YYYY-MM-DD` 更新对应缓存。先检查请求失败列表和日线覆盖情况，再跑回测或更新模拟盘。缓存交易日以后若缺某股 K 线，撮合会按当日无法交易处理，数据缺失与实际停牌会有相同结果。

快照保留沪深主板和创业板，排除 ST、退市标记、成交额为零或无有效开盘价的股票，按成交额取前 360 只备选。取数后选截至 2026-11-27 有至少 250 根有效日线的前 300 只。日线从 2022-06-01 起预热，首根晚于 2022-06-10 时用首根日期近似上市日，更早的只记为不晚于该日。回测和每日选股都要求信号日前已有至少 250 根日线，且当日有 K 线、20 日均成交额至少 1 亿元。

## 2. 回测

```bash
.venv/bin/python -m strategy.backtest --strategy both
```

`--strategy A` 或 `--strategy B` 可单独运行。配置区间为 2023-11-28 至 2026-11-27，实际区间取其中已有沪深300日线的日期。初始资金 100,000 元，每个策略独立运行，最多同时持有 5 只。以开盘前已知的最近收盘估值算总权益，单笔目标金额为权益的五分之一，受现金和手续费约束，按 100 股向下取整。佣金每边 0.025%，最低 5 元，卖出印花税 0.05%，滑点单边 0.1%。年化按 252 个交易日复利折算。

策略 A 是趋势加放量突破，按量比乘 20 日涨幅排序。策略 B 是趋势回踩反弹，前日低点与前日 MA20 比较，按当日收盘高于 MA20 的比例排序。两个策略均以当日及以前的日线计算信号，20 日均量和均额含信号日，ATR、RSI 用权重为周期倒数的递推平滑。信号只在下一沪深300交易日开盘尝试成交，涨停开盘、高开超过 5% 或开盘无法成交时，该计划失效。买入后按信号日 ATR14 和实际成交价固定止损、止盈，趋势破位按当日 MA20 判断。持仓计时用沪深300日历，自买入日算第一个持仓交易日，明细的持有天数为买卖日间隔的交易日数。收盘破位或持满 20 日后，下一个可交易日开盘退出。期末日停止开新仓，按规则卖出后仍可交易的持仓按收盘平仓，停牌或一字跌停的剩余仓位按最近有效收盘盯市并列入期末未平仓数。

## 3. 生成报告

```bash
.venv/bin/python -m strategy.report
```

默认写入仓库根目录下的 `reports/2026-11-28-A股模拟盘策略回测.md`，可用环境变量 `STRATEGY_REPORT_PATH` 覆盖。报告读取已有回测和候选文件。生成当日候选后可重新运行报告命令以更新候选清单。`reports/` 属于本机输出，不纳入本仓库。

## 4. 每日信号

```bash
.venv/bin/python -m strategy.daily --date 2026-11-27
.venv/bin/python -m strategy.daily
```

省略日期时使用沪深300缓存的最新交易日。候选表列示次日开盘价上限及按信号日收盘估算的止损、止盈。成交后以含滑点的价格重算。

## 5. 模拟盘

```bash
.venv/bin/python -m strategy.paper init --cash 100000
.venv/bin/python -m strategy.paper plan --date 2026-11-27
# 待下一交易日收盘后更新缓存，再用实际交易日期执行
.venv/bin/python -m strategy.paper update --date 2026-11-30
```

首次建账后，先跑信号日的 `daily` 再 `plan`。`update` 从初始计划的下一交易日开始按缓存日历逐日执行，模拟卖出及买入、记录盯市净值，并自动创建下一个交易日的计划。两策略共享资金和仓位，候选按各自分数混排，同股只持一笔。重复更新已记账的最新日期只重新导出 CSV。初始化遇到已有账本会拒绝，`init --force` 在重置前创建带时间戳的 SQLite 备份。

## 6. 测试

```bash
.venv/bin/python -m unittest discover -s strategy/tests -v
```

测试用合成数据，使用系统临时目录并自动清理。可用 `STRATEGY_DATA_DIR`、`STRATEGY_RESULTS_DIR` 和 `STRATEGY_REPORT_PATH` 覆盖运行路径。

## 文件位置

| 路径 | 内容 |
| --- | --- |
| `config.py` | 区间、选股、费用和撮合参数 |
| `data/universe_YYYYMMDD.csv`、`data/universe_final.csv` | 快照备选和最终股票池 |
| `data/hist/*.parquet`、`data/index_000300.parquet` | 股票和指数日线 |
| `results/backtest_A/`、`results/backtest_B/` | 成交、净值、指标 JSON、净值及回撤图 |
| `results/equity_compare.png`、`results/spotcheck.md` | A、B 与沪深300净值对比、成交抽查（`-m strategy.spotcheck`） |
| `results/daily/<日期>-candidates.csv`、`.md` | 候选、买入上限、止损止盈估算及触发理由 |
| `results/paper/ledger.sqlite`、`positions.csv`、`trades.csv`、`nav.csv`、`pending.csv` | 模拟盘账本与导出 |

## 局限

回测原设计使用 2026-11-27 的成交额排名和当时的非 ST 名单。若此后取数，实际使用的是取数时的快照，日期以文件和报告所列为准。以当前快照选出的成分重做历史会产生幸存者偏差和前视偏差。快照备选不足或历史缓存缺失时，最终股票池可能少于 300 只。

日线无法还原盘中成交顺序和流动性，止损与止盈同日触及时优先止损。撮合依次执行开盘卖出、开盘买入、盘中卖出和收盘盯市。涨跌停以复权价近似，前复权因子变化会改写历史价，模拟盘已登记的成交价和止损止盈仍使用入账时的价格尺度。工具未计分红税、冲击成本，行情也可能有误。回测不代表未来，参数可能过拟合，不构成投资建议，也不保证收益。

## 7. 沪深300历史成分回测

从 `<repo>` 执行。使用现有沪深300指数日线缓存。取数经 `ak_cn`，请求间隔至少 2 秒，失败最多重试 2 次。
`fetch` 复用现有公告、元数据及吸收合并股票的前复权缓存，缺失时补取。首次离线 `build` 优先用被吸收股票的日线确认临时调整日期。
中证接口只提供最新一期成分。若接口已更新到其他日期，须事先放入留存的
2026-11-27 成分快照（`data/hs300_hist/current_cons.csv`）。

```bash
cd <repo>
# 1. 联网补公告、成分、ST 和吸收合并股票行情
.venv/bin/python -m strategy.hs300_hist fetch
# 2. 离线重建成分和 ST 区间
.venv/bin/python -m strategy.hs300_hist build
# 3–4. 联网补前复权日线并增量拉取不复权日线
.venv/bin/python -m strategy.data hist --universe hs300_hist
.venv/bin/python -m strategy.data hist --universe hs300_hist --raw
# 5. 离线重建最终成分和 ST 区间
.venv/bin/python -m strategy.hs300_hist build
# 6–9. 以下全部离线
.venv/bin/python -m strategy.backtest --strategy both --universe hs300_hist
.venv/bin/python -m strategy.verify_v2
.venv/bin/python -m strategy.compare_v2
.venv/bin/python -m strategy.report_v2
```

`build` 从终点快照按中证公告倒推，收市后调整从指数日历下一交易日起适用。
临时调整优先取被吸收股票末根日线的下一交易日，缺日线时使用上交所终止上市日期。
成分不一致时构建失败，见 `build_report.md`。ST 区间以第三方 ft.tech 事件历史为主，所有风险警示类型均计入，含退市整理期。起止自然日均含当日，空止日持续到回测窗口之后。
`fetch` 按 `candidates.csv` 中的 60/00/30 代码分批取数，每批最多 50 只。首次无候选文件时使用公告推导的备选代码。成功覆盖的代码直接复用缓存，返回零条记录的代码也记为已覆盖。
请求失败时，深市回退至深交所简称变更，沪市标记 ST 数据缺失并按未过滤处理。尚未取数的代码也会标记缺失，可重跑 `fetch` 后重建。
构建报告列出覆盖统计、窗口内 ST 区间、深交所简称变更与风险警示板快照的交叉校验结果。第三方数据可能有遗漏或延迟，建议抽样核对交易所公告。

已淘汰的做法曾用沪市涨跌幅启发式推断 ST，真实数据检验出现大量误标后已放弃。

历史池只过滤信号日，成交日已被调出的买入信号仍按原撮合规则执行，持仓调出后继续按原规则退出。
选股仍沿用沪深主板与创业板范围。v2 按成交当日的历史 ST 状态计算限幅，主板 10%、ST/*ST 主板 5%、北交所 30%，注册制创业板及科创板均为 20%，包括 ST。
不复权取数覆盖历史候选（含退市代码），缓存至截止日则跳过，已有较早缓存则增量合并，重叠日变动直接更新。
接口缺失与失败见 `missing_hist_raw.csv`。撮合要求当天有配对的前复权和不复权日线，缺失按不可成交处理。

前复权价用于信号和趋势破位；信号日 ATR 除以前复权/不复权收盘比后用于交易计划。不复权价用于限价、高开过滤、成交、整手、费用和盯市。限价按不复权前收计算，并用 Decimal 按分四舍五入（ROUND_HALF_UP）；开盘价取整到分后精确比较。滑点后的买卖价及止损止盈同样四舍五入到分。
买入时锁定当日收盘比 R_ref（前复权收盘 / 不复权收盘）。持仓期间只用当日配对且收盘为正的两根 K 线计算 R_t。仅当 |R_t / R_ref − 1| 达到 `CORP_ACTION_THRESHOLD`（默认 0.05，即 5%，含边界）才调整。持股数乘以 g = R_t / R_ref，止损、止盈和记录成本价除以 g 并四舍五入到分，然后把 R_ref 更新为当日 R_t。大型送转（如 10 转 10，或每股送转达到 5% 且收盘比变动达到阈值）仍会调整。

东财前复权与不复权收盘比存在日度噪声。低于阈值的变动视作噪声或现金分红，持股和价格记录维持原值。现金分红不加回，收益不含现金分红再投资，除息日价格缺口可能略微增加止损触发。卖出允许零股，舍去不足一股的零头，盈亏以卖出净额减原始总买入成本。
可卖日遇开盘跌停或一字跌停时整日不成交，即使盘中回升也延至下一可卖日，连续受阻逐日计数。盘中止损低于跌停价且最低触及跌停时，也保守顺延。

夏普含首日相对初始资金的收益，按日样本标准差和 252 日年化，无风险利率为 0。换手率按买卖成交额合计的一半除以日均总权益和回测年数，包含期末未平仓的买入。策略和沪深300最大回撤从净值 1.0 起算，峰值在首日之前时标作“初始”。对比表分别列出 v1 原值、v1 重算、v2 重算以及并列差异。
报告的测试清单可用 `report_v2 --test-log <日志文件>` 读取 unittest 通过数。日志可在运行第 6 节测试命令时用 `> /tmp/strategy-tests.log 2>&1` 保存。

| 路径 | 内容 |
| --- | --- |
| `data/hs300_hist/announcements.json`、`sources.json`、`pdf/` | 公告和附件、来源网址和文件哈希 |
| `data/hs300_hist/current_cons.csv`、`sz_name_changes.csv`、`current_st.csv`、`sh_delist.csv`、`sz_delist.csv` | 成分快照、名称和退市缓存 |
| `data/hs300_hist/st_history_ft.csv`、`st_history_ft_meta.json` | ft.tech 风险警示事件、已覆盖代码、拉取时间、批次返回和失败记录 |
| `data/hs300_hist/membership_intervals.csv`、`candidates.csv`、`st_periods.csv` | 成分适用区间、候选板块、ST 区间 |
| `data/hist_raw/<code>.parquet` | 不复权日线缓存 |
| `data/hs300_hist/missing_hist.csv`、`missing_hist_raw.csv`、`build_report.md` | 前复权和不复权日线补取失败、构建核对 |
| `results/v2_hs300_hist/backtest_A/`、`backtest_B/` | 历史成分两策略的交易、指标和净值 |
| `results/v2_hs300_hist/verification.md`、`verification.json`、`comparison.md`、`comparison.csv`、`equity_compare_v1_v2.png` | 逐笔核对、新旧结果对比 |
| `reports/2026-11-28-A股模拟盘策略回测-v2历史成分.md`（可用 `STRATEGY_V2_REPORT_PATH` 覆盖；目录不纳入本仓库） | 历史成分回测报告 |

`--universe legacy` 是回测默认值，继续使用 `universe_final.csv`。
`daily` 和 `paper` 仍使用旧配置和旧产物。历史成分结果和报告可分别通过
`STRATEGY_V2_RESULTS_DIR` 和 `STRATEGY_V2_REPORT_PATH` 覆盖。

## 8. ETF 指标策略回测

在 `<repo>` 运行。可重复传入 `--symbol`，默认分别回测 510300、510500、159915，每个标的各用一份初始资金。

```bash
cd <repo>
.venv/bin/python -m strategy.indicator_backtest --start 2025-01-01 --end 2025-12-31 --output-dir strategy/results/indicator_etf_2025_slippage_tick001
.venv/bin/python -m strategy.indicator_backtest --symbol 510300 --symbol 159915 --filter-enabled
```

默认日期为 2025-01-01 至 2025-12-31，含首尾。日线默认从
`tdx-data/vipdoc/{sh,sz,bj}/lday/{市场}{代码}.day` 读取（该数据目录不纳入本仓库），
可用 `--vipdoc` 指向另一本地目录。使用通达信原始价格和区间开始前的可用日线预热指标。
缺文件时记录路径并报错。当前备用数据源为空，整个回测可离线运行。

| 参数 | 默认值 |
| --- | --- |
| `--fast-ma` / `--slow-ma` | 5 / 20 |
| `--macd-fast` / `--macd-slow` / `--macd-signal` | 12 / 26 / 9，柱值为 `2 × (DIF − DEA)` |
| `--rsi-period` / `--rsi-low` / `--rsi-high` | 14 / 30 / 70，Wilder 平滑 |
| `--filter-enabled` / `--macd-hist-min` | 过滤关闭，打开后要求 MACD 柱严格大于 0 且 RSI 在 [30, 70] |
| `--initial-cash` / `--position-pct` | 100,000 元 / 20% |
| `--slippage-per-share` | 每股 0.01 元，买入加、卖出减，可设为 0 |
| `--slippage-pct` | 比例滑点可选，默认 0（关闭），取值范围 [0, 1) |
| `--commission` / `--min-commission` | 双边按成交额万分之 2.5，每笔最低 5 元 |
| `--stamp-duty` / `--stamp-duty-enabled` | 万分之 5，ETF 默认关闭，打开后只向卖出收取 |
| `--stop-loss` | 含滑点买入价下方 5% |

金叉收盘发出买入信号，死叉或启用过滤后的过滤失效在收盘发出卖出信号。信号在对应标的下一交易日尝试按开盘成交。
买入价为原始成交价乘以（1 + 比例滑点）再加每股滑点，卖出价为原始成交价乘以（1 − 比例滑点）再减每股滑点。
卖出价格最低为 0，成交价格用 Decimal 的 ROUND_HALF_UP 四舍五入到分，再用于计算股数、费用及买入止损价。
开仓预算按当日开盘盯市的总权益计算，股数向下取整至 100 股，现金须覆盖佣金，不足一手跳过。
买入当天不卖。自下一交易日起，开盘触及止损时用开盘价。否则最低价触及止损时用止损价，两种情况均扣卖出滑点。
若原定开盘卖出且当日日线同时触发止损，按止损规则撮合。盘中止损回款在开盘买入之后入账。
成交文件逐笔记载实际买卖，收盘信号驱动的成交理由记录信号日指标，止损成交记录当日收盘指标供复盘。

旧 1% 比例滑点回测保留在 `results/indicator_etf_2025/`，该目录禁止用作输出路径。
新回测默认输出到 `results/indicator_etf_2025_slippage_tick001/`，可通过 `--output-dir` 指定其他目录。
每个标的的子目录含 `trades.csv`、`equity.csv`、
`metrics.json` 和 `equity.png`。同级 `summary.md` 和 `summary.csv` 从本次所选标的的指标文件读取，每个标的一行。
策略期末持仓按收盘盯市。交易次数、胜率及平均盈利与平均亏损绝对值之比按已平仓交易统计，包含费用。
年化按 252 个交易日折算，最大回撤从净值 1.0 起算，夏普沿用第 7 节口径。
买入持有使用首日开盘价加滑点、计入佣金后尽量用满资金买入整手，最后一日按收盘价减滑点卖出并计入卖出费用。
两条曲线均基于本地原始价格，收益未计分红。

## 9. TdxAiData 只读资金流与资讯

按本地 SDK 的 `tdxaidata使用文档.md` 1.3.5 核对接口。

| 已核实接口 | 数据 |
| --- | --- |
| `tqs.get_exmin_data(stock_code, type=0\|1\|2)` | 当日累计分时资金流，按金额、成交量或笔数 |
| `tqs.get_exday_data(stock_code, count)` | 扩展日线 L2 统计 |
| `tqs.get_gpjy_value`、`tqs.get_gpjy_value_by_date` | 股票交易专业数据，含 GP07 陆股通市场成交净额 |
| `tqs.get_more_info` | 扩展信息，含主力净额 Zjl |
| `tqs.get_bkjy_value` 的 BK16、`tqs.get_scjy_value` 的 SC02 | 陆股通资金流入 |
| `tqs.download_file(..., down_type=3)` | 最新舆情信息，使用 HTTP |
| `tqs.get_misc_data` | 个股综合信息文本 |

`get_news`、资讯列表和信息地雷独立接口均未核实。舆情下载和综合信息文本仅覆盖上述数据范围。

```python
from strategy.tdxaidata_client import Client

client = Client()
flow = client.get_fund_flow("510300", kind="exmin", type=0)
daily_l2 = client.get_fund_flow("510300", kind="exday", count=5)
sentiment = client.get_sentiment("510300")
misc = client.get_misc("510300")
```

`get_fund_flow` 也接受 `gpjy`、`gpjy_by_date`、`more_info`、`bkjy` 和 `scjy`。
返回字典含 `ok`、`data`、`cached`、积分和积分更新状态。缓存默认位于
`$INVEST_ROOT/tdx-data/cache/tdxaidata`（`INVEST_ROOT` 未设置时为仓库根目录；该缓存不纳入本仓库），键由接口、代码和参数组成，分时资金流及最新舆情再按北京时间分日。
命中缓存直接返回。使用 `force=True` 刷新，失败请求不会写入成功缓存。

实际查询通过 `proxychains4（可选）` 启动 `python` 子进程。
原生库路径读环境变量 `TDX_AI_DATA_LIB`，未设置时默认为 `$TDX_AI_DATA_LIB_DIR/libTdxAiData.so`；`TDX_AI_DATA_LIB_DIR` 未设置时为 `$INVEST_ROOT/tdxaidata-lib`。官方库文件不纳入本仓库。
凭证优先读环境变量 `TDX_AIDATA_KEY`，否则取 `TDX_AIDATA_INI` 指定文件的 `[Token] token`。
`TDX_AIDATA_INI` 未设置时默认为 `$TDX_AI_DATA_LIB_DIR/TdxAiData.ini`。原生库从传给 `start()` 的库目录定位配置。
导入适配层不会访问凭证或发起请求。

每次缓存未命中的调用结束后，成功和失败都向 `$INVEST_ROOT/tdx-data/tdxaidata-usage.tsv` 追加一行（该记录不纳入本仓库）。
行内依次为北京时间、接口、代码、结果、积分前、积分后、备注。积分字段未知时填「未返回」，积分后有数字且设置了环境变量 `TDX_AI_DATA_QUOTA_SCRIPT` 时，才调用该脚本。上述 SDK 方法的文档没有定义积分返回字段，真实查询通常会跳过更新。
离线测试可注入 `runner`、`quota_hook` 和临时缓存及 TSV 路径。

## 10. ETF 指标策略每日模拟盘

先把本地 `.day` 文件更新到已收盘日期，再从 `<repo>` 执行。以下为收盘后可手动运行的命令。

```bash
.venv/bin/python -m strategy.paper_daily
.venv/bin/python -m strategy.paper_daily --date YYYY-MM-DD --symbol 510300
```

默认标的和可调参数见第 8 节。滑点默认每股 0.01 元，比例滑点默认关闭。多标的共用现金，同日开仓按证券代码顺序处理。
省略日期时选北京时间今天及之前的最新可用 K 线日期。首次建账从指定日或该最新日期开始，
更早的日线用于指标预热。后续运行按日补齐水位之后至目标日期的可用交易日。某标的缺当日日线时，沿用最近收盘盯市，
该标的挂起的信号等下一根可用日线。保持同一账本的标的和参数一致。

撮合使用与回测相同的规则。当天收盘新信号进入下一交易日计划，次日 K 线可用时用开盘价撮合。
符合 T+1 的已有持仓用当天开盘和最低价检查止损，成交后按收盘更新持仓净值。
重复运行已记账日期使用已保存的日快照，重建文件时不会增加成交。

账本及导出位于本地 `paper/indicator_etf/`（该账本不纳入本仓库），含 `ledger.sqlite`、
`positions.csv`、`trades.csv`、`nav.csv` 和 `reports/<日期>.md`。
旧账本使用 1% 比例滑点，与新口径不可混用。账本里的标的或参数与本次运行不一致时，程序会拒绝记账和导出。
切换口径时，请先手动将旧账本目录改名归档，再运行命令按新口径建账。
模拟盘仅写本地账本。不要用于真实下单。回测不代表未来，内容不构成投资建议。

## 11. 本地持仓风险体检与参考权重

从 `<repo>` 执行。入口读取本机持仓清单（例如 `watchlist/holdings.csv`，该文件不纳入本仓库）和本地通达信日线，生成中文报告和 CSV
（尾部风险、个股波动、相关矩阵、风险贡献、参考权重、集中度和覆盖回测）。可用 `--vipdoc` 指定本地行情目录、
`--lookback` 指定回望日数。输出目录须是新目录，避免覆盖已有报告。

```bash
python -m strategy.risk_check \
  --holdings watchlist/holdings.csv \
  --output-dir strategy/results/dist_opt_20261130/holdings_risk --garch-dist t
```

日线是不复权价格。当 |开盘/前收 − 1| ≥ 5%（含边界）时，以收盘/开盘 − 1
作为疑似除权除息日收益，其余用收盘/前收 − 1。这个近似不是官方复权因子，会一并剔除达到阈值
的交易性跳空。低于阈值的小额现金分红不调整，与 v2 小额分红不调仓一致。

用清单股数乘各股最近收盘价确定市值，固定这组权重回望历史。先用各股自身前一根日线计算收益，
再取各股日期交集。停牌后复牌的前收可能跨多个市场交易日。默认用最近 500 个共同收益观测，
不足时使用所有共同观测，报告同时列出各股估值日和共同样本末日。
报告默认使用历史模拟法。VaR 取经验分位，CVaR 取尾部概率加权均值，10 日用重叠窗口复利。
正态法用样本日均值和日标准差，10 日分别乘以 10 和 √10。正态法不能单独用于 99% 风险估计。
99% 补充 Student-t，分别在 1 日和 10 日样本上拟合。CVaR 使用解析期望，自由度 ≤ 1 时
用超过拟合 VaR 的样本平均损失。样本不足或估计无效的项留空。损失比例乘当前持仓市值即金额。
滚动覆盖表用前 250 日估计、下一日验证，列出 95% 和 99% 的历史、正态与 Student-t 的违约次数、
期望次数、违约率和 Kupiec 无条件覆盖 p 值。方案实证中 95% Student-t 覆盖比历史法差，95% 继续以历史法为准。

个股 GARCH(1,1) 使用各自最近可用收益，常数均值，以百分数拟合后转换回比例。
`--garch-dist` 支持 `t`（默认）、`skewt`、`normal`。次日预测和近 60 日样本标准差
均为未年化日波动，预测值更高时标为「波动放大」。

`risk_check.risk_contributions(covariance, weights)` 返回方差占比
`w_i (Σw)_i / (w′Σw)` 及边际日波动贡献 `(Σw)_i / sqrt(w′Σw)`。
`position_sizing.reference_weights(covariance, current)` 使用共同样本的同一日协方差，
返回波动率倒数、等方差贡献的风险平价和最小方差权重，以及相对当前权重的差异。
三组权重均为多头、合计为 1。参考权重需要正的个股样本方差。
`position_sizing.half_kelly_cap(edge, variance, cap=0.25)` 使用同频收益优势与方差，
将半凯利约束在 0 至 cap 之间。模拟研究不构成投资建议，历史风险不代表未来。

参考权重表后提供 Dirichlet 稳健性检验。以当前市值权重和风险平价权重为两个中心，
各用种子 20261130 抽样 2000 次，`alpha = concentration × 中心权重`，默认浓度 100。
报告给出组合日波动、1 日 95% 历史 VaR、最大单股权重、指定股票权重与方差贡献的
5%/50%/95% 分位，以及当前点在各分布中的经验百分位。可通过 `--concentration`、
`--dirichlet-samples` 和 `--concentration-symbol` 调整，指定股票默认为 000601。
这些分布用于评估权重扰动下的风险，持仓配置仍由使用者决定。

`position_sizing.beta_half_kelly(wins, losses, payoff)` 默认采用 Beta(1,1) 先验。
返回胜率后验均值、5%/95% 分位、点估计半凯利与保守半凯利，均值与 5% 分位分别代入
`0.5 × (p − (1 − p) / payoff)`，两种仓位结果均截断在 [0, cap]（默认 cap 为 25%）。
少于 20 笔交易时，研究参考值优先采用后验 5% 分位对应的保守结果，并返回所用口径。

## 12. 回测诊断与可选冲击成本

- `overfitting.calmar(nav)` 接收按日期排列、以初始资金归一化的期末净值。按 252 日复利年化，
  最大回撤把初始净值 1.0 纳入峰值序列。无回撤时返回 `None`。
- `overfitting.information_ratio(returns, benchmark)` 对齐日收益日期，以日超额均值除以样本跟踪误差，
  再乘 √252。跟踪误差为零或样本不足时返回 `None`。
- `overfitting.deflated_sharpe_ratio(sharpe, observations, skewness, kurtosis, trials, sharpe_variance)`
  实现 Bailey 与 López de Prado（2014）的 DSR。先以独立试验数、跨试验夏普方差、欧拉常数和正态分位
  计算零均值原假设下的期望最大夏普，再以该阈值计算 PSR。夏普与试验间夏普方差都要换算到观测频率。
  峰度用原始峰度，正态取 3。[原论文及数值示例](https://www.davidhbailey.com/dhbpapers/deflated-sharpe.pdf)
- `impact_cost.impact_cost(traded_amount, daily_turnover, k=0)` 返回
  `k × |成交金额| × sqrt(|成交金额| / 当日成交额)`。金额同币种，启用时要求正的当日成交额，
  默认费用为零。

## 13. 可选三因子归因与选股因子 PCA

```python
from strategy.factor_analysis import attribute_returns, feature_pca, load_local_factors
from strategy.risk_check import adjusted_returns
from strategy.rules import features
from strategy.tdx_bars import read_day

bars = read_day("000601")
factors = load_local_factors(start="2025-01-01", end="2025-12-31")
fit = attribute_returns(adjusted_returns(bars), factors)
scores, loadings, explained = feature_pca(features(bars.loc[:"2025-12-31"]))
```

- MKT 读取 `sh/lday/sh000300.day`，沿用第 11 节的开盘缺口收益处理，无风险利率取 0。
  `tdx_bars.read_index(code, market="sh")` 显式指定市场，`read_day("000001")` 仍读取深市股票。
- 在每季首个指数交易日分组。只使用已越过披露日期代理的最新非空 gpcw 快照。年报和一季报
  分别须晚于次年和当年 5 月 31 日，中报须晚于当年 9 月 30 日，三季报须晚于当年 11 月 30 日。
  这些日期给常规披露窗口额外留出约一个月，通达信快照没有逐股发布日期或历史修订时间。
- 分组价格取上一指数交易日的不复权收盘。市值 = FN64 总股本 × 收盘，BM = FN4 每股净资产 ÷ 收盘。
  剔除财务字段无效、净资产非正或该日缺收盘的股票。FN64 用总股本，float32 对大整数会舍入。
- 按市值中位数分 S/B，按 BM 的 30% 和 70% 分 L/M/H，两个维度独立分组。组内每日等权，
  分组后缺日线按零收益处理。SMB 是三个小市值组平均减三个大市值组平均，
  HML 是两个高 BM 组平均减两个低 BM 组平均。缺组时受影响因子留空。
  本地证券文件覆盖、停牌和退市记录会影响结果，财务快照可能含事后修订。
- 归因以共同日期做含截距的 OLS。`feature_pca` 接收 `rules.features` 的数值特征，
  默认使用量比、20 日收益率、RSI、ATR 及两条均线的相对斜率。删除缺值行及常量列后标准化，
  保留累计解释方差首次达到 80% 的最少成分。可传自定义列和阈值。用于样本外研究时，
  应在训练区间内估计标准化参数与载荷。

默认选股打分、每日候选行为、回测仓位、撮合费用和旧回测结果不变。

## 14. 指标 ETF 走步寻参

从 `<repo>` 执行。

```bash
python -m strategy.indicator_backtest --search --seed 20261130 \
  --start 2025-01-01 --end 2025-12-31 \
  --output-dir strategy/results/dist_opt_20261130/indicator_search
```

`--search` 默认关闭。启用后，510300、510500、159915 同时评估，按等额初始资金合计净值。
`--start` 和 `--end` 指定样本外区间。每窗用此前 24 个月的本地日线训练、随后最多 12 个月测试，
例如 2023–2024 年训练、2025 年测试。窗口分别以现金开始，指标允许用更早日线预热，数据截止于对应窗口末日。
样本外独立评估默认参数、差分进化（DE）和双退火（DA），未平仓部分按策略收盘估值。

搜索边界为快均线 3–10、慢均线 15–40，四舍五入为整数并要求快线小于慢线，止损 3%–10%，仓位 10%–30%。
其余参数采用策略默认值。两种算法均最大化样本内合计日夏普，种子固定为 20261130。
DE 使用 maxiter=12、popsize=8、workers=1、关闭精修，DA 使用 maxfun=416、关闭局部搜索。
目标函数只在内存中回测，报告中的 N 为实际调用次数，默认参数计 1 次。
DSR 使用样本外日夏普、日收益偏度和原始峰度、观测数 T、试验次数 N，以及样本内有效试验的日夏普方差。

**通过标准为样本外日夏普 > 0 且 DSR ≥ 0.95。** 低于门槛或指标不可计算均标记「未通过」。
算法总评要求每个窗口的合计结果均通过。报告另列各只 ETF 的诊断，以及默认参数样本外已平仓交易的 Beta 半凯利示例。

体检和寻参在 `strategy/results/` 下的输出限于 `dist_opt_20261130/`，目标目录必须全新。
旧结果不覆盖，模拟盘不自动换参。未通过的参数不得推荐写入模拟盘。历史回测不构成投资建议。

### 2026-11-30 验证记录

使用 `python` 运行测试，82 项全部通过（原有 72 项，新增 10 项）。
另用合成日线和临时目录对真实 SciPy 优化器做缩小预算的冒烟验证，DE 和 DA 分别调用目标函数 16 次和 12 次。

校验清单和本机 `paper/` 账本不纳入本仓库。若你在本机保存了校验清单，可自行跳过 `paper/` 下的条目后再运行 `sha256sum -c`。

```bash
awk '$2 !~ /(^|\/)paper\//' checksums.txt | sha256sum -c -
```

## 15. 深度学习 10 概念最小实验

从 `<repo>` 执行。只用 numpy 手写前向和反向传播，不依赖 PyTorch。

```bash
OPENBLAS_NUM_THREADS=1 python -m strategy.dl_basics.run \
  --seed 20261130 --output-dir strategy/results/dl_basics_20261130
```

概念对照见 `strategy/dl_basics/concept-map.md`。结果目录若已存在会退出，以免覆盖。
这是研究实验，不是交易信号或投资建议。
