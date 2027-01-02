import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

import { allUserDataDirNames } from '@cindy/maker-shared/brand-identity';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { buildClaudePathMarkers, registerClaudeEngineRootMarkers } from '../claude-orphan-reaper.js';
import {
  listWin32ProcessesNative,
  type Win32NativeProcessInfo,
} from '../utils/win32NativeProbe.js';
import { WINDOWS_PROCESS_SCAN_SCRIPT } from './windowsProcessScanProtocol.js';
import { runWindowsProcessScanWorker } from './windowsProcessScanWorkerClient.js';

const execFileAsync = promisify(execFile);

export type MonitoredAgentKind = 'claude' | 'codex' | 'pi' | 'acp';

export interface OsProcessRow {
  pid: number;
  ppid: number;
  state: string | null;
  cmdLineLower: string;
  executablePath?: string | null;
  memoryKb: number;
  cpuPercent: number | null;
  cpuTimeMs: number | null;
  startIdentity: string | null;
}

export interface OsProcessSnapshot {
  rows: OsProcessRow[];
  childrenByParent: Map<number, number[]>;
}

export function buildCodexPathMarkers(dirNames: readonly string[]): string[] {
  return dirNames.flatMap((dirName) => {
    const dir = dirName.toLowerCase();
    return [
      `appdata\\roaming\\${dir}\\codex\\`,
      `appdata\\roaming\\${dir}\\codex-package\\`,
      `appdata/roaming/${dir}/codex/`,
      `appdata/roaming/${dir}/codex-package/`,
      `/library/application support/${dir}/codex/`,
      `/library/application support/${dir}/codex-package/`,
    ];
  });
}

export function buildLinuxPathMarkers(
  dirNames: readonly string[],
  kind: 'claude-code' | 'codex',
): string[] {
  return dirNames.flatMap((dirName) => {
    const dir = dirName.toLowerCase();
    const installSubdirs = kind === 'codex' ? ['codex', 'codex-package'] : [kind];
    return [
      ...installSubdirs.map((installSubdir) => `/.config/${dir}/${installSubdir}/`),
      `/.config/${dir}/agent-runtime/${kind}/`,
    ];
  });
}

const CLAUDE_MARKERS = [
  ...buildClaudePathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION)),
  ...buildLinuxPathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION), 'claude-code'),
  'apps\\claude-code-bin\\',
  'apps/claude-code-bin/',
];

const CODEX_MARKERS = [
  ...buildCodexPathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION)),
  ...buildLinuxPathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION), 'codex'),
  'apps\\codex-bin\\',
  'apps\\codex-package-bin\\',
  'apps/codex-package-bin/',
  'apps/codex-bin/',
];

const runtimeUserDataMarkers: { claude: string[]; codex: string[]; pi: string[] } = {
  claude: [],
  codex: [],
  pi: [],
};

const runtimeEngineRootMarkers: { claude: string[]; codex: string[] } = {
  claude: [],
  codex: [],
};

