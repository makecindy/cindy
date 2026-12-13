import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { allUserDataDirNames } from '@cindy/maker-shared/brand-identity';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion.js';
import { createLogger } from './logger';

const log = createLogger('claude-orphan-reaper');

export function buildClaudePathMarkers(dirNames: readonly string[]): string[] {
  return dirNames.flatMap((dirName) => {
    const dir = dirName.toLowerCase();
    return [
      `appdata\\roaming\\${dir}\\claude-code\\`,
      `appdata/roaming/${dir}/claude-code/`,
      `/library/application support/${dir}/claude-code/`,
    ];
  });
}

const XDT_CLAUDE_PATH_MARKERS = [
  ...buildClaudePathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION)),
  'apps\\claude-code-bin\\',
  'apps/claude-code-bin/',
] as const;

const POSIX_CLAUDE_CMD_RE = /(^|[\s/"'])claude(\.exe)?($|[\s"'])/;
const POSIX_CLAUDE_CODE_CMD_RE = /(^|[\s/"'])claude-code($|[\s"'])/;
const POSIX_PS_ROW_RE = /^(\d+)\s+(\d+)\s+(.+)$/;

export interface ReaperResult {
  scannedTotal: number;
  killedSelfSpawned: number;
  killedHistoricalOrphans: number;
  durationMs: number;
}

interface ProcessRow {
  pid: number;
  ppid: number;
  cmdLine: string;
}

function parseProcessLine(line: string): ProcessRow | null {
  const parts = line.split('|');
  if (parts.length < 3) return null;

  const pid = Number.parseInt(parts[0]?.trim() ?? '', 10);
  const ppid = Number.parseInt(parts[1]?.trim() ?? '', 10);
  if (!Number.isFinite(pid) || !Number.isFinite(ppid)) return null;

  return {
    pid,
    ppid,
    cmdLine: parts.slice(2).join('|').trim(),
  };
}

const WINDOWS_SCAN_SCRIPT = [
  'Get-CimInstance Win32_Process -Filter "Name=\'claude.exe\'" |',
  'ForEach-Object {',
  '  $cmd = ([string]$_.CommandLine) -replace "`r|`n", " "',
  '  Write-Output ("{0}|{1}|{2}" -f $_.ProcessId, $_.ParentProcessId, $cmd)',
  '}',
].join('\n');
const WINDOWS_SCAN_ARGS = ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCAN_SCRIPT];
const WINDOWS_SCAN_TIMEOUT_MS = 5000;
const POSIX_PS_ARGS = ['-A', '-o', 'pid=,ppid=,command='];
const POSIX_PS_TIMEOUT_MS = 1500;

function execFileText(
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide?: boolean },
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function scanWindowsClaudeProcesses(): ProcessRow[] {
  const stdout = execFileSync('powershell.exe', WINDOWS_SCAN_ARGS, {
    encoding: 'utf8',
    timeout: WINDOWS_SCAN_TIMEOUT_MS,
    windowsHide: true,
  });
  return parseWindowsScanOutput(stdout);
}

function parseWindowsScanOutput(stdout: string): ProcessRow[] {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const rows = lines
    .map(parseProcessLine)
    .filter((row): row is ProcessRow => row !== null);
  if (lines.length > 0 && rows.length === 0) {
    log.warn('windows claude scan output unparseable; scan is likely broken', {
      lineCount: lines.length,
      firstLine: lines[0]?.slice(0, 120),
    });
  }
  return rows;
}

function isClaudeCommandLine(cmdLine: string): boolean {
  return POSIX_CLAUDE_CMD_RE.test(cmdLine) || POSIX_CLAUDE_CODE_CMD_RE.test(cmdLine);
}

interface ScanResult {
  rows: ProcessRow[];
  childrenByParent: Map<number, number[]>;
}

function scanPosixAllProcesses(): ScanResult {
  const result = spawnSync('ps', POSIX_PS_ARGS, { encoding: 'utf8', timeout: POSIX_PS_TIMEOUT_MS });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== null) {
    throw new Error(`ps exited with status ${result.status}`);
  }
  return parsePosixPsOutput(result.stdout ?? '');
}

function parsePosixPsOutput(stdout: string): ScanResult {
  const rows: ProcessRow[] = [];
  const childrenByParent = new Map<number, number[]>();

  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(POSIX_PS_ROW_RE);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const ppid = Number.parseInt(match[2], 10);
    const cmdLine = match[3];
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;

    const siblings = childrenByParent.get(ppid);
    if (siblings) siblings.push(pid);
    else childrenByParent.set(ppid, [pid]);

    if (isClaudeCommandLine(cmdLine)) {
      rows.push({ pid, ppid, cmdLine });
    }
  }

  return { rows, childrenByParent };
}

function scanClaudeProcesses(): ScanResult {
  if (process.platform === 'win32') {
    return { rows: scanWindowsClaudeProcesses(), childrenByParent: new Map() };
  }
  return scanPosixAllProcesses();
}

async function scanClaudeProcessesAsync(): Promise<ScanResult> {
  if (process.platform === 'win32') {
    const stdout = await execFileText('powershell.exe', WINDOWS_SCAN_ARGS, {
      timeout: WINDOWS_SCAN_TIMEOUT_MS,
      windowsHide: true,
    });
    return { rows: parseWindowsScanOutput(stdout), childrenByParent: new Map() };
  }
  const stdout = await execFileText('ps', POSIX_PS_ARGS, { timeout: POSIX_PS_TIMEOUT_MS });
  return parsePosixPsOutput(stdout);
}

function hasXdtClaudeMarker(cmdLine: string): boolean {
  const haystack = cmdLine.toLowerCase();
  return XDT_CLAUDE_PATH_MARKERS.some((marker) => haystack.includes(marker));
}

function isParentAlive(ppid: number): boolean {
  if (ppid <= 4) return false;
  if (ppid === process.pid) return true;

  try {
    process.kill(ppid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

type WindowsProcessIdentity = import('./process-monitor/codex-process-registry.js').RegisteredProcessIdentity;

const WINDOWS_PINNED_KILL_TIMEOUT_MS = 5000;

export function buildPinnedWindowsKillScript(pid: number): string {
  return [
    "$ErrorActionPreference='Stop'",
    '$p=Get-Process -Id ' + pid,
    'try { $null=$p.Handle',
    'if ($p.HasExited -or $p.StartTime.ToUniversalTime().Ticks.ToString() -ne $env:CINDY_EXPECTED_START) { exit 1 }',
    "$r=Get-CimInstance Win32_Process -Filter 'ProcessId = " + pid + "'",
    'if ($null -eq $r -or [string]::IsNullOrEmpty($r.ExecutablePath) -or [string]::IsNullOrEmpty($r.CommandLine)) { exit 1 }',
    "$norm={ param([string]$v) $s=$v; if ($s.StartsWith('\\\\?\\UNC\\',[StringComparison]::OrdinalIgnoreCase)) { $s='\\'+$s.Substring(7) } elseif ($s.StartsWith('\\\\?\\')) { $s=$s.Substring(4) }; [IO.Path]::GetFullPath($s) }",
    'if ((& $norm $r.ExecutablePath) -ine (& $norm $env:CINDY_EXPECTED_EXECUTABLE)) { exit 1 }',
    '$sha=[Security.Cryptography.SHA256]::Create()',
    'try { $hash=([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$r.CommandLine)))).Replace("-","").ToLowerInvariant() } finally { $sha.Dispose() }',
    'if ($hash -ne $env:CINDY_EXPECTED_COMMAND_HASH -or $p.HasExited) { exit 1 }',
    '$info=New-Object System.Diagnostics.ProcessStartInfo',
    '$info.FileName=[IO.Path]::Combine([Environment]::SystemDirectory,"taskkill.exe")',
    '$info.Arguments="/T /F /PID " + $p.Id',
    '$info.UseShellExecute=$false; $info.CreateNoWindow=$true',
    '$worker=[Diagnostics.Process]::Start($info)',
    'try { if (-not $worker.WaitForExit(1000)) { try { $worker.Kill() } catch {}; $null=$worker.WaitForExit(500); exit 1 }; exit $worker.ExitCode }',
    'finally { $worker.Dispose() }',
    '} finally { $p.Dispose() }',
  ].join('\n');
}

function killWindowsProcessTree(pid: number, original?: WindowsProcessIdentity): void {
  if (original) {
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !/^\d+$/.test(original.start) ||
      !original.executable ||
      !/^[0-9a-f]{64}$/.test(original.commandHash)
    ) {
      throw new Error('Invalid process identity');
    }
    const script = buildPinnedWindowsKillScript(pid);
    execFileSync((process.env.SystemRoot ?? 'C:\\Windows') + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: WINDOWS_PINNED_KILL_TIMEOUT_MS,
        windowsHide: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          CINDY_EXPECTED_START: original.start,
          CINDY_EXPECTED_EXECUTABLE: original.executable,
          CINDY_EXPECTED_COMMAND_HASH: original.commandHash,
        },
      });
    return;
  }
  execFileSync(
    'taskkill',
    ['/T', '/F', '/PID', String(pid)],
    { timeout: 1000, windowsHide: true, stdio: 'ignore' },
  );
}

function collectPosixDescendants(pid: number, childrenByParent: Map<number, number[]>): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const stack: number[] = [pid];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    const kids = childrenByParent.get(cur);
    if (kids) for (const k of kids) stack.push(k);
  }
  return out;
}

