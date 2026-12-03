param(
    [ValidateRange(1, 65535)]
    [int]$Port = 8787,
    [switch]$NoOpen,
    [ValidateRange(1, [int]::MaxValue)]
    [int]$TimeoutSeconds = 30,
    [ValidateNotNullOrEmpty()]
    [string]$InvestRoot,
    [ValidateNotNullOrEmpty()]
    [string]$Vipdoc,
    [string]$AlertConfig = ''
)

$Root = $PSScriptRoot
$url = "http://127.0.0.1:$Port/"

function Write-LauncherLog {
    param([string]$Message)

    try {
        $directory = Join-Path $Root 'webui\data'
        [void][System.IO.Directory]::CreateDirectory($directory)
        $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message" + [Environment]::NewLine
        [System.IO.File]::AppendAllText((Join-Path $directory 'launcher.log'), $line, [System.Text.Encoding]::UTF8)
    }
    catch {
        # 日志写入失败时仍继续执行。
    }
}

function Show-LauncherMessage {
    param([string]$Message, [switch]$Failure)

    $title = 'TradingAgents 量化工作流'
    $icon = 64
    if ($Failure) {
        $icon = 16
    }
    try {
        $shell = New-Object -ComObject WScript.Shell -ErrorAction Stop
        [void]$shell.Popup($Message, 0, $title, $icon)
        return
    }
    catch {
    }

    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        [void][System.Windows.Forms.MessageBox]::Show(
            $Message, $title, [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]$icon
        )
        return
    }
    catch {
    }

    [Console]::Error.WriteLine($Message)
}

function Get-WebUIHealth {
    param([int]$Port, [int]$TimeoutMilliseconds = 2000)

    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    $request = $null
    $response = $null
    try {
        $request = [System.Net.WebRequest]::Create("http://127.0.0.1:$Port/api/health")
        $request.Proxy = $null
        $request.AllowAutoRedirect = $false
        $request.Timeout = $TimeoutMilliseconds
        $response = $request.GetResponse()
        if ([int]$response.StatusCode -ne 200) {
            return $null
        }

        $remaining = $TimeoutMilliseconds - $timer.ElapsedMilliseconds
        if ($remaining -le 0) {
            return $null
        }
        $reader = [System.IO.StreamReader]::new($response.GetResponseStream())
        # 健康检查只有少量 JSON，限制读取大小和时间。
        $buffer = [char[]]::new(4097)
        $read = $reader.ReadBlockAsync($buffer, 0, $buffer.Length)
        if (-not $read.Wait([int]$remaining) -or $read.Result -eq $buffer.Length) {
            return $null
        }
        $json = [string]::new($buffer, 0, $read.Result)
        if (-not $json.TrimStart().StartsWith('{')) {
            return $null
        }
        $health = $json | ConvertFrom-Json -ErrorAction Stop
        if ($health.ok -is [bool] -and $health.ok) {
            return $health
        }
        return $null
    }
    catch {
        return $null
    }
    finally {
        if ($request) {
            $request.Abort()
        }
        if ($response) {
            $response.Dispose()
        }
    }
}

function Get-ListeningProcessId {
    param([int]$Port)

    foreach ($line in (netstat.exe -ano -p tcp)) {
        if ($line -match "^\s*TCP\s+(?:127\.0\.0\.1|0\.0\.0\.0):${Port}\s+\S+\s+LISTENING\s+(\d+)\s*$") {
            return [int]$Matches[1]
        }
    }
}

