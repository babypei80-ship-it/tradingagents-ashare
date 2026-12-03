param(
    [ValidateRange(1, 65535)]
    [int]$Port = 8787,
    [string]$Desktop = [Environment]::GetFolderPath('Desktop')
)

$Root = $PSScriptRoot
if ($PSVersionTable.PSVersion.Major -ge 6 -and $IsWindows -eq $false) {
    [Console]::Error.WriteLine('创建桌面快捷方式需要 Windows。')
    exit 1
}

try {
    $launchScript = Join-Path $Root 'launch-webui.ps1'
    $stopScript = Join-Path $Root 'stop-webui.ps1'
    foreach ($scriptPath in @($launchScript, $stopScript)) {
        if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf -ErrorAction Stop)) {
            throw "找不到 $scriptPath，请先运行 install.ps1。"
        }
    }
    if (-not $Desktop -or -not (Test-Path -LiteralPath $Desktop -PathType Container -ErrorAction Stop)) {
        throw '找不到桌面目录，请用 -Desktop 指定已有目录。'
    }
    $Desktop = (Resolve-Path -LiteralPath $Desktop -ErrorAction Stop).ProviderPath

    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path -LiteralPath $powershell -PathType Leaf -ErrorAction Stop)) {
        throw '找不到 Windows PowerShell。'
    }
    $shell = New-Object -ComObject WScript.Shell -ErrorAction Stop
    $entries = @(
        @{ Name = 'TradingAgents 量化工作流.lnk'; Script = $launchScript; Description = '启动 TradingAgents 本地量化工作流' },
        @{ Name = '关闭 TradingAgents.lnk'; Script = $stopScript; Description = '关闭 TradingAgents 本地网页服务' }
    )
    foreach ($entry in $entries) {
        $linkPath = Join-Path $Desktop $entry.Name
        $existed = Test-Path -LiteralPath $linkPath -PathType Leaf -ErrorAction Stop
        $link = $shell.CreateShortcut($linkPath)
        $link.TargetPath = $powershell
        $link.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$($entry.Script)`" -Port $Port"
        $link.WorkingDirectory = $Root
        $link.Description = $entry.Description
        $link.IconLocation = "$powershell,0"
        $link.Save()
        if ($existed) {
            Write-Host "已覆盖快捷方式：$linkPath"
        }
        else {
            Write-Host "已创建快捷方式：$linkPath"
        }
    }
    exit 0
}
catch {
    [Console]::Error.WriteLine("创建桌面快捷方式失败：$($_.Exception.Message)")
    exit 1
}
