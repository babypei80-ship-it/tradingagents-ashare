param([string]$ConfigPath)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$config = Get-CloudConfig $ConfigPath
$state = Read-CloudState
$lockRecord = Read-CloudInstanceLock
$signal = Read-CloudConsoleExit $state
$taskState = '未注册'
$taskInfo = $null
$taskResult = $null
$puller = Get-CloudOwnedProcess $state.puller_pid $state.puller_start_ticks 'puller'
if (-not $puller) { $puller = Get-CloudOwnedProcess $lockRecord.pid $lockRecord.start_ticks 'puller' }
$ssh = $null
if ($env:OS -eq 'Windows_NT') {
    $task = Get-ScheduledTask -TaskName 'TradingAgents-CloudPull' -TaskPath '\' -ErrorAction SilentlyContinue
    if ($task) {
        $taskState = [string]$task.State
        $taskInfo = Get-ScheduledTaskInfo -TaskName $task.TaskName -TaskPath $task.TaskPath -ErrorAction SilentlyContinue
        if ($taskInfo) { $taskResult = '0x{0:X8}' -f ([long]$taskInfo.LastTaskResult -band 4294967295L) }
    }
    if ((-not $task -or $task.State -eq 'Disabled') -and [IO.File]::Exists((Get-CloudStartupFile))) {
        $taskState += '（当前用户启动项已配置）'
    }
    $ssh = Get-CloudOwnedProcess $state.tunnel_pid $state.tunnel_start_ticks 'ssh' $state.puller_pid
}
else { $taskState = '未验证（需 Windows）' }
$exitRecord = $state
if ($signal) { $exitRecord = $signal }
$pullerId = $puller.Id
$sshId = $ssh.Id
if ($puller) { $puller.Dispose() }
if ($ssh) { $ssh.Dispose() }

$now = Get-BeijingTime
$modified = $null
$age = $null
if ([IO.File]::Exists($config.OutputPath)) {
    $writeTime = [IO.File]::GetLastWriteTimeUtc($config.OutputPath)
    $modified = (Get-BeijingTime ([DateTimeOffset]$writeTime)).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')
    $age = [Math]::Round([Math]::Max(0, ($now.UtcDateTime - $writeTime).TotalSeconds), 1)
}
[pscustomobject][ordered]@{
    '计划任务' = $taskState
    'LastRunTime' = $taskInfo.LastRunTime
    'LastTaskResult' = $taskResult
    'NumberOfMissedRuns' = $taskInfo.NumberOfMissedRuns
    '拉取进程 PID（运行中）' = $pullerId
    '实例锁文件' = (Join-Path (Get-CloudRuntimeDirectory) 'instance.lock')
    '实例锁记录 PID' = $lockRecord.pid
    '实例锁记录启动时间（UTC）' = $lockRecord.started_at
    '实例锁记录启动方式' = $lockRecord.launch_mode
    '实例锁记录版本' = $lockRecord.version
    '停止请求' = (Test-CloudStopRequested (Get-CloudStopPath))
    '上次退出原因' = $exitRecord.last_exit_reason
    '上次退出码' = $exitRecord.last_exit_code
    '上次退出时间' = $exitRecord.last_exit_at
    '上次心跳' = $state.heartbeat_at
    '累计异常重启次数' = [long]$state.restart_count
    '隧道 PID（运行中）' = $sshId
    '隧道 PID（状态记录）' = $state.tunnel_pid
    '上次成功' = $state.last_ok
    '上次失败' = $state.last_error
    '失败原因' = $state.last_error_reason
    '连续失败次数' = [int]$state.fails
    '快照路径' = $config.OutputPath
    '快照修改时间' = $modified
    '快照年龄（秒）' = $age
    '北京时间' = $now.ToString('yyyy-MM-dd HH:mm:ss zzz')
    '当前在拉取窗口' = (Test-CloudPullWindow $now)
} | Format-List