function Quote-PathArgument {
    param([string]$Path)

    # Start-Process 传递一整行参数，闭合引号前的反斜杠需要加倍。
    return '"' + ($Path -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}

function Find-Chrome {
    if ($PSVersionTable.PSVersion.Major -ge 6 -and $IsWindows -eq $false) {
        return
    }

    foreach ($hive in @('HKCU:\', 'HKLM:\')) {
        $keyPath = Join-Path $hive 'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe'
        $key = Get-Item -LiteralPath $keyPath -ErrorAction SilentlyContinue
        if ($key) {
            $chrome = ([string]$key.GetValue('')).Trim('"')
            if ($chrome -and (Test-Path -LiteralPath $chrome -PathType Leaf -ErrorAction SilentlyContinue)) {
                return $chrome
            }
        }
    }

    foreach ($directory in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
        if ($directory) {
            $chrome = Join-Path $directory 'Google\Chrome\Application\chrome.exe'
            if (Test-Path -LiteralPath $chrome -PathType Leaf -ErrorAction SilentlyContinue) {
                return $chrome
            }
        }
    }
}

$failureMessage = '无法检查网页服务。'
try {
    Write-LauncherLog "检查端口 $Port 的网页服务。"
    $health = Get-WebUIHealth -Port $Port
    if ($health) {
        Write-LauncherLog "网页服务已在端口 $Port 运行。"
    }
    else {
        $ownerId = Get-ListeningProcessId -Port $Port
        if ($null -ne $ownerId) {
            $failureMessage = "端口 $Port 被其他程序（PID $ownerId）占用。可用 -Port 改端口，并重新生成快捷方式。"
            throw $failureMessage
        }

        $failureMessage = '找不到 start-webui.ps1 或 webui\server.mjs，请先运行 install.ps1。'
        $startScript = Join-Path $Root 'start-webui.ps1'
        $server = Join-Path $Root 'webui\server.mjs'
        if (-not (Test-Path -LiteralPath $startScript -PathType Leaf -ErrorAction Stop) -or
            -not (Test-Path -LiteralPath $server -PathType Leaf -ErrorAction Stop)) {
            throw $failureMessage
        }

        $failureMessage = '无法启动网页服务进程，请检查 PowerShell 和安装目录。'
        $powershell = (Get-Process -Id $PID -ErrorAction Stop).Path
        $arguments = "-NoProfile -ExecutionPolicy Bypass -File $(Quote-PathArgument $startScript) -Port $Port -NoBrowser"
        foreach ($name in @('InvestRoot', 'Vipdoc', 'AlertConfig')) {
            if ($PSBoundParameters[$name]) {
                $arguments += " -$name $(Quote-PathArgument $PSBoundParameters[$name])"
            }
        }
        $processOptions = @{
            FilePath = $powershell
            ArgumentList = $arguments
            WorkingDirectory = $Root
            PassThru = $true
            ErrorAction = 'Stop'
        }
        if ($PSVersionTable.PSVersion.Major -lt 6 -or $IsWindows) {
            $processOptions.WindowStyle = 'Hidden'
        }

        Write-LauncherLog "启动网页服务，端口 $Port。"
        Remove-Item Env:TA_ALLOW_MODEL -ErrorAction SilentlyContinue
        $timer = [System.Diagnostics.Stopwatch]::StartNew()
        $process = Start-Process @processOptions
        try {
            $timeoutMilliseconds = [long]$TimeoutSeconds * 1000
            while ($true) {
                $failureMessage = "${TimeoutSeconds} 秒内未能启动网页服务，请查看 webui\data\launcher.log。"
                $remaining = $timeoutMilliseconds - $timer.ElapsedMilliseconds
                if ($remaining -le 0) {
                    throw $failureMessage
                }
                if ($process.HasExited) {
                    $failureMessage = "网页服务进程提前退出（退出码 $($process.ExitCode)）。请确认 Node.js 版本至少为 22，并检查端口 $Port 是否被占用。"
                    throw $failureMessage
                }
                $health = Get-WebUIHealth -Port $Port -TimeoutMilliseconds ([Math]::Min(2000, $remaining))
                if ($health) {
                    break
                }
                $remaining = $timeoutMilliseconds - $timer.ElapsedMilliseconds
                if ($remaining -gt 0) {
                    Start-Sleep -Milliseconds ([Math]::Min(500, $remaining))
                }
            }
        }
        finally {
            $process.Dispose()
        }
        Write-LauncherLog "网页服务已在端口 $Port 就绪。"
    }

    if (-not ($health.features -ccontains 'spider-dashboard')) {
        $failureMessage = "端口 $Port 上运行的是旧版网页服务，请先双击『关闭 TradingAgents』再启动新版。"
        throw $failureMessage
    }

    if (-not $NoOpen) {
        $failureMessage = "无法打开浏览器，请在浏览器中访问 $url"
        $chrome = Find-Chrome
        Remove-Item Env:TA_ALLOW_MODEL -ErrorAction SilentlyContinue
        if ($chrome) {
            try {
                Start-Process -FilePath $chrome -ArgumentList "--app=$url" -ErrorAction Stop
                Write-LauncherLog '已请求打开 Chrome 应用窗口。'
                exit 0
            }
            catch {
                Write-LauncherLog 'Chrome 应用窗口启动失败，尝试默认浏览器。'
            }
        }
        Start-Process -FilePath $url -ErrorAction Stop
        Write-LauncherLog '已请求打开默认浏览器。'
    }
    exit 0
}
catch {
    Write-LauncherLog $failureMessage
    Show-LauncherMessage -Message $failureMessage -Failure
    exit 1
}