function markersForRoot(rootPath: string, kind: 'claude-code' | 'codex' | 'pi'): string[] {
  const slashBase = rootPath.trim().replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  if (!rootPath.trim()) return [];
  const installSubdirs = kind === 'codex' ? ['codex', 'codex-package'] : [kind];
  const out: string[] = [];
  for (const [base, sep] of [[slashBase, '/'], [slashBase.replace(/\//g, '\\'), '\\']] as const) {
    for (const installSubdir of installSubdirs) {
      out.push(`${base}${sep}${installSubdir}${sep}`);
    }
    out.push(`${base}${sep}agent-runtime${sep}${kind}${sep}`);
  }
  return out;
}

export function registerUserDataMarkers(userDataPath: string): void {
  runtimeUserDataMarkers.claude = markersForRoot(userDataPath, 'claude-code');
  runtimeUserDataMarkers.codex = markersForRoot(userDataPath, 'codex');
  runtimeUserDataMarkers.pi = markersForRoot(userDataPath, 'pi');
}

export function registerEngineRootMarkers(engineRootPath: string): void {
  runtimeEngineRootMarkers.claude = markersForRoot(engineRootPath, 'claude-code');
  runtimeEngineRootMarkers.codex = markersForRoot(engineRootPath, 'codex');
  registerClaudeEngineRootMarkers(engineRootPath);
}

export function classifyAgentCommandLine(
  cmdLineLower: string,
): 'claude' | 'codex' | 'pi' | null {
  if (
    CLAUDE_MARKERS.some((m) => cmdLineLower.includes(m)) ||
    runtimeUserDataMarkers.claude.some((m) => cmdLineLower.includes(m)) ||
    runtimeEngineRootMarkers.claude.some((m) => cmdLineLower.includes(m))
  ) {
    return 'claude';
  }
  if (
    CODEX_MARKERS.some((m) => cmdLineLower.includes(m)) ||
    runtimeUserDataMarkers.codex.some((m) => cmdLineLower.includes(m)) ||
    runtimeEngineRootMarkers.codex.some((m) => cmdLineLower.includes(m))
  ) {
    return 'codex';
  }
  if (
    PI_MARKERS.some((m) => cmdLineLower.includes(m)) ||
    runtimeUserDataMarkers.pi.some((m) => cmdLineLower.includes(m))
  ) {
    return 'pi';
  }
  return null;
}

export function buildPiPathMarkers(dirNames: readonly string[]): string[] {
  return [
    'apps\\pi-bin\\',
    'apps/pi-bin/',
    ...dirNames.flatMap((dirName) => {
    const dir = dirName.toLowerCase();
    return [
      `appdata\\roaming\\${dir}\\pi\\`,
      `appdata/roaming/${dir}/pi/`,
      `/library/application support/${dir}/pi/`,
      `/.config/${dir}/pi/`,
    ];
    }),
  ];
}

const PI_MARKERS = buildPiPathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION));

let runtimePiMarkers: string[] = [];

export function registerPiUserDataMarkers(userDataPath: string): void {
  const lower = userDataPath.trim().toLowerCase();
  if (!lower) {
    runtimePiMarkers = [];
    return;
  }
  const variants = new Set([lower.replace(/\\/g, '/'), lower.replace(/\//g, '\\')]);
  runtimePiMarkers = [...variants].map((v) => {
    const sep = v.includes('\\') ? '\\' : '/';
    return `${v}${sep}pi${sep}`;
  });
}

export function classifyMonitoredAgentCommandLine(
  cmdLineLower: string,
): MonitoredAgentKind | null {
  const base = classifyAgentCommandLine(cmdLineLower);
  if (base) return base;
  if (
    PI_MARKERS.some((m) => cmdLineLower.includes(m)) ||
    runtimePiMarkers.some((m) => cmdLineLower.includes(m))
  ) {
    return 'pi';
  }
  return null;
}

export function isElectronNodeUtilityCommandLine(cmdLineLower: string): boolean {
  return (
    cmdLineLower.includes('--type=utility') &&
    cmdLineLower.includes('node.mojom.nodeservice')
  );
}

const POSIX_PS_ROW_RE =
  /^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+\s+\S+\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/;

const POSIX_PS_ARGS = ['-Aww', '-o', 'pid=,ppid=,stat=,%cpu=,rss=,lstart=,command='];

export function buildPosixProcessScanEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...baseEnv, LC_ALL: 'C', TZ: 'UTC0' };
}

export function parsePosixProcessTable(psOutput: string): OsProcessRow[] {
  const rows: OsProcessRow[] = [];
  for (const raw of psOutput.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(POSIX_PS_ROW_RE);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const ppid = Number.parseInt(match[2], 10);
    const cpuPercent = Number.parseFloat(match[4]);
    const rssKb = Number.parseInt(match[5], 10);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    rows.push({
      pid,
      ppid,
      state: match[3],
      cmdLineLower: match[7].toLowerCase(),
      memoryKb: Number.isFinite(rssKb) ? rssKb : 0,
      cpuPercent: Number.isFinite(cpuPercent) ? cpuPercent : 0,
      cpuTimeMs: null,
      startIdentity: match[6].replace(/\s+/g, ' '),
    });
  }
  return rows;
}

export function parseWindowsProcessTable(stdout: string): OsProcessRow[] {
  const rows: OsProcessRow[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('|');
    if (parts.length < 7) continue;
    const pid = Number.parseInt(parts[0]?.trim() ?? '', 10);
    const ppid = Number.parseInt(parts[1]?.trim() ?? '', 10);
    const workingSetBytes = Number.parseInt(parts[2]?.trim() ?? '', 10);
    const cpuTime100ns = Number.parseInt(parts[3]?.trim() ?? '', 10);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    rows.push({
      pid,
      ppid,
      state: null,
      executablePath: parts[5] || null,
      cmdLineLower: parts.slice(6).join('|').toLowerCase(),
      memoryKb: Number.isFinite(workingSetBytes) ? Math.round(workingSetBytes / 1024) : 0,
      cpuPercent: null,
      cpuTimeMs: Number.isFinite(cpuTime100ns) ? cpuTime100ns / 10_000 : null,
      startIdentity: parts[4]?.trim() || null,
    });
  }
  return rows;
}

export function buildChildrenByParent(rows: readonly OsProcessRow[]): Map<number, number[]> {
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    const siblings = childrenByParent.get(row.ppid);
    if (siblings) siblings.push(row.pid);
    else childrenByParent.set(row.ppid, [row.pid]);
  }
  return childrenByParent;
}

export function collectDescendantPids(
  rootPid: number,
  childrenByParent: Map<number, number[]>,
): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const stack: number[] = [rootPid];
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

async function scanPosix(): Promise<OsProcessSnapshot> {
  const { stdout } = await execFileAsync(
    'ps',
    POSIX_PS_ARGS,
    {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
      env: buildPosixProcessScanEnv(process.env),
    },
  );
  const rows = parsePosixProcessTable(stdout);
  return { rows, childrenByParent: buildChildrenByParent(rows) };
}

export const WINDOWS_PROCESS_SCAN_FAILURE_BACKOFF_MS = 30_000;

interface WindowsProcessScannerOptions {
  runWorker(): Promise<string>;
  now?: () => number;
  failureBackoffMs?: number;
}

export function createWindowsProcessScanner(
  options: WindowsProcessScannerOptions,
): () => Promise<OsProcessSnapshot> {
  const now = options.now ?? Date.now;
  const failureBackoffMs = options.failureBackoffMs ?? WINDOWS_PROCESS_SCAN_FAILURE_BACKOFF_MS;
  let retryAfterMs = Number.NEGATIVE_INFINITY;

  return async () => {
    if (now() < retryAfterMs) return { rows: [], childrenByParent: new Map() };
    try {
      const stdout = await options.runWorker();
      retryAfterMs = Number.NEGATIVE_INFINITY;
      const rows = parseWindowsProcessTable(stdout);
      return { rows, childrenByParent: buildChildrenByParent(rows) };
    } catch (error) {
      retryAfterMs = now() + failureBackoffMs;
      throw error;
    }
  };
}

const scanWindows = createWindowsProcessScanner({
  runWorker: process.versions.electron ? runWindowsProcessScanWorker : async () => {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SCAN_SCRIPT], {
      encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    });
    return stdout;
  },
});

