param([ValidateSet('Process','WaitOld','Desktop','Hold')][string]$Action, [int]$ProcessId, [string]$File, [string]$Hash)
. "$PSScriptRoot/windows-native.ps1"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if ($Action -eq 'Hold') {
    $stream = [IO.File]::Open($File,'Open','Read','Read')
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        if ([BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','') -ine $Hash) { throw 'locked file differs' }
        [Console]::Out.WriteLine('held')
        [void][Console]::In.ReadLine()
    } finally { $stream.Dispose() }
    'released'
} elseif ($Action -eq 'Desktop') {
    Import-Native user32 OpenInputDesktop $ptr @([uint32],[bool],[uint32])
    Import-Native user32 CloseDesktop ([bool]) @($ptr)
    $api = $type.CreateType()
    $desktop = $api::OpenInputDesktop(0,$false,1)
    try { [int]($desktop -ne $nil -and [Environment]::UserInteractive -and (Get-Process -Id $PID).SessionId -gt 0) }
    finally { if ($desktop -ne $nil) { [void]$api::CloseDesktop($desktop) } }
} else {
    $p = [Diagnostics.Process]::GetProcessById($ProcessId)
    try {
        $null = $p.Handle
        $birth = $p.StartTime.ToFileTimeUtc().ToString()
        if ($Action -eq 'WaitOld') {
            [Console]::Out.WriteLine($birth)
            if (!$p.WaitForExit(180000)) { throw 'old process still alive' }
            @{pid=$ProcessId;birth=$birth;exitAt=$p.ExitTime.ToFileTimeUtc().ToString();code=$p.ExitCode} | ConvertTo-Json -Compress
        } else {
            $row = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId"
            Import-Native user32 GetWindowThreadProcessId ([uint32]) @($ptr,[uint32].MakeByRefType())
            $api = $type.CreateType()
            [uint32]$windowPid = 0
            [void]$api::GetWindowThreadProcessId($p.MainWindowHandle,[ref]$windowPid)
            $image = $p.MainModule.FileName
            if ($p.HasExited -or !$row) { throw 'process identity unavailable' }
            @{pid=$p.Id;birth=$birth;parent=$row.ParentProcessId;image=$image;command=$row.CommandLine;windowPid=$windowPid} | ConvertTo-Json -Compress
        }
    } finally { $p.Dispose() }
}
