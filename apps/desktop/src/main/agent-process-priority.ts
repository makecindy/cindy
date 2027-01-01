import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

import type { RegisteredLocalAgentProcess } from './process-monitor/codex-process-registry.js';
import { matchesWindowsLocalExecutable } from './process-monitor/localWindowsAgent.js';
import {
  expandAgentProcessTree,
  isBornAfterWindowsParent,
  selectDirectChildren,
  selectProcessGroupMembers,
  type AgentProcessRoot,
  type AgentProcessRow,
  type CommandProcessGroup,
  type ProcessTreeNode,
} from './process-monitor/agent-process-tree.js';
import {
  classifyAgentCommandLine,
  scanOsProcesses,
  type OsProcessRow,
} from './process-monitor/agent-scan.js';
export {
  classifyAgentCommandLine,
  registerEngineRootMarkers,
  registerUserDataMarkers,
  buildCodexPathMarkers,
  buildLinuxPathMarkers,
} from './process-monitor/agent-scan.js';
import { createLogger } from './logger';
import { listWin32ProcessesNative } from './utils/win32NativeProbe.js';
import { markMainLoopOperation } from './diagnostics/eventLoopLagMonitorCore.js';
import type { AgentProcessPriority } from './maker-host/agent-resource-settings-store.js';
import { resourceGovernor } from './resource-governor/index.js';

const execFileAsync = promisify(execFile);

const DEFAULT_INTERVAL_MS = 15_000;
const SETTLE_SWEEPS_AFTER_TIER_CHANGE = 3;

export type ApplyPriorityResult = 'applied' | 'process-gone' | 'nice-raise-refused' | 'failed';

interface WatcherLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

export interface AgentProcessSources {
  listAcpHarnessPids?: () => readonly number[];
  listLocalAgentProcesses?: () => readonly RegisteredLocalAgentProcess[];
  listTaskExecutorProcesses?: () => readonly AgentProcessRoot[];
  listDetachedCommandGroups?: () => readonly CommandProcessGroup[];
}

export interface AgentProcessPriorityWatcherDeps {
  readPriority: () => AgentProcessPriority;
  scanAgentProcesses: (tracked: readonly AgentProcessRow[]) => Promise<AgentProcessRow[]>;
  applyPriority: (
    pid: number,
    tier: AgentProcessPriority,
    prevTier: AgentProcessPriority | undefined,
  ) => Promise<ApplyPriorityResult>;
  onManaged?: (tier: AgentProcessPriority, processes: number) => void;
  log: WatcherLogger;
  intervalMs?: number;
}

export interface AgentProcessPriorityWatcher {
  start(): void;
  stop(): void;
  tickOnce(): Promise<void>;
}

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

export function findPosixAgentRoots(
  processes: readonly Pick<OsProcessRow, 'pid' | 'ppid' | 'cmdLineLower'>[],
  selfPid: number,
  acpHarnessPids: readonly number[] = [],
): AgentProcessRoot[] {
  const roots: AgentProcessRoot[] = [];
  const candidateHarnessPids = new Set(normalizeAcpHarnessPids(acpHarnessPids));
  const verifiedHarnessPids = new Set<number>();
  for (const entry of processes) {
    if (entry.ppid !== selfPid) continue;
    if (candidateHarnessPids.has(entry.pid)) verifiedHarnessPids.add(entry.pid);
    const kind = classifyAgentCommandLine(entry.cmdLineLower);
    if (kind) roots.push({ pid: entry.pid, kind });
  }
  for (const entry of processes) {
    if (verifiedHarnessPids.has(entry.ppid) && !verifiedHarnessPids.has(entry.pid)) {
      roots.push({ pid: entry.pid, kind: 'acp' });
    }
  }
  return roots;
}

export const WINDOWS_AGENT_PROCESS_NAMES = ['claude.exe', 'codex.exe', 'pi.exe'] as const;

function normalizeRegisteredLocalProcesses(
  entries: readonly RegisteredLocalAgentProcess[] | undefined,
): Array<{ pid: number; kind: 'claude' | 'codex'; executablePath: string }> {
  if (!entries || entries.length === 0) return [];
  const out = new Map<number, { pid: number; kind: 'claude' | 'codex'; executablePath: string }>();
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
      out.set(entry.pid, { pid: entry.pid, kind: entry.kind, executablePath: entry.executablePath });
    }
  }
  return [...out.values()];
}

