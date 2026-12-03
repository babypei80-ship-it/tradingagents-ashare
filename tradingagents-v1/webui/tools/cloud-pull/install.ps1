param([string]$ConfigPath, [switch]$StartNow)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$config = Get-CloudConfig $ConfigPath
foreach ($item in @(
    @{ Name = 'token 文件'; Path = $config.TokenPath }
    @{ Name = 'SSH 私钥'; Path = $config.KeyPath }
    @{ Name = 'known_hosts'; Path = $config.KnownHostsPath }
)) {
    if (-not (Test-Path -LiteralPath $item.Path -PathType Leaf)) {
        Write-Warning ('缺少{0}：{1}' -f $item.Name, $item.Path)
    }
}

if ($env:OS -ne 'Windows_NT') { throw '安装须在 Windows 运行。' }

$name = 'TradingAgents-CloudPull'
$launcher = Join-Path $PSScriptRoot 'launcher.vbs'
$wscript = Join-Path $env:WINDIR 'System32/wscript.exe'
$startup = Get-CloudStartupFile
$selection = Join-Path (Get-CloudRuntimeDirectory) 'config-path.txt'
& (Join-Path $PSScriptRoot 'stop.ps1')
Write-CloudAtomicFile $selection $config.ConfigPath

$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$arguments = '//B //NoLogo "{0}" task "{1}"' -f $launcher, $config.ConfigPath
$repetition = '<Repetition><Interval>PT5M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'
$timer = ''
if ($StartNow) {
    # A task registered after logon needs an initial timer for the current session.
    $startAt = [DateTimeOffset]::Now.AddMinutes(5).ToString('yyyy-MM-ddTHH:mm:sszzz')
    $timer = "<TimeTrigger><StartBoundary>$startAt</StartBoundary>$repetition</TimeTrigger>"
}
$exeXml = [Security.SecurityElement]::Escape($wscript)
$argsXml = [Security.SecurityElement]::Escape($arguments)
$dirXml = [Security.SecurityElement]::Escape($PSScriptRoot)
$taskXml = @"
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>$repetition<UserId>$user</UserId></LogonTrigger>
    $timer
  </Triggers>
  <Principals>
    <Principal id="CurrentUser">
      <UserId>$user</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>10</Count></RestartOnFailure>
  </Settings>
  <Actions Context="CurrentUser">
    <Exec><Command>$exeXml</Command><Arguments>$argsXml</Arguments><WorkingDirectory>$dirXml</WorkingDirectory></Exec>
  </Actions>
</Task>
"@

$registered = $false
try {
    Register-ScheduledTask -TaskName $name -TaskPath '\' -Xml $taskXml -Force | Out-Null
    $registered = $true
}
catch {
    Write-Warning '无法注册计划任务，改用当前用户启动文件夹。'
}

if ($registered) {
    if ([IO.File]::Exists($startup)) { [IO.File]::Delete($startup) }
    Write-Host "已注册当前用户登录任务 $name。"
}
else {
    # VBScript string literals use doubled quotes. Run expands variables once,
    # so place literal paths in the bootstrap's private process environment.
    $launcherLiteral = $launcher.Replace('"', '""')
    $configLiteral = $config.ConfigPath.Replace('"', '""')
    $startupSource = @"
Option Explicit
Dim shell, processEnv
Set shell = CreateObject("WScript.Shell")
Set processEnv = shell.Environment("PROCESS")
processEnv("TA_CLOUD_PULL_LAUNCHER") = "$launcherLiteral"
processEnv("TA_CLOUD_PULL_CONFIG") = "$configLiteral"
shell.Run """%WINDIR%\System32\wscript.exe"" //B //NoLogo ""%TA_CLOUD_PULL_LAUNCHER%"" startup ""%TA_CLOUD_PULL_CONFIG%""", 0, False
"@
    [IO.File]::WriteAllText($startup, $startupSource + "`r`n", [Text.Encoding]::Unicode)
    Write-Host "已创建登录启动项 $startup"
}

# Changing the permit also retires any previous startup watchdog still in backoff.
Write-CloudAtomicFile (Get-CloudStopPath) ('run:' + [guid]::NewGuid().ToString('N'))
if ($StartNow) {
    if ($registered) { Start-ScheduledTask -TaskName $name -TaskPath '\' }
    else { Start-Process -FilePath $wscript -ArgumentList ('//B //NoLogo "{0}"' -f $startup) }
}
Write-Host '可运行 status.ps1 查看拉取状态。'
