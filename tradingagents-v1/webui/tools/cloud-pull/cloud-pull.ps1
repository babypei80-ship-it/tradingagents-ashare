param(
    [switch]$Once,
    [string]$ConfigPath,
    [switch]$Status,
    [ValidateSet('task','startup','manual')][string]$LaunchMode = 'manual',
    [uri]$BaseUrl
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

if ($Status) {
    & (Join-Path $PSScriptRoot 'status.ps1') -ConfigPath $ConfigPath
    return
}

. (Join-Path $PSScriptRoot 'snapshot.ps1')
. (Join-Path $PSScriptRoot 'tunnel.ps1')

function Get-CloudTrackedSymbols {
    param([string[]]$Fixed, $Plans, $Monitor, [DateTimeOffset]$Beijing)
    $symbols = [Collections.Generic.List[string]]::new()
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($code in $Fixed) {
        if ($seen.Add($code)) { $symbols.Add($code) }
    }
    $day = $Beijing.ToString('yyyy-MM-dd')
    $items = @($Monitor.observations | Where-Object { $_.status -eq 'open' })
    $time = $Beijing.ToString('HH:mm:ss')
    if ($Plans.validOn -ceq $day -and $time -lt '09:45:00') {
        # Continue quote sampling for the ten-minute research window. Notification gates live in the monitor.
        $items += @($Plans.items | Where-Object {
            $_.state -ceq 'planned' -or ($time -ge '09:35:00' -and $_.state -ceq 'expired')
        })
    }
    foreach ($item in $items) {
        if ($symbols.Count -ge 50) { break }
        if ($item.code -isnot [string] -or $item.code -cnotmatch '\A(?:60[0135]|00[0123]|30[01])[0-9]{3}\z') { continue }
        $suffix = if ($item.code.StartsWith('6')) { 'SH' } else { 'SZ' }
        $code = $item.code + '.' + $suffix
        if ($seen.Add($code)) { $symbols.Add($code) }
    }
    $symbols.ToArray()
}

function New-CloudTrackingReader {
    # Optional discovery must never delay or replace the configured market-data feed.
    Add-Type -AssemblyName System.Net.Http
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(3)
    $client.MaxResponseContentBufferSize = 2MB
    @{ client = $client; tasks = @{}; values = @{}; successfulAt = @{}; next = 0 }
}

function Update-CloudTrackingReader {
    param($Reader, [long]$Elapsed, [scriptblock]$Request)
    foreach ($key in @('trade-plans','trade-monitor')) {
        $task = $Reader.tasks[$key]
        if ($task -and $task.IsCompleted) {
            try {
                $result = ConvertFrom-Json -InputObject ($task.GetAwaiter().GetResult()) -ErrorAction Stop
                if ($result -is [pscustomobject]) {
                    # Retain only the fields required for a later symbol union.
                    if ($key -eq 'trade-plans') {
                        $Reader.values[$key] = @{ validOn = $result.validOn; items = @($result.items | Select-Object -Property code,state) }
                    } else {
                        $Reader.values[$key] = @{ observations = @($result.observations | Select-Object -Property code,status) }
                    }
                    $Reader.successfulAt[$key] = $Elapsed
                }
            } catch { } finally { $Reader.tasks.Remove($key); $task.Dispose() }
        }
        if ($Reader.successfulAt.ContainsKey($key) -and $Elapsed - $Reader.successfulAt[$key] -ge 300000) {
            $Reader.values.Remove($key)
            $Reader.successfulAt.Remove($key)
        }
        if ($Elapsed -ge $Reader.next -and -not $Reader.tasks.ContainsKey($key)) {
            try {
                if ($Request) { $Reader.tasks[$key] = & $Request $key }
                else { $Reader.tasks[$key] = $Reader.client.GetStringAsync('http://127.0.0.1:8787/api/' + $key) }
            } catch { }
        }
    }
    if ($Elapsed -ge $Reader.next) { $Reader.next = $Elapsed + 60000 }
}

function Write-PullLog {
    param([string]$Message)
    try {
        $now = Get-BeijingTime
        $day = $now.ToString('yyyyMMdd')
        if ($script:logDay -ne $day) {
            [void][IO.Directory]::CreateDirectory($logDirectory)
            $cutoff = $now.AddDays(-6).ToString('yyyyMMdd')
            Get-ChildItem -LiteralPath $logDirectory -File -Filter 'cloud-pull-*.log' | ForEach-Object {
                if ($_.Name -match '^cloud-pull-([0-9]{8})\.log$' -and $Matches[1] -lt $cutoff) {
                    Remove-Item -LiteralPath $_.FullName -ErrorAction SilentlyContinue
                }
            }
            $script:logDay = $day
        }
        $line = $now.ToString('yyyy-MM-dd HH:mm:ss.fff zzz') + ' ' + $Message + [Environment]::NewLine
        $path = Join-Path $logDirectory "cloud-pull-$day.log"
        for ($attempt = 0; $attempt -lt 3; $attempt++) {
            try { [IO.File]::AppendAllText($path, $line, [Text.UTF8Encoding]::new($false)); return }
            catch [IO.IOException] {
                if ($attempt -eq 2) { throw }
                Start-Sleep -Milliseconds 25
            }
        }
    }
    catch { [Console]::Error.WriteLine('无法写入拉取日志。') }
}

function Initialize-CloudConsoleHandler {
    if (-not ('CloudPull.ConsoleSignal' -as [type])) {
        # Windows calls this delegate on a native thread without a PowerShell runspace.
        Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace CloudPull {
    public sealed class ConsoleSignal : IDisposable {
        [UnmanagedFunctionPointer(CallingConvention.Winapi)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private delegate bool Handler(uint signal);
        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetConsoleCtrlHandler(Handler handler, bool add);

        private readonly Handler callback;
        private readonly string runtime;
        private readonly string identity;
        private readonly Stopwatch clock = Stopwatch.StartNew();
        private static readonly Encoding Utf8 = new UTF8Encoding(false);
        private int closing;

        public ConsoleSignal(string path, int pid, long ticks) {
            runtime = path;
            identity = String.Format(CultureInfo.InvariantCulture,
                "{{\"puller_pid\":{0},\"puller_start_ticks\":{1},\"clean_exit\":false,", pid, ticks);
            callback = Receive;
            if (!SetConsoleCtrlHandler(callback, true))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }

        private bool Receive(uint signal) {
            string reason;
            switch (signal) {
                case 0: reason = "CTRL_C"; break;
                case 1: reason = "CTRL_BREAK"; break;
                case 2: reason = "CTRL_CLOSE"; break;
                case 5: reason = "CTRL_LOGOFF"; break;
                case 6: reason = "CTRL_SHUTDOWN"; break;
                default: return false;
            }

            bool ignored = signal <= 1;
            if (!ignored && Interlocked.Exchange(ref closing, 1) != 0) return true;
            DateTimeOffset now = DateTimeOffset.UtcNow.ToOffset(TimeSpan.FromHours(8));
            string timestamp = now.ToString("yyyy-MM-ddTHH:mm:ss.fffzzz", CultureInfo.InvariantCulture);
            if (!ignored) {
                // Keep the terminal-event record independent of main-thread state writes.
                string path = Path.Combine(runtime, "console-exit.json");
                string temp = Path.Combine(runtime, ".cloud-pull-" + Guid.NewGuid().ToString("N") + ".tmp");
                try {
                    File.WriteAllText(temp, identity + "\"last_exit_reason\":\"" + reason +
                        "\",\"last_exit_code\":null,\"last_exit_at\":\"" + timestamp + "\"}", Utf8);
                    if (File.Exists(path)) File.Replace(temp, path, null);
                    else File.Move(temp, path);
                } catch { }
                finally { try { File.Delete(temp); } catch { } }
            }

            try {
                string log = Path.Combine(runtime, "logs", "cloud-pull-" +
                    now.ToString("yyyyMMdd", CultureInfo.InvariantCulture) + ".log");
                string message = ignored ? "忽略控制台信号 " + reason :
                    String.Format(CultureInfo.InvariantCulture,
                        "退出（原因 {0}，退出码未知，运行 {1:F1} 秒）", reason, clock.Elapsed.TotalSeconds);
                File.AppendAllText(log, timestamp + " " + message + Environment.NewLine, Utf8);
            } catch { }
            return true;
        }

        public void Dispose() { SetConsoleCtrlHandler(callback, false); }
    }
}
'@
    }
    [CloudPull.ConsoleSignal]::new($runtime, $PID, $state.puller_start_ticks)
}

function Save-PullState {
    try {
        Write-CloudAtomicFile $statePath (ConvertTo-Json -InputObject $state -Compress)
    }
    catch { [Console]::Error.WriteLine('无法写入拉取器状态。') }
}

function Set-PullError {
    param([string]$Reason)
    $state.last_error = (Get-BeijingTime).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')
    $state.last_error_reason = $Reason
    $state.fails++
    Write-PullLog "失败（连续 $($state.fails) 次）：$Reason"
    Save-PullState
}

function Close-PullTunnel {
    if ($script:tunnel) {
        try { Stop-CloudTunnel $script:tunnel }
        finally { $script:tunnel = $null }
        $state.tunnel_pid = $null
        $state.tunnel_start_ticks = $null
        Save-PullState
        Write-PullLog '已关闭本拉取器的 SSH 隧道。'
    }
}

function Set-ReconnectDelay {
    Close-PullTunnel
    $delay = @(5, 10, 20, 40, 60)[$script:backoffIndex]
    $script:backoffIndex = [Math]::Min(4, $script:backoffIndex + 1)
    $script:stableSince = $null
    $script:pullFailures = 0
    $script:nextAction = $clock.ElapsedMilliseconds + $delay * 1000
    Write-PullLog "将在 $delay 秒后重试连接。"
}

$mutex = $null
$ownsMutex = $false
$instanceLock = $null
$consoleHandler = $null
$tunnel = $null
$state = $null
$exitCode = 0
$exitReason = 'completed'
$version = '2.0.0'
$clock = [Diagnostics.Stopwatch]::StartNew()
$trackingReader = $null
$fixedCodesUntil = 0
$runtime = Get-CloudRuntimeDirectory
$statePath = Join-Path $runtime 'state.json'
$logDirectory = Join-Path $runtime 'logs'
$stopPath = Get-CloudStopPath
$stopRequested = { Test-CloudStopRequested $stopPath }
try {
    $isWindowsHost = $env:OS -eq 'Windows_NT'
    if ($BaseUrl) {
        if (-not $BaseUrl.IsAbsoluteUri -or $BaseUrl.Scheme -ne 'http' -or
            $BaseUrl.Host -ne '127.0.0.1' -or $BaseUrl.Port -in @(80, 18765) -or
            $BaseUrl.UserInfo -or $BaseUrl.Query -or $BaseUrl.Fragment -or $BaseUrl.AbsolutePath -ne '/' -or
            -not $ConfigPath) {
            throw '-BaseUrl 仅供测试，必须是带测试端口的 127.0.0.1 HTTP 根地址，并指定临时配置。'
        }
    }
    elseif (-not $isWindowsHost) { throw '正式拉取须在 Windows 运行。' }

    Write-PullLog "启动（PID $PID，启动方式 $LaunchMode，版本 $version）。"
    $mutexName = 'TradingAgents-CloudPull-' + [Environment]::UserName
    if ($isWindowsHost) {
        $mutexName = 'Local\TradingAgents-CloudPull-' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    }
    $mutex = [Threading.Mutex]::new($false, $mutexName)
    try { $ownsMutex = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
    if ($ownsMutex) {
        [void][IO.Directory]::CreateDirectory($runtime)
        $lockPath = Join-Path $runtime 'instance.lock'
        try {
            # Windows Local mutexes are scoped to a session. Hold a write handle
            # as well so two sessions for this user cannot own the same runtime.
            $instanceLock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate,
                [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
        }
        catch [IO.IOException] {
            $ioError = $_.Exception
            if ($ioError.InnerException -is [IO.IOException]) { $ioError = $ioError.InnerException }
            if (($ioError.HResult -band 65535) -notin @(11, 32, 33)) { throw }
        }
    }
    if (-not $instanceLock) {
        Write-PullLog "退出（PID $PID，原因 已有实例在运行，退出码 2，运行 $([Math]::Round($clock.Elapsed.TotalSeconds, 1)) 秒）。"
        exit 2
    }

    $currentProcess = Get-Process -Id $PID
    try {
        $started = $currentProcess.StartTime.ToUniversalTime()
        $startTicks = Get-CloudProcessStartTicks $currentProcess
    }
    finally { $currentProcess.Dispose() }
    $lockRecord = [ordered]@{
        pid = $PID
        start_ticks = $startTicks
        started_at = $started.ToString('o')
        launch_mode = $LaunchMode
        version = $version
    }
    $lockBytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $lockRecord -Compress))
    $instanceLock.SetLength(0)
    $instanceLock.Write($lockBytes, 0, $lockBytes.Length)
    $instanceLock.Flush()

    $previous = Read-CloudState
    $state = [ordered]@{
        last_ok = $previous.last_ok
        last_error = $previous.last_error
        last_error_reason = $previous.last_error_reason
        fails = [int]$previous.fails
        tunnel_pid = $null
        tunnel_start_ticks = $null
        puller_pid = $PID
        puller_start_ticks = $startTicks
        heartbeat_at = (Get-BeijingTime).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')
        clean_exit = $false
        last_exit_reason = $previous.last_exit_reason
        last_exit_code = $previous.last_exit_code
        last_exit_at = $previous.last_exit_at
        restart_count = [long]$previous.restart_count
    }
    if ($previous.clean_exit -eq $false) {
        $signal = Read-CloudConsoleExit $previous
        $state.restart_count++
        $state.last_exit_reason = 'abnormal（推测：控制台被关闭/进程被终止）'
        $state.last_exit_code = $null
        $state.last_exit_at = $null
        $detail = ''
        if ($signal) {
            $state.last_exit_at = $signal.last_exit_at
            $detail = "，控制台事件 $($signal.last_exit_reason)"
        }
        Write-PullLog "上次异常退出（上次 PID $($previous.puller_pid)，上次心跳 $($previous.heartbeat_at)$detail）。"
    }
    Save-PullState
    if ($isWindowsHost) {
        try { $consoleHandler = Initialize-CloudConsoleHandler }
        catch { Write-PullLog '无法注册 Windows 控制台信号处理程序。' }
    }

    if (& $stopRequested) {
        $exitReason = 'stop_requested'
        return
    }
    $config = Get-CloudConfig $ConfigPath
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($config.OutputPath))
    $nextHeartbeat = $clock.ElapsedMilliseconds + 60000
    $nextWindowCheck = 0
    $nextAction = 0
    $nextTokenCheck = 0
    $tunnelDeadline = 0
    $backoffIndex = 0
    $stableSince = $null
    $pullFailures = 0
    if (-not $BaseUrl) { $endpoint = [uri]("http://127.0.0.1:$($config.LocalPort)/") }
    else { $endpoint = $BaseUrl }

    if (-not $BaseUrl) {
        try { $trackingReader = New-CloudTrackingReader } catch { Write-PullLog '动态标的暂不可用，继续拉取配置中的代码。' }
    }
    while ($true) {
        if (& $stopRequested) { $exitReason = 'stop_requested'; break }
        $now = $clock.ElapsedMilliseconds
        if ($now -ge $nextHeartbeat) {
            $state.heartbeat_at = (Get-BeijingTime).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')
            $nextHeartbeat += 60000
            if ($nextHeartbeat -le $now) { $nextHeartbeat = $now + 60000 }
            Save-PullState
        }
        if ($now -lt $nextWindowCheck) { Start-Sleep -Milliseconds 250; continue }
        if (-not $BaseUrl -and -not (Test-CloudPullWindow)) {
            Close-PullTunnel
            if ($Once) { $exitReason = 'outside_pull_window'; Write-Host '当前在拉取窗口外。'; break }
            $nextAction = 0
            $backoffIndex = 0
            $stableSince = $null
            $pullFailures = 0
            $nextWindowCheck = $now + 30000
            continue
        }
        if ($tunnel -and $tunnel.Process.HasExited) {
            Set-PullError 'SSH 隧道进程已退出'
            if ($Once) { $exitCode = 1; break }
            Set-ReconnectDelay
            continue
        }
        $wait = [Math]::Max($nextAction, $nextTokenCheck) - $now
        if ($wait -gt 0) {
            Start-Sleep -Milliseconds ([int][Math]::Min(250, $wait))
            continue
        }

        try { $token = Read-CloudToken $config.TokenPath }
        catch {
            Set-PullError $_.Exception.Message
            Close-PullTunnel
            $stableSince = $null
            if ($Once) { $exitCode = 1; break }
            $nextTokenCheck = $clock.ElapsedMilliseconds + 60000
            continue
        }
        $nextTokenCheck = 0
        if (-not $BaseUrl -and (-not $tunnel -or $tunnelDeadline -gt 0)) {
            if (Test-CloudLocalPort $config.LocalPort) {
                # 现有监听端口直接请求，由 HTTP 校验是否可复用。
                $tunnelDeadline = 0
            }
            else {
                if (-not $tunnel) {
                    try {
                        $tunnel = Start-CloudTunnel $config
                        $state.tunnel_pid = $tunnel.Process.Id
                        $state.tunnel_start_ticks = $tunnel.Process.StartTime.ToUniversalTime().Ticks
                        Save-PullState
                        Write-PullLog "已启动 SSH 隧道（PID $($state.tunnel_pid)）。"
                        $tunnelDeadline = $clock.ElapsedMilliseconds + 5000
                    }
                    catch { Set-PullError 'SSH 隧道启动失败，请检查 OpenSSH、路径和 Windows Job Object' }
                }
                if ($tunnel -and $clock.ElapsedMilliseconds -lt $tunnelDeadline) {
                    $nextAction = $clock.ElapsedMilliseconds + 250
                    continue
                }
                if ($tunnel) { Set-PullError 'SSH 本地转发端口未就绪' }
                if ($Once) { $exitCode = 1; break }
                Set-ReconnectDelay
                continue
            }
        }

        if (-not $BaseUrl -and -not (Test-CloudPullWindow)) { continue }
        $start = $clock.ElapsedMilliseconds
        $pulledAt = (Get-BeijingTime).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')
        $nextAction = $start + 5000
        $pullFailed = $false
        try {
            $requestCodes = $config.Codes
            if ($trackingReader -and $clock.ElapsedMilliseconds -ge $fixedCodesUntil) {
                try {
                    Update-CloudTrackingReader $trackingReader $clock.ElapsedMilliseconds
                    $requestCodes = @(Get-CloudTrackedSymbols $config.Codes $trackingReader.values['trade-plans'] $trackingReader.values['trade-monitor'] (Get-BeijingTime))
                } catch { $requestCodes = $config.Codes }
            }
            try {
                $json = Invoke-CloudSnapshotRequest $endpoint $requestCodes $token $stopRequested
                $snapshot = ConvertTo-CloudSnapshot $json $pulledAt $requestCodes
            } catch [OperationCanceledException] { throw } catch {
                if (($requestCodes -join ',') -ceq ($config.Codes -join ',')) { throw }
                $fixedCodesUntil = $clock.ElapsedMilliseconds + 60000
                Write-PullLog '动态代码请求失败，临时使用原配置列表。'
                $requestCodes = $config.Codes
                $pulledAt = (Get-BeijingTime).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')
                $json = Invoke-CloudSnapshotRequest $endpoint $requestCodes $token $stopRequested
                $snapshot = ConvertTo-CloudSnapshot $json $pulledAt $requestCodes
            }
            if (& $stopRequested) { $exitReason = 'stop_requested'; break }
            try { Write-CloudAtomicFile $config.OutputPath $snapshot }
            catch { throw '快照原子写入失败' }
            if (-not $state.last_ok -or $state.fails) { Write-PullLog '快照写入成功。' }
            $state.last_ok = $pulledAt
            $state.fails = 0
            Save-PullState
        }
        catch [OperationCanceledException] {
            $exitReason = 'stop_requested'
            break
        }
        catch {
            $pullFailed = $true
            Set-PullError $_.Exception.Message
            if ($Once) { $exitCode = 1 }
        }
        finally { $token = $null; $json = $null }
        if ($Once) { break }
        if ($pullFailed) {
            $stableSince = $null
            $pullFailures++
            if ($pullFailures -ge 3) { Set-ReconnectDelay }
        }
        else {
            $pullFailures = 0
            if ($null -eq $stableSince) { $stableSince = $start }
            if ($start - $stableSince -ge 60000) { $backoffIndex = 0 }
        }
    }
}
catch {
    if ($state) { Set-PullError '拉取器运行异常，请检查配置及本地目录权限' }
    else {
        Write-PullLog "退出（PID $PID，原因 initialization_error，退出码 1，运行 $([Math]::Round($clock.Elapsed.TotalSeconds, 1)) 秒）。"
        [Console]::Error.WriteLine($_.Exception.Message)
    }
    $exitCode = 1
}
finally {
    try {
        try { Close-PullTunnel }
        catch {
            $exitCode = 1
            Write-PullLog '关闭 SSH 隧道时发生异常。'
        }
        if ($state) {
            if ($exitCode -ne 0) { $exitReason = 'error' }
            $state.puller_pid = $null
            $state.puller_start_ticks = $null
            $state.clean_exit = $true
            $state.last_exit_reason = $exitReason
            $state.last_exit_code = $exitCode
            $state.last_exit_at = (Get-BeijingTime).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')
            Save-PullState
            Write-PullLog "退出（PID $PID，原因 $exitReason，退出码 $exitCode，运行 $([Math]::Round($clock.Elapsed.TotalSeconds, 1)) 秒）。"
        }
    }
    finally {
        if ($trackingReader) { $trackingReader.client.Dispose() }
        if ($consoleHandler) { $consoleHandler.Dispose() }
        if ($instanceLock) { $instanceLock.Dispose() }
        if ($ownsMutex) { $mutex.ReleaseMutex() }
        if ($mutex) { $mutex.Dispose() }
    }
}
exit $exitCode
