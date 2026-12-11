$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'run-ownership.ps1'
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($source,[ref]$null,[ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors -join [Environment]::NewLine) }
foreach ($name in 'Read-RunProcesses','Wait-RunWriters') {
    $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name },$false)
    if (-not $definition) { throw "missing function: $name" }
    . ([scriptblock]::Create($definition.Extent.Text))
}

$born = [datetime]'2026-01-01T00:00:00Z'
$root = @{ProcessId=101; ParentProcessId=1; CreationDate=$born; ExecutablePath='C:\run\Cindy\Cindy.exe'}
$child = @{ProcessId=102; ParentProcessId=101; CreationDate=$born.AddSeconds(1); ExecutablePath=$root.ExecutablePath}
$reused = @{ProcessId=102; ParentProcessId=1; CreationDate=$born.AddSeconds(2); ExecutablePath=$root.ExecutablePath}
$foreign = @{ProcessId=103; ParentProcessId=1; CreationDate=$born.AddSeconds(2); ExecutablePath=$root.ExecutablePath}
$q = @{work='C:\run'; hostDir='C:\input\host'; driver=999; owned=@{pid=101; birth=$born.ToUniversalTime().Ticks.ToString()}}

function Get-CimInstance([string]$ClassName) { $script:frames[$script:scan]; $script:scan++ }
function Start-Sleep([int]$Milliseconds) { $script:sleeps++ }

$frames = @(@($root,$child),@($child),@())
$scan = $sleeps = 0
$initial = Read-RunProcesses
if ($initial.writers.Count -ne 1 -or $initial.writers[0].pid -ne 101 -or $initial.children.Count -ne 1 -or $initial.children[0].pid -ne 102) {
    throw 'incorrect pre-close process ownership'
}
Wait-RunWriters $initial.children
if ($scan -ne 3 -or $sleeps -ne 1) { throw 'the surviving child must delay stop completion' }

foreach ($process in $reused,$foreign) {
    $frames = ,@($process)
    $scan = $sleeps = 0
    try {
        Wait-RunWriters $initial.children
        throw 'accepted an unverified process'
    } catch { if ($_.Exception.Message -cne 'foreign-writer') { throw } }
    if ($scan -ne 1 -or $sleeps) { throw 'a foreign writer must fail the first scan' }
}

$frames = ,@($child)
$scan = $sleeps = 0
try {
    Wait-RunWriters $initial.children -timeoutMs 0
    throw 'accepted an undrained child'
} catch { if ($_.Exception.Message -cne 'graceful-stop-unconfirmed') { throw } }
if ($scan -ne 1 -or $sleeps) { throw 'stop must respect its deadline' }
Write-Output 'Windows ownership drain contract passed'
