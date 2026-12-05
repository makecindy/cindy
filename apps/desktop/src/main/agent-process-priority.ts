/**
 * agent-process-priority —— agent 进程优先级降档 watcher(资源占用治理第三层)。
 *
 * 动机: 并发闸门与工具链限核都管不住"任意重命令抢占前台"——优先级是内核层的,
 * 对 agent 进程树里的一切子进程(bash / 测试 / 构建)都生效:降档后 agent 照常
 * 用满空闲核,但用户前台应用永远优先,机器不再卡顿。
 *
 * 实现方式: claude 子进程由 Claude SDK 内部 spawn(host 拿不到 pid),codex / pi 由
 * maker-core spawn,acp 插件引擎(如 agy / dsh)运行在每任务独立的 utilityProcess
 * harness 下 —— 统一用周期扫描:
 *  - 内置引擎: 找到"当前主进程直接子进程 + 命中本产品 agent 二进制路径 marker"的进程;
 *  - ACP 插件引擎: 以运行期登记的活体 harness PID 为根(先核对 ppid == 本进程防 PID
 *    复用),定位其拉起的实际 ACP CLI 子进程(跳过共享插件 worker 与 harness utilityProcess
 *    宿主本身,避免影响插件 IPC 响应;若经 sh/cmd 等壳启动则再向下穿透一层);
 * 按设置档位调 os.setPriority;后续 spawn 的子进程(bash / 测试 / 构建)自动继承。发现
 * 窗口 ≤ intervalMs,即会话最初几秒启动的命令可能仍以原优先级跑完 —— 可接受,重负载通常
 * 出现在会话中后期。
 *
 * 档位映射:
 *  - 'low'    → PRIORITY_BELOW_NORMAL(nice 10 / Windows BELOW_NORMAL)
 *  - 'lowest' → PRIORITY_LOW(nice 19 / Windows IDLE);macOS 额外 taskpolicy -b
 *               (Darwin 背景 QoS,压到能效核)
 *  - 'normal' → 只对**曾被本 watcher 降档**的进程尝试恢复;POSIX 非特权进程
 *               无法调回已升高的 nice(EPERM 静默接受,新进程自然是 normal),
 *               macOS 的 taskpolicy -B 钳制清除是例外、可恢复。
 *
 * 安全边界: 内置引擎只匹配 ppid == 本进程 且命令行带产品二进制 marker 的进程;ACP
 * 引擎只匹配"本实例登记的活体 harness(且当前快照中 ppid == 本进程)所派生的子进程",
 * 绝不触碰共享插件 worker、无关 Electron helper、外部安装的 claude/codex/agy 或
 * 另一个 Cindy 实例的进程。所有失败 best-effort,永不影响 agent 功能。
 */

import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

import { app } from 'electron';

import { allUserDataDirNames } from '@cindy/maker-shared/brand-identity';

import { CURRENT_CINDY_REGION } from '../shared/brandRegion.js';
import { buildClaudePathMarkers } from './claude-orphan-reaper.js';
import { createLogger } from './logger';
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

/**
 * 单进程调档结果:
 *  - 'applied'            : 目标档已生效(或至少 setPriority 成功)
 *  - 'process-gone'       : 进程已退出(ESRCH),从账上移除
 *  - 'nice-raise-refused' : POSIX 拒绝调高优先级(EPERM/EACCES)——nice 停留在
 *                           原档;darwin 的 taskpolicy 钳制部分仍按目标档调整过
 */
export type ApplyPriorityResult = 'applied' | 'process-gone' | 'nice-raise-refused';

interface WatcherLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

export interface AgentProcessPriorityWatcherDeps {
  readPriority: () => AgentProcessPriority;
  scanAgentProcesses: () => Promise<AgentProcessRow[]>;
  /** 对单个进程应用档位;结果语义见 ApplyPriorityResult。 */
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
  /** 单次 tick(测试用;生产由内部 interval 驱动)。 */
  tickOnce(): Promise<void>;
}

