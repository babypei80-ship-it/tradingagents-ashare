$ErrorActionPreference = 'Stop'
$main = Join-Path (Split-Path -Parent $PSScriptRoot) 'cloud-pull.ps1'
$errors = $null
$parsed = [Management.Automation.Language.Parser]::ParseFile($main, [ref]$null, [ref]$errors)
if ($errors) { throw $errors[0] }
foreach ($name in 'Get-CloudTrackedSymbols','Update-CloudTrackingReader','New-CloudTrackingReader') {
    $definition = $parsed.Find({ param($node)
        $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name
    }, $true)
    . ([scriptblock]::Create($definition.Extent.Text))
}
$fixed = @('510300.SH','000601.SZ')
$today = [DateTimeOffset]::Parse('2026-12-01T09:30:00+08:00')
$later = $today.AddMinutes(5)
$reader = New-CloudTrackingReader
$counts = @{ 'trade-plans' = 0; 'trade-monitor' = 0 }
$plans = @{ validOn = '2026-12-01'; items = @(
    @{code = '600601'; state = 'planned'; shares = 6000}
    @{code = '000601'; state = 'planned'}
    @{code = '000603'; state = 'expired'}
    @{code = '000604&token'; state = 'planned'}
) }
$mon = @{ observations = @(
    @{code = '300001'; status = 'open'; referencePrice = 30; stop = 27}
    @{code = '300002'; status = 'closed'}
    @{code = '300003'; status = 'open'; reviewRequired = $true}
) }
$pending = [Threading.Tasks.TaskCompletionSource[string]]::new()
$request = { param($key)
    $counts[$key]++
    if ($key -eq 'trade-plans') { return $pending.Task }
    return [Threading.Tasks.Task]::FromResult(($mon | ConvertTo-Json -Depth 4 -Compress))
}
try {
    Update-CloudTrackingReader $reader 0 $request
    $watch = @(Get-CloudTrackedSymbols $fixed $reader.values['trade-plans'] $reader.values['trade-monitor'] $today)
    if (($watch -join ',') -cne '510300.SH,000601.SZ') { throw 'A pending read delayed or changed fixed codes' }
    Update-CloudTrackingReader $reader 5000 $request
    if ($reader.values['trade-monitor'].observations[0].PSObject.Properties['referencePrice']) { throw 'Retained paper price' }
    $pending.SetResult(($plans | ConvertTo-Json -Depth 4 -Compress))
    Update-CloudTrackingReader $reader 10000 $request
    $watch = @(Get-CloudTrackedSymbols $fixed $reader.values['trade-plans'] $reader.values['trade-monitor'] $today)
    if (($watch -join ',') -cne '510300.SH,000601.SZ,300001.SZ,300003.SZ,600601.SH') { throw "Incorrect union: $watch" }
    if ($reader.values['trade-plans'].items[0].PSObject.Properties['shares']) { throw 'Retained position size' }
    $late = @(Get-CloudTrackedSymbols $fixed $reader.values['trade-plans'] $reader.values['trade-monitor'] $later)
    if (($late -join ',') -cne '510300.SH,000601.SZ,300001.SZ,300003.SZ,600601.SH,000603.SZ') { throw 'Shadow quotes missing at 09:35' }
    $last = @(Get-CloudTrackedSymbols $fixed $plans $mon $today.AddSeconds(899))
    if ($last -notcontains '000603.SZ') { throw 'Premature end to shadow quote subscription' }
    $ended = @(Get-CloudTrackedSymbols $fixed $plans $mon $today.AddMinutes(15))
    if (($ended -join ',') -cne '510300.SH,000601.SZ,300001.SZ,300003.SZ') { throw 'Shadow candidate retained at 09:45' }
    $nextDay = @(Get-CloudTrackedSymbols $fixed $reader.values['trade-plans'] $null $today.AddDays(1))
    if ($nextDay.Count -ne 2) { throw 'Plan from previous day used' }
    if ($counts['trade-plans'] -ne 1 -or $counts['trade-monitor'] -ne 1) { throw 'Exceeded cache rate' }
    Update-CloudTrackingReader $reader 61000 { throw 'webui temporarily offline' }
    if (-not $reader.values['trade-monitor']) { throw 'Temporary error discarded valid cache' }
    Update-CloudTrackingReader $reader 310100 { throw 'webui offline' }
    if ($reader.values.Count) { throw 'Used an unbounded stale cache' }
    $many = 1..60 | ForEach-Object { '60{0:D4}.SH' -f $_ }
    $capped = @(Get-CloudTrackedSymbols $many[0..48] $plans $mon $today)
    if ($capped.Count -ne 50 -or $capped[49] -ne '300001.SZ') { throw 'Fixed-code priority or 50-symbol limit failed' }
    $branch = $parsed.Find({ param($node)
        $node -is [Management.Automation.Language.TryStatementAst] -and
        $node.Body.Statements[0].Extent.Text -like '$json = Invoke-CloudSnapshotRequest*'
    }, $true)
    if (-not $branch) { throw 'Cloud fallback branch missing' }
    $calls = [Collections.Generic.List[string]]::new()
    function Invoke-CloudSnapshotRequest {
        param($Uri, $Codes, $Token, $StopRequested)
        $calls.Add(($Codes -join ','))
        if ($Codes -contains '300001.SZ') { throw 'Unsupported dynamic symbol' }
        'sample'
    }
    function ConvertTo-CloudSnapshot { param($Json, $Pulled, $Codes) return $Codes -join ',' }
    function Write-PullLog { param($Message) }
    function Get-BeijingTime { $today }
    $requestCodes = $watch
    $config = @{ Codes = $fixed }; $clock = [Diagnostics.Stopwatch]::StartNew(); $fixedCodesUntil = 0
    . ([scriptblock]::Create($branch.Extent.Text))
    if ($calls.Count -ne 2 -or $snapshot -ne ($fixed -join ',') -or $fixedCodesUntil -lt 60000) {
        throw 'A rejected dynamic quote did not recover the original configured request'
    }
    Write-Output 'PASS fixed list, nonblocking reads, independent endpoints, projection, A-share validation, priority, cap, clock, cache and offline behavior'
} finally { $reader.client.Dispose() }
