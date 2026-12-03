$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$name = 'TradingAgents-CloudPull'
$isWindowsHost = $env:OS -eq 'Windows_NT'
$stopPath = Get-CloudStopPath
$before = Read-CloudState
$lockRecord = Read-CloudInstanceLock
Write-CloudAtomicFile $stopPath ('stop:' + [guid]::NewGuid().ToString('N'))
$grace = [Diagnostics.Stopwatch]::StartNew()

$task = $null
if ($isWindowsHost) {
    $task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
    if ($task -and $task.State -ne 'Disabled') {
        # Prevent legacy triggers from launching a process without stop-file support.
        Disable-ScheduledTask -TaskName $name -TaskPath '\' | Out-Null
    }
}

$after = Read-CloudState
$pullers = @{}
try {
    foreach ($identity in @(
        @{ Id = $before.puller_pid; Ticks = $before.puller_start_ticks }
        @{ Id = $after.puller_pid; Ticks = $after.puller_start_ticks }
        @{ Id = $lockRecord.pid; Ticks = $lockRecord.start_ticks }
    )) {
        if (-not $identity.Id -or $pullers.ContainsKey([int]$identity.Id)) { continue }
        $process = Get-CloudOwnedProcess $identity.Id $identity.Ticks 'puller'
        if ($process) { $pullers[$process.Id] = $process }
    }
    if ($isWindowsHost) {
        # An older process may have started just before registration was disabled
        # and may not yet have recorded its PID.
        $pattern = Get-CloudPullerCommandPattern
        $main = Join-Path $PSScriptRoot 'cloud-pull.ps1'
        $oldAction = $task.Actions | Where-Object {
            $_.Execute -match '(?i)(?:^|[\\/])(?:powershell|pwsh)\.exe$' -and
            ('"' + $_.Execute + '" ' + $_.Arguments) -match $pattern
        } | Select-Object -First 1
        $candidates = Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'"
        foreach ($candidate in $candidates) {
            $id = [int]$candidate.ProcessId
            if ($id -eq $PID -or $pullers.ContainsKey($id) -or $candidate.CommandLine -notmatch $pattern) { continue }
            $isCurrentScript = $candidate.CommandLine -match ('(?i)\s-File\s+(?:"{0}"|{0})(?:\s|$)' -f [regex]::Escape($main))
            $isOldAction = $oldAction -and $candidate.CommandLine.EndsWith(' ' + $oldAction.Arguments, [StringComparison]::OrdinalIgnoreCase)
            if (-not ($isCurrentScript -or $isOldAction)) { continue }
            # Compare the process creation time with the CIM observation
            # before verifying its identity again.
            $found = Get-Process -Id $id -ErrorAction SilentlyContinue
            if (-not $found) { continue }
            try {
                $ticks = $found.StartTime.ToUniversalTime().Ticks
                if ([Math]::Abs($ticks - $candidate.CreationDate.ToUniversalTime().Ticks) -ge [TimeSpan]::TicksPerMillisecond) { continue }
                $process = Get-CloudOwnedProcess $id $ticks 'puller'
                if ($process) { $pullers[$id] = $process }
            }
            catch [InvalidOperationException] { }
            finally { $found.Dispose() }
        }
    }

    foreach ($process in $pullers.Values) {
        $remaining = [int][Math]::Max(0, 2000 - $grace.ElapsedMilliseconds)
        if ($process.WaitForExit($remaining)) { continue }
        Write-Warning "拉取器 PID $($process.Id) 未及时响应停止请求，正在结束进程。"
        try { $process.Kill() }
        catch [InvalidOperationException] { if (-not $process.HasExited) { throw } }
        if (-not $process.WaitForExit(5000)) { throw '拉取器尚未退出。' }
    }

    if ($isWindowsHost) {
        foreach ($record in @($before, $after, (Read-CloudState))) {
            if (-not $record.tunnel_pid -or -not $record.puller_pid) { continue }
            $ssh = Get-CloudOwnedProcess $record.tunnel_pid $record.tunnel_start_ticks 'ssh' $record.puller_pid
            if (-not $ssh) { continue }
            try {
                try { $ssh.Kill() }
                catch [InvalidOperationException] { if (-not $ssh.HasExited) { throw } }
                if (-not $ssh.WaitForExit(5000)) { throw 'SSH 尚未退出。' }
            }
            finally { $ssh.Dispose() }
        }
    }
}
finally {
    foreach ($process in $pullers.Values) { $process.Dispose() }
    if ($task) {
        # Let wscript return the child's exit code before stopping leftover instances.
        if ($pullers.Count) { Start-Sleep -Milliseconds 250 }
        Stop-ScheduledTask -TaskName $name -TaskPath '\'
    }
}

Write-Host '已请求停止拉取器。重新运行 install.ps1 -StartNow 可恢复。'
