import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

import { app } from 'electron';

import { engineRoot } from './agent-binaries/managed-root.js';
import {
  resolveAgentProcessRegistration,
  type AgentProcessRegistration,
  type RegisteredLocalAgentProcess,
  type RegisteredProcessIdentity,
} from './process-monitor/codex-process-registry.js';
import {
  matchesWindowsLocalExecutableWithIdentity,
  type ReadWin32NativeIdentity,
} from './process-monitor/localWindowsAgent.js';
import {
  classifyAgentCommandLine,
  registerEngineRootMarkers,
  registerUserDataMarkers,
} from './process-monitor/agent-scan.js';
export {
  classifyAgentCommandLine,
  registerEngineRootMarkers,
  registerUserDataMarkers,
  buildCodexPathMarkers,
  buildLinuxPathMarkers,
} from './process-monitor/agent-scan.js';
import { createLogger } from './logger';
import { markMainLoopOperation } from './diagnostics/eventLoopLagMonitorCore.js';
import {
  readAgentResourceSettings,
  type AgentProcessPriority,
} from './maker-host/agent-resource-settings-store.js';

const execFileAsync = promisify(execFile);

const DEFAULT_INTERVAL_MS = 15_000;

export interface AgentProcessRow {
  pid: number;
  kind: 'claude' | 'codex' | 'pi' | 'acp';
}

export type ApplyPriorityResult = 'applied' | 'process-gone' | 'nice-raise-refused';

interface WatcherLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

export interface AgentProcessPriorityWatcherDeps {
  readPriority: () => AgentProcessPriority;
  scanAgentProcesses: () => Promise<AgentProcessRow[]>;
  applyPriority: (
    pid: number,
    tier: AgentProcessPriority,
    prevTier: AgentProcessPriority | undefined,
  ) => Promise<ApplyPriorityResult>;
  log: WatcherLogger;
  intervalMs?: number;
}

export interface AgentProcessPriorityWatcher {
  start(): void;
  stop(): void;
  tickOnce(): Promise<void>;
}

const POSIX_PS_ROW_RE = /^(\d+)\s+(\d+)\s+(.+)$/;
const POSIX_WRAPPER_RE = /^(?:-\s*)?(?:[^\s]*\/)?(?:sh|dash|bash|zsh|env)(?:\s|$)/;
const WINDOWS_WRAPPER_PROCESS_NAMES = new Set([
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
  'sh.exe',
  'bash.exe',
]);

function normalizeAcpHarnessPids(pids: readonly number[] | undefined): number[] {
  if (!pids || pids.length === 0) return [];
  const out = new Set<number>();
  for (const pid of pids) {
    if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
      out.add(pid);
    }
  }
  return [...out];
}

export function parsePosixAgentProcesses(
  psOutput: string,
  selfPid: number,
  acpHarnessPids: readonly number[] = [],
): AgentProcessRow[] {
  const parsed: Array<{ pid: number; ppid: number; cmdLineLower: string }> = [];
  for (const raw of psOutput.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(POSIX_PS_ROW_RE);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const ppid = Number.parseInt(match[2], 10);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    parsed.push({ pid, ppid, cmdLineLower: match[3].toLowerCase() });
  }

  const rows: AgentProcessRow[] = [];
  const seen = new Set<number>();
  for (const entry of parsed) {
    if (entry.ppid !== selfPid) continue;
    const kind = classifyAgentCommandLine(entry.cmdLineLower);
    if (kind && !seen.has(entry.pid)) {
      seen.add(entry.pid);
      rows.push({ pid: entry.pid, kind });
    }
  }

  const candidateHarnessPids = normalizeAcpHarnessPids(acpHarnessPids);
  if (candidateHarnessPids.length === 0) return rows;

  const candidateSet = new Set(candidateHarnessPids);
  const verifiedHarnessPids = new Set<number>();
  for (const entry of parsed) {
    if (candidateSet.has(entry.pid) && entry.ppid === selfPid) {
      verifiedHarnessPids.add(entry.pid);
    }
  }
  if (verifiedHarnessPids.size === 0) return rows;

  const wrapperPids = new Set<number>();
  for (const entry of parsed) {
    if (
      !verifiedHarnessPids.has(entry.ppid) ||
      entry.pid === selfPid ||
      verifiedHarnessPids.has(entry.pid)
    ) {
      continue;
    }
    if (!seen.has(entry.pid)) {
      seen.add(entry.pid);
      rows.push({ pid: entry.pid, kind: 'acp' });
    }
    if (POSIX_WRAPPER_RE.test(entry.cmdLineLower)) {
      wrapperPids.add(entry.pid);
    }
  }

  if (wrapperPids.size > 0) {
    for (const entry of parsed) {
      if (
        !wrapperPids.has(entry.ppid) ||
        entry.pid === selfPid ||
        verifiedHarnessPids.has(entry.pid) ||
        seen.has(entry.pid)
      ) {
        continue;
      }
      seen.add(entry.pid);
      rows.push({ pid: entry.pid, kind: 'acp' });
    }
  }

  return rows;
}

