param(
    [string]$Root = (Join-Path $PSScriptRoot '..'),
    [string[]]$Patch = @(
        (Join-Path $PSScriptRoot '..\patches\0001-a-share-venue-mapping.patch')
        (Join-Path $PSScriptRoot '..\patches\0002-a-share-akshare-data.patch')
        (Join-Path $PSScriptRoot '..\patches\0003-a-share-sentiment-debate.patch')
        (Join-Path $PSScriptRoot '..\patches\0004-a-share-diagnosis-riskguard.patch')
    )
)

$Upstream = 'https://github.com/TauricResearch/TradingAgents.git'
# 上游标签名是 v1.0.1，不存在 1.0.1。
$Tag = 'v1.0.1'
$Commit = '121265d18d467ac717f7af99cb0d669c15d2e73c'

function Invoke-Native {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$FailureMessage,
        [switch]$Probe
    )

    # Git 会把正常进度写入 stderr，PowerShell 5.1 也需要继续读取退出码。
    $ErrorActionPreference = 'Continue'
    $PSNativeCommandUseErrorActionPreference = $false

    if ($Probe) {
        & $FilePath @Arguments 1>$null 2>$null
        return ($global:LASTEXITCODE -eq 0)
    }

    & $FilePath @Arguments
    $exitCode = $global:LASTEXITCODE
    if ($exitCode -ne 0) {
        throw "$FailureMessage（退出码 $exitCode）。"
    }
}

function Get-GitBlobSha1 {
    param([byte[]]$Bytes)

    $length = $Bytes.Length.ToString([System.Globalization.CultureInfo]::InvariantCulture)
    $header = [System.Text.Encoding]::ASCII.GetBytes("blob $length$([char]0)")
    $blob = [byte[]]::new($header.Length + $Bytes.Length)
    [System.Buffer]::BlockCopy($header, 0, $blob, 0, $header.Length)
    [System.Buffer]::BlockCopy($Bytes, 0, $blob, $header.Length, $Bytes.Length)
    $sha1 = [System.Security.Cryptography.SHA1]::Create()
    try {
        [System.BitConverter]::ToString($sha1.ComputeHash($blob)).Replace('-', '').ToLowerInvariant()
    }
    finally {
        $sha1.Dispose()
    }
}

function Get-NormalizedGitBlobSha1 {
    param([string]$Path)

    # 每个字节对应一个字符，只替换换行字节，保留 BOM、中文编码和单独的 CR。
    $encoding = [System.Text.Encoding]::GetEncoding(28591)
    $content = $encoding.GetString([System.IO.File]::ReadAllBytes($Path))
    if ($content.IndexOf([char]0) -ge 0) { return }
    $lf = $content.Replace("`r`n", "`n")
    Get-GitBlobSha1 -Bytes ($encoding.GetBytes($lf))
    Get-GitBlobSha1 -Bytes ($encoding.GetBytes($lf.Replace("`n", "`r`n")))
}

