# 云端行情拉取器

拉取器在 Windows PowerShell 5.1 运行。它通过 SSH 本地转发读取通达信量化模拟行情，供 TradingAgents WebUI 使用。所有时间窗口按北京时间计算，不受 Windows 时区影响。周一到周五在 09:15–11:35 和 12:55–15:05 拉取，包含结束分钟。请求开始之间至少间隔 5 秒，单次 HTTP 超时 5 秒。窗口外关闭自己启动的隧道，每 30 秒检查拉取窗口。主循环同时轮询停止请求并维持心跳。节假日按工作日规则处理。

## 安装

在你的 Windows 电脑上使用当前用户即可，无需管理员。先确认已安装 OpenSSH 客户端，并将以下文件放入 `%USERPROFILE%\.ssh\tdx-snapshot\`。

- `id_ed25519` 是已有 SSH 私钥。
- `known_hosts` 包含已通过可信渠道核验的 SSH 服务器主机密钥。
- `snapshot-token` 是行情读取凭据。每次请求前重新读取，更新文件后无需重启。

安装脚本仅检查这三个文件是否存在。它们缺失时会提示，拉取器每隔 60 秒重试缺失的 token 文件。正式启动时优先使用 `%WINDIR%\System32\OpenSSH\ssh.exe`，找不到再使用 PATH 里的 SSH。转发明确绑定 127.0.0.1，启用严格的主机密钥检查。

在实际安装目录打开 Windows PowerShell 执行以下命令。省略 `-StartNow` 时，从下次登录开始运行。

```powershell
Set-Location .\webui\tools\cloud-pull
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -StartNow
```

安装程序注册当前用户的 `TradingAgents-CloudPull` 登录任务。登录触发器从登录起每 5 分钟重复，持续时间无限制。`-StartNow` 还为已经登录的会话加一个从安装后第 5 分钟开始的重复触发器，并用 `Start-ScheduledTask` 立即启动。两个触发器共用 IgnoreNew 策略。任务运行时间无限制，允许电池供电，保留 Scheduler 的每分钟重试设置（最多 10 次，由 Scheduler 判定任务失败）。五分钟触发独立于该失败判定。

任务动作使用 GUI 程序 `wscript.exe //B //NoLogo` 运行 `launcher.vbs`。启动器用窗口样式 0 运行非交互 PowerShell，等待退出并把退出码传给任务。WSH 路径和配置支持空格与中文，例如 `D:\TradingAgents`。如果任务注册失败，当前用户启动文件夹中的 `TradingAgents-CloudPull.vbs` 使用同一个启动器。启动器发现子进程以 0 或 2 退出即结束，其他退出码会等待 30 秒再启动。等待期间也检查停止请求。登录启动方案依赖 Windows 脚本宿主可用。若默认终端是 Windows Terminal，请确认任务启动后没有弹出可见窗口。可另行评估 `conhost.exe --headless`，该方案未验证且未启用。

升级时在实际安装目录用同一条安装命令。安装程序先请求旧实例停止，核对身份后结束仍在运行的旧版进程，再覆盖注册。如果之前指定了自定义配置，安装会沿用保存的配置路径，也可通过 `-ConfigPath` 显式更换。

默认隧道以以下参数运行。本地监听端口已经可用时，拉取器会先尝试用该端口读取快照。连续 3 次拉取失败或自有 SSH 进程退出后，按 5、10、20、40、60 秒退避。成功拉取持续 60 秒后重置退避。

```powershell
ssh -N -i "$env:USERPROFILE\.ssh\tdx-snapshot\id_ed25519" -o "UserKnownHostsFile=$env:USERPROFILE\.ssh\tdx-snapshot\known_hosts" -o StrictHostKeyChecking=yes -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:18765:127.0.0.1:18765 snapshot@your-snapshot-host.example.com
```

