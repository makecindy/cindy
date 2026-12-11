$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'run-ownership.test.ps1')
$run = [guid]::NewGuid()
$path = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "CindyQualification/$run"
if (Test-Path -LiteralPath $path) { throw 'test-run-exists' }
& (Join-Path $PSScriptRoot 'qualify.ps1') -Action Run -RunId $run
if ($LASTEXITCODE -ne 2) { throw 'missing-candidate-must-block' }
$receipt = Get-Content -LiteralPath (Join-Path $path 'reports/qualification.json') -Raw | ConvertFrom-Json
if ($receipt.status -ne 'blocked' -or $receipt.rows.damagedColdWindow -ne 'blocked') { throw 'unexpected-summary' }
$file = Join-Path $path 'held file'
$nonce = [guid]::NewGuid().ToString()
[IO.File]::WriteAllText($file,'fixture')
$helper = Join-Path $PSScriptRoot 'hold-file.ps1'
$p = Start-Process powershell.exe -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" "{1}" {2} {3}' -f $helper,$file,$nonce,$run) -PassThru
try {
    $limit = [datetime]::UtcNow.AddSeconds(20)
    while (-not (Test-Path -LiteralPath "$file.$nonce.held")) { if ($p.HasExited -or [datetime]::UtcNow -gt $limit) { throw 'missing-held' }; Start-Sleep -Milliseconds 50 }
    $held = [IO.File]::ReadAllText("$file.$nonce.held") | ConvertFrom-Json
    if ($held.pid -ne $p.Id -or $held.runId -ne $run.ToString() -or $held.nonce -cne $nonce -or $held.path -ne $file) { throw 'wrong-owner' }
    try { $f = [IO.File]::Open($file,'Open','Write','None'); $f.Dispose(); throw 'no-lock' } catch [IO.IOException] { }
} finally {
    $event = [Threading.EventWaitHandle]::OpenExisting("Local\CindyLock-$run-$nonce")
    try { $null = $event.Set() } finally { $event.Dispose() }
}
if (-not $p.WaitForExit(10000) -or $p.ExitCode -ne 0 -or [IO.File]::ReadAllText("$file.$nonce.held") -cne [IO.File]::ReadAllText("$file.$nonce.released")) { throw 'missing-release' }
$f = [IO.File]::Open($file,'Open','Write','None'); $f.Dispose()
