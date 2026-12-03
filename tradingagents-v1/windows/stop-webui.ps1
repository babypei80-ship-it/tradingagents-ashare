param(
    [ValidateRange(1, 65535)]
    [int]$Port = 8787,
    [switch]$Quiet
)

$Root = $PSScriptRoot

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
    $timeoutSeconds = 5
    if ($Failure) {
        $icon = 16
        $timeoutSeconds = 0
    }
    try {
        $shell = New-Object -ComObject WScript.Shell -ErrorAction Stop
        [void]$shell.Popup($Message, $timeoutSeconds, $title, $icon)
        return
    }
    catch {
    }

    if (-not $Failure) {
        return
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

function ConvertFrom-NetstatListener {
    param([string[]]$Lines, [int]$Port)

    foreach ($line in $Lines) {
        if ($line -match "^\s*TCP\s+127\.0\.0\.1:${Port}\s+\S+\s+LISTENING\s+([1-9][0-9]*)\s*$") {
            [int]$Matches[1]
        }
    }
}

function Get-WebUIListener {
    param([int]$Port)

    if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
        try {
            # 无匹配时此命令也可能报错，交给 netstat 再确认。
            Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop |
                Where-Object { $_.LocalAddress -eq '127.0.0.1' } |
                Select-Object -ExpandProperty OwningProcess -Unique
            return
        }
        catch {
        }
    }

    $netstat = Get-Command netstat -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $lines = & $netstat.Source -ano 2>$null
    if ($LASTEXITCODE -ne 0) {
        throw 'netstat 执行失败。'
    }
    ConvertFrom-NetstatListener -Lines $lines -Port $Port | Select-Object -Unique
}

function Get-NodeCommandLine {
    param([int]$ProcessId)

    $filter = "ProcessId = $ProcessId"
    if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) {
        try {
            $process = Get-CimInstance -ClassName Win32_Process -Filter $filter -ErrorAction Stop
            if ($process.CommandLine) {
                return $process.CommandLine
            }
        }
        catch {
        }
    }
    if (Get-Command Get-WmiObject -ErrorAction SilentlyContinue) {
        $process = Get-WmiObject -Class Win32_Process -Filter $filter -ErrorAction Stop
        return $process.CommandLine
    }
}

function Test-WebUIServerCommandLine {
    param([string]$CommandLine, [string]$ServerPath)

    # start-webui.ps1 把服务脚本作为 node 的第一个参数传入。
    if ($CommandLine -notmatch '^\s*(?:"[^"]+"|[^\s"]+)\s+(?:"([^"]+)"|([^\s"]+))(?=\s|$)') {
        return $false
    }
    $serverArgument = $Matches[1]
    if (-not $serverArgument) {
        $serverArgument = $Matches[2]
    }

    try {
        $separator = [System.IO.Path]::DirectorySeparatorChar
        $argument = $serverArgument.Replace([char]'/', $separator).Replace([char]'\', $separator)
        $expected = $ServerPath.Replace([char]'/', $separator).Replace([char]'\', $separator)
        # Windows 的盘符相对路径和单反斜杠路径都依赖当前目录。
        if ($separator -eq [char]'\') {
            if ($argument -notmatch '^(?:[a-z]:\\|\\\\)') {
                return $false
            }
        }
        elseif (-not [System.IO.Path]::IsPathRooted($argument)) {
            return $false
        }
        return [string]::Equals(
            [System.IO.Path]::GetFullPath($argument),
            [System.IO.Path]::GetFullPath($expected),
            [System.StringComparison]::OrdinalIgnoreCase
        )
    }
    catch {
        return $false
    }
}

$messages = [System.Collections.Generic.List[string]]::new()
$exitCode = 1
Write-LauncherLog "检查端口 $Port 的网页服务是否可关闭。"
try {
    $listeners = @(Get-WebUIListener -Port $Port)
    if ($listeners.Count -eq 0) {
        $messages.Add('网页服务未在运行。')
        $exitCode = 0
    }
    else {
        $server = Join-Path $Root 'webui\server.mjs'
        foreach ($processId in $listeners) {
            $process = $null
            try {
                $process = Get-Process -Id $processId -ErrorAction Stop
                if ($process.ProcessName -ine 'node') {
                    $messages.Add("端口被其他程序占用（进程名 $($process.ProcessName)，PID $processId），未结束。")
                    continue
                }
                # 保留进程句柄直至操作完成，避免 PID 被重用时误结束新进程。
                [void]$process.Handle
                $commandLine = Get-NodeCommandLine -ProcessId $processId
                if (-not (Test-WebUIServerCommandLine -CommandLine $commandLine -ServerPath $server)) {
                    $messages.Add("无法确认 Node 进程（PID $processId）属于本安装目录，未结束。")
                    continue
                }
                if (-not $process.HasExited) {
                    Stop-Process -InputObject $process -Force -ErrorAction Stop
                    [void]$process.WaitForExit(2000)
                }
            }
            catch {
                $messages.Add("无法核对或结束 PID $processId，请检查进程是否仍在运行及当前权限。")
            }
            finally {
                if ($process) {
                    $process.Dispose()
                }
            }
        }

        if (@(Get-WebUIListener -Port $Port).Count -eq 0) {
            $messages.Add("端口 $Port 已释放，网页服务已关闭。")
            $exitCode = 0
        }
        else {
            $messages.Add("端口 $Port 仍在监听。")
        }
    }
}
catch {
    $messages.Add("无法查询端口 $Port 的监听进程，请检查 Get-NetTCPConnection 或 netstat 是否可用。")
}

foreach ($message in $messages) {
    Write-Host $message
    Write-LauncherLog $message
}
if (-not $Quiet) {
    Show-LauncherMessage -Message ($messages -join [Environment]::NewLine) -Failure:($exitCode -ne 0)
}
exit $exitCode
