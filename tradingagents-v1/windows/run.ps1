function Test-NoModelUsage {
    param([object[]]$Arguments)

    foreach ($argument in $Arguments) {
        if ([string]::IsNullOrEmpty($argument) -or $argument -clike '* *') {
            return $false
        }
    }

    $safeCommands = @('--version', '--help', '-h', 'sync status', 'sync off', 'sessions')
    if ($safeCommands -ccontains ($Arguments -join ' ')) {
        return $true
    }
    if ($Arguments.Count -eq 2 -and $Arguments[0] -ceq 'key') {
        return $true
    }
    if ($Arguments.Count -in @(3, 4) -and
        $Arguments[0] -ceq 'sessions' -and $Arguments[1] -ceq 'delete' -and
        $Arguments[2] -cnotlike '-*' -and
        ($Arguments.Count -eq 3 -or $Arguments[3] -ceq '--yes')) {
        return $true
    }
    return $false
}

$Root = $PSScriptRoot
$Main = Join-Path $Root 'repo/dist/cli/main.js'

$ErrorActionPreference = 'Continue'
$PSNativeCommandUseErrorActionPreference = $false
try {
    if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue)) {
        throw '找不到 Node.js，请先准备 Node.js 22 或更高版本。'
    }
    $nodeVersion = & node -p "process.versions.node.split('.')[0]"
    $nodeExitCode = $LASTEXITCODE
    if ($nodeExitCode -ne 0) {
        throw "读取 Node.js 版本失败（退出码 $nodeExitCode）。"
    }
    $nodeMajor = 0
    if (-not [int]::TryParse([string]$nodeVersion, [ref]$nodeMajor) -or $nodeMajor -lt 22) {
        throw '需要 Node.js 22 或更高版本。'
    }
    if (-not (Test-Path -LiteralPath $Main -PathType Leaf -ErrorAction Stop)) {
        throw "找不到构建产物：$Main。请先运行 install.ps1。"
    }

    if (-not (Test-NoModelUsage -Arguments $args) -and $env:TA_ALLOW_MODEL -ne '1') {
        [Console]::Error.WriteLine('该用法会调用大模型、扣 Tauric AI 额度，或不在放行清单内。确认后先设 $env:TA_ALLOW_MODEL=''1'' 再运行。')
        exit 3
    }

    $config = Join-Path $Root 'config'
    if (-not (Test-Path -LiteralPath $config -PathType Container -ErrorAction Stop)) {
        [void][System.IO.Directory]::CreateDirectory($config)
    }
    $env:TRADINGAGENTS_HOME = $config
    $env:TRADINGAGENTS_NO_UPDATE_CHECK = '1'
    $env:TRADINGAGENTS_SYNC = 'off'

    if ($null -eq $env:TA_AKSHARE_PYTHON) {
        $parent = Split-Path $Root -Parent
        if ($parent) {
            $venvPython = Join-Path $parent '.venv/Scripts/python.exe'
            if (Test-Path -LiteralPath $venvPython -PathType Leaf -ErrorAction SilentlyContinue) {
                $env:TA_AKSHARE_PYTHON = $venvPython
            }
        }
    }
    if ($null -eq $env:INVEST_MODE) {
        $env:INVEST_MODE = 'local'
    }

    $variables = @(
        'TAURIC_API_KEY'
        'OPENAI_API_KEY'
        'ANTHROPIC_API_KEY'
        'GEMINI_API_KEY'
        'DEEPSEEK_API_KEY'
        'OPENROUTER_API_KEY'
        'TRADINGAGENTS_MODEL'
        'TRADINGAGENTS_BASE_URL'
        'TRADINGAGENTS_MODEL_API_KEY'
    )
    foreach ($variable in $variables) {
        Remove-Item "Env:$variable" -ErrorAction SilentlyContinue
    }
}
catch {
    [Console]::Error.WriteLine("启动失败：$($_.Exception.Message)")
    exit 1
}

& node $Main @args
exit $LASTEXITCODE
