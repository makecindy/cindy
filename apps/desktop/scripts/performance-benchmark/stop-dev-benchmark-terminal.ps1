param(
  [Parameter(Mandatory=$true)][Guid]$LaunchId,
  [Parameter(Mandatory=$true)][string]$Checkout,
  [Parameter(Mandatory=$true)][string]$Profile,
  [int]$TerminalPid,
  [long]$CreationFileTime
)
$ErrorActionPreference = 'Stop'
$runner = Join-Path $Checkout 'scripts\desktop-dev-runner.mjs'
$nonce = 'set "XDT_PERF_LAUNCH_ID=' + $LaunchId + '"'
$profileMarker = 'set "XDT_USER_DATA_DIR=' + $Profile + '"'
# Keep command lines private; they may contain unrelated process environment.
$filter = if ($TerminalPid) { "Name='cmd.exe' AND ProcessId=$TerminalPid" } else { "Name='cmd.exe'" }
$candidates = @(Get-CimInstance Win32_Process -Filter $filter | Where-Object {
  $_.CommandLine -and $_.CommandLine.Contains($nonce) -and
  $_.CommandLine.IndexOf($profileMarker, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
  $_.CommandLine.IndexOf($runner, [StringComparison]::OrdinalIgnoreCase) -ge 0
})
if ($candidates.Count -eq 0) {
  if ($TerminalPid) {
    $other = Get-Process -Id $TerminalPid -ErrorAction SilentlyContinue
    if ($other -and $other.StartTime.ToFileTimeUtc() -eq $CreationFileTime) { exit 2 }
  }
  Write-Output 'already-exited'
  exit 0
}
if ($candidates.Count -ne 1) { exit 2 }
$candidate = $candidates[0]
$owned = Get-Process -Id $candidate.ProcessId -ErrorAction SilentlyContinue
if (-not $owned) { Write-Output 'already-exited'; exit 0 }
try {
  # Hold the handle across validation and taskkill; Windows cannot recycle this PID.
  $null = $owned.Handle
  $born = $owned.StartTime.ToFileTimeUtc()
  if ($CreationFileTime -and $born -ne $CreationFileTime) { exit 2 }
  # CIM timestamps carry microseconds; Get-Process also retains the last 100 ns digit.
  if ([Math]::Abs($candidate.CreationDate.ToFileTimeUtc() - $born) -gt 10) { exit 2 }
  if (-not $owned.HasExited) {
    & taskkill.exe /F /T /PID $owned.Id *> $null
    if ($LASTEXITCODE -ne 0 -and -not $owned.HasExited) { exit 3 }
    if (-not $owned.WaitForExit(5000)) { exit 3 }
  }
  Write-Output 'stopped'
} finally { $owned.Dispose() }