/**
 * codex 二进制路径 marker(与 buildClaudePathMarkers 同构):
 * <userData>/codex[-package]/<ver>/ 及 dev checkout 的 apps/codex-package-bin/。
 */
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

/**
 * Linux 布局 marker:userData 在 ~/.config/<dir>/ 下。覆盖两种托管形态——
 * legacy `<userData>/<kind>/<version>/` 与 linux-runtime-fallback 的
 * `<userData>/agent-runtime/<kind>/bin/`(见 agent-binaries/linux-runtime-fallback.ts
 * privateBinaryPath;打包 Linux 走这条,不加就整平台失明,bot review P1)。
 * agent-runtime 布局当前仅 Linux 使用,mac/win 无需对应新增。
 */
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

/**
 * pi 二进制路径 marker,布局见 agent-binaries/index.ts CONFIG.pi:托管装在
 * <userData>/pi/<version>/,dev 为 apps/pi-bin/<platform>/。与 process-monitor/
 * agent-scan 的 buildPiPathMarkers 是同一套路径;那边 import 本文件(分类复用),
 * 反向复用会成环,两处需同步修改。
 */
const PI_MARKERS = [
  'apps\\pi-bin\\',
  'apps/pi-bin/',
  ...allUserDataDirNames(CURRENT_CINDY_REGION).flatMap((dirName) => {
    const dir = dirName.toLowerCase();
    return [
      `appdata\\roaming\\${dir}\\pi\\`,
      `appdata/roaming/${dir}/pi/`,
      `/library/application support/${dir}/pi/`,
      `/.config/${dir}/pi/`,
    ];
  }),
];

/**
 * 运行时 userData 派生 marker:Linux 的 userData 可被 XDG_CONFIG_HOME /
 * --user-data-dir 重定向,静态 ~/.config/<brand>/ 形态的 marker 会整体失配,
 * watcher 静默失明(bot review fresh evidence)。以 app.getPath('userData') 的
 * 实际解析值补一组 marker;静态品牌 marker 仍保留(覆盖历史目录名与另一实例
 * 的标准布局)。start 入口注册,重复调用整组替换(幂等)。
 */
const runtimeUserDataMarkers: { claude: string[]; codex: string[]; pi: string[] } = {
  claude: [],
  codex: [],
  pi: [],
};

