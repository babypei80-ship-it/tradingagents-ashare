param(
    [ValidateRange(1, 65535)]
    [int]$Port = 8787,
    [switch]$NoBrowser,
    [ValidateNotNullOrEmpty()]
    [string]$InvestRoot = (Split-Path -Parent $PSScriptRoot),
    [ValidateNotNullOrEmpty()]
    [string]$Vipdoc = (Join-Path (Split-Path -Parent $InvestRoot) 'tdx-data\vipdoc'),
    [string]$AlertConfig = ''
)

$Root = $PSScriptRoot
$server = Join-Path $Root 'webui\server.mjs'
$ErrorActionPreference = 'Continue'
$PSNativeCommandUseErrorActionPreference = $false

try {
    if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue)) {
        throw '找不到 Node.js，请先准备 Node.js 22 或更高版本。'
    }
    $nodeVersion = & node -p "process.versions.node.split('.')[0]"
    $nodeMajor = 0
    if ($LASTEXITCODE -ne 0 -or -not [int]::TryParse([string]$nodeVersion, [ref]$nodeMajor) -or $nodeMajor -lt 22) {
        throw '需要 Node.js 22 或更高版本。'
    }
    if (-not (Test-Path -LiteralPath $server -PathType Leaf -ErrorAction Stop)) {
        throw "找不到网页服务：$server。请先运行 install.ps1。"
    }

    if (-not (Test-Path -LiteralPath $InvestRoot -PathType Container -ErrorAction SilentlyContinue)) {
        throw "投资数据目录不存在：$InvestRoot。请用 -InvestRoot 指定现有目录。"
    }
    if (-not (Test-Path -LiteralPath $Vipdoc -PathType Container -ErrorAction SilentlyContinue)) {
        Write-Warning "通达信日线目录不存在：$Vipdoc。网页仍可启动，页面将显示无本地日线。"
    }
    if (-not $AlertConfig) {
        $AlertConfig = Join-Path $Root 'webui\config\alerts.json'
    }
    if (-not (Test-Path -LiteralPath $AlertConfig -PathType Leaf -ErrorAction SilentlyContinue)) {
        throw "提醒配置文件不存在：$AlertConfig。请用 -AlertConfig 指定现有文件。"
    }
    $env:TA_INVEST_ROOT = $InvestRoot
    $env:TA_TDX_VIPDOC = $Vipdoc
    $env:TA_ALERT_CONFIG = $AlertConfig

    $config = Join-Path $Root 'config'
    if (-not (Test-Path -LiteralPath $config -PathType Container -ErrorAction Stop)) {
        [void][System.IO.Directory]::CreateDirectory($config)
    }
    $env:TRADINGAGENTS_HOME = $config
    if ($null -eq $env:TA_AKSHARE_PYTHON) {
        $parent = Split-Path $Root -Parent
        if ($parent) {
            $venvPython = Join-Path $parent '.venv\Scripts\python.exe'
            if (Test-Path -LiteralPath $venvPython -PathType Leaf -ErrorAction SilentlyContinue) {
                $env:TA_AKSHARE_PYTHON = $venvPython
            }
        }
    }
    if ($null -eq $env:INVEST_MODE) {
        $env:INVEST_MODE = 'local'
    }
    $env:TRADINGAGENTS_NO_UPDATE_CHECK = '1'
    $env:TRADINGAGENTS_SYNC = 'off'
    Remove-Item Env:TA_ALLOW_MODEL -ErrorAction SilentlyContinue

    if (-not $env:TA_QUOTES_CLOUD_SNAPSHOT -and $env:LOCALAPPDATA) {
        try {
            $snapshotPath = Join-Path $env:LOCALAPPDATA 'TradingAgents/cloud-snapshot/snapshot-latest.json'
            $cloudCommon = Join-Path $Root 'webui/tools/cloud-pull/common.ps1'
            if (Test-Path -LiteralPath $cloudCommon -PathType Leaf) {
                . $cloudCommon
                $cloudConfigPath = Get-CloudConfigPath
                $snapshotPath = Get-CloudSnapshotPath $cloudConfigPath (Read-CloudConfigFile $cloudConfigPath)
            }
            if (Test-Path -LiteralPath (Split-Path -Parent $snapshotPath) -PathType Container) {
                $env:TA_QUOTES_CLOUD_SNAPSHOT = $snapshotPath
            }
        }
        catch { Write-Warning '无法读取云端快照配置，请检查拉取器配置文件。' }
    }
    if ($env:TA_QUOTES_CLOUD_SNAPSHOT) { Write-Host '云端快照：已启用' }
    else { Write-Host '云端快照：未启用' }

    if (-not $NoBrowser) {
        Start-Process "http://127.0.0.1:$Port/"
    }
}
catch {
    [Console]::Error.WriteLine("网页服务启动失败：$($_.Exception.Message)")
    exit 1
}

& node $server --port $Port
exit $LASTEXITCODE
