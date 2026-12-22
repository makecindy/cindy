param([ValidateSet('Run','Status','Export','ReleaseLock','StopOwned','CleanupPlan','Cleanup','VerifyClean')][string]$Action='Status',
      [Parameter(Mandatory)][guid]$RunId, [string]$InputDirectory, [string]$IndexSha256)
$ErrorActionPreference = 'Stop'
$lock = [Threading.Mutex]::new($false, ('Local\CindyQualification-' + $RunId))
try {
    try { $held = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (-not $held) { throw 'run-busy' }
    $env:CINDY_QUALIFICATION_BASE = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CindyQualification'
    $env:CINDY_QUALIFICATION_INPUT = $InputDirectory
    $env:CINDY_QUALIFICATION_HASH = $IndexSha256
    node --import tsx (Join-Path $PSScriptRoot 'qualification-run.mts') $Action $RunId.ToString()
    $code = $LASTEXITCODE
} finally { if ($held) { $lock.ReleaseMutex() }; $lock.Dispose() }
exit $code
