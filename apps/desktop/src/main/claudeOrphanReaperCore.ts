import { createHash } from 'node:crypto';
import { win32 } from 'node:path';

export interface ProcessRow {
  pid: number;
  ppid: number;
  cmdLine: string;
  commandHash?: string;
  creationTimeTicks?: string | null;
  executablePath?: string;
  powerShell?: { currentProcessTicks: string | null; exactStart: string | null };
}

export function hashWindowsCommandLine(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function buildWindowsClaudeScanScript(currentPid: number): string {
  return [
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)',
    '$sha = [Security.Cryptography.SHA256]::Create()',
    '$ticks = { param($p) if ($null -eq $p -or $null -eq $p.CreationDate) { "" } else { $p.CreationDate.ToUniversalTime().Ticks } }',
    `$current = & $ticks (Get-CimInstance Win32_Process -Filter "ProcessId=${currentPid}")`,
    '$beforeScan = [DateTime]::UtcNow.Ticks',
    'Get-CimInstance Win32_Process -Filter "Name=\'claude.exe\'" |',
    'ForEach-Object {',
    '  $raw = [string]$_.CommandLine',
    '  $hash = ""',
    '  if ($raw) { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($raw))).Replace("-", "").ToLowerInvariant() }',
    '  $cmd = $raw -replace "`r|`n", " "',
    '  $start = ""',
    '  $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue',
    '  if ($null -ne $p) {',
    '    try { $t = $p.StartTime.ToUniversalTime().Ticks; if ($t -lt $beforeScan) { $start = $t } }',
    '    catch { $start = "" } finally { $p.Dispose() }',
    '  }',
    '  Write-Output ("{0}|{1}|{2}|{3}|{4}|{5}|{6}|{7}" -f $_.ProcessId, $_.ParentProcessId, (& $ticks $_), $current, $start, $_.ExecutablePath, $hash, $cmd)',
    '}',
  ].join('\n');
}

export function parseWindowsClaudeScanLine(line: string): ProcessRow | null {
  const parts = line.split('|');
  if (parts.length < 8) return null;

  if (!/^[1-9]\d*$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null;
  const pid = Number(parts[0]);
  const ppid = Number(parts[1]);
  if (pid > 0xffffffff || ppid > 0xffffffff) return null;

  return {
    pid,
    ppid,
    cmdLine: parts.slice(7).join('|').trim(),
    commandHash: parts[6].trim() || undefined,
    creationTimeTicks: parts[2].trim() || null,
    executablePath: parts[5].trim(),
    powerShell: { currentProcessTicks: parts[3].trim() || null, exactStart: parts[4].trim() || null },
  };
}

function parseTicks(ticks: string | null | undefined): bigint | null {
  return ticks && /^[1-9]\d*$/.test(ticks) ? BigInt(ticks) : null;
}

export function mayReapWindowsClaude(
  proc: ProcessRow,
  currentPid: number,
  readCurrentProcessTicks: () => string | null,
): boolean {
  const childStart = parseTicks(proc.creationTimeTicks);
  if (childStart === null) return false;
  if (proc.ppid !== currentPid) return true;
  const parentStart = parseTicks(proc.powerShell ? proc.powerShell.currentProcessTicks : readCurrentProcessTicks());
  return parentStart !== null && childStart > parentStart;
}

export function windowsClaudeIdentity(proc: ProcessRow) {
  const executable = proc.executablePath;
  if (!executable || !win32.isAbsolute(executable) || !proc.commandHash) return null;
  if (win32.basename(executable).toLowerCase() !== 'claude.exe') return null;
  const scanned = parseTicks(proc.creationTimeTicks);
  if (scanned === null) return null;
  const start = proc.powerShell ? parseTicks(proc.powerShell.exactStart) : scanned;
  if (start === null) return null;
  const ticksPerMicrosecond = 10n;
  if (proc.powerShell && start - (start % ticksPerMicrosecond) !== scanned) return null;
  return { start: start.toString(), executable, commandHash: proc.commandHash };
}