常见简写是 `-L 18765:127.0.0.1:18765`。拉取器使用上面的显式回环绑定。SSH 通过 ProcessStartInfo 的 CreateNoWindow 启动，使用 Windows Job Object 管理。拉取器有序退出时关闭自有隧道，强制终止时由系统关闭 Job Object 并清理所附加的 SSH。收到 Ctrl+C 或 Ctrl+Break 时，控制台回调记录并忽略信号。收到 CTRL_CLOSE、CTRL_LOGOFF 或 CTRL_SHUTDOWN 时，回调尽可能写入退出事件和日志。Windows 可能在回调执行前或写完前终止进程。

## 配置与 WebUI

默认配置文件是 `%LOCALAPPDATA%\TradingAgents\cloud-snapshot\config.json`，文件缺失时使用内置默认值。如需自定义，可把 `config.example.json` 复制到该位置，也可以通过 `install.ps1 -ConfigPath <配置文件路径>` 选用其他 JSON 文件。安装时会保存这一路径，供状态命令和 WebUI 使用。配置路径采用 Windows 的 `%变量名%` 格式展开环境变量，相对路径以配置文件所在目录为基准。修改配置后重新运行 `install.ps1 -StartNow` 及网页服务。

- `Codes` 为 1–50 个证券代码，格式为 6 位数字加 `.SH`、`.SZ` 或 `.BJ`。
- `SshHost`、`SshUser`、`SshPort` 控制连接目标。默认 SSH 端口是 22，`LocalPort` 和 `RemotePort` 默认是 18765。
- `KeyPath`、`KnownHostsPath`、`TokenPath` 分别指定对应文件的位置。
- `OutputPath` 默认为 `%LOCALAPPDATA%\TradingAgents\cloud-snapshot\snapshot-latest.json`，避免把快照写进会同步到云盘的目录，以免频繁同步。状态和日志始终保存在默认运行目录。

WebUI 启动时，已有的 `TA_QUOTES_CLOUD_SNAPSHOT` 优先。环境变量未设置且快照所在目录已存在时，启动脚本按拉取器配置自动设置。输出中的 `pulled_at` 是请求发出前的本机时间，转换为北京时间并精确到毫秒。`data` 按响应 JSON 中的原文写入。服务端 `age_ms` 超过 3000、`data` 为空或响应无法解析时，保留上次有效快照。

## 停止与退出码

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\stop.ps1
# 恢复自动启动并立即运行
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -StartNow
```

停止脚本写入运行目录中的 `stop.request`，禁用计划任务并停止任务实例。主循环和 HTTP 等待每 250 毫秒左右检查一次，目标是在 2 秒内退出并关闭隧道。若超时，停止脚本核对 PID、启动时间和进程身份后结束旧拉取器及其自有 SSH。停止请求会持续生效，重新安装时恢复启动许可。手动常驻实例同样使用此停止命令。

| 退出码 | 含义 |
| --- | --- |
| `0` | 正常完成或收到停止请求。 |
| `2` | 已有实例在运行。此次启动只记录日志。 |
| `1` | 拉取器或启动器遇到其他错误。 |

Windows 强制结束 PowerShell 时，任务可能显示系统退出码，例如 `0xC000013A`。

## 状态与排错

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\status.ps1
# 等价命令
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\cloud-pull.ps1 -Status
```

状态显示计划任务的 LastRunTime、十六进制 LastTaskResult、NumberOfMissedRuns，以及当前实例 PID、锁文件记录、最近心跳、上次退出原因/退出码/时间、累计异常重启次数和快照诊断。运行文件位于 `%LOCALAPPDATA%\TradingAgents\cloud-snapshot`。

