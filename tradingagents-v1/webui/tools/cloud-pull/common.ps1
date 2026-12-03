# 由拉取器、安装脚本和 WebUI 启动脚本共享。
function Get-CloudRuntimeDirectory {
    Join-Path $env:LOCALAPPDATA 'TradingAgents/cloud-snapshot'
}

function Get-CloudConfigPath {
    param([string]$Path)
    if ($Path) { return [IO.Path]::GetFullPath($Path) }
    $runtime = Get-CloudRuntimeDirectory
    $selection = Join-Path $runtime 'config-path.txt'
    if ([IO.File]::Exists($selection)) {
        return [IO.Path]::GetFullPath([IO.File]::ReadAllText($selection).Trim())
    }
    Join-Path $runtime 'config.json'
}

function Read-CloudConfigFile {
    param([string]$Path)
    if ([IO.File]::Exists($Path)) {
        try { return ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($Path)) -ErrorAction Stop }
        catch { throw '拉取器配置 JSON 无法读取。' }
    }
    if ($Path -ne (Join-Path (Get-CloudRuntimeDirectory) 'config.json')) {
        throw '找不到指定的拉取器配置文件。'
    }
    return [pscustomobject]@{}
}

function Resolve-CloudPath {
    param([string]$Value, [string]$ConfigPath)
    $expanded = [Environment]::ExpandEnvironmentVariables($Value)
    if (-not [IO.Path]::IsPathRooted($expanded)) {
        $expanded = Join-Path (Split-Path -Parent $ConfigPath) $expanded
    }
    [IO.Path]::GetFullPath($expanded)
}

function Get-CloudSnapshotPath {
    param([string]$ConfigPath, $Config)
    if ($Config.OutputPath) { return Resolve-CloudPath $Config.OutputPath $ConfigPath }
    Join-Path (Get-CloudRuntimeDirectory) 'snapshot-latest.json'
}