export function buildWindowsScanScript(
  selfPid: number,
  acpHarnessPids: readonly number[] = [],
  localAgentProcesses: readonly RegisteredLocalAgentProcess[] = [],
  includeProcessTree = false,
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
  if (includeProcessTree) {
    lines.push(
      '$starts = @{}',
      'foreach ($p in Get-Process) {',
      '  try {',
      '    $t = $p.StartTime.ToUniversalTime().Ticks.ToString()',
      '    if (-not $p.HasExited) { $starts[[string]$p.Id] = $t }',
      '  } catch {} finally { $p.Dispose() }',
      '}',
      'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name |',
      'ForEach-Object {',
      '  Write-Output ("TREE|{0}|{1}|{2}|{3}" -f $_.ProcessId, $_.ParentProcessId, $_.Name, $starts[[string]$_.ProcessId])',
      '}',
    );
  }
  return lines.join('\n');
}

export function parseWindowsProcessTreeNodes(stdout: string): ProcessTreeNode[] {
  const nodes: ProcessTreeNode[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('TREE|')) continue;
    const parts = line.split('|');
    if (parts.length < 5) continue;
    const pid = Number.parseInt(parts[1]?.trim() ?? '', 10);
    const ppid = Number.parseInt(parts[2]?.trim() ?? '', 10);
    const name = (parts[3] ?? '').trim().toLowerCase();
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || name === 'conhost.exe') continue;
    const rawIdentity = parts[4]?.trim() ?? '';
    nodes.push({ pid, ppid, startIdentity: /^\d+$/.test(rawIdentity) ? rawIdentity : null });
  }
  return nodes;
}