async function scanPosix(acpHarnessPids: readonly number[] = []): Promise<AgentProcessRow[]> {
  const { stdout } = await execFileAsync('ps', ['-Aww', '-o', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return parsePosixAgentProcesses(stdout, process.pid, acpHarnessPids);
}

export const WINDOWS_AGENT_PROCESS_NAMES = ['claude.exe', 'codex.exe', 'pi.exe'] as const;

function normalizeRegisteredLocalProcesses(
  entries: readonly RegisteredLocalAgentProcess[] | undefined,
): Array<{
  pid: number;
  kind: 'claude' | 'codex';
  executablePath: string;
  osIdentity?: RegisteredProcessIdentity | null;
}> {
  if (!entries || entries.length === 0) return [];
  const out = new Map<
    number,
    {
      pid: number;
      kind: 'claude' | 'codex';
      executablePath: string;
      osIdentity?: RegisteredProcessIdentity | null;
    }
  >();
  for (const entry of entries) {
    if (
      typeof entry.pid === 'number' &&
      Number.isSafeInteger(entry.pid) &&
      entry.pid > 0 &&
      (entry.kind === 'claude' || entry.kind === 'codex') &&
      typeof entry.executablePath === 'string' &&
      entry.executablePath.trim().length > 0 &&
      !out.has(entry.pid)
    ) {
      out.set(entry.pid, {
        pid: entry.pid,
        kind: entry.kind,
        executablePath: entry.executablePath,
        ...(entry.osIdentity !== undefined ? { osIdentity: entry.osIdentity } : {}),
      });
    }
  }
  return [...out.values()];
}

export function buildWindowsScanScript(
  selfPid: number,
  acpHarnessPids: readonly number[] = [],
  localAgentProcesses: readonly RegisteredLocalAgentProcess[] = [],
): string {
  const filter = WINDOWS_AGENT_PROCESS_NAMES.map((name) => `Name='${name}'`).join(' OR ');
  const lines = [
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)',
    `Get-CimInstance Win32_Process -Filter "${filter}" |`,
    'ForEach-Object {',
    '  $cmd = ([string]$_.CommandLine) -replace "`r|`n", " "',
    '  Write-Output ("{0}|{1}|{2}" -f $_.ProcessId, $_.ParentProcessId, $cmd)',
    '}',
  ];
  const validLocal = normalizeRegisteredLocalProcesses(localAgentProcesses);
  if (validLocal.length > 0 && Number.isSafeInteger(selfPid) && selfPid > 0) {
    const localFilter = validLocal.map((entry) => `ProcessId=${entry.pid}`).join(' OR ');
    lines.push(
      `Get-CimInstance Win32_Process -Filter "${localFilter}" -Property ProcessId,ParentProcessId,ExecutablePath,CommandLine |`,
      `Where-Object { $_.ParentProcessId -eq ${selfPid} } |`,
      'ForEach-Object {',
      '  $exe = ([string]$_.ExecutablePath) -replace "`r|`n", " "',
      '  $cmd = ([string]$_.CommandLine) -replace "`r|`n", " "',
      '  Write-Output ("LOCAL|{0}|{1}|{2}|{3}" -f $_.ProcessId, $_.ParentProcessId, $exe, $cmd)',
      '}',
    );
  }
  const validHarnessPids = normalizeAcpHarnessPids(acpHarnessPids);
  if (validHarnessPids.length > 0 && Number.isSafeInteger(selfPid) && selfPid > 0) {
    const harnessFilter = validHarnessPids.map((pid) => `ProcessId=${pid}`).join(' OR ');
    lines.push(
      `$verified = @(Get-CimInstance Win32_Process -Filter "${harnessFilter}" -Property ProcessId,ParentProcessId | Where-Object { $_.ParentProcessId -eq ${selfPid} } | ForEach-Object { $_.ProcessId })`,
      'if ($verified.Count -gt 0) {',
      '  $childFilter = ($verified | ForEach-Object { "ParentProcessId=$_" }) -join \' OR \'',
      '  $lvl1 = @(Get-CimInstance Win32_Process -Filter $childFilter -Property ProcessId,ParentProcessId,Name)',
      '  $wrappers = @()',
      '  foreach ($p in $lvl1) {',
      '    $n = ([string]$p.Name).ToLowerInvariant()',
      '    if ($n -eq \'conhost.exe\') { continue }',
      '    Write-Output ("ACP|{0}|{1}|{2}" -f $p.ProcessId, $p.ParentProcessId, $n)',
      '    if ($n -in @(\'cmd.exe\',\'powershell.exe\',\'pwsh.exe\',\'sh.exe\',\'bash.exe\')) { $wrappers += $p.ProcessId }',
      '  }',
      '  if ($wrappers.Count -gt 0) {',
      '    $grandFilter = ($wrappers | ForEach-Object { "ParentProcessId=$_" }) -join \' OR \'',
      '    Get-CimInstance Win32_Process -Filter $grandFilter -Property ProcessId,ParentProcessId,Name | ForEach-Object {',
      '      $n = ([string]$_.Name).ToLowerInvariant()',
      '      if ($n -ne \'conhost.exe\') { Write-Output ("ACP|{0}|{1}|{2}" -f $_.ProcessId, $_.ParentProcessId, $n) }',
      '    }',
      '  }',
      '}',
    );
  }
  return lines.join('\n');
}

export function parseWindowsAgentProcesses(
  stdout: string,
  selfPid: number,
  acpHarnessPids: readonly number[] = [],
  localAgentProcesses: readonly RegisteredLocalAgentProcess[] = [],
  options?: {
    resolveRegistration?: (pid: number) => AgentProcessRegistration | null;
    readNativeIdentity?: ReadWin32NativeIdentity;
  },
): AgentProcessRow[] {
  const rows: AgentProcessRow[] = [];
  const seen = new Set<number>();
  const acpCandidates: Array<{ pid: number; ppid: number; name: string }> = [];
  const localByPid = new Map(
    normalizeRegisteredLocalProcesses(localAgentProcesses).map((entry) => [entry.pid, entry]),
  );
  const resolveRegistration = options?.resolveRegistration ?? resolveAgentProcessRegistration;

  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('LOCAL|')) {
      const parts = line.split('|');
      if (parts.length < 5) continue;
      const pid = Number.parseInt(parts[1]?.trim() ?? '', 10);
      const ppid = Number.parseInt(parts[2]?.trim() ?? '', 10);
      if (!Number.isFinite(pid) || !Number.isFinite(ppid) || ppid !== selfPid || seen.has(pid)) {
        continue;
      }
      const entry = localByPid.get(pid);
      if (!entry) continue;
      const registration = entry.osIdentity === undefined ? resolveRegistration(pid) : null;
      const identity =
        entry.osIdentity !== undefined
          ? entry.osIdentity
          : registration?.kind === entry.kind
            ? registration.osIdentity
            : null;
      if (
        !matchesWindowsLocalExecutableWithIdentity(
          pid,
          entry.executablePath,
          parts[3] ?? '',
          parts.slice(4).join('|'),
          identity,
          options?.readNativeIdentity,
        )
      ) {
        continue;
      }
      seen.add(pid);
      rows.push({ pid, kind: entry.kind });
      continue;
    }
    if (line.startsWith('ACP|')) {
      const parts = line.split('|');
      if (parts.length < 4) continue;
      const pid = Number.parseInt(parts[1]?.trim() ?? '', 10);
      const ppid = Number.parseInt(parts[2]?.trim() ?? '', 10);
      const name = parts.slice(3).join('|').trim().toLowerCase();
      if (!Number.isFinite(pid) || !Number.isFinite(ppid) || name === 'conhost.exe') continue;
      acpCandidates.push({ pid, ppid, name });
      continue;
    }
    const parts = line.split('|');
    if (parts.length < 3) continue;
    const pid = Number.parseInt(parts[0]?.trim() ?? '', 10);
    const ppid = Number.parseInt(parts[1]?.trim() ?? '', 10);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || ppid !== selfPid) continue;
    const kind = classifyAgentCommandLine(parts.slice(2).join('|').toLowerCase());
    if (kind && !seen.has(pid)) {
      seen.add(pid);
      rows.push({ pid, kind });
    }
  }

  const harnessSet = new Set(normalizeAcpHarnessPids(acpHarnessPids));
  if (harnessSet.size === 0 || acpCandidates.length === 0) return rows;

  const wrapperPids = new Set<number>();
  for (const entry of acpCandidates) {
    if (!harnessSet.has(entry.ppid) || entry.pid === selfPid || harnessSet.has(entry.pid)) {
      continue;
    }
    if (!seen.has(entry.pid)) {
      seen.add(entry.pid);
      rows.push({ pid: entry.pid, kind: 'acp' });
    }
    if (WINDOWS_WRAPPER_PROCESS_NAMES.has(entry.name)) {
      wrapperPids.add(entry.pid);
    }
  }
  if (wrapperPids.size > 0) {
    for (const entry of acpCandidates) {
      if (
        !wrapperPids.has(entry.ppid) ||
        entry.pid === selfPid ||
        harnessSet.has(entry.pid) ||
        seen.has(entry.pid)
      ) {
        continue;
      }
      seen.add(entry.pid);
      rows.push({ pid: entry.pid, kind: 'acp' });
    }
  }
  return rows;
}

