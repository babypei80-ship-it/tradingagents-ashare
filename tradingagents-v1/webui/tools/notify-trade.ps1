param([switch]$CheckOnly)

$ErrorActionPreference = 'Stop'
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
    $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]
    $app = Get-StartApps | Where-Object { $_.AppID -eq '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe' } | Select-Object -First 1
    # 部分旧桌面标识可在开始菜单找到，但 WinRT 未注册。
    try {
        if (-not $app) { throw 'No registered PowerShell notification identity.' }
        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app.AppID)
        $setting = $notifier.get_Setting()
    } catch { $notifier = $null }
    if ($notifier -and $setting -ne 'Enabled') { throw ('Windows notifications disabled: ' + $setting) }
    if (-not $notifier) {
        $session = (Get-Process -Id $PID).SessionId
        $shell = Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session }
        if (-not [Environment]::UserInteractive -or -not $shell) { throw 'No interactive Explorer session.' }
        $settings = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications' -ErrorAction SilentlyContinue
        if ($null -ne $settings.ToastEnabled -and $settings.ToastEnabled -eq 0) { throw 'Windows notifications disabled.' }
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
    }
    if ($CheckOnly) {
        if ($notifier) { Write-Output 'enabled-winrt' } else { Write-Output 'enabled-explorer' }
        exit 0
    }

    $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TA_TRADE_NOTICE))
    $notice = $json | ConvertFrom-Json
    # 两种投递通道共用完整批次正文，保留开头的策略回测行和换行。
    $message = [string]$notice.message
    $deadline = if ($notice.expiresAt) { [DateTimeOffset]::Parse([string]$notice.expiresAt) } else { [DateTimeOffset]::Now.AddMinutes(10) }
    if ([DateTimeOffset]::Now -ge $deadline) { exit 3 }
    if (-not $notifier) {
        $icon = New-Object System.Windows.Forms.NotifyIcon
        try {
            $icon.Icon = [Drawing.SystemIcons]::Information
            $icon.Text = 'TradingAgents'
            $icon.Visible = $true
            $remaining = [Math]::Min(8000, [Math]::Floor(($deadline - [DateTimeOffset]::Now).TotalMilliseconds))
            if ($remaining -le 0) { exit 3 }
            $icon.ShowBalloonTip([int]$remaining, [string]$notice.title, $message, [Windows.Forms.ToolTipIcon]::Info)
            # Explorer 决定显示时长，气球通知显示期间须保留发送图标。
            for ($i = 0; $i -lt 80 -and [DateTimeOffset]::Now -lt $deadline; $i++) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100 }
        } finally { $icon.Dispose() }
        Write-Output 'submitted-explorer'
        exit 0
    }
    $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
    $doc.LoadXml('<toast><visual><binding template="ToastGeneric"><text/><text hint-maxLines="8"/></binding></visual></toast>')
    $texts = $doc.GetElementsByTagName('text')
    $null = $texts.Item(0).AppendChild($doc.CreateTextNode([string]$notice.title))
    $null = $texts.Item(1).AppendChild($doc.CreateTextNode($message))
    $toast = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]::new($doc)
    $toast.ExpirationTime = $deadline
    if ($notice.batchId -match '^[0-9a-f]{24}$') { $toast.Tag = ([string]$notice.batchId).Substring(0, 16) }
    if ([DateTimeOffset]::Now -ge $deadline) { exit 3 }
    $notifier.Show($toast)
    Write-Output 'submitted'
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