export function parseWindowsAgentProcesses(
  stdout: string,
  selfPid: number,
  acpHarnessPids: readonly number[] = [],
  localAgentProcesses: readonly RegisteredLocalAgentProcess[] = [],
): AgentProcessRoot[] {
  const rows: AgentProcessRoot[] = [];
  const seen = new Set<number>();
  const acpCandidates: Array<{ pid: number; ppid: number; name: string }> = [];
  const localByPid = new Map(
    normalizeRegisteredLocalProcesses(localAgentProcesses).map((entry) => [entry.pid, entry]),
  );

  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('TREE|')) continue;
    if (line.startsWith('LOCAL|')) {
      const parts = line.split('|');
      if (parts.length < 5) continue;
      const pid = Number.parseInt(parts[1]?.trim() ?? '', 10);
      const ppid = Number.parseInt(parts[2]?.trim() ?? '', 10);
      if (!Number.isFinite(pid) || !Number.isFinite(ppid) || ppid !== selfPid || seen.has(pid)) {
        continue;
      }
      const entry = localByPid.get(pid);
      if (!entry || !matchesWindowsLocalExecutable(entry.executablePath, parts[3] ?? '', parts.slice(4).join('|'))) {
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

async function runWindowsScan(
  acpHarnessPids: readonly number[] = [],
  localAgentProcesses: readonly RegisteredLocalAgentProcess[] = [],
  includeProcessTree = false,
): Promise<{ engineRoots: AgentProcessRoot[]; treeNodes: ProcessTreeNode[] }> {
  const script = buildWindowsScanScript(
    process.pid,
    acpHarnessPids,
    localAgentProcesses,
    includeProcessTree,
  );
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  return {
    engineRoots: parseWindowsAgentProcesses(stdout, process.pid, acpHarnessPids, localAgentProcesses),
    treeNodes: includeProcessTree ? parseWindowsProcessTreeNodes(stdout) : [],
  };
}

async function scanWindows(
  acpHarnessPids: readonly number[] = [],
  localAgentProcesses: readonly RegisteredLocalAgentProcess[] = [],
): Promise<AgentProcessRoot[]> {
  const { engineRoots } = await runWindowsScan(acpHarnessPids, localAgentProcesses);
  return engineRoots;
}

function readSafeList<T>(list?: () => readonly T[]): readonly T[] {
  if (!list) return [];
  try {
    return list();
  } catch {
    return [];
  }
}

function listWindowsProcessTreeNodes(): ProcessTreeNode[] | null {
  const processes = listWin32ProcessesNative({
    includeMemory: false,
    includeCommandLine: false,
    includeExecutablePath: false,
  });
  if (processes === null) return null;
  return processes
    .filter((entry) => entry.executableName.toLowerCase() !== 'conhost.exe')
    .map((entry) => ({ pid: entry.pid, ppid: entry.ppid, startIdentity: entry.creationTimeTicks }));
}

async function scanDetachedCommandMembers(
  groups: readonly CommandProcessGroup[],
): Promise<AgentProcessRoot[]> {
  if (groups.length === 0) return [];
  const { stdout } = await execFileAsync('ps', ['-Ao', 'pid=,pgid='], {
    encoding: 'utf8', timeout: 5_000, maxBuffer: 4 * 1024 * 1024,
  });
  return selectProcessGroupMembers(groups, stdout);
}

export async function scanAgentProcessTree(
  sources: AgentProcessSources,
  tracked: readonly AgentProcessRow[],
): Promise<AgentProcessRow[]> {
  const harnessPids = readSafeList(sources.listAcpHarnessPids);
  const selfPid = process.pid;
  if (process.platform === 'win32') {
    const nativeNodes = listWindowsProcessTreeNodes();
    const { engineRoots, treeNodes } = await runWindowsScan(
      harnessPids,
      readSafeList(sources.listLocalAgentProcesses),
      nativeNodes === null,
    );
    if (nativeNodes === null && treeNodes.length === 0) {
      throw new Error('Windows process tree snapshot unavailable');
    }
    const nodes = nativeNodes ?? treeNodes;
    const commandRoots = selectDirectChildren(
      readSafeList(sources.listTaskExecutorProcesses),
      nodes,
      selfPid,
    );
    return expandAgentProcessTree({
      roots: [...engineRoots, ...commandRoots],
      tracked,
      nodes,
      selfPid,
      isRealChild: isBornAfterWindowsParent,
    });
  }
  const [{ rows: nodes }, detachedMembers] = await Promise.all([
    scanOsProcesses(),
    scanDetachedCommandMembers(readSafeList(sources.listDetachedCommandGroups)),
  ]);
  const commandRoots = selectDirectChildren(
    readSafeList(sources.listTaskExecutorProcesses),
    nodes,
    selfPid,
  );
  return expandAgentProcessTree({
    roots: [...findPosixAgentRoots(nodes, selfPid, harnessPids), ...commandRoots, ...detachedMembers],
    tracked,
    nodes,
    selfPid,
  });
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

async function taskpolicy(args: string[], log: WatcherLogger): Promise<boolean> {
  try {
    await execFileAsync('/usr/sbin/taskpolicy', args, { timeout: 5_000 });
    return true;
  } catch (err) {
    log.debug('taskpolicy failed; retrying on the next sweep', {
      args,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function systemErrnoCode(err: unknown): string | undefined {
  const e = err as NodeJS.ErrnoException & { info?: { code?: string } };
  if (typeof e?.info?.code === 'string') return e.info.code;
  if (typeof e?.code === 'string' && e.code !== 'ERR_SYSTEM_ERROR') return e.code;
  const match = /\b(EACCES|EPERM|ESRCH)\b/.exec(String(e?.message ?? ''));
  return match?.[1];
}

function applyNice(
  pid: number,
  tier: AgentProcessPriority,
  prevTier: AgentProcessPriority | undefined,
  log: WatcherLogger,
): ApplyPriorityResult {
  const target = priorityValue(tier);
  try {
    const current = os.getPriority(pid);
    const setByPreviousTier = prevTier !== undefined && current === priorityValue(prevTier);
    const lowers = tier !== 'normal' && current < target;
    if (current !== target && (lowers || setByPreviousTier)) os.setPriority(pid, target);
    return 'applied';
  } catch (err) {
    const code = systemErrnoCode(err);
    if (code === 'ESRCH') return 'process-gone';
    if (code === 'EPERM' || code === 'EACCES') return 'nice-raise-refused';
    log.debug('setPriority failed', { pid, tier, code, error: String(err) });
    return 'applied';
  }
}

function makeDefaultApplyPriority(log: WatcherLogger) {
  return async (
    pid: number,
    tier: AgentProcessPriority,
    prevTier: AgentProcessPriority | undefined,
  ): Promise<ApplyPriorityResult> => {
    if (process.platform !== 'darwin') return applyNice(pid, tier, prevTier, log);
    if (tier === 'lowest') {
      return (await taskpolicy(['-b', '-p', String(pid)], log)) ? 'applied' : 'failed';
    }
    if (prevTier === 'lowest' && !(await taskpolicy(['-B', '-p', String(pid)], log))) {
      return 'failed';
    }
    return 'applied';
  };
}

export function createAgentProcessPriorityWatcher(
  deps: AgentProcessPriorityWatcherDeps,
): AgentProcessPriorityWatcher {
  const { readPriority, scanAgentProcesses, applyPriority, log } = deps;
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  const applied = new Map<number, { row: AgentProcessRow; tier: AgentProcessPriority }>();
  let activeTier: AgentProcessPriority = 'normal';
  let inheritedTier: AgentProcessPriority | undefined;
  let settleSweepsLeft = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let ticking = false;

  function beginTierChange(next: AgentProcessPriority): void {
    if (activeTier !== 'normal' && inheritedTier !== 'lowest') inheritedTier = activeTier;
    activeTier = next;
    settleSweepsLeft = SETTLE_SWEEPS_AFTER_TIER_CHANGE;
  }

  function forgetVanished(rows: readonly AgentProcessRow[]): void {
    const identities = new Map(rows.map((row) => [row.pid, row.startIdentity]));
    for (const [pid, entry] of applied) {
      if (identities.get(pid) !== entry.row.startIdentity) applied.delete(pid);
    }
  }

  function logEngineResult(
    row: AgentProcessRow,
    tier: AgentProcessPriority,
    prevTier: AgentProcessPriority | undefined,
    result: ApplyPriorityResult,
  ): void {
    const { pid, kind } = row;
    if (tier === 'normal') {
      log.info('agent process priority restore attempted', {
        pid,
        kind,
        niceRestored: result === 'applied',
      });
    } else if (result === 'nice-raise-refused') {
      log.warn('agent process priority partially applied: nice stuck at previous tier', {
        pid,
        kind,
        requestedTier: tier,
        stuckAtTier: prevTier ?? 'unknown',
      });
    } else if (result === 'applied') {
      log.info('agent process priority lowered', { pid, kind, tier });
    }
  }

  async function sweep(desired: AgentProcessPriority): Promise<number> {
    const rows = await scanAgentProcesses([...applied.values()].map((entry) => entry.row));
    forgetVanished(rows);
    const managedRoots = new Set(
      rows.filter((row) => applied.has(row.rootPid)).map((row) => row.rootPid),
    );
    let changed = 0;
    let commandProcesses = 0;
    for (const row of rows) {
      const tracked = applied.get(row.pid);
      const underManagedRoot = managedRoots.has(row.rootPid);
      if (tracked?.tier === desired) continue;
      if (desired === 'normal' && !tracked && !underManagedRoot) continue;
      const prevTier = tracked?.tier ?? (underManagedRoot ? inheritedTier : undefined);
      const result = await applyPriority(row.pid, desired, prevTier);
      changed += 1;
      if (result === 'process-gone') applied.delete(row.pid);
      else if (result !== 'failed') applied.set(row.pid, { row, tier: desired });
      if (row.pid === row.rootPid) logEngineResult(row, desired, prevTier, result);
      else if (result === 'applied') commandProcesses += 1;
    }
    if (commandProcesses > 0 && settleSweepsLeft > 0) {
      log.info('agent command priority adjusted', { tier: desired, processes: commandProcesses });
    }
    return changed;
  }

  async function tickOnce(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      const desired = readPriority();
      if (desired !== activeTier) beginTierChange(desired);
      if (desired === 'normal' && applied.size === 0) {
        inheritedTier = undefined;
        return;
      }
      const changed = await sweep(desired);
      deps.onManaged?.(desired, applied.size);
      settleSweepsLeft = changed === 0 ? 0 : Math.max(0, settleSweepsLeft - 1);
      if (settleSweepsLeft === 0) {
        inheritedTier = undefined;
        if (desired === 'normal') applied.clear();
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
  scanAgentProcessTree,
  scanWindows,
  buildWindowsScanScript,
  parseWindowsAgentProcesses,
};

export function startAgentProcessPriorityWatcher(
  sources: AgentProcessSources = {},
): AgentProcessPriorityWatcher {
  const log = createLogger('agent-process-priority');
  const watcher = createAgentProcessPriorityWatcher({
    readPriority: () => resourceGovernor().processPriority(),
    onManaged: (tier, processes) => resourceGovernor().noteSlowedProcesses(tier === 'lowest' ? processes : 0),
    scanAgentProcesses: (tracked) => scanAgentProcessTree(sources, tracked),
    applyPriority: makeDefaultApplyPriority(log),
    log,
  });
  watcher.start();
  return watcher;
}