function Get-CloudConfig {
    param([string]$Path)
    $Path = Get-CloudConfigPath $Path
    $file = Read-CloudConfigFile $Path
    $defaults = @{
        Codes = @('600519.SH','000001.SZ','510300.SH','510500.SH','159915.SZ')
        SshHost = 'your-snapshot-host.example.com'
        SshUser = 'snapshot'
        SshPort = 22
        LocalPort = 18765
        RemotePort = 18765
        KeyPath = '%USERPROFILE%/.ssh/tdx-snapshot/id_ed25519'
        KnownHostsPath = '%USERPROFILE%/.ssh/tdx-snapshot/known_hosts'
        TokenPath = '%USERPROFILE%/.ssh/tdx-snapshot/snapshot-token'
    }
    foreach ($name in @($defaults.Keys)) {
        if ($null -ne $file.$name) { $defaults[$name] = $file.$name }
    }
    $config = [pscustomobject]$defaults
    $codes = @($config.Codes)
    if ($codes.Count -lt 1 -or $codes.Count -gt 50) { throw 'Codes 必须包含 1–50 个代码。' }
    foreach ($code in $codes) {
        if ($code -isnot [string] -or $code -cnotmatch '\A[0-9]{6}\.(SH|SZ|BJ)\z') {
            throw 'Codes 包含格式无效的证券代码。'
        }
    }
    foreach ($name in 'SshPort','LocalPort','RemotePort') {
        $port = 0
        if (-not [int]::TryParse([string]$config.$name, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
            throw "配置中的 $name 无效。"
        }
        $config.$name = $port
    }
    if ($config.SshUser -notmatch '\A[A-Za-z0-9_][A-Za-z0-9_.-]*\z' -or
        $config.SshHost -notmatch '\A[A-Za-z0-9][A-Za-z0-9.:-]*\z') {
        throw 'SSH 用户或主机格式无效。'
    }
    foreach ($name in 'KeyPath','KnownHostsPath','TokenPath') {
        $config.$name = Resolve-CloudPath $config.$name $Path
    }
    $config | Add-Member -NotePropertyName OutputPath -NotePropertyValue (Get-CloudSnapshotPath $Path $file)
    $protected = @($Path, $config.TokenPath, $config.KeyPath, $config.KnownHostsPath,
        (Join-Path (Get-CloudRuntimeDirectory) 'state.json'),
        (Join-Path (Get-CloudRuntimeDirectory) 'config-path.txt'),
        (Get-CloudStopPath), (Join-Path (Get-CloudRuntimeDirectory) 'instance.lock'),
        (Join-Path (Get-CloudRuntimeDirectory) 'console-exit.json'))
    if ($config.OutputPath -in $protected) { throw '快照路径与配置、状态或凭据文件重合。' }
    $config | Add-Member -NotePropertyName ConfigPath -NotePropertyValue $Path
    $config
}

function Get-BeijingTime {
    param([DateTimeOffset]$Time = [DateTimeOffset]::UtcNow)
    $Time.ToOffset([TimeSpan]::FromHours(8))
}

function Test-CloudPullWindow {
    param([DateTimeOffset]$Time = [DateTimeOffset]::UtcNow)
    $beijing = Get-BeijingTime $Time
    if ($beijing.DayOfWeek -in @('Saturday', 'Sunday')) { return $false }
    $minute = 60 * $beijing.Hour + $beijing.Minute
    return (($minute -ge 555 -and $minute -le 695) -or ($minute -ge 775 -and $minute -le 905))
}

function Write-CloudAtomicFile {
    param([string]$Path, [string]$Text)
    $directory = [IO.Path]::GetDirectoryName($Path)
    $temporary = [IO.Path]::Combine($directory, ('.cloud-pull-' + [guid]::NewGuid().ToString('N') + '.tmp'))
    $temporaryReady = $false
    try {
        for ($attempt = 0; $attempt -le 3; $attempt++) {
            try {
                if (-not $temporaryReady) {
                    [void][IO.Directory]::CreateDirectory($directory)
                    [IO.File]::WriteAllText($temporary, $Text, [Text.UTF8Encoding]::new($false))
                    $temporaryReady = $true
                }
                if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
                else { [IO.File]::Move($temporary, $Path) }
                return
            }
            catch [IO.IOException] {
                if ($attempt -eq 3) { throw }
                Start-Sleep -Milliseconds (100 * ($attempt + 1))
            }
        }
    }
    finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
}

function Read-CloudState {
    $path = Join-Path (Get-CloudRuntimeDirectory) 'state.json'
    try {
        if ([IO.File]::Exists($path)) {
            $saved = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path)) -ErrorAction Stop
            foreach ($name in 'last_ok','last_error','heartbeat_at','last_exit_at') {
                if ($saved.$name -is [DateTime] -or $saved.$name -is [DateTimeOffset]) {
                    $saved.$name = (Get-BeijingTime ([DateTimeOffset]$saved.$name)).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')
                }
            }
            $saved
        }
    }
    catch { Write-Warning '无法读取拉取器状态文件。' }
}

function Get-CloudStartupFile {
    Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)) 'TradingAgents-CloudPull.vbs'
}

function Get-CloudStopPath {
    Join-Path (Get-CloudRuntimeDirectory) 'stop.request'
}

function Test-CloudStopRequested {
    param([string]$Path)
    try {
        $flags = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
        $file = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, $flags)
        try {
            $reader = [IO.StreamReader]::new($file)
            try { return ($reader.ReadToEnd() -notmatch '\Arun:[a-f0-9]{32}\z') }
            finally { $reader.Dispose() }
        }
        finally { $file.Dispose() }
    }
    catch [IO.FileNotFoundException] { return $false }
    catch [IO.DirectoryNotFoundException] { return $false }
}