function killPosixProcessTree(pid: number, childrenByParent: Map<number, number[]>): void {
  const pids = collectPosixDescendants(pid, childrenByParent);
  if (pids.length === 0) return;
  const result = spawnSync(
    'kill',
    ['-9', ...pids.map(String)],
    { encoding: 'utf8', timeout: 1000 },
  );
  if (result.error) throw result.error;
}

export function killProcessTree(pid: number, childrenByParent: Map<number, number[]>, original?: WindowsProcessIdentity): boolean {
  try {
    if (process.platform === 'win32') {
      killWindowsProcessTree(pid, original);
    } else {
      killPosixProcessTree(pid, childrenByParent);
    }
    return true;
  } catch (err) {
    log.debug('failed to kill claude process tree', {
      pid,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function reapClaudeOrphansSync(): ReaperResult {
  const start = Date.now();
  let scan: ScanResult = { rows: [], childrenByParent: new Map() };

  try {
    scan = scanClaudeProcesses();
  } catch (err) {
    log.debug('failed to scan claude processes', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  let killedSelfSpawned = 0;
  let killedHistoricalOrphans = 0;

  for (const proc of scan.rows) {
    if (proc.pid === process.pid) continue;

    if (proc.ppid === process.pid) {
      if (killProcessTree(proc.pid, scan.childrenByParent)) killedSelfSpawned += 1;
      continue;
    }

    if (hasXdtClaudeMarker(proc.cmdLine) && !isParentAlive(proc.ppid)) {
      if (killProcessTree(proc.pid, scan.childrenByParent)) killedHistoricalOrphans += 1;
    }
  }

  const result = {
    scannedTotal: scan.rows.length,
    killedSelfSpawned,
    killedHistoricalOrphans,
    durationMs: Date.now() - start,
  };
  log.info('claude orphan reap completed', result);
  return result;
}

async function killProcessTreeAsync(
  pid: number,
  childrenByParent: Map<number, number[]>,
): Promise<boolean> {
  try {
    if (process.platform === 'win32') {
      await execFileText('taskkill', ['/T', '/F', '/PID', String(pid)], {
        timeout: 1000,
        windowsHide: true,
      });
    } else {
      const pids = collectPosixDescendants(pid, childrenByParent);
      try {
        await execFileText('kill', ['-9', ...pids.map(String)], { timeout: 1000 });
      } catch (err) {
        if (typeof (err as { code?: unknown }).code !== 'number') throw err;
      }
    }
    return true;
  } catch (err) {
    log.debug('failed to kill claude process tree', {
      pid,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export async function reapHistoricalClaudeOrphans(): Promise<ReaperResult> {
  const start = Date.now();
  let scan: ScanResult = { rows: [], childrenByParent: new Map() };

  try {
    scan = await scanClaudeProcessesAsync();
  } catch (err) {
    log.debug('failed to scan claude processes', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  let killedHistoricalOrphans = 0;
  for (const proc of scan.rows) {
    if (proc.pid === process.pid || proc.ppid === process.pid) continue;
    if (hasXdtClaudeMarker(proc.cmdLine) && !isParentAlive(proc.ppid)) {
      if (await killProcessTreeAsync(proc.pid, scan.childrenByParent)) killedHistoricalOrphans += 1;
    }
  }

  const result = {
    scannedTotal: scan.rows.length,
    killedSelfSpawned: 0,
    killedHistoricalOrphans,
    durationMs: Date.now() - start,
  };
  log.info('claude startup orphan reap completed', result);
  return result;
}
