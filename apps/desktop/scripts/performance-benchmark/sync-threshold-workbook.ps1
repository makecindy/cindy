# Requires PowerShell 7 on Windows, desktop Excel and the repository's Node runtime.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Workbook,
    [switch]$Apply,
    [switch]$ReviewedDefinitions
)
$ErrorActionPreference = 'Stop'
$file = (Resolve-Path -LiteralPath $Workbook).Path
if ([IO.Path]::GetExtension($file) -ne '.xlsx') { throw 'Expected an .xlsx workbook.' }
$original = (Get-FileHash -LiteralPath $file).Hash
$root = (Resolve-Path (Join-Path $PSScriptRoot '../../../..')).Path
Push-Location $root
try {
    $json = node --input-type=module -e "import {catalog} from './apps/desktop/scripts/performance-benchmark/report-catalog.mjs'; console.log(JSON.stringify(catalog.flatMap(g=>g.metrics.map(m=>({id:m.id,title:g.title,unit:m.unit})))))"
    if ($LASTEXITCODE -ne 0) { throw 'Catalog load failed.' }
    $catalog = $json | ConvertFrom-Json
} finally { Pop-Location }

$index = @{}
foreach ($line in Get-Content -Encoding utf8 -LiteralPath (Join-Path $root 'docs/performance/metric-instrumentation-index.md')) {
    if ($line -match '^\| `(?<id>[A-I]\d+\.\w+)`（(?<unit>[^）]+)） \| (?<start>[^|]+?) \| (?<end>[^|]+?) \|') {
        $index.Add($Matches.id, @($Matches.unit, $Matches.start, $Matches.end))
    }
}
if ($catalog.Count -ne $index.Count) { throw 'Catalog/index ID count mismatch. Update both before syncing.' }
$expected = [ordered]@{}
$roleNames = @{main='主进程';renderer='渲染进程';gpu='GPU';utility='Utility';other='其他类型'}
foreach ($metric in $catalog) {
    $id = $metric.id
    $bounds = $index[$id]
    $unit = if ($metric.unit -eq 'percent') { '%' } else { $metric.unit }
    $docUnit = if ($bounds -and $bounds[0] -eq '字节') { 'B' } elseif ($bounds) { $bounds[0] }
    if (!$bounds -or $unit -cne $docUnit) { throw "Catalog/index ID or unit mismatch: $id" }
    $title = $metric.title
    if ($id -match '^H[1-4]\.(main|renderer|gpu|utility|other)$') { $title += ' · ' + $roleNames[$Matches[1]] }
    $expected.Add($id, @("$title · $($bounds[1]) → $($bounds[2])", $unit))
}

$excel = $null
$book = $null
$temp = $null
try {
    $path = $file
    if ($Apply) {
        $temp = Join-Path (Split-Path $file) ('.threshold-' + [guid]::NewGuid() + '.xlsx')
        [IO.File]::Copy($file, $temp)
        $path = $temp
    }
    $excel = New-Object -ComObject Excel.Application
    $excel.Visible = $false
    $excel.DisplayAlerts = $false
    $excel.EnableEvents = $false
    $excel.AutomationSecurity = 3
    $book = $excel.Workbooks.Open($path, 0, !$Apply)
    $table = $book.Worksheets.Item('阈值设置').ListObjects.Item('Thresholds')
    $headers = @('指标 ID','指标名称及测量范围','单位','比较符','目标值','适用条件 / 留空原因')
    if ($table.ListColumns.Count -ne 6) { throw 'Unexpected table layout.' }
    for ($c=1; $c -le 6; $c++) {
        if ($table.ListColumns.Item($c).Name -cne $headers[$c-1]) { throw "Unexpected column $c" }
    }
    $seen = @{}
    $updates = @()
    $needsReview = @()
    $retired = @()
    $values = $table.DataBodyRange.Value2
    for ($r=1; $r -le $values.GetLength(0); $r++) {
        $id = [string]$values[$r,1]
        if (!$expected.Contains($id)) { $retired += "$id (row $($r+1))"; continue }
        $seen[$id] = $true
        if ($values[$r,2] -ceq $expected[$id][0] -and $values[$r,3] -ceq $expected[$id][1]) { continue }
        $updates += $r
        if ($null -ne $values[$r,4] -or $null -ne $values[$r,5]) { $needsReview += $id }
        Write-Output "UPDATE row $($r+1) $id : $($values[$r,2]) [$($values[$r,3])] -> $($expected[$id][0]) [$($expected[$id][1])]"
    }
    $new = @($expected.Keys | Where-Object { !$seen.ContainsKey($_) })
    if ($new.Count) { Write-Output "ADD: $($new -join ', ')" }
    if ($retired.Count) { Write-Output "MANUAL (removed/renamed/unknown IDs): $($retired -join ', ')" }
    if ($needsReview.Count) { Write-Output "Review existing rules: $($needsReview -join ', ')" }
    Write-Output "Source IDs=$($expected.Count); existing rows=$($values.GetLength(0)); add=$($new.Count); update=$($updates.Count); manual=$($retired.Count)"
    if (!$Apply) { if ($new.Count -or $updates.Count -or $retired.Count) { exit 2 }; exit 0 }
    if ($retired.Count) { throw 'Archive or reconcile retired rows in Excel before applying.' }
    if ($needsReview.Count -and !$ReviewedDefinitions) { throw 'Review the changed definitions with existing rules before using -ReviewedDefinitions.' }
    if (!$new.Count -and !$updates.Count) { return }
    foreach ($r in $updates) {
        $definition = $expected[[string]$values[$r,1]]
        $table.DataBodyRange.Cells.Item($r,2).Value2 = $definition[0]
        $table.DataBodyRange.Cells.Item($r,3).Value2 = $definition[1]
    }
    foreach ($id in $new) {
        $row = $table.ListRows.Add().Range
        $row.Cells.Item(1,1).Value2 = $id
        $row.Cells.Item(1,2).Value2 = $expected[$id][0]
        $row.Cells.Item(1,3).Value2 = $expected[$id][1]
        $null = $row.Cells.Item(1,4).Resize(1,3).ClearContents()
    }
    $book.Save()
    $book.Close($false)
    $book = $null
    if ((Get-FileHash -LiteralPath $file).Hash -ne $original) { throw 'Workbook changed during sync. Run again.' }
    $backup = "$file.$([guid]::NewGuid()).bak"
    [IO.File]::Replace($temp, $file, $backup)
    Write-Output "Saved. Original backup: $backup"
} finally {
    if ($book) { $book.Close($false) }
    if ($excel) { $excel.Quit() }
    if ($temp -and (Test-Path -LiteralPath $temp)) { Remove-Item -LiteralPath $temp }
}