function Read-CloudInstanceLock {
    $path = Join-Path (Get-CloudRuntimeDirectory) 'instance.lock'
    try {
        $file = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        try {
            $reader = [IO.StreamReader]::new($file)
            try { ConvertFrom-Json -InputObject $reader.ReadToEnd() -ErrorAction Stop }
            finally { $reader.Dispose() }
        }
        finally { $file.Dispose() }
    }
    catch { }
}

function Read-CloudConsoleExit {
    param($State)
    if (-not $State.puller_pid) { return }
    $path = Join-Path (Get-CloudRuntimeDirectory) 'console-exit.json'
    try {
        $record = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path)) -ErrorAction Stop
        if ($record.puller_pid -eq $State.puller_pid -and $record.puller_start_ticks -eq $State.puller_start_ticks) {
            $record
        }
    }
    catch { }
}

function Get-CloudProcessStartTicks {
    param([Diagnostics.Process]$Process)
    if ($env:OS -eq 'Windows_NT') { return $Process.StartTime.ToUniversalTime().Ticks }
    # Linux derives Process.StartTime from the current boot-clock estimate.
    # Use the kernel's stable per-process start counter for offline checks.
    $stat = [IO.File]::ReadAllText("/proc/$($Process.Id)/stat")
    $fields = $stat.Substring($stat.LastIndexOf(')') + 2) -split ' '
    return [long]$fields[19]
}

function Get-CloudOwnedProcess {
    param($ProcessId, $StartTicks, [ValidateSet('puller','ssh')][string]$Kind, [int]$ParentId)
    if (-not $ProcessId -or -not $StartTicks) { return }
    $candidate = $null
    $matched = $false
    try {
        $candidate = Get-Process -Id ([int]$ProcessId) -ErrorAction Stop
        # Open and retain the process handle before comparing identity or terminating it.
        $null = $candidate.Handle
        if ((Get-CloudProcessStartTicks $candidate) -ne [long]$StartTicks) { return }
        if ($env:OS -ne 'Windows_NT') {
            if ($Kind -ne 'puller' -or $candidate.ProcessName -ne 'pwsh') { return }
            $commandLine = [IO.File]::ReadAllText("/proc/$ProcessId/cmdline") -split "`0"
            $fileArg = [Array]::IndexOf($commandLine, '-File')
            if ($fileArg -lt 0 -or $fileArg + 1 -ge $commandLine.Count -or
                [IO.Path]::GetFileName($commandLine[$fileArg + 1]) -ne 'cloud-pull.ps1') { return }
        }
        else {
            $record = Get-CimInstance Win32_Process -Filter "ProcessId = $($candidate.Id)" -ErrorAction Stop
            $owner = Invoke-CimMethod -InputObject $record -MethodName GetOwnerSid -ErrorAction Stop
            if ($owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { return }
            if ($Kind -eq 'puller') {
                if ($candidate.ProcessName -notin @('powershell','pwsh') -or
                    $record.CommandLine -notmatch (Get-CloudPullerCommandPattern)) { return }
            }
            elseif ($candidate.ProcessName -ne 'ssh' -or $record.ParentProcessId -ne $ParentId -or
                $record.CommandLine -notmatch '(?i)(?:^|\s)-L\s+127\.0\.0\.1:' -or
                $record.CommandLine -notmatch '(?i)(?:^|\s)-o\s+ExitOnForwardFailure=yes(?:\s|$)') { return }
        }
        if ($candidate.HasExited) { return }
        $matched = $true
        $candidate
    }
    catch { }
    finally { if ($candidate -and -not $matched) { $candidate.Dispose() } }
}

function Get-CloudPullerCommandPattern {
    # -File is set by the installed launchers. Exclude inline PowerShell commands.
    '(?i)^\s*(?:"[^"]+"|\S+)(?:\s+-(?:NoProfile|NonInteractive|NoLogo|ExecutionPolicy\s+\w+|WindowStyle\s+\w+))*\s+-File\s+(?:"(?:[^"]*[\\/])?cloud-pull\.ps1"|(?:\S*[\\/])?cloud-pull\.ps1)(?:\s|$)'
}