async function scanWindows(
  acpHarnessPids: readonly number[] = [],
  localAgentProcesses: readonly RegisteredLocalAgentProcess[] = [],
): Promise<AgentProcessRow[]> {
  const script = buildWindowsScanScript(process.pid, acpHarnessPids, localAgentProcesses);
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  return parseWindowsAgentProcesses(stdout, process.pid, acpHarnessPids, localAgentProcesses);
}

function readSafeAcpHarnessPids(
  listAcpHarnessPids?: () => readonly number[],
): readonly number[] {
  if (!listAcpHarnessPids) return [];
  try {
    return listAcpHarnessPids();
  } catch {
    return [];
  }
}

function readSafeLocalAgentProcesses(
  listLocalAgentProcesses?: () => readonly RegisteredLocalAgentProcess[],
): readonly RegisteredLocalAgentProcess[] {
  if (!listLocalAgentProcesses) return [];
  try {
    return listLocalAgentProcesses();
  } catch {
    return [];
  }
}

function defaultScanAgentProcesses(
  listAcpHarnessPids?: () => readonly number[],
  listLocalAgentProcesses?: () => readonly RegisteredLocalAgentProcess[],
): Promise<AgentProcessRow[]> {
  const harnessPids = readSafeAcpHarnessPids(listAcpHarnessPids);
  if (process.platform !== 'win32') return scanPosix(harnessPids);
  return scanWindows(harnessPids, readSafeLocalAgentProcesses(listLocalAgentProcesses));
}

