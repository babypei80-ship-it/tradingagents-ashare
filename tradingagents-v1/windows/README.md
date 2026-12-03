# 在 Windows 安装 TradingAgents v1.0.1

需要 Windows PowerShell 5.1 或 PowerShell 7、Node.js 22 或更高版本（附带 npm）及 Git。安装时需要能访问 GitHub 和 npm 软件源。

把 `install.ps1` 和 `run.ps1` 放在同一个目录。将以下四个补丁放到本目录上一级的 `patches` 文件夹，安装脚本按以下顺序应用。

1. `0001-a-share-venue-mapping.patch`
2. `0002-a-share-akshare-data.patch`
3. `0003-a-share-sentiment-debate.patch`
4. `0004-a-share-diagnosis-riskguard.patch`

补丁放在其他位置时，用 `powershell -File .\install.ps1 -Patch 'a.patch,b.patch'` 按顺序传入路径（一个字符串，用英文逗号分隔）。在 PowerShell 会话内用 `& .\install.ps1` 调用时，也可以用 `-Patch 'a.patch','b.patch'` 传入数组。补丁路径本身不能含英文逗号。默认安装目录是 `windows` 脚本的上一级（即 `tradingagents-v1`），可用 `-Root` 更改。

在这两个脚本所在的目录运行以下命令。执行策略的 `Bypass` 只对本次启动的 PowerShell 进程生效。使用 PowerShell 7 时可把 `powershell` 换成 `pwsh`。

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

如需自定义路径，在 PowerShell 会话中直接运行。若执行策略拦截脚本，可先用 `powershell -ExecutionPolicy Bypass`（或 `pwsh -ExecutionPolicy Bypass`）打开该会话。

```powershell
& .\install.ps1 -Root 'D:\TradingAgents' -Patch 'D:\patches\0001-a-share-venue-mapping.patch','D:\patches\0002-a-share-akshare-data.patch','D:\patches\0003-a-share-sentiment-debate.patch','D:\patches\0004-a-share-diagnosis-riskguard.patch'
```

安装后，切换到实际安装目录再运行下列命令。执行 `key tauric` 后直接在终端输入密钥，CLI 会隐藏输入。请勿把密钥写进命令行，或提交、外发 `config\credentials.json`。

```powershell
.\run.ps1 --version
.\run.ps1 key tauric
.\run.ps1 --help
.\run.ps1 sync status
.\run.ps1 sync off
.\run.ps1 sessions
.\run.ps1 sessions delete '实际会话ID' --yes
```

运行删除命令前，把 `实际会话ID` 换成实际 ID。不加 `--yes` 时由 CLI 确认。若当前执行策略拦住启动脚本，可用 `powershell -ExecutionPolicy Bypass -File .\run.ps1 --version`，并按需替换参数。

费用保护默认只放行版本、帮助（`--help` 或 `-h`）、上面列出的同步与会话命令及 `key <名称>`。空参数或含空格的参数不符合放行规则。无参数启动的交互会话也需要显式授权。确认可能扣减 Tauric AI 额度后，可在当前 PowerShell 窗口临时授权，结束后清掉授权变量。

```powershell
$env:TA_ALLOW_MODEL = '1'
try {
    .\run.ps1
}
finally {
    Remove-Item Env:TA_ALLOW_MODEL -ErrorAction SilentlyContinue
}
```

可以安全地重复运行安装脚本。它会复用校验通过的仓库，跳过已应用的补丁，并重新安装依赖和构建。启动脚本内容有变化时，安装脚本会先备份旧版。脚本不会修改全局环境变量、PATH、全局 npm 配置、HOME 或 Python。启动时使用安装目录里的 `config`，并在当前 PowerShell 进程中关闭同步和更新检查、清除模型及密钥相关的环境变量。

补丁来自本仓库的 `tradingagents-v1/patches/`。第一个补丁以上游 121265d 为基准，后续补丁须按顺序叠在前一个已应用的状态上。复制到 Windows 时要按原样复制，不要让编辑器或同步工具把换行转成 CRLF，否则 `git apply` 会失败。另外注意，上游的标签名是 `v1.0.1`，没有 `1.0.1`。

## AKShare（A股财务/估值/新闻/中文搜索）

这些功能依赖 `invest\.venv` 里的 Python 和 AKShare。脚本不会自动安装依赖，可在该虚拟环境中自行运行 `pip install akshare`。缺少 Python 或 AKShare 时，行情照常可用，A股财务、估值、新闻和中文搜索不可用。

- `TA_AKSHARE_PYTHON` 指定 Python 可执行文件。未设置时优先使用 `invest\.venv\Scripts\python.exe`，找不到时使用 `python`。
- `INVEST_MODE` 默认是 `local`，直接连接数据源。`proxy` 使用已在本机启动的本地代理（默认 `127.0.0.1:1080`），不会代为启动代理。
- `TA_AKSHARE_CACHE_DIR` 指定缓存目录，默认是 `TRADINGAGENTS_HOME\cache\akshare`。
- `TA_AKSHARE_TIMEOUT_MS` 指定调用超时（毫秒），股票列表默认 150000，其余请求默认 60000。
- `TA_AKSHARE_LIST_TTL_HOURS` 指定股票列表缓存的有效期，默认 24 小时。

