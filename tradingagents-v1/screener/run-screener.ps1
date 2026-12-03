# Forward all CLI options and preserve Python status through the logging pipeline.
if (-not $env:TA_TDX_VIPDOC -and -not $env:TA_TDX_DIR) {
    $installRoot = Split-Path $PSScriptRoot -Parent
    $mirror = Join-Path (Split-Path (Split-Path $installRoot -Parent) -Parent) 'tdx-data\vipdoc'
    if (Test-Path -LiteralPath $mirror -PathType Container) { $env:TA_TDX_VIPDOC = $mirror }
}
$python = $env:TA_SCREENER_PYTHON
if ([string]::IsNullOrWhiteSpace($python)) {
    $python = $env:TA_AKSHARE_PYTHON
}
if ([string]::IsNullOrWhiteSpace($python)) {
    $installRoot = Split-Path $PSScriptRoot -Parent
    $parent = Split-Path $installRoot -Parent
    $python = 'python'
    if ($parent) {
        $venvPython = Join-Path $parent '.venv\Scripts\python.exe'
        if (Test-Path -LiteralPath $venvPython -PathType Leaf) {
            $python = $venvPython
        }
    }
}

$output = Join-Path $PSScriptRoot 'output'
$logPath = Join-Path $output 'screener.log'
$previousEncoding = [Console]::OutputEncoding
$previousPythonEncoding = $env:PYTHONIOENCODING
$encoding = New-Object System.Text.UTF8Encoding($false)
$log = $null
try {
    [void][System.IO.Directory]::CreateDirectory($output)
    $log = New-Object System.IO.StreamWriter($logPath, $true, $encoding)
    [Console]::OutputEncoding = $encoding
    $env:PYTHONIOENCODING = 'utf-8'
    $ErrorActionPreference = 'Continue'
    $LASTEXITCODE = 1
    & $python (Join-Path $PSScriptRoot 'screener.py') @args 2>&1 | ForEach-Object {
        $line = [string]$_
        $log.WriteLine($line)
        Write-Host $line
    }
    $exitCode = $LASTEXITCODE
    exit $exitCode
}
catch {
    [Console]::Error.WriteLine("选股启动失败：$($_.Exception.Message)")
    exit 1
}
finally {
    if ($null -ne $log) {
        $log.Dispose()
    }
    [Console]::OutputEncoding = $previousEncoding
    $env:PYTHONIOENCODING = $previousPythonEncoding
}
