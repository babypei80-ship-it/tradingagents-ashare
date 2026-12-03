$ErrorActionPreference = 'Stop'

# 只读取安装脚本里的哈希函数，避免执行安装入口。
$tokens = $null
$errors = $null
$script = [System.Management.Automation.Language.Parser]::ParseFile(
    (Join-Path $PSScriptRoot 'install.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw "安装脚本解析失败：$($errors[0].Message)" }
foreach ($name in @('Get-GitBlobSha1', 'Get-NormalizedGitBlobSha1')) {
    $definition = $script.Find({
        param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name
    }, $true)
    if ($null -eq $definition) { throw "安装脚本缺少函数 $name。" }
    . ([scriptblock]::Create($definition.Extent.Text))
}

$git = (Get-Command git -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
$encoding = [System.Text.Encoding]::UTF8
[void][System.IO.Directory]::CreateDirectory($temp)
try {
    & $git -C $temp init --quiet --object-format=sha1
    if ($global:LASTEXITCODE -ne 0) { throw '创建临时 Git 仓库失败。' }

    function Get-ReferenceSha1 {
        param([byte[]]$Bytes)
        [System.IO.File]::WriteAllBytes((Join-Path $temp 'reference.dat'), $Bytes)
        $hash = & $git -C $temp hash-object --no-filters -- reference.dat
        if ($global:LASTEXITCODE -ne 0) { throw 'Git 参考哈希计算失败。' }
        return $hash
    }

    $sample = Join-Path $temp 'sample.dat'
    $lf = $encoding.GetBytes("首行`n第二行`n第三`r行")
    $crlf = $encoding.GetBytes("首行`r`n第二行`r`n第三`r行")
    $mixed = $encoding.GetBytes("首行`r`n第二行`n第三`r行")
    $expectedLf = Get-ReferenceSha1 -Bytes $lf
    $expectedCrlf = Get-ReferenceSha1 -Bytes $crlf
    foreach ($case in @(@{ Name = 'LF'; Bytes = $lf }, @{ Name = 'CRLF'; Bytes = $crlf }, @{ Name = '混合'; Bytes = $mixed })) {
        [System.IO.File]::WriteAllBytes($sample, $case.Bytes)
        $raw = Get-ReferenceSha1 -Bytes $case.Bytes
        if ((Get-GitBlobSha1 -Bytes $case.Bytes) -cne $raw) { throw "$($case.Name) 原样哈希不同。" }
        $normalized = @(Get-NormalizedGitBlobSha1 -Path $sample)
        if ($normalized.Count -ne 2 -or $normalized[0] -cne $expectedLf -or $normalized[1] -cne $expectedCrlf) {
            throw "$($case.Name) 的换行归一化哈希不同。"
        }
        Write-Host "$($case.Name) 通过"
    }

    $binary = [byte[]]@(255, 0, 13, 10, 1)
    [System.IO.File]::WriteAllBytes($sample, $binary)
    if ((Get-GitBlobSha1 -Bytes $binary) -cne (Get-ReferenceSha1 -Bytes $binary) -or
        @(Get-NormalizedGitBlobSha1 -Path $sample).Count -ne 0) {
        throw '含 NUL 的二进制应只匹配原样哈希。'
    }
    Write-Host '含 NUL 的二进制通过'
}
finally {
    [System.IO.Directory]::Delete($temp, $true)
}