支持的股票代码写法包括 `600519`、`000001`、`00700`、`XSHG:600519`、`600519.SS`、`600519.SH`、`000001.SZ`、`0700.HK`。


## 本地网页与桌面快捷方式

保留发行目录中同级的 `windows` 和 `webui`。运行 `install.ps1` 更新原安装目录后，可继续使用已有的两个桌面快捷方式。首次安装时，可在实际安装目录运行以下命令创建快捷方式。同名快捷方式会被覆盖。

```powershell
powershell -ExecutionPolicy Bypass -File .\install-shortcut.ps1
```

- 双击「TradingAgents 量化工作流」启动服务并打开页面。新版服务已经运行时，直接打开页面。如果弹窗提示旧版服务仍在运行，先双击「关闭 TradingAgents」再启动。已安装 Chrome 时优先使用应用窗口，找不到 Chrome 或无法启动它时使用默认浏览器。
- 双击「关闭 TradingAgents」关闭本安装目录的网页服务。服务已关闭或未在运行时，弹窗在 5 秒后自动关闭。

也可在安装目录手动启动和关闭。

```powershell
powershell -ExecutionPolicy Bypass -File .\launch-webui.ps1
powershell -ExecutionPolicy Bypass -File .\stop-webui.ps1 -Quiet
```

默认地址是 `http://127.0.0.1:8787/`。换端口时，给启动和关闭脚本传入同一个 `-Port`，例如 `-Port 8080`。如果用桌面快捷方式，给 `install-shortcut.ps1` 传入 `-Port 8080` 重新生成两个快捷方式。启动时可用 `-NoOpen` 只启动服务，关闭时可用 `-Quiet` 省略结果弹窗。

`launch-webui.ps1` 和 `start-webui.ps1` 都接受以下数据路径参数。路径含空格时请加引号。已有服务运行时，先关闭再用新参数启动。

| 参数 | 默认值及用途 |
| --- | --- |
| `-InvestRoot` | 安装目录的上一级。网页从这里读取持仓、回测和模拟盘数据。 |
| `-Vipdoc` | `D:\new_tdx_mock\vipdoc`。通达信日线目录缺失时仍可启动，页面会显示无本地日线。 |
| `-AlertConfig` | 安装目录下的 `webui\config\alerts.json`。可传入其他 JSON 文件。重装时会保留已存在的内置路径下的配置文件。 |

```powershell
powershell -ExecutionPolicy Bypass -File .\launch-webui.ps1 -Vipdoc "D:\通达信 数据\vipdoc"
```

- 其他程序占用端口时，弹窗会显示其 PID。关闭脚本只结束本安装目录的网页服务进程。
- 默认等待 30 秒。若超时或进程提前退出，请查看安装目录下的 `webui\data\launcher.log`。可用 `-TimeoutSeconds` 调整启动等待时间。

首次分析前可用 `.\run.ps1 key deepseek` 保存 DeepSeek 密钥。网页每次发起分析都需要明确确认模型费用。重新安装会保留 `webui\data` 中的任务历史。

## 云端行情快照

在实际安装目录运行 `powershell -ExecutionPolicy Bypass -File .\webui\tools\cloud-pull\install.ps1 -StartNow` 可为当前用户安装行情拉取器。凭据文件由用户提前放到指定位置。默认快照写入 `%LOCALAPPDATA%\TradingAgents\cloud-snapshot\snapshot-latest.json`，避免 Google 云端硬盘反复同步。安装、凭据路径、排错和回滚见 [云端行情拉取器](../webui/tools/cloud-pull/README.md)。

每次启动网页服务时，`start-webui.ps1` 会优先保留已有的 `TA_QUOTES_CLOUD_SNAPSHOT`。该变量未设置时，脚本在快照所在目录存在的情况下自动设为拉取器的默认位置或安装配置中的 `OutputPath`。启动提示会显示「云端快照：已启用」或「未启用」。双击快捷方式也通过此脚本启动网页服务。安装或变更路径后，需要重新启动网页服务才能应用新路径。

## 通达信只读桥

安装器在安装根目录复制 `tdx/` 的桥、脚本和文档。可运行 `powershell -ExecutionPolicy Bypass -File .\tdx\run-tdx.ps1 tq-check` 查看 DLL 和 Python 位数。客户端登录后可在网页自选股中单向导入。安装路径、插件路径配置及 Windows 实测命令见 [通达信只读桥](../tdx/README.md)。

## 个股诊断与风控卫士

补丁 0004 默认从用户主目录下的 `tdx-data` 读取通达信官方财务包和日线。可通过 `TA_TDX_DATA_DIR` 或 TradingAgents `config.json` 的 `tdxData.dir` 覆盖，优先使用 `current/vipdoc`。Python 使用 `TA_AKSHARE_PYTHON` 指定的解释器，默认使用 `python`。这两个分析师在 `workflow.diagnosis.enabled` 和 `workflow.riskguard.enabled` 下分别控制，默认启用。
