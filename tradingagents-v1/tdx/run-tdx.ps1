# Forward all bridge options unchanged.
$python = $env:TA_TDX_PYTHON
if ([string]::IsNullOrWhiteSpace($python)) {
    $python = $env:TA_AKSHARE_PYTHON
}
if ([string]::IsNullOrWhiteSpace($python)) {
    $installRoot = Split-Path $PSScriptRoot -Parent
    $parent = Split-Path $installRoot -Parent
    $python = 'python'
    if ($parent) {
        $venvPython = Join-Path $parent '.venv/Scripts/python.exe'
        if (Test-Path -LiteralPath $venvPython -PathType Leaf) {
            $python = $venvPython
        }
    }
}

$previousEncoding = [Console]::OutputEncoding
$previousPythonEncoding = $env:PYTHONIOENCODING
try {
    $null = Get-Command -Name $python -CommandType Application -ErrorAction Stop
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $env:PYTHONIOENCODING = 'utf-8'
    $LASTEXITCODE = 1
    & $python -B (Join-Path $PSScriptRoot 'tdx_bridge.py') @args
    exit $LASTEXITCODE
}
catch {
    '{"error":"无法启动通达信桥，请检查 TA_TDX_PYTHON。"}'
    exit 1
}
finally {
    [Console]::OutputEncoding = $previousEncoding
    $env:PYTHONIOENCODING = $previousPythonEncoding
}
