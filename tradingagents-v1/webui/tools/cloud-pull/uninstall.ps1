param([string]$ConfigPath, [switch]$RemoveData)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$name = 'TradingAgents-CloudPull'
$runtime = Get-CloudRuntimeDirectory
$startup = Get-CloudStartupFile
if ($RemoveData) { $config = Get-CloudConfig $ConfigPath }
if ($env:OS -ne 'Windows_NT') { throw '卸载须在 Windows 运行。' }
& (Join-Path $PSScriptRoot 'stop.ps1')
if ([IO.File]::Exists($startup)) { [IO.File]::Delete($startup) }
$task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if ($task) { Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false }

if ($RemoveData) {
    $snapshotPath = $config.OutputPath
    $protected = @($config.ConfigPath, $config.TokenPath, $config.KeyPath, $config.KnownHostsPath)
    foreach ($path in $protected) {
        if ($snapshotPath -eq $path) { throw '快照路径与配置或凭据文件重合，已跳过数据清理。' }
    }
    $paths = @($snapshotPath, (Join-Path $runtime 'state.json'),
        (Join-Path $runtime 'console-exit.json'), (Join-Path $runtime 'instance.lock'))
    $logDirectory = Join-Path $runtime 'logs'
    if ([IO.Directory]::Exists($logDirectory)) {
        $paths += Get-ChildItem -LiteralPath $logDirectory -File -Filter 'cloud-pull-*.log' |
            Where-Object { $_.Name -match '^cloud-pull-[0-9]{8}\.log$' } | Select-Object -ExpandProperty FullName
    }
    foreach ($path in $paths) {
        if ($path -notin $protected -and [IO.File]::Exists($path)) { [IO.File]::Delete($path) }
    }
    foreach ($dir in @($logDirectory, [IO.Path]::GetDirectoryName($snapshotPath), $runtime)) {
        if ([IO.Directory]::Exists($dir) -and -not [IO.Directory]::GetFileSystemEntries($dir).Length) {
            [IO.Directory]::Delete($dir)
        }
    }
    Write-Host '已清理快照、状态与日志。'
}
Write-Host '已卸载登录启动项。保留配置、token、私钥和 known_hosts。'