export function scanOsProcesses(): Promise<OsProcessSnapshot> {
  return process.platform === 'win32' ? scanWindows() : scanPosix();
}

export function win32NativeRowsToOsProcessRows(
  nativeRows: readonly Win32NativeProcessInfo[],
): OsProcessRow[] {
  return nativeRows.map((row) => ({
    pid: row.pid,
    ppid: row.ppid,
    state: null,
    executablePath: row.executablePath,
    cmdLineLower: (row.commandLine || row.executablePath || row.executableName || '')
      .replace(/\r|\n/g, ' ')
      .toLowerCase(),
    memoryKb: Math.round(row.workingSetBytes / 1024),
    cpuPercent: null,
    cpuTimeMs: row.cpuTime100ns !== null ? row.cpuTime100ns / 10_000 : null,
    startIdentity: row.creationTimeTicks,
  }));
}

interface WindowsSyncProcessScannerOptions {
  listNativeProcesses?: () => Win32NativeProcessInfo[] | null;
  runPowerShellSync?: () => string;
}

export function createWindowsSyncProcessScanner(
  options: WindowsSyncProcessScannerOptions = {},
): () => OsProcessSnapshot {
  const listNative =
    options.listNativeProcesses ??
    (() =>
      listWin32ProcessesNative({
        includeMemory: true,
        includeCommandLine: true,
        includeExecutablePath: true,
      }));
  const runPowerShellSync =
    options.runPowerShellSync ??
    (() =>
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SCAN_SCRIPT],
        {
          encoding: 'utf8',
          timeout: 10_000,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
        },
      ));
  return () => {
    const nativeRows = listNative();
    if (nativeRows !== null) {
      const rows = win32NativeRowsToOsProcessRows(nativeRows);
      return { rows, childrenByParent: buildChildrenByParent(rows) };
    }
    const rows = parseWindowsProcessTable(runPowerShellSync());
    return { rows, childrenByParent: buildChildrenByParent(rows) };
  };
}

const scanWindowsSync = createWindowsSyncProcessScanner();

export function scanOsProcessesSync(): OsProcessSnapshot {
  if (process.platform === 'win32') {
    return scanWindowsSync();
  }

  const stdout = execFileSync('ps', POSIX_PS_ARGS, {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
    env: buildPosixProcessScanEnv(process.env),
  });
  const rows = parsePosixProcessTable(stdout);
  return { rows, childrenByParent: buildChildrenByParent(rows) };
}
