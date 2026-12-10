$ErrorActionPreference = 'Stop'
$q = [Console]::In.ReadToEnd() | ConvertFrom-Json
function Inspect-Path([string]$name) {
    for ($f = [IO.Path]::GetFullPath($name); $f; $f = [IO.Path]::GetDirectoryName($f)) {
        $item = Get-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
        if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'reparse-point' }
    }
}
function Read-Registry {
    $found = 0
    foreach ($hive in 'CurrentUser','LocalMachine') {
        foreach ($view in 'Registry32','Registry64') {
            $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive,$view)
            try {
                $a = $base.OpenSubKey("Software\$($q.key)")
                $b = $base.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\Uninstall\$($q.key)")
                if (-not $a -and -not $b) { continue }
                if ($hive -ne 'CurrentUser' -or -not $a -or -not $b) { return 'unknown' }
                $uninstall = [string]$b.GetValue('UninstallString')
                if ($a.GetValue('InstallLocation') -ne $q.install -or $b.GetValue('DisplayVersion') -ne $q.version -or
                    $uninstall -notmatch '^"([^"]+)"(?: /currentuser)?$' -or $Matches[1] -ne $q.uninstaller) { return 'unknown' }
                $found++
            } finally { if ($a) { $a.Dispose() }; if ($b) { $b.Dispose() }; $base.Dispose() }
        }
    }
    if ($found) { return 'ours' }
    return 'absent'
}
function Read-Writers {
    $seen = Get-CimInstance Win32_Process
    $byPid = @{}
    foreach ($item in $seen) { $byPid[[int]$item.ProcessId] = $item }
    foreach ($p in $seen) {
        if ($p.ProcessId -eq $PID -or $p.ProcessId -eq $q.driver) { continue }
        if (($p.ExecutablePath -and $p.ExecutablePath.StartsWith($q.work+'\',[StringComparison]::OrdinalIgnoreCase)) -or
            ($p.ExecutablePath -and $p.ExecutablePath.StartsWith($q.hostDir+'\',[StringComparison]::OrdinalIgnoreCase)) -or
            ($p.CommandLine -and $p.CommandLine.IndexOf($q.work+'\',[StringComparison]::OrdinalIgnoreCase) -ge 0) -or
            ($p.ExecutablePath -eq $q.setup) -or ($p.CommandLine -and $p.CommandLine.Contains($q.hostDir+'\cindy-host.cmd')) -or
            ($q.owned -and $p.ProcessId -eq $q.owned.pid)) {
            $ancestor = $p
            while ($q.owned -and $ancestor.ParentProcessId -and ($parent = $byPid[[int]$ancestor.ParentProcessId]) -and
                $parent.CreationDate -lt $ancestor.CreationDate) {
                $ancestor = $parent
                if ($ancestor.ProcessId -eq $q.owned.pid -and $ancestor.CreationDate.ToUniversalTime().Ticks.ToString() -eq $q.owned.birth) { break }
            }
            if ($q.owned -and $ancestor -ne $p -and $ancestor.ProcessId -eq $q.owned.pid -and $ancestor.CreationDate.ToUniversalTime().Ticks.ToString() -eq $q.owned.birth) { continue }
            @{ pid = $p.ProcessId; birth = $p.CreationDate.ToUniversalTime().Ticks.ToString() }
        }
    }
}
function Check-Files([string]$dir) {
    foreach ($f in [IO.Directory]::EnumerateFileSystemEntries($dir)) {
        Inspect-Path $f
        if ([IO.Directory]::Exists($f)) { Check-Files $f } else {
            $handle = [IO.File]::Open($f,'Open','Read','None'); $handle.Dispose()
        }
    }
}
try {
    Inspect-Path $q.work
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $interactive = [Environment]::UserInteractive -and (Get-Process -Id $PID).SessionId -gt 0
    $writers = @(Read-Writers)
    $reg = Read-Registry
    if ($q.op -eq 'snapshot') {
        @{ sid=$sid; interactive=$interactive; registry=$reg; writers=$writers } | ConvertTo-Json -Compress -Depth 4
        exit 0
    }
    if ($sid -ne $q.sid -or $reg -eq 'unknown') { throw 'owner-changed' }
    if ($q.op -eq 'release') {
        $h = $q.holder
        Inspect-Path $h.path
        $current = Get-CimInstance Win32_Process -Filter ("ProcessId = "+[int]$h.pid)
        if ($current.CreationDate.ToUniversalTime().Ticks.ToString() -ne $h.birth -or $current.ExecutablePath -ne (Get-Process -Id $PID).Path) { throw 'holder-changed' }
        $signal = [Threading.EventWaitHandle]::OpenExisting(("Local\CindyLock-"+$h.runId+"-"+$h.nonce))
        try { if (-not $signal.Set()) { throw 'release-failed' } } finally { $signal.Dispose() }
    } elseif ($q.op -eq 'stop') {
        if ($writers.Count -ne 1 -or $writers[0].pid -ne $q.owned.pid -or $writers[0].birth -ne $q.owned.birth) { throw 'foreign-writer' }
        $p = [Diagnostics.Process]::GetProcessById($q.owned.pid)
        $null = $p.Handle
        $identity = Get-CimInstance Win32_Process -Filter ("ProcessId = "+$p.Id)
        if ($identity.CreationDate.ToUniversalTime().Ticks.ToString() -ne $q.owned.birth -or $p.MainModule.FileName -ne $q.exe -or
            -not $p.CloseMainWindow() -or -not $p.WaitForExit(30000)) { throw 'graceful-stop-unconfirmed' }
    } elseif ($writers.Count) { throw 'foreign-writer' }
    elseif ($q.op -eq 'exclusive') { Check-Files $q.work }
    elseif ($q.op -eq 'install' -or $q.op -eq 'uninstall') {
        if (-not $interactive) { throw 'interactive-desktop-required' }
        $installing = $q.op -eq 'install'
        if (($installing -and $reg -ne 'absent') -or (-not $installing -and $reg -ne 'ours')) { throw 'registration-changed' }
        $binary = if ($installing) { $q.setup } else { $q.uninstallCopy }
        Inspect-Path $binary
        if ((Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash -ne $q.binaryHash) { throw 'installer-changed' }
        $argsLine = if ($installing) { '/S /currentuser /D='+$q.install } else { '/S /currentuser _?='+$q.install }
        $p = Start-Process -FilePath $binary -ArgumentList $argsLine -Wait -PassThru
        if ($p.ExitCode -ne 0) { throw 'installer-failed' }
    } elseif ($q.op -eq 'launch') {
        if ($reg -ne 'ours' -or -not $interactive) { throw 'interactive-desktop-required' }
        Inspect-Path $q.exe
        if ((Get-FileHash -LiteralPath $q.exe).Hash -ne $q.binaryHash -or
            [Diagnostics.FileVersionInfo]::GetVersionInfo($q.exe).ProductVersion -ne $q.version) { throw 'wrong-running-version' }
        $env:XDT_USER_DATA_DIR = Join-Path $q.work 'A'
        $p = Start-Process -FilePath $q.exe -ArgumentList ('"--user-data-dir='+$env:XDT_USER_DATA_DIR+'"') -PassThru
        if (-not $p.WaitForInputIdle(30000) -or $p.MainModule.FileName -ne $q.exe) { throw 'window-start-failed' }
        $born = (Get-CimInstance Win32_Process -Filter ("ProcessId = "+$p.Id)).CreationDate
        @{pid=$p.Id; birth=$born.ToUniversalTime().Ticks.ToString()} | ConvertTo-Json -Compress
        exit 0
    } else { throw 'unknown-action' }
    '{}'
} catch {
    $reason = $_.Exception.Message
    if ($reason -cnotin @('foreign-writer','registration-changed','installer-changed','installer-failed','interactive-desktop-required')) { $reason = 'native-operation-failed' }
    [Console]::Error.WriteLine($reason)
    exit 1
}