function Install-Patches {
    param([string]$Repo, [string]$Tag, [string[]]$PatchPaths)

    $git = @('-C', $Repo, '-c', 'core.autocrlf=false', '--literal-pathspecs')
    $apply = $git + @('apply', '--whitespace=nowarn')
    $patchNames = @($PatchPaths | ForEach-Object { [System.IO.Path]::GetFileName($_) })
    $checkFailure = '补丁检查失败，工作区可能有别的改动。请先恢复 repo 后重跑。'

    $originalIndex = $env:GIT_INDEX_FILE
    $originalObjects = $env:GIT_OBJECT_DIRECTORY
    $repoObjects = Invoke-Native -FilePath git -Arguments ($git + @('rev-parse', '--git-path', 'objects')) -FailureMessage $checkFailure
    if (-not [System.IO.Path]::IsPathRooted($repoObjects)) {
        $repoObjects = [System.IO.Path]::GetFullPath((Join-Path $Repo $repoObjects))
    }
    $temp = Join-Path ([System.IO.Path]::GetTempPath()) ([System.Guid]::NewGuid().ToString('N'))
    [void][System.IO.Directory]::CreateDirectory($temp)
    try {
        # 临时索引和对象库都放在临时目录，原仓库对象只通过 alternates 读取。
        $tempObjects = Join-Path $temp 'objects'
        $tempInfo = Join-Path $tempObjects 'info'
        [void][System.IO.Directory]::CreateDirectory($tempInfo)
        [System.IO.File]::WriteAllText((Join-Path $tempInfo 'alternates'), "$repoObjects`n", [System.Text.UTF8Encoding]::new($false))
        $env:GIT_INDEX_FILE = Join-Path $temp 'index'
        $env:GIT_OBJECT_DIRECTORY = $tempObjects

        $stackFailure = "补丁无法在 $Tag 上按顺序叠加：$($patchNames[0])"
        Invoke-Native -FilePath git -Arguments ($git + @('read-tree', 'HEAD')) -FailureMessage $stackFailure
        $trees = @(Invoke-Native -FilePath git -Arguments ($git + @('write-tree')) -FailureMessage $stackFailure)
        $pathsByPatch = @{}
        $allPaths = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
        $pathList = Join-Path $temp 'paths'
        for ($index = 0; $index -lt $PatchPaths.Count; $index++) {
            $stackFailure = "补丁无法在 $Tag 上按顺序叠加：$($patchNames[$index])"
            Invoke-Native -FilePath git -Arguments ($apply + @('--cached', '--', $PatchPaths[$index])) -FailureMessage $stackFailure
            $trees += Invoke-Native -FilePath git -Arguments ($git + @('write-tree')) -FailureMessage $stackFailure
            Invoke-Native -FilePath git -Arguments ($git + @('diff', '--name-only', '--no-renames', '-z', "--output=$pathList", $trees[$index], $trees[$index + 1])) -FailureMessage $stackFailure
            $pathsByPatch[$index] = [System.IO.File]::ReadAllText($pathList).Split([char[]]@([char]0), [System.StringSplitOptions]::RemoveEmptyEntries)
            $allPaths.UnionWith($pathsByPatch[$index])
        }

        $matchingPrefixes = [System.Collections.Generic.Dictionary[string, int[]]]::new([System.StringComparer]::Ordinal)
        $commonPrefixes = @(0..$PatchPaths.Count)
        $checkedDirectories = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
        foreach ($path in $allPaths) {
            # git apply --check 可能把上级路径被文件占用误判为目标尚不存在。
            $relativeDirectory = [System.IO.Path]::GetDirectoryName($path)
            while ($relativeDirectory -and $checkedDirectories.Add($relativeDirectory)) {
                $directory = Join-Path $Repo $relativeDirectory
                if (Test-Path -LiteralPath $directory -ErrorAction Stop) {
                    $item = Get-Item -LiteralPath $directory -Force -ErrorAction Stop
                    if (-not $item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
                        throw $checkFailure
                    }
                }
                $relativeDirectory = [System.IO.Path]::GetDirectoryName($relativeDirectory)
            }

            $actual = 'missing'
            $workingPath = Join-Path $Repo $path
            if (Test-Path -LiteralPath $workingPath -ErrorAction Stop) {
                $item = Get-Item -LiteralPath $workingPath -Force -ErrorAction Stop
                if ($item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
                    throw $checkFailure
                }
                $actual = Invoke-Native -FilePath git -Arguments ($git + @('hash-object', '--no-filters', '--', $path)) -FailureMessage $checkFailure
            }

            $normalized = $null
            $matchesForPath = @(for ($prefix = 0; $prefix -lt $trees.Count; $prefix++) {
                $entry = Invoke-Native -FilePath git -Arguments ($git + @('ls-tree', $trees[$prefix], '--', $path)) -FailureMessage $checkFailure
                $expected = 'missing'
                if ($entry -match '^[0-7]+ blob ([0-9a-f]+)\t') {
                    $expected = $Matches[1]
                }
                if ($actual -ceq $expected) {
                    $prefix
                }
                elseif ($actual -cne 'missing' -and $expected -cne 'missing') {
                    if ($null -eq $normalized) {
                        $normalized = @(Get-NormalizedGitBlobSha1 -Path $workingPath)
                    }
                    if ($normalized -ccontains $expected) {
                        $prefix
                    }
                }
            })
            $matchingPrefixes[$path] = $matchesForPath
            $commonPrefixes = @($commonPrefixes | Where-Object { $_ -in $matchesForPath })
        }

        if ($commonPrefixes.Count -eq 0) {
            $appliedNames = @()
            $unappliedNames = @()
            $hasGap = $false
            for ($index = 0; $index -lt $PatchPaths.Count; $index++) {
                $applied = $true
                foreach ($path in $pathsByPatch[$index]) {
                    if (-not ($matchingPrefixes[$path] | Where-Object { $_ -ge ($index + 1) })) {
                        $applied = $false
                        break
                    }
                }
                if ($applied) {
                    $appliedNames += $patchNames[$index]
                    if ($unappliedNames.Count -gt 0) {
                        $hasGap = $true
                    }
                }
                else {
                    $unappliedNames += $patchNames[$index]
                }
            }
            if ($hasGap) {
                throw "补丁存在顺序缺口。已打：$($appliedNames -join '、')。未打或不完整：$($unappliedNames -join '、')。请先恢复 repo 后重跑。"
            }
            throw $checkFailure
        }

        $appliedCount = $commonPrefixes[-1]
        if ($appliedCount -lt $PatchPaths.Count) {
            $pending = Join-Path $temp 'pending.patch'
            Invoke-Native -FilePath git -Arguments ($git + @('diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', "--output=$pending", $trees[$appliedCount], $trees[-1])) -FailureMessage $checkFailure
            Invoke-Native -FilePath git -Arguments ($apply + @('--check', '--', $pending)) -FailureMessage $checkFailure
            Invoke-Native -FilePath git -Arguments ($apply + @('--', $pending)) -FailureMessage '应用补丁失败'
        }
        if ($appliedCount -gt 0) {
            Write-Host "已打过 $($patchNames[0..($appliedCount - 1)] -join '、')，跳过"
        }
        if ($appliedCount -lt $PatchPaths.Count) {
            Write-Host "已补打 $($patchNames[$appliedCount..($PatchPaths.Count - 1)] -join '、')"
        }
    }
    finally {
        $env:GIT_INDEX_FILE = $originalIndex
        $env:GIT_OBJECT_DIRECTORY = $originalObjects
        if (Test-Path -LiteralPath $temp) {
            Get-ChildItem -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object {
                try {
                    $_.Attributes = $_.Attributes -band (-bnot [System.IO.FileAttributes]::ReadOnly)
                } catch {
                }
            }
            try {
                [System.IO.Directory]::Delete($temp, $true)
            } catch {
                Write-Host "临时目录清理失败，可稍后手动删除：$temp"
            }
        }
    }
}