export function registerUserDataMarkers(userDataPath: string): void {
  const markersFor = (kind: 'claude-code' | 'codex' | 'pi'): string[] => {
    const lower = userDataPath.toLowerCase();
    // 命令行里的分隔符形态可能与 app.getPath 返回值不同(Windows 下 / 与 \ 混用),
    // 两种形态都登记;非本平台形态的变体永不命中,无害。
    const variants = new Set([lower.replace(/\\/g, '/'), lower.replace(/\//g, '\\')]);
    const out: string[] = [];
    const installSubdirs = kind === 'codex' ? ['codex', 'codex-package'] : [kind];
    for (const v of variants) {
      const sep = v.includes('\\') ? '\\' : '/';
      for (const installSubdir of installSubdirs) {
        out.push(`${v}${sep}${installSubdir}${sep}`);
      }
      out.push(`${v}${sep}agent-runtime${sep}${kind}${sep}`);
    }
    return out;
  };
  runtimeUserDataMarkers.claude = markersFor('claude-code');
  runtimeUserDataMarkers.codex = markersFor('codex');
  runtimeUserDataMarkers.pi = markersFor('pi');
}

/** 命令行(已小写)→ agent 种类;不命中任何 marker = 不是我们的 agent 进程。 */
export function classifyAgentCommandLine(
  cmdLineLower: string,
): 'claude' | 'codex' | 'pi' | null {
  if (
    CLAUDE_MARKERS.some((m) => cmdLineLower.includes(m)) ||
    runtimeUserDataMarkers.claude.some((m) => cmdLineLower.includes(m))
  ) {
    return 'claude';
  }
  if (
    CODEX_MARKERS.some((m) => cmdLineLower.includes(m)) ||
    runtimeUserDataMarkers.codex.some((m) => cmdLineLower.includes(m))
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

const POSIX_PS_ROW_RE = /^(\d+)\s+(\d+)\s+(.+)$/;
/** POSIX 壳/启动器包装(如 sh -c agy / env agy):命中后再向下穿透 1 层找到实际 ACP CLI。 */
const POSIX_WRAPPER_RE = /^(?:-\s*)?(?:[^\s]*\/)?(?:sh|dash|bash|zsh|env)(?:\s|$)/;
/** Windows 壳包装(如 npm .cmd 走 cmd.exe /c → agy.exe):命中后再向下穿透 1 层。 */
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

/**
 * POSIX: 一次 ps 全表,返回:
 *  1) 本进程直接子进程且命中内置 agent marker 的进程(claude / codex / pi);
 *  2) 活体 ACP harness(须先在同快照确认 ppid === selfPid 防 PID 复用)拉起的
 *     子进程(及经 shell/env 包装启动的直接孙进程),不降 harness 宿主本身。
 */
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
  // -ww: macOS ps 默认按显示宽度截断 command 列,长路径(长用户名/重定向
  // userData)会把 /claude-code/ marker 截掉导致扫描静默漏认;重复 -w 取消截断。
  const { stdout } = await execFileAsync('ps', ['-Aww', '-o', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return parsePosixAgentProcesses(stdout, process.pid, acpHarnessPids);
}

/**
 * Windows CIM 扫描按进程名过滤(命令行全表扫描太慢)。新增受治理的 agent 二进制
 * 时同步这里;漏名等于该类 agent 的优先级治理在 Windows 整体失明(2026-10-25
 * 本机事故:pi 会话全速清理脚本占满一核,治理设置对 pi 无效,即此漏名)。
 * ACP 插件引擎二进制名不固定(agy.exe / dsh.exe / node.exe 等),在存在活体
 * harness PID 时于同一次 PowerShell 调用里按 ParentProcessId 定向补查。
 */
export const WINDOWS_AGENT_PROCESS_NAMES = ['claude.exe', 'codex.exe', 'pi.exe'] as const;

export function buildWindowsScanScript(
  selfPid: number,
  acpHarnessPids: readonly number[] = [],
): string {
  // 与 claude-orphan-reaper 的 Windows 扫描同一套写法(含行尾管道符的坑,见其注释)。
  const filter = WINDOWS_AGENT_PROCESS_NAMES.map((name) => `Name='${name}'`).join(' OR ');
  const lines = [
    `Get-CimInstance Win32_Process -Filter "${filter}" |`,
    'ForEach-Object {',
    '  $cmd = ([string]$_.CommandLine) -replace "`r|`n", " "',
    '  Write-Output ("{0}|{1}|{2}" -f $_.ProcessId, $_.ParentProcessId, $cmd)',
    '}',
  ];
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
): AgentProcessRow[] {
  const rows: AgentProcessRow[] = [];
  const seen = new Set<number>();
  const acpCandidates: Array<{ pid: number; ppid: number; name: string }> = [];

  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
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

async function scanWindows(acpHarnessPids: readonly number[] = []): Promise<AgentProcessRow[]> {
  const script = buildWindowsScanScript(process.pid, acpHarnessPids);
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  return parseWindowsAgentProcesses(stdout, process.pid, acpHarnessPids);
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

function defaultScanAgentProcesses(
  listAcpHarnessPids?: () => readonly number[],
): Promise<AgentProcessRow[]> {
  const harnessPids = readSafeAcpHarnessPids(listAcpHarnessPids);
  return process.platform === 'win32' ? scanWindows(harnessPids) : scanPosix(harnessPids);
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

/** macOS taskpolicy(背景 QoS 钳制)best-effort;非 darwin no-op。 */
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

/**
 * 提取 os.setPriority 失败的真实 errno。Node 把 libuv 失败包成 SystemError:
 * 顶层 code 是 'ERR_SYSTEM_ERROR',可判定的 errno 在 err.info.code(bot review
 * fresh evidence);plain ErrnoException 形态与 message 内的 uv 错误名做兜底。
 */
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
        // POSIX 非特权进程不能调高优先级(normal←low←lowest 方向都算 raise):
        // nice 停在原档。如实上报给调用方,不装成功(bot review P1)。
        result = 'nice-raise-refused';
      } else {
        log.debug('setPriority failed', { pid, tier, code, error: String(err) });
      }
    }
    // taskpolicy 钳制与 nice 独立:即使 nice 调不回,darwin 上仍按目标档调整钳制
    // (lowest→low 清掉 -b 后,实际效果介于两档之间,是无特权下能达到的最优近似)。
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
  /**
   * 已被本 watcher 处理过的进程账本。只记非 normal 档;恢复/退出即移除。
   * tier 记的是**目标档**;niceStuck = POSIX 拒绝了本次 raise,nice 实际停在
   * 更低优先级的旧档(darwin 钳制已按目标档调整)。仍按目标档入账是有意的:
   * 无特权下重试永远失败,每 tick 重试只会空转 + 反复 spawn taskpolicy;
   * 账本的职责是"别重复动它",真实状态由日志如实记录。
   */
  const applied = new Map<number, { tier: AgentProcessPriority; niceStuck: boolean }>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let ticking = false;

  async function tickOnce(): Promise<void> {
    if (ticking) return; // 扫描慢于 interval 时跳过本 tick,不排队叠加
    ticking = true;
    try {
      const desired = readPriority();
      // 空闲快路径:设置为 normal 且没有欠恢复的进程 → 完全不扫进程表。
      if (desired === 'normal' && applied.size === 0) return;
      const rows = await scanAgentProcesses();
      const alive = new Set(rows.map((r) => r.pid));
      for (const pid of [...applied.keys()]) {
        if (!alive.has(pid)) applied.delete(pid);
      }
      for (const row of rows) {
        const prev = applied.get(row.pid);
        if (desired === 'normal') {
          if (prev === undefined) continue; // 没动过的进程绝不碰
          const result = await applyPriority(row.pid, 'normal', prev.tier);
          applied.delete(row.pid); // POSIX 恢复注定被拒,重试无意义(见账本注释)
          log.info('agent process priority restore attempted', {
            pid: row.pid,
            kind: row.kind,
            // nice-raise-refused = nice 停在降档值直到进程退出,新进程不受影响
            niceRestored: result === 'applied',
          });
        } else if (prev?.tier !== desired) {
          const result = await applyPriority(row.pid, desired, prev?.tier);
          if (result === 'process-gone') {
            applied.delete(row.pid);
          } else if (result === 'nice-raise-refused') {
            // lowest→low 这类升档:nice 卡在旧档,只有 darwin 钳制按目标档调整了。
            // 入账目标档防空转重试,日志如实说明(不写"lowered")。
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
  /** Returns OS PIDs of currently live per-task ACP plugin harness processes. */
  listAcpHarnessPids?: () => readonly number[];
}

/** 生产入口:默认依赖(设置 store + 平台扫描 + os.setPriority/taskpolicy)组装并启动。 */
export function startAgentProcessPriorityWatcher(
  options?: StartAgentProcessPriorityWatcherOptions,
): AgentProcessPriorityWatcher {
  const log = createLogger('agent-process-priority');
  try {
    // userData 实际值派生 marker(XDG_CONFIG_HOME / --user-data-dir 重定向场景)。
    registerUserDataMarkers(app.getPath('userData'));
  } catch (err) {
    log.warn('userData marker registration failed; static brand markers only', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const watcher = createAgentProcessPriorityWatcher({
    readPriority: () => readAgentResourceSettings().processPriority,
    scanAgentProcesses: () => defaultScanAgentProcesses(options?.listAcpHarnessPids),
    applyPriority: makeDefaultApplyPriority(log),
    log,
  });
  watcher.start();
  return watcher;
}