function priorityValue(tier: AgentProcessPriority): number {
  switch (tier) {
    case 'low':
      return os.constants.priority.PRIORITY_BELOW_NORMAL;
    case 'lowest':
      return os.constants.priority.PRIORITY_LOW;
    default:
      return os.constants.priority.PRIORITY_NORMAL;
  }
}

async function taskpolicy(args: string[], log: WatcherLogger): Promise<void> {
  if (process.platform !== 'darwin') return;
  try {
    await execFileAsync('/usr/sbin/taskpolicy', args, { timeout: 5_000 });
  } catch (err) {
    log.debug('taskpolicy failed (best-effort, ignored)', {
      args,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function systemErrnoCode(err: unknown): string | undefined {
  const e = err as NodeJS.ErrnoException & { info?: { code?: string } };
  if (typeof e?.info?.code === 'string') return e.info.code;
  if (typeof e?.code === 'string' && e.code !== 'ERR_SYSTEM_ERROR') return e.code;
  const match = /\b(EACCES|EPERM|ESRCH)\b/.exec(String(e?.message ?? ''));
  return match?.[1];
}

function makeDefaultApplyPriority(log: WatcherLogger) {
  return async (
    pid: number,
    tier: AgentProcessPriority,
    prevTier: AgentProcessPriority | undefined,
  ): Promise<ApplyPriorityResult> => {
    let result: ApplyPriorityResult = 'applied';
    try {
      os.setPriority(pid, priorityValue(tier));
    } catch (err) {
      const code = systemErrnoCode(err);
      if (code === 'ESRCH') return 'process-gone';
      if (code === 'EPERM' || code === 'EACCES') {
        result = 'nice-raise-refused';
      } else {
        log.debug('setPriority failed', { pid, tier, code, error: String(err) });
      }
    }
    if (tier === 'lowest') {
      await taskpolicy(['-b', '-p', String(pid)], log);
    } else if (prevTier === 'lowest') {
      await taskpolicy(['-B', '-p', String(pid)], log);
    }
    return result;
  };
}

export function createAgentProcessPriorityWatcher(
  deps: AgentProcessPriorityWatcherDeps,
): AgentProcessPriorityWatcher {
  const { readPriority, scanAgentProcesses, applyPriority, log } = deps;
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  const applied = new Map<number, { tier: AgentProcessPriority; niceStuck: boolean }>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let ticking = false;

  async function tickOnce(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      const desired = readPriority();
      if (desired === 'normal' && applied.size === 0) return;
      const rows = await scanAgentProcesses();
      const alive = new Set(rows.map((r) => r.pid));
      for (const pid of [...applied.keys()]) {
        if (!alive.has(pid)) applied.delete(pid);
      }
      for (const row of rows) {
        const prev = applied.get(row.pid);
        if (desired === 'normal') {
          if (prev === undefined) continue;
          const result = await applyPriority(row.pid, 'normal', prev.tier);
          applied.delete(row.pid);
          log.info('agent process priority restore attempted', {
            pid: row.pid,
            kind: row.kind,
            niceRestored: result === 'applied',
          });
        } else if (prev?.tier !== desired) {
          const result = await applyPriority(row.pid, desired, prev?.tier);
          if (result === 'process-gone') {
            applied.delete(row.pid);
          } else if (result === 'nice-raise-refused') {
            applied.set(row.pid, { tier: desired, niceStuck: true });
            log.warn('agent process priority partially applied: nice stuck at previous tier', {
              pid: row.pid,
              kind: row.kind,
              requestedTier: desired,
              stuckAtTier: prev?.tier ?? 'unknown',
            });
          } else {
            applied.set(row.pid, { tier: desired, niceStuck: false });
            log.info('agent process priority lowered', {
              pid: row.pid,
              kind: row.kind,
              tier: desired,
            });
          }
        }
      }
    } catch (err) {
      log.warn('agent process priority tick failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      ticking = false;
    }
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => {
        markMainLoopOperation('timer:agent-process-priority');
        void tickOnce();
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    tickOnce,
  };
}

export const __testing = {
  makeDefaultApplyPriority,
  scanWindows,
  buildWindowsScanScript,
  parseWindowsAgentProcesses,
};

export interface StartAgentProcessPriorityWatcherOptions {
  listAcpHarnessPids?: () => readonly number[];
  listLocalAgentProcesses?: () => readonly RegisteredLocalAgentProcess[];
}

export function startAgentProcessPriorityWatcher(
  options?: StartAgentProcessPriorityWatcherOptions,
): AgentProcessPriorityWatcher {
  const log = createLogger('agent-process-priority');
  try {
    registerUserDataMarkers(app.getPath('userData'));
    try {
      registerEngineRootMarkers(engineRoot());
    } catch {
      registerEngineRootMarkers('');
    }
  } catch (err) {
    log.warn('userData marker registration failed; static brand markers only', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const watcher = createAgentProcessPriorityWatcher({
    readPriority: () => readAgentResourceSettings().processPriority,
    scanAgentProcesses: () =>
      defaultScanAgentProcesses(options?.listAcpHarnessPids, options?.listLocalAgentProcesses),
    applyPriority: makeDefaultApplyPriority(log),
    log,
  });
  watcher.start();
  return watcher;
}
