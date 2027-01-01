param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Nonce, [string]$RunId)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class FolderProbeFile {
    [StructLayout(LayoutKind.Sequential)] public struct Info {
        public uint flags, createdLow, createdHigh, accessLow, accessHigh, writeLow, writeHigh;
        public uint volume, sizeHigh, sizeLow, links, indexHigh, indexLow;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
}
'@
$handle = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
    $info = New-Object FolderProbeFile+Info
    if (![FolderProbeFile]::GetFileInformationByHandle($handle.SafeFileHandle, [ref]$info)) { throw 'file-id-unavailable' }
    $fileId = '{0:x8}{1:x8}' -f $info.indexHigh,$info.indexLow
    [Console]::Out.WriteLine("held $Nonce $fileId $($handle.ReadByte())")
    [Console]::Out.Flush()
    if ($RunId) {
        $event = [Threading.EventWaitHandle]::new($false,'ManualReset',("Local\CindyLock-"+$RunId+"-"+$Nonce))
        $birth = (Get-CimInstance Win32_Process -Filter "ProcessId = $PID").CreationDate.ToUniversalTime().Ticks.ToString()
        $record = [ordered]@{runId=$RunId;nonce=$Nonce;path=$Path;pid=$PID;birth=$birth;inode=$fileId} | ConvertTo-Json -Compress
        function Publish([string]$suffix) {
            [IO.File]::WriteAllText("$Path.$Nonce.tmp",$record)
            [IO.File]::Move("$Path.$Nonce.tmp","$Path.$Nonce.$suffix")
        }
        Publish 'held'
        try { if (-not $event.WaitOne([TimeSpan]::FromHours(12))) { throw 'release-expired' } } finally { $event.Dispose() }
    } elseif ([Console]::ReadLine() -cne $Nonce) { throw 'release-not-confirmed' }
} finally { $handle.Dispose() }
if ($RunId) { Publish 'released' }
[Console]::Out.WriteLine("released $Nonce")
