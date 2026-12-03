$ErrorActionPreference = 'Stop'
$folder = Split-Path -Parent $PSScriptRoot
$windows = Join-Path $folder '../../../windows'
$files = @(Get-ChildItem -LiteralPath $folder -Recurse -Filter '*.ps1' -File)
$files += Get-Item -LiteralPath (Join-Path $windows 'start-webui.ps1')
$files += Get-Item -LiteralPath (Join-Path $windows 'stop-webui.ps1')
foreach ($file in $files) {
    $bytes = [IO.File]::ReadAllBytes($file.FullName)
    if ($bytes.Length -lt 3 -or $bytes[0] -ne 239 -or $bytes[1] -ne 187 -or $bytes[2] -ne 191) {
        throw "缺少 UTF-8 BOM：$($file.Name)"
    }
    $source = [Text.UTF8Encoding]::new($false, $true).GetString($bytes, 3, $bytes.Length - 3)
    if ($source -match '(?<!\r)\n|\r(?!\n)' -or -not $source.EndsWith("`r`n")) {
        throw "含非 CRLF 换行：$($file.Name)"
    }
    $tokens = $null
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
    if ($errors) { throw "PowerShell 解析失败：$($file.Name) $errors" }
    $unsupported = $tokens | Where-Object {
        $_.Kind.ToString() -in @('QuestionQuestion', 'QuestionQuestionEquals', 'AndAnd', 'OrOr', 'QuestionMark', 'Clean')
    }
    if ($unsupported) { throw "发现 PS6+ 语法：$($file.Name) $unsupported" }
    foreach ($command in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] }, $true)) {
        $name = $command.GetCommandName()
        $params = $command.CommandElements | Where-Object { $_ -is [Management.Automation.Language.CommandParameterAst] } |
            Select-Object -ExpandProperty ParameterName
        if ('SkipHttpErrorCheck' -in $params -or
            ($name -in @('ForEach-Object', '%') -and 'Parallel' -in $params) -or
            ($name -eq 'ConvertFrom-Json' -and 'AsHashtable' -in $params) -or
            ($name -in @('Invoke-WebRequest','iwr','wget','curl') -and 'UseBasicParsing' -notin $params)) {
            throw "发现不兼容的命令参数：$($file.Name)"
        }
    }
}
Write-Host "PowerShell 解析、PS5.1 语法筛查及 BOM + CRLF：$($files.Count) 个文件通过"

$launcher = Join-Path $folder 'launcher.vbs'
$bytes = [IO.File]::ReadAllBytes($launcher)
if ($bytes.Length -lt 4 -or $bytes[0] -ne 255 -or $bytes[1] -ne 254) {
    throw 'launcher.vbs 缺少 UTF-16LE BOM'
}
$launcherSource = [Text.UnicodeEncoding]::new($false, $true, $true).GetString($bytes, 2, $bytes.Length - 2)
if ($launcherSource -match '(?<!\r)\n|\r(?!\n)' -or -not $launcherSource.EndsWith("`r`n")) {
    throw 'launcher.vbs 含非 CRLF 换行'
}
$install = Join-Path $folder 'install.ps1'
$installAst = [Management.Automation.Language.Parser]::ParseFile($install, [ref]$null, [ref]$null)
$bootstrap = $installAst.Find({
    param($node)
    $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$startupSource'
}, $true)
if ($bootstrap.Extent.Text -match '(?<!\r)\n|\r(?!\n)' -or
    [IO.File]::ReadAllText($install) -notmatch '\[IO\.File\]::WriteAllText\(\$startup, \$startupSource \+ .*\[Text\.Encoding\]::Unicode\)') {
    throw '启动项生成器须以 UTF-16LE BOM + CRLF 写入'
}
Write-Host 'VBScript 编码：launcher.vbs 字节及启动项生成器通过'

# Compile the C# callback without registering the native Windows API.
$main = [IO.File]::ReadAllText((Join-Path $folder 'cloud-pull.ps1'))
$definition = [regex]::Match($main, "(?s)Add-Type -TypeDefinition @'\r\n(.*?)\r\n'@")
if (-not $definition.Success) { throw '未找到供编译检查的控制台回调' }
Add-Type -TypeDefinition $definition.Groups[1].Value
Write-Host '控制台回调 C# 编译通过'