- `state.json` 中的 `heartbeat_at` 在启动时写入，运行期间每约 60 秒更新，窗口外也更新。`clean_exit` 表示上次写入状态时是否完成有序收尾，退出码为 1 的有序收尾也会标记为 true。退出字段是 `last_exit_reason`、`last_exit_code`、`last_exit_at`。
- 启动时发现上一实例的 `clean_exit=false`，会记录上次 PID 和心跳、将 `restart_count` 加一，并把上次退出原因记为推测的异常终止。若 Windows 回调来得及写 `console-exit.json`，它会在重启前供状态命令显示对应信号，重启时写入异常日志。强制终止的精确退出码以 Scheduler 的结果为准。
- `instance.lock` 保留最近持锁实例的 PID、启动时间、方式和版本。文件记录可能在进程退出后仍保留，当前 PID 以进程身份核对为准。
- `logs\cloud-pull-YYYYMMDD.log` 按北京时间保留最近 7 个日历日，记录启动方式 `task`、`startup` 或 `manual`，以及退出原因、退出码和运行时长。状态和日志无凭据或完整响应。

任务意外退出时，可从普通用户 PowerShell 查看最近结果、触发器与历史。

```powershell
$name = 'TradingAgents-CloudPull'
Get-ScheduledTaskInfo -TaskName $name
Export-ScheduledTask -TaskName $name
Get-WinEvent -LogName 'Microsoft-Windows-TaskScheduler/Operational' -MaxEvents 200 |
    Where-Object { $_.Message -like '*TradingAgents-CloudPull*' } |
    Select-Object TimeCreated, Id, Message
```

若任务反复异常退出，请查看拉取器日志中的退出原因，并确认没有其他程序占用本机转发端口。

- **没有快照**。先查状态中的北京时间和任务状态。窗口外启动任务后会等待下一窗口。手动试拉可在窗口内运行 `cloud-pull.ps1 -Once`。常驻实例运行时，单实例锁会挡住第二个拉取进程。
- **提示 token 缺失或收到 HTTP 401**。核对配置路径和服务凭据是否有效。凭据应留在文件里。
- **SSH 启动失败或转发超时**。检查系统 OpenSSH、本机端口占用、私钥和预先核验的主机密钥文件。日志中会显示 SSH PID 和重试间隔。已经在监听的进程由其所有者管理。
- **快照原子写入失败**。核对输出目录权限和磁盘空间。读取程序应允许文件被替换，拉取器会对 I/O 冲突重试三次。
- **WebUI 显示未启用**。检查快照目录及配置，启动拉取器后重新启动网页服务。显示已启用表示路径已配置，文件可用性以快照时间和 WebUI 行情状态为准。

## 卸载与回滚

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
# 同时清理快照、状态和日志
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 -RemoveData
```

卸载复用停止脚本，然后移除任务和启动项。结束自有 SSH 时用 PID、启动时间、父进程 PID 和转发参数核对身份。配置及凭据文件保留。`-RemoveData` 清理指定快照、状态、控制台退出记录、诊断锁、拉取日志及清理后的空目录。运行许可保留为停止状态。如需回滚 WebUI 集成，可恢复 Windows 安装程序备份的 `start-webui.ps1`。如果显式设置过 `TA_QUOTES_CLOUD_SNAPSHOT`，一并清除该变量，然后重新启动网页服务。

## 云端测试

在本机运行 `test/run-tests.sh`。Python 优先使用 `TA_TEST_PYTHON`，其次从脚本目录向上查找最近的 `.venv/bin/python`，最后使用 PATH 上的 `python3`。PowerShell 优先使用 `TA_TEST_PWSH`，否则使用 PATH 上的 `pwsh`。

模拟 HTTP 只用 127.0.0.1 的随机端口，测试凭据每次随机生成并通过临时文件传递。测试检查凭据未写入日志和状态。离线检查覆盖 PowerShell UTF-8 BOM 与 CRLF、VBScript UTF-16LE BOM 与 CRLF、PS5.1 语法筛查、生命周期、时间窗、原始 JSON、原子替换与 WebUI 解析。若运行沙箱禁止 TCP 套接字，驱动报告模拟 HTTP **未验证**，离线检查成功后以 0 退出。

**未验证（需 Windows）**。需在 Windows PowerShell 5.1 验证 WSH 的窗口与退出码传递、计划任务注册与重复触发、登录启动项重试、控制台信号、OpenSSH 隔离及 Job Object 清理。
