param([string]$FixtureDirectory)

$ErrorActionPreference = 'Stop'
$folder = Split-Path -Parent $PSScriptRoot
. (Join-Path $folder 'common.ps1')
. (Join-Path $folder 'snapshot.ps1')
$valid = [IO.File]::ReadAllText((Join-Path $FixtureDirectory 'response.json'))
$config = Get-CloudConfig (Join-Path $FixtureDirectory 'config.json')
$time = '2026-12-01T13:26:54.701+08:00'
$snapshot = ConvertTo-CloudSnapshot $valid $time $config.Codes
Write-CloudAtomicFile $config.OutputPath 'old content'
Write-CloudAtomicFile $config.OutputPath $snapshot
if ([IO.File]::ReadAllText($config.OutputPath) -cne $snapshot) { throw '原子替换失败' }

$invalidCases = @(
    @{ Json = $valid.Replace('"age_ms":458', '"age_ms":5000'); Reason = '数据过旧' }
    @{ Json = $valid.Substring(0, $valid.Length - 10); Reason = '响应 JSON 无法解析' }
    @{ Json = '{"fetched_at":"2026-12-01T13:26:54.752+08:00","cache_hit":false,"age_ms":12,"data":{}}'; Reason = 'data 为空' }
)
foreach ($case in $invalidCases) {
    $reason = $null
    try { [void](ConvertTo-CloudSnapshot $case.Json $time $config.Codes) }
    catch { $reason = $_.Exception.Message }
    if (-not $reason -or -not $reason.Contains($case.Reason)) { throw "快照校验未拒绝：$($case.Reason)" }
}
$null = ConvertTo-CloudSnapshot ($valid.Replace('"age_ms":458', '"age_ms":3000')) $time $config.Codes
$single = ConvertTo-CloudSnapshot $valid $time @('510300.SH')
if ($single -notmatch '"codes": \["510300\.SH"\]') { throw '单只证券代码列表变形' }

$runtime = Get-CloudRuntimeDirectory
$statePath = Join-Path $runtime 'state.json'
Write-CloudAtomicFile $statePath ('{"last_ok":"' + $time + '","fails":0}')
if ((Read-CloudState).last_ok -cne $time) { throw '状态时间偏移未保留' }
Write-Host '离线快照：首次写入、原子替换、3 个非法响应、3000ms 边界、单代码数组及状态时区通过'
