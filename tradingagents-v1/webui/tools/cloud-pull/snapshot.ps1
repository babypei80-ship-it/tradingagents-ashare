function Read-CloudToken {
    param([string]$Path)
    if (-not [IO.File]::Exists($Path)) { throw 'token 文件不存在' }
    try { $value = [IO.File]::ReadAllText($Path).Trim() }
    catch { throw 'token 文件无法读取' }
    if ($value -notmatch '\A[!-~]+\z') { throw 'token 文件为空或格式无效' }
    $value
}

function Wait-CloudHttpOperation {
    param([Threading.WaitHandle]$Handle, [Diagnostics.Stopwatch]$Timer, [scriptblock]$StopRequested)
    while ($true) {
        if ($StopRequested -and (& $StopRequested)) { throw [OperationCanceledException]::new() }
        $remaining = 5000 - $Timer.ElapsedMilliseconds
        if ($remaining -le 0) { throw '请求超时' }
        if ($Handle.WaitOne([int][Math]::Min(250, $remaining))) { return }
    }
}

function Invoke-CloudSnapshotRequest {
    param([uri]$BaseUrl, [string[]]$Codes, [string]$Token, [scriptblock]$StopRequested)
    $connection = $null
    $response = $null
    $body = $null
    $timer = [Diagnostics.Stopwatch]::StartNew()
    try {
        $connection = [Net.HttpWebRequest][Net.WebRequest]::Create(
            $BaseUrl.AbsoluteUri.TrimEnd('/') + '/snapshot_batch?codes=' + ($Codes -join ','))
        $connection.Method = 'GET'
        $connection.Proxy = $null
        $connection.AllowAutoRedirect = $false
        $connection.Timeout = 5000
        $connection.ReadWriteTimeout = 5000
        $connection.Headers['Authorization'] = 'Bearer ' + $Token
        $pending = $connection.BeginGetResponse($null, $null)
        $handle = $pending.AsyncWaitHandle
        try {
            Wait-CloudHttpOperation $handle $timer $StopRequested
            $response = $connection.EndGetResponse($pending)
        }
        finally { if ($pending.IsCompleted) { $handle.Dispose() } }
        if ([int]$response.StatusCode -ne 200) { throw 'HTTP 状态非 200' }
        $stream = $response.GetResponseStream()
        $body = [IO.MemoryStream]::new()
        $buffer = [byte[]]::new(8192)
        do {
            $read = $stream.ReadAsync($buffer, 0, $buffer.Length)
            try {
                Wait-CloudHttpOperation ([IAsyncResult]$read).AsyncWaitHandle $timer $StopRequested
                $length = $read.Result
            }
            finally { if ($read.IsCompleted) { $read.Dispose() } }
            $body.Write($buffer, 0, $length)
            if ($body.Length -gt 1MB) { throw '响应超过 1 MB' }
        } while ($length -gt 0)
        return [Text.UTF8Encoding]::new($false, $true).GetString($body.ToArray())
    }
    catch [OperationCanceledException] { throw }
    catch {
        # 仅转发脚本定义的原因及数字状态码。远端错误文本和响应正文均不进入诊断。
        if ($_.Exception.Message -cin @('HTTP 状态非 200', '请求超时', '响应超过 1 MB')) { throw }
        $cause = $_.Exception
        while ($cause) {
            if ($cause -is [Net.WebException]) {
                if ($cause.Response) {
                    $status = [int]$cause.Response.StatusCode
                    $cause.Response.Close()
                    throw "HTTP $status"
                }
                if ($cause.Status -eq [Net.WebExceptionStatus]::Timeout) { throw '请求超时' }
            }
            if ($cause -is [Text.DecoderFallbackException]) { throw '响应不是有效的 UTF-8' }
            $cause = $cause.InnerException
        }
        throw 'HTTP 连接或响应读取失败'
    }
    finally {
        if ($connection) { $connection.Abort() }
        if ($response) { $response.Close() }
        if ($body) { $body.Dispose() }
    }
}

function ConvertTo-CloudSnapshot {
    param([string]$Json, [string]$PulledAt, [string[]]$Codes)
    try { $payload = ConvertFrom-Json -InputObject $Json -ErrorAction Stop }
    catch { throw '响应 JSON 无法解析' }
    if (-not $Json.TrimStart().StartsWith('{') -or $payload -isnot [pscustomobject]) {
        throw '响应 JSON 须为对象'
    }
    if ($payload.data -isnot [pscustomobject] -or -not @($payload.data.PSObject.Properties).Count) {
        throw 'data 为空或无效'
    }
    if (($payload.age_ms -isnot [int] -and $payload.age_ms -isnot [long]) -or $payload.age_ms -lt 0) {
        throw 'age_ms 缺失或无效'
    }
    if ($payload.age_ms -gt 3000) { throw '数据过旧（age_ms > 3000）' }
    if ($payload.cache_hit -isnot [bool]) { throw 'cache_hit 缺失或无效' }

    # 已验证 JSON，仅扫描字符串和结构字符来确定顶层字段的原始范围。
    # 这样完整保留 data 内的字符串、数组、转义和空白，也保留原始时间字符串。
    $depth = 0
    $start = 0
    $key = ''
    $field = @{}
    foreach ($match in [regex]::Matches($Json, '"(?:\\.|[^"\\])*"|[{}\[\]:,]')) {
        $symbol = $match.Value
        if ($depth -eq 1 -and $start -gt 0 -and $symbol -in @(',', '}')) {
            $field[$key] = $Json.Substring($start, $match.Index - $start).Trim()
            $start = 0
        }
        if ($depth -eq 1 -and $start -eq 0) {
            if ($symbol.StartsWith('"')) { $key = $symbol }
            if ($symbol -eq ':') { $start = $match.Index + 1 }
        }
        if ($symbol -in @('{', '[')) { $depth++ }
        if ($symbol -in @('}', ']')) { $depth-- }
    }
    $fetchedAt = $field['"fetched_at"']
    if ($fetchedAt -cnotmatch '\A"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})"\z' -or
        -not $field['"data"'] -or -not $field['"age_ms"'] -or -not $field['"cache_hit"']) {
        throw '响应缺少快照字段或 fetched_at 格式无效'
    }
    $date = [DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParse($fetchedAt.Trim('"'), [ref]$date)) { throw 'fetched_at 时间无效' }
    $requested = '"' + ($Codes -join '","') + '"'
    $snapshot = @"
{
  "pulled_at": "$PulledAt",
  "fetched_at": $fetchedAt,
  "cache_hit": $($field['"cache_hit"']),
  "age_ms": $($field['"age_ms"']),
  "source": "通达信量化模拟 TQ get_market_snapshot_batch",
  "codes": [$requested],
  "data": $($field['"data"'])
}
"@
    if ([Text.Encoding]::UTF8.GetByteCount($snapshot) -gt 1MB) { throw '快照超过 1 MB' }
    $snapshot
}