function Write-AKShareStatus {
    param([string]$Root)

    try {
        $python = $env:TA_AKSHARE_PYTHON
        if ($null -eq $python) {
            $python = 'python'
            $parent = Split-Path $Root -Parent -ErrorAction Stop
            if ($parent) {
                $venvPython = Join-Path $parent '.venv/Scripts/python.exe' -ErrorAction Stop
                if (Test-Path -LiteralPath $venvPython -PathType Leaf -ErrorAction Stop) {
                    $python = $venvPython
                }
            }
        }

        $pythonCommand = Get-Command -Name $python -CommandType Application -ErrorAction Stop |
            Select-Object -First 1
        $version = Invoke-Native -FilePath $pythonCommand.Source -Arguments @('-c', 'import akshare, pandas; print(akshare.__version__)') -FailureMessage '读取 AKShare 版本失败' 2>$null
        if ($version) {
            Write-Host "AKShare 版本：$version"
            return
        }
    }
    catch {
        # AKShare 是可选依赖，探测失败时只提示。
    }

    Write-Host '未能检测到可用的 Python 或 AKShare。行情照常可用，A股财务、估值、新闻、中文搜索不可用。可在 invest\.venv 里自行运行 pip install akshare。'
}

try {
    if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue)) {
        throw '找不到 Node.js，请先准备 Node.js 22 或更高版本。'
    }
    $nodeVersion = Invoke-Native -FilePath node -Arguments @('-p', "process.versions.node.split('.')[0]") -FailureMessage '读取 Node.js 版本失败'
    $nodeMajor = 0
    if (-not [int]::TryParse([string]$nodeVersion, [ref]$nodeMajor) -or $nodeMajor -lt 22) {
        throw '需要 Node.js 22 或更高版本。'
    }
    if (-not (Get-Command git -CommandType Application -ErrorAction SilentlyContinue)) {
        throw '找不到 Git，请先安装 Git。'
    }
    # powershell -File 会把逗号分隔的补丁列表作为一个字符串传入。
    $Patch = @(foreach ($part in ($Patch -split ',')) {
        $trimmedPart = $part.Trim()
        if ($trimmedPart.Length -gt 0) {
            $trimmedPart
        }
    })
    if ($Patch.Count -eq 0) {
        throw '请至少指定一个补丁文件。'
    }
    $patchPaths = @(foreach ($patchPath in $Patch) {
        if (-not (Test-Path -LiteralPath $patchPath -PathType Leaf -ErrorAction Stop)) {
            throw "找不到补丁文件：$patchPath"
        }
        (Resolve-Path -LiteralPath $patchPath -ErrorAction Stop).ProviderPath
    })

    $Root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Root)
    if (-not (Test-Path -LiteralPath $Root -PathType Container -ErrorAction Stop)) {
        [void][System.IO.Directory]::CreateDirectory($Root)
    }
    $repo = Join-Path $Root 'repo'
    if (-not (Test-Path -LiteralPath $repo -ErrorAction Stop)) {
        Invoke-Native -FilePath git -Arguments @('-c', 'core.autocrlf=false', 'clone', '--branch', $Tag, '--depth', '1', $Upstream, $repo) -FailureMessage "克隆上游标签 $Tag 失败"
    }
    else {
        $repoState = @(Invoke-Native -FilePath git -Arguments @('-C', $repo, 'rev-parse', '--is-inside-work-tree', '--show-prefix') -FailureMessage "无法检查已有目录的 Git 仓库状态：$repo")
        if ($repoState.Count -lt 1 -or $repoState[0] -cne 'true' -or ($repoState.Count -gt 1 -and $repoState[1] -ne '')) {
            throw "已有目录不是 Git 工作区根目录：$repo"
        }
        $origin = Invoke-Native -FilePath git -Arguments @('-C', $repo, 'remote', 'get-url', 'origin') -FailureMessage "读取 origin 地址失败：$repo"
        $normalizedOrigin = ([string]$origin).TrimEnd('/') -creplace '\.git$', ''
        $normalizedUpstream = $Upstream.TrimEnd('/') -creplace '\.git$', ''
        if ($normalizedOrigin -cne $normalizedUpstream) {
            throw "已有仓库的 origin 与预期地址不符：$Upstream"
        }
    }

    $head = Invoke-Native -FilePath git -Arguments @('-C', $repo, 'rev-parse', 'HEAD') -FailureMessage "读取仓库 HEAD 失败：$repo"
    if ($head -cne $Commit) {
        throw "仓库 HEAD 与 $Tag 的预期提交不符。实际：$head；预期：$Commit"
    }

    Install-Patches -Repo $repo -Tag $Tag -PatchPaths $patchPaths

    $npm = 'npm'
    if ($PSVersionTable.PSVersion.Major -lt 6 -or $IsWindows) {
        $npm = 'npm.cmd'
    }
    if (-not (Get-Command $npm -CommandType Application -ErrorAction SilentlyContinue)) {
        throw "找不到 $npm，请检查 Node.js 是否附带 npm。"
    }
    $cache = Join-Path $Root 'npm-cache'
    Push-Location -LiteralPath $repo -ErrorAction Stop
    try {
        Invoke-Native -FilePath $npm -Arguments @('ci', '--ignore-scripts', '--cache', $cache) -FailureMessage 'npm ci 安装依赖失败'
        Invoke-Native -FilePath $npm -Arguments @('run', 'build') -FailureMessage 'npm run build 构建失败'
    }
    finally {
        Pop-Location -ErrorAction Stop
    }

    $main = Join-Path $repo 'dist/cli/main.js'
    if (-not (Test-Path -LiteralPath $main -PathType Leaf -ErrorAction Stop)) {
        throw "找不到构建产物：$main"
    }

    Write-AKShareStatus -Root $Root

    $sourceRun = Join-Path $PSScriptRoot 'run.ps1'
    $targetRun = Join-Path $Root 'run.ps1'
    $sourceHash = (Get-FileHash -LiteralPath $sourceRun -ErrorAction Stop).Hash
    if (Test-Path -LiteralPath $targetRun -ErrorAction Stop) {
        $targetHash = (Get-FileHash -LiteralPath $targetRun -ErrorAction Stop).Hash
        if ($sourceHash -eq $targetHash) {
            Write-Host 'run.ps1 内容相同，跳过复制。'
        }
        else {
            $timestamp = Get-Date
            $backup = "$targetRun.bak-$($timestamp.ToString('yyyyMMdd-HHmmss'))"
            while (Test-Path -LiteralPath $backup -ErrorAction Stop) {
                $timestamp = $timestamp.AddSeconds(1)
                $backup = "$targetRun.bak-$($timestamp.ToString('yyyyMMdd-HHmmss'))"
            }
            [System.IO.File]::Copy($targetRun, $backup)
            Write-Host "已备份原启动脚本：$backup"
            [System.IO.File]::Copy($sourceRun, $targetRun, $true)
        }
    }
    else {
        [System.IO.File]::Copy($sourceRun, $targetRun)
    }

    $targetAlertConfig = Join-Path $Root 'webui\config\alerts.json'
    function Copy-WebUIFile {
        param([string]$Source, [string]$Target)

        if (Test-Path -LiteralPath $Target -ErrorAction Stop) {
            if ($Target -eq $targetAlertConfig) {
                return
            }
            $sourceHash = (Get-FileHash -LiteralPath $Source -ErrorAction Stop).Hash
            $targetHash = (Get-FileHash -LiteralPath $Target -ErrorAction Stop).Hash
            if ($sourceHash -eq $targetHash) {
                return
            }
            $timestamp = Get-Date
            $backup = "$Target.bak-$($timestamp.ToString('yyyyMMdd-HHmmss'))"
            while (Test-Path -LiteralPath $backup -ErrorAction Stop) {
                $timestamp = $timestamp.AddSeconds(1)
                $backup = "$Target.bak-$($timestamp.ToString('yyyyMMdd-HHmmss'))"
            }
            [System.IO.File]::Copy($Target, $backup)
            Write-Host "已备份原文件：$backup"
        }
        [void][System.IO.Directory]::CreateDirectory((Split-Path $Target -Parent))
        [System.IO.File]::Copy($Source, $Target, $true)
    }

    function Copy-WebUIDirectory {
        param([string]$Source, [string]$Target)

        [void][System.IO.Directory]::CreateDirectory($Target)
        foreach ($item in Get-ChildItem -LiteralPath $Source -Force -ErrorAction Stop) {
            if ($item.Name -in @('data', '.git', '.agents', '.codex', '.aws') -or
                ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
                continue
            }
            $destination = Join-Path $Target $item.Name
            if ($item.PSIsContainer) {
                Copy-WebUIDirectory -Source $item.FullName -Target $destination
            }
            else {
                Copy-WebUIFile -Source $item.FullName -Target $destination
            }
        }
    }

    $sourceWebUI = Join-Path (Split-Path $PSScriptRoot -Parent) 'webui'
    $installWebUI = Test-Path -LiteralPath (Join-Path $sourceWebUI 'server.mjs') -PathType Leaf -ErrorAction Stop
    if ($installWebUI) {
        Copy-WebUIDirectory -Source $sourceWebUI -Target (Join-Path $Root 'webui')
        foreach ($scriptName in @('start-webui.ps1', 'launch-webui.ps1', 'stop-webui.ps1', 'install-shortcut.ps1')) {
            Copy-WebUIFile -Source (Join-Path $PSScriptRoot $scriptName) -Target (Join-Path $Root $scriptName)
        }
    }
    else {
        Write-Host '未找到 webui，跳过'
    }

    $sourceScreener = Join-Path (Split-Path $PSScriptRoot -Parent) 'screener'
    $installScreener = Test-Path -LiteralPath (Join-Path $sourceScreener 'screener.py') -PathType Leaf -ErrorAction Stop
    if ($installScreener) {
        $targetScreener = Join-Path $Root 'screener'
        foreach ($fileName in @('screener.py', 'weights.json', 'README.md', 'run-screener.sh', 'run-screener.ps1', 'test_screener.py')) {
            Copy-WebUIFile -Source (Join-Path $sourceScreener $fileName) -Target (Join-Path $targetScreener $fileName)
        }
        Copy-WebUIDirectory -Source (Join-Path $sourceScreener 'fixtures') -Target (Join-Path $targetScreener 'fixtures')
    }

    $sourceTdx = Join-Path (Split-Path $PSScriptRoot -Parent) 'tdx'
    $installTdx = Test-Path -LiteralPath (Join-Path $sourceTdx 'tdx_bridge.py') -PathType Leaf -ErrorAction Stop
    if ($installTdx) {
        $targetTdx = Join-Path $Root 'tdx'
        foreach ($fileName in @('tdx_bridge.py', 'README.md', 'run-tdx.sh', 'run-tdx.ps1', 'test_tdx_bridge.py')) {
            Copy-WebUIFile -Source (Join-Path $sourceTdx $fileName) -Target (Join-Path $targetTdx $fileName)
        }
    }

    $quotedRun = $targetRun.Replace("'", "''")
    Write-Host "安装完成：$Root"
    if ($installWebUI) {
        $shortcutScript = Join-Path $Root 'install-shortcut.ps1'
        Write-Host "可手动运行以下命令在桌面创建快捷方式：powershell -ExecutionPolicy Bypass -File `"$shortcutScript`""
    }
    if ($installScreener) {
        $screenerScript = Join-Path $targetScreener 'run-screener.ps1'
        Write-Host "可手动运行市场选股：powershell -ExecutionPolicy Bypass -File `"$screenerScript`""
    }
    if ($installTdx) {
        $tdxScript = Join-Path $targetTdx 'run-tdx.ps1'
        Write-Host "自检通达信只读桥：powershell -ExecutionPolicy Bypass -File `"$tdxScript`" tq-check"
    }
    Write-Host "查看版本：& '$quotedRun' --version"
    Write-Host "保存 Tauric 密钥：& '$quotedRun' key tauric"
}
catch {
    [Console]::Error.WriteLine("安装失败：$($_.Exception.Message)")
    exit 1
}
