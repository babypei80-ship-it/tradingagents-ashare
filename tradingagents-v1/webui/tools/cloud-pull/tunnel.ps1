function Initialize-CloudSshJob {
    if ('CloudPull.SshJob' -as [type]) { return }
    # Windows closes this non-inheritable handle even if Task Scheduler terminates
    # PowerShell without running its finally block.
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace CloudPull {
    public sealed class SshJob : SafeHandleZeroOrMinusOneIsInvalid {
        [StructLayout(LayoutKind.Sequential)]
        struct BasicLimits {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ExtendedLimits {
            public BasicLimits Basic;
            public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr CreateJobObject(IntPtr security, IntPtr name);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(SshJob job, int kind, ref ExtendedLimits limits, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(SshJob job, IntPtr process);
        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);

        public SshJob() : base(true) {
            SetHandle(CreateJobObject(IntPtr.Zero, IntPtr.Zero));
            if (IsInvalid) throw new Win32Exception();
            ExtendedLimits limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(this, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits)))) {
                var error = new Win32Exception();
                Dispose();
                throw error;
            }
        }
        public void Attach(IntPtr process) {
            if (!AssignProcessToJobObject(this, process)) throw new Win32Exception();
        }
        protected override bool ReleaseHandle() { return CloseHandle(handle); }
    }
}
'@ -ErrorAction Stop
}

function Test-CloudLocalPort {
    param([int]$Port)
    $socket = [Net.Sockets.TcpClient]::new()
    try {
        $connect = $socket.ConnectAsync([Net.IPAddress]::Loopback, $Port)
        return ($connect.Wait(250) -and $socket.Connected)
    }
    catch { return $false }
    finally { $socket.Dispose() }
}

function Start-CloudTunnel {
    param($Config)
    $exe = Join-Path $env:WINDIR 'System32/OpenSSH/ssh.exe'
    if (-not [IO.File]::Exists($exe)) {
        $command = Get-Command ssh -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $command) { throw '找不到 Windows OpenSSH 客户端' }
        $exe = $command.Source
    }

    $knownHosts = '-o "UserKnownHostsFile={0}"' -f $Config.KnownHostsPath
    if ($Config.KnownHostsPath -match '\s') {
        # 保留传给 OpenSSH 配置解析器的内层引号。
        $knownHosts = '-o "UserKnownHostsFile=\"{0}\""' -f $Config.KnownHostsPath
    }
    $arguments = @(
        '-N'
        ('-i "{0}"' -f $Config.KeyPath)
        $knownHosts
        '-o StrictHostKeyChecking=yes'
        '-o BatchMode=yes'
        '-o ExitOnForwardFailure=yes'
        '-o ServerAliveInterval=30'
        ('-L 127.0.0.1:{0}:127.0.0.1:{1}' -f $Config.LocalPort, $Config.RemotePort)
    )
    if ($Config.SshPort -ne 22) { $arguments += "-p $($Config.SshPort)" }
    $arguments += "$($Config.SshUser)@$($Config.SshHost)"

    $process = $null
    $job = $null
    $started = $false
    try {
        Initialize-CloudSshJob
        $job = New-Object CloudPull.SshJob
        $startInfo = [Diagnostics.ProcessStartInfo]::new()
        $startInfo.FileName = $exe
        $startInfo.Arguments = $arguments -join ' '
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        $process = [Diagnostics.Process]::Start($startInfo)
        $job.Attach($process.Handle)
        $started = $true
        [pscustomobject]@{ Process = $process; Job = $job }
    }
    catch { throw 'SSH 启动失败或无法加入 Windows Job Object' }
    finally {
        if (-not $started) {
            if ($job) { $job.Dispose() }
            if ($process) {
                try { if (-not $process.HasExited) { $process.Kill() } }
                catch { }
                $process.Dispose()
            }
        }
    }
}

function Stop-CloudTunnel {
    param($Tunnel)
    if ($Tunnel) {
        $Tunnel.Job.Dispose()
        try {
            if (-not $Tunnel.Process.WaitForExit(500)) { throw 'SSH 尚未退出。' }
        }
        finally { $Tunnel.Process.Dispose() }
    }
}