. (Join-Path $folder 'snapshot.ps1')
$pending = [Threading.ManualResetEvent]::new($false)
$clock = [Diagnostics.Stopwatch]::StartNew()
try {
    try {
        Wait-CloudHttpOperation $pending $clock { $clock.ElapsedMilliseconds -ge 100 }
        throw 'HTTP 等待未响应停止请求'
    }
    catch [OperationCanceledException] {
        if ($clock.ElapsedMilliseconds -ge 2000) { throw 'HTTP 等待响应停止超时' }
    }
}
finally { $pending.Dispose() }
Write-Host '离线 HTTP 等待响应停止请求'

$stopScript = Join-Path $windows 'stop-webui.ps1'
$stopAst = [Management.Automation.Language.Parser]::ParseFile($stopScript, [ref]$null, [ref]$null)
$notification = $stopAst.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Show-LauncherMessage'
}, $false)
$guard = $stopAst.Find({
    param($node)
    $node -is [Management.Automation.Language.IfStatementAst] -and $node.Clauses[0].Item1.Extent.Text -eq '-not $Quiet'
}, $true)
& {
    . ([scriptblock]::Create($notification.Extent.Text))
    $calls = [System.Collections.Generic.List[string]]::new()
    function New-Object {
        param([string]$ComObject, [string]$ErrorAction)
        if ($ComObject -ne 'WScript.Shell' -or $script:popupUnavailable) { throw 'COM 不可用' }
        $mockShell = [pscustomobject]@{ Calls = $calls }
        $mockShell | Add-Member -MemberType ScriptMethod -Name Popup -Value {
            param($Message, $Seconds, $Title, $Icon)
            $this.Calls.Add("$Seconds/$Icon/$Message")
        }
        return $mockShell
    }
    function Add-Type {
        $calls.Add('MessageBox fallback')
        throw '测试替身'
    }
    $script:popupUnavailable = $false
    $messages = @('网页服务未在运行。', '端口 8787 已释放，网页服务已关闭。')
    $exitCode = 0
    $showResult = [scriptblock]::Create($guard.Extent.Text)
    foreach ($message in $messages) {
        Show-LauncherMessage -Message $message
    }
    $Quiet = $true
    & $showResult
    $script:popupUnavailable = $true
    $Quiet = $false
    & $showResult
    if (($calls -join '|') -ne (($messages | ForEach-Object { "5/64/$_" }) -join '|')) {
        throw '停止提示未正确使用限时弹窗，或在静默及 COM 不可用时尝试弹窗'
    }
}
Write-Host 'WebUI 停止提示：未运行、成功关闭、静默及 COM 不可用场景通过'

. (Join-Path $folder 'common.ps1')
if ([TimeZoneInfo]::Local.GetUtcOffset([DateTime]::UtcNow) -eq [TimeSpan]::FromHours(8)) {
    throw '测试须在非 +08:00 本机时区运行'
}
$cases = [ordered]@{
    '2026-12-01T09:14:59+08:00' = $false
    '2026-12-01T09:15:00+08:00' = $true
    '2026-12-01T11:35:59+08:00' = $true
    '2026-12-01T11:36:00+08:00' = $false
    '2026-12-01T12:54:59+08:00' = $false
    '2026-12-01T12:55:00+08:00' = $true
    '2026-12-01T15:05:59+08:00' = $true
    '2026-12-01T15:06:00+08:00' = $false
    '2026-12-05T09:15:00+08:00' = $false
    '2026-12-06T12:55:00+08:00' = $false
    '2026-11-30T20:15:00-05:00' = $true
    '2026-12-04T20:15:00-05:00' = $false
}
foreach ($case in $cases.GetEnumerator()) {
    $instant = [DateTimeOffset]::Parse($case.Key)
    foreach ($representation in @($instant, $instant.ToLocalTime(), $instant.ToUniversalTime())) {
        if ((Test-CloudPullWindow $representation) -ne $case.Value) { throw "拉取窗口计算错误：$representation" }
    }
}
Write-Host "北京时间窗口：$($cases.Count) 个场景通过，每个以原始时区、本机时区、UTC 核对"
