import path from 'node:path';
import { agentDesktopInputRevision, desktopInputRevision, hasRemoteDesktopInput, isAgentDesktopInputActive, isHumanDesktopInputActive, withAgentDesktopInput } from '../remote-desktop/inputOwnership';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, unlinkSync } from 'node:fs';
import type { Stream } from 'node:stream';
import { hasProxyEnvConfig, parseOutboundProxyUrl } from '@cindy/anthropic-compat-proxy';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/index.js';
import { getSharedMcpJsonSchemaValidator } from 'cindy-tools/json-schema-validator';
import type {
  ComputerMcpCallContext,
  ComputerDriverPermissionGrant,
  ComputerDriverPermissionPlatform,
  ComputerDriverPermissionState,
  ComputerDriverStatus,
  ComputerMcpDeps,
  ComputerMcpToolName,
} from '@cindy/mcps';
import { createLogger } from '../logger.js';
// progressReporter only (not the downloader facade): this module must not pull in Electron's net transport.
import { createDownloadProgressReporter } from '../downloader/progressReporter.js';
import type { DownloadProgress } from '../../shared/downloadProgress.js';
import {
  adaptComputerDriverArgs,
  selectAdvertisedComputerDriverArgs,
  type ComputerDriverToolSchema,
} from './computer-contract.js';
import { computerResultOutcome, computerPointerTargetError, getComputerTool, isDesktopComputerTarget, isUnavailableDesktopObservation, isUnavailableWindowObservation } from '@cindy/mcps/computer';
import { callComputerToolWithOutputValidation } from './computer-output.js';
import { getPluginHostToolCaller } from './hostToolCaller.js';
import {
  isLinuxX11EwmhSession,
  LINUX_X11_EWMH_FALLBACK_SOURCE,
  LINUX_X11_EWMH_PYTHON_PATH,
  LINUX_X11_EWMH_SNAPSHOT_SCRIPT,
  LINUX_X11_EWMH_TIMEOUT_MS,
  parseLinuxX11EwmhSnapshot,
  type LinuxX11EwmhFallbackSnapshot,
} from './linuxX11Ewmh.js';


interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

interface RunDriverOptions {
  stdin?: string;
  /** Opt-in recovery at the deadline when the driver exited but pipes are still open. */
  acceptExitedOutput?: (stdout: string) => boolean;
  /** spawn 后回调子进程句柄(grant 流程需要持有以便 stale 时收割)。 */
  onChild?: (child: ChildProcess) => void;
}

interface DaemonStatus {
  running: boolean;
  message: string;
  /** daemon 进程 pid(从 `cua-driver status` 输出解析);解析不出为 null。 */
  pid: number | null;
}

interface CuaMcpSessionEntry {
  logicalSessionId: string;
  client: Client;
  transport: StdioClientTransport;
  ready: Promise<void>;
  driverSessionId: string;
  toolSchemas: Map<string, ComputerDriverToolSchema>;
  outputValidators: Map<string, JsonSchemaValidator<unknown>>;
  cursorSetup: {
    motion: CursorSetupState;
    style: CursorSetupState;
  };
}
type CursorSetupState = 'pending' | 'applied' | 'unavailable';
type CursorCapabilityState = 'unknown' | 'unavailable';

interface CuaMcpSessionCursorCapabilities {
  motion: CursorCapabilityState;
  style: CursorCapabilityState;
}

interface ProcessSnapshotEntry {
  pid: number;
  parent_pid?: number;
  name?: string;
  command?: string;
  executable?: string;
  cwd?: string;
}

interface WindowIdentity {
  kind: 'electron-dev' | 'node-dev' | 'browser' | 'terminal' | 'ios-simulator' | 'unknown';
  workspace_root?: string;
  confidence: number;
  labels: string[];
  /**
   * Model-facing routing facts about this target that the driver cannot tell
   * from the window alone. Written from the 2026-10 audit: every simulator
   * session tried synthetic clicks first, every Electron text session tried
   * keystrokes first; both routes fail and the hint names the working one.
   */
  hints?: string[];
}

interface ProcessSnapshotResult {
  processes: Map<number, ProcessSnapshotEntry>;
  available: boolean;
}

interface WindowsWin32FallbackSnapshot {
  windows: Record<string, unknown>[];
  processSnapshot: ProcessSnapshotResult;
}

export interface ComputerDriverInstallResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: ComputerDriverStatus;
  updateSource?: 'background' | 'status-only';
}

/**
 * cua-driver 更新检查结果。检查状态和已知可安装版本分别保留，网络失败
 * 不能伪装成“已是最新”，也不能抹掉此前已发现的更新。
 * updating 表示 main 侧此刻有一个更新安装在跑(设置面板关闭不影响它),
 * renderer 重新打开面板时据此恢复「更新中」态并 join 完成时刻。
 */
export interface ComputerDriverUpdateCheck {
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  updating: boolean;
  updatingInBackground?: true;
  /** Optional on the wire for older desktop peers. */
  checkStatus?: 'success' | 'error';
  checkedAt?: number;
  /**
   * 失败原因分类。checkStatus 只有 success/error 两态,无法区分「等一会就能好」
   * 与「需要用户处理」;这里单独给出可执行的那一类。旧版 renderer 忽略该字段,
   * 仍按 checkStatus 显示原来的失败文案。
   */
  checkError?: { kind: 'rate_limited' | 'network' };
  /** The latest background update in this app run; older renderers ignore it. */
  autoUpdated?: ComputerDriverAutoUpdateRecord;
}

/** One background driver update that completed in this app run. */
export interface ComputerDriverAutoUpdateRecord {
  fromVersion: string;
  version: string;
  at: number;
  /** macOS only: permissions were ready before the update and are missing after it. */
  permissionsNeedAttention: boolean;
}

/** What one background update attempt did; the desktop scheduler paces the next attempt from it. */
export type ComputerDriverAutoUpdateOutcome =
  | { kind: 'unavailable' }
  | { kind: 'busy' }
  | { kind: 'current'; version: string }
  | { kind: 'skipped'; version: string }
  | { kind: 'check-failed'; message: string }
  | { kind: 'install-failed'; version: string; message: string }
  | { kind: 'updated'; record: ComputerDriverAutoUpdateRecord };

export interface ComputerDriverPermissionGrantResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: ComputerDriverStatus;
}

export interface ComputerMcpDepsOptions {
  isComputerUseEnabled?: (context?: ComputerMcpCallContext) => boolean;
  /** Optional provider gate before the first status/tool request. */
  prepareRuntimeBeforeUse?: () => Promise<void>;
}

interface ComputerDriverStatusOptions {
  includeDoctor?: boolean;
  forcePermissionProbe?: boolean;
  /** Passive surfaces must not trigger ScreenCaptureKit authorization prompts. */
  skipPermissionProbe?: boolean;
  /**
   * 显式用户动作(重新检查 / 开启开关)专用:先重启 daemon 再实测。
   * 背景:辅助功能(AX)被用户在系统设置里撤销后,**正在运行的 daemon 感知不到**
   * (AXIsProcessTrusted 对撤销不生效,授予方向才是实时的;而屏幕录制的任何改动
   * macOS 都会直接杀掉 daemon),不重启就永远报 stale 的 granted。
   * 护栏(见 getComputerDriverStatus 实现):有 cua MCP 会话在跑、或已知屏幕录制
   * 处于「探测会弹窗」的坏状态时,跳过重启走普通探测。
   */
  freshPermissionProbe?: boolean;
  /**
   * 跳过「坏状态探测结果」的 pid 门控缓存,强制现场重新探测(不重启 daemon)。
   * 使用方:grant 流程刷新状态(main 内部),以及 renderer 授权引导轮询——引导
   * 期间权限逐项变化(授予方向 daemon 实时可见),复用缓存会把进度冻住,导致
   * 「授完第一个权限后第二个设置页永远不弹」(2026-07-03 实踩);此时系统本就在
   * 弹授权对话框,实测可能再触发的弹窗与引导语义一致。
   */
  bypassPermissionProbeCache?: boolean;
  /** Never fall back to a status implementation that may open a macOS TCC prompt. */
  passivePermissionProbeOnly?: boolean;
}

export interface ActivityTimeoutOptions {
  idleTimeoutMs: number;
  hardTimeoutMs: number;
  pollIntervalMs: number;
  /** 测试注入:进程树采样器。返回 null 表示本平台/本次不可采样。 */
  sampleTree?: (rootPid: number) => Promise<string | null>;
  /** 子进程 spawn 后回调其 pid(供下载进度采样定位进程组)。 */
  onSpawn?: (pid: number | undefined) => void;
  /** 附加环境变量(如 CUA_DRIVER_RS_VERSION 版本 pin)。 */
  extraEnv?: Record<string, string>;
}

export interface CuaDriverReleaseAsset {
  name: string;
  size: number;
}

// ── 更新下载进度采样 ──────────────────────────────────────────────────────
// 上游安装脚本用静默 curl 下载(无输出、落在随机 mktemp 目录),字节级进度
// 只能从外部观测:在安装进程组里找 curl 的命令行,取 `-o <file>` 目标文件
// stat 其大小 = 已下载字节;总字节用文件名匹配 release asset 的 size。
// Windows 无进程组/ps,不采样(renderer 退化为不定态文案)。

export interface ComputerDriverUpdateProgress {
  /** downloading = 正在下载 tarball;installing = 下载完成后的解压/落盘阶段;done = 本次更新结束(成功或失败)。 */
  phase: 'downloading' | 'installing' | 'done';
  downloadedBytes: number | null;
  totalBytes: number | null;
  background?: true;
  /** Standard progress (speed, time left) for the shared DownloadMeter. */
  download?: DownloadProgress;
}

const DRIVER_SPEED_WINDOW_MS = 5_000;

/** Adds the shared DownloadProgress to sampled installer progress; speed comes from file-size samples. */
function withStandardDriverProgress(
  onProgress: (progress: ComputerDriverUpdateProgress) => void,
): (progress: ComputerDriverUpdateProgress) => void {
  const reporter = createDownloadProgressReporter({
    initialPhase: 'downloading',
    throttleMs: 0,
    emit: () => {},
  });
  const samples: Array<{ at: number; bytes: number }> = [];
  return (progress) => {
    if (progress.phase === 'downloading' && progress.downloadedBytes !== null) {
      const now = Date.now();
      samples.push({ at: now, bytes: progress.downloadedBytes });
      while (samples.length > 2 && now - samples[0].at > DRIVER_SPEED_WINDOW_MS) samples.shift();
      const first = samples[0];
      const elapsedMs = now - first.at;
      const speedBps =
        elapsedMs > 0
          ? Math.max(0, Math.round(((progress.downloadedBytes - first.bytes) * 1000) / elapsedMs))
          : 0;
      reporter.setBytes(progress.downloadedBytes, progress.totalBytes, speedBps);
    } else if (progress.phase === 'installing') {
      reporter.setPhase('installing');
    } else if (progress.phase === 'done') {
      reporter.setPhase('completed');
    }
    onProgress({ ...progress, download: reporter.snapshot() });
  };
}
export interface ComputerRuntimePorts {
  downloadEdition: 'cn' | 'global' | 'dev';
  /** Host monitor liveness check; never treat unavailable OS facts as idle. */
  assertAvailable?(): void;
  /** Cross-process input coordinator readiness, checked before every write. */
  assertInputAvailable?(): void;
  beforeCall?(): Promise<void>;
  getPath(name: 'home' | 'temp'): string;
  powerMonitor: {
    getSystemIdleTime(): number;
    getSystemIdleState(threshold: number): string;
    on(event: 'lock-screen' | 'unlock-screen', listener: () => void): unknown;
    removeListener?(event: 'lock-screen' | 'unlock-screen', listener: () => void): unknown;
  };
  outboundFetch: typeof fetch;
  resolveOutboundProxy(url: string): string | null | undefined | Promise<string | null | undefined>;
  isSecureTarget: NonNullable<ComputerMcpDeps['isSecureTarget']>;
}
/** One runtime per execution owner; a UI attachment must never construct or dispose it. */
export function createComputerRuntime(ports: ComputerRuntimePorts) {
const app = { getPath: ports.getPath };
const { powerMonitor, outboundFetch } = ports;
const resolveDesktopOutboundProxy = ports.resolveOutboundProxy;


const logger = createLogger('mcp/cindy_computer');
/**
 * Something else on this desktop is still clearing its own overlay (the away cover's system
 * Touch ID panel). Computer Use screenshots the whole display, so it waits that out before
 * the first native read; the remote viewer's exclusion list does not cover this path.
 */
let captureBarrier: (() => Promise<void>) | null = null;
const DRIVER_COMMAND = 'cua-driver';
const STATUS_TIMEOUT_MS = 3_000;
const DOCTOR_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 45_000;
const LIGHTWEIGHT_CALL_TIMEOUT_MS = 10_000;
const CLI_FALLBACK_TIMEOUT_MS = 8_000;
const WINDOWS_WIN32_FALLBACK_TIMEOUT_MS = 4_000;
const AT_MENTION_WINDOW_CACHE_MS = 3_000;
// 安装/更新超时按「活动」而非总时长计:上游安装脚本要从 GitHub Releases
// 下载数十 MB 二进制,慢网下总时长不可预算(2026-07-02 实测固定 180s 超时
// 误杀安装、还把内层脚本的安装锁留成死锁)。活动信号 = stdout/stderr 输出
// 或安装进程树快照(pid 集合 + 累计 CPU time)变化——下载中的 curl 会持续
// 消耗 CPU,挂死的连接则完全冻结。连续 3 分钟无任何活动才判失败;另设
// 30 分钟硬上限兜底防真僵死。该操作由用户显式发起且 UI 有 pending 态。
const INSTALL_IDLE_TIMEOUT_MS = 180_000;
const INSTALL_HARD_TIMEOUT_MS = 1_800_000;
const INSTALL_ACTIVITY_POLL_MS = 15_000;
const PERMISSIONS_GRANT_TIMEOUT_MS = 210_000;
const PERMISSIONS_GRANT_SETTLE_WAIT_MS = 750;
// grant 流程的在途复用只在这个窗口内有效:上游 `permissions grant` 会一直等到
// 用户完成授权(上限 210s),用户中途走开再回来点「去授权」时,复用一个已经
// 等了很久的旧流程看起来就是「按钮点了没反应」——超过该窗口就杀旧起新。
const PERMISSIONS_GRANT_REUSE_MAX_AGE_MS = 15_000;
const MAX_STDOUT_BYTES = 5 * 1024 * 1024;
const MAX_STDERR_BYTES = 512 * 1024;
const DOCS_URL = 'https://cua.ai/docs/cua-driver';
// These origins serve executable scripts. Bind them to the installed edition rather
// than accepting an account-, project- or environment-controlled URL in a shell.
const mirrorBase = ports.downloadEdition === 'dev' ? null : ports.downloadEdition === 'cn'
  ? 'https://hotfix.cindy.com.cn/cindy/dependencies/cua-driver'
  : 'https://hotfix.cindy.app/cindy/dependencies/cua-driver';
const upstreamScripts = 'https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts';
const upstreamVersion = 'https://raw.githubusercontent.com/trycua/cua/main/.github/release-state/cua-driver-rs-published-version';
const upstreamReleases = 'https://github.com/trycua/cua/releases/download';
const unixInstallUrl = `${mirrorBase ?? upstreamScripts}/install.sh`;
const windowsInstallUrl = `${mirrorBase ?? upstreamScripts}/install.ps1`;
// SWR 后台刷新节流:打开面板即触发刷新,频繁开合面板会放大上游请求量。
const UPDATE_CHECK_REFRESH_MIN_INTERVAL_MS = 10 * 60_000;
// Background updates read only this mirror entry. The mirror workflow moves it
// after the public install test passed for a release that has soaked for a day.
const AUTO_UPDATE_VERSION_FILE = 'auto-update-version';
// A driver MCP server launched by path, from the app bundle, or as cua-driver.exe on Windows.
const FOREIGN_DRIVER_MCP_COMMAND = /(?:^|[\\/])cua-driver(?:\.exe)?"?\s+mcp(?:\s|$)/i;
// A task that starts during a driver update waits this long, then gets a retryable error.
const DRIVER_UPDATE_SESSION_WAIT_MS = 120_000;
const CUA_DRIVER_RELEASE_TAG_PREFIX = 'cua-driver-rs-v';
const UPDATE_CHECK_TIMEOUT_MS = 10_000;
const LOG_OUTPUT_PREVIEW_CHARS = 2_000;
const TYPE_TEXT_CHUNK_CHARS = 400;
const CUA_DRIVER_SESSION_PROCESS_NONCE = randomUUID().replace(/-/g, '').slice(0, 12);
// 0.12.2 changed `permissions status` into a strictly read-only daemon query.
// Older builds may touch ScreenCaptureKit while checking capturability.
const PASSIVE_PERMISSION_STATUS_MIN_VERSION = '0.12.2';
const SCREENSHOT_OUTPUT_TOOL_NAMES = new Set<ComputerMcpToolName>(['get_window_state', 'get_desktop_state']);
const DRIVER_SESSION_ARG_TOOL_NAMES = new Set<ComputerMcpToolName>([
  'get_desktop_state',
  'list_windows',
  'get_window_state',
  'verify_state',
  'click',
  'double_click',
  'right_click',
  'drag',
  'type_text',
  'set_value',
  'press_key',
  'hotkey',
  'scroll',
  'invoke_menu',
  'bring_to_front',
  'set_window_frame',
  'move_cursor',
  'get_agent_cursor_state',
  'start_recording',
]);
const CURSOR_STYLED_TOOL_NAMES = new Set<ComputerMcpToolName>([
  'get_desktop_state',
  'get_window_state',
  'click',
  'double_click',
  'right_click',
  'drag',
  'type_text',
  'set_value',
  'press_key',
  'hotkey',
  'scroll',
  'invoke_menu',
  'bring_to_front',
  'set_window_frame',
  'move_cursor',
  'start_recording',
]);
const LIGHTWEIGHT_TIMEOUT_RETRY_TOOL_NAMES = new Set<ComputerMcpToolName>([
  'get_screen_size',
  'get_cursor_position',
  'get_agent_cursor_state',
  'move_cursor',
]);
const CLI_FALLBACK_TOOL_NAMES = new Set<ComputerMcpToolName>([
  'get_screen_size',
  'get_cursor_position',
]);
// The out-of-process driver cannot consume renderer theme tokens, so keep the
// concrete Cindy brand palette here in sync with DESIGN.md §15.16 and exceptions/brand-surfaces.md.
const CINDY_CURSOR_STYLE = {
  gradient_colors: ['#DF0C27', '#A61629'],
  bloom_color: '#DF0C27',
} as const;
const CINDY_CURSOR_MOTION = {
  cursor_icon: 'arrow',
  cursor_color: '#DF0C27',
  cursor_label: BRAND_NAME,
  cursor_size: 30,
  cursor_opacity: 0.96,
} as const;
// cua-driver 0.45+ replaced cursor_color/cursor_label with session-scoped
// signature motion presets and visual effect toggles.
const CINDY_CURSOR_MOTION_V2 = {
  style: 'signature_arc',
  timing: 'relaxed',
  effects: {
    trail: 'on',
    glow: 'on',
    ripple: 'on',
    squish: 'on',
  },
} as const;
const MCP_STARTUP_TIMEOUT_MS = 10_000;
const MCP_END_SESSION_TIMEOUT_MS = 5_000;
const POSIX_PROCESS_SNAPSHOT_TIMEOUT_MS = 1_500;
const WINDOWS_PROCESS_SNAPSHOT_TIMEOUT_MS = 4_000;
const PROCESS_SNAPSHOT_CACHE_MS = 2_000;
const LIST_WINDOWS_LOCAL_ARG_NAMES = new Set(['query', 'workspace_root', 'process_name']);
const WIN32_FALLBACK_SOURCE = 'xdmaker_win32_fallback';
const WINDOWS_WIN32_FALLBACK_TOOL_NAMES = new Set<ComputerMcpToolName>(['list_windows', 'list_apps']);
// Phase one uses the upstream CuaDriver app as the real runtime and TCC
// identity.
const CUA_DRIVER_APP_BUNDLE_PATH = '/Applications/CuaDriver.app';

let computerDriverPermissionProbePaused = false;

/**
 * macOS permission panes accept application bundles as native file drags.
 * Keep the technical bundle path in main; renderer only sees "Computer Use".
 */
function getComputerDriverAppBundlePath(): string | null {
  if (process.platform !== 'darwin') return null;
  if (!existsSync(CUA_DRIVER_APP_BUNDLE_PATH)) return null;
  return CUA_DRIVER_APP_BUNDLE_PATH;
}

const WINDOWS_WIN32_WINDOW_SNAPSHOT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class XdtWin32WindowSnapshot {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }
}
'@

$windows = [System.Collections.Generic.List[object]]::new()
$callback = [XdtWin32WindowSnapshot+EnumWindowsProc]{
  param([IntPtr]$hwnd, [IntPtr]$lparam)
  try {
    $procId = [uint32]0
    [void][XdtWin32WindowSnapshot]::GetWindowThreadProcessId($hwnd, [ref]$procId)
    $rect = New-Object XdtWin32WindowSnapshot+RECT
    [void][XdtWin32WindowSnapshot]::GetWindowRect($hwnd, [ref]$rect)
    $titleBuilder = New-Object System.Text.StringBuilder 1024
    [void][XdtWin32WindowSnapshot]::GetWindowTextW($hwnd, $titleBuilder, $titleBuilder.Capacity)
    $width = [Math]::Max(0, $rect.Right - $rect.Left)
    $height = [Math]::Max(0, $rect.Bottom - $rect.Top)
    $visible = [XdtWin32WindowSnapshot]::IsWindowVisible($hwnd)
    $iconic = [XdtWin32WindowSnapshot]::IsIconic($hwnd)
    $windowId = $hwnd.ToInt64()
    if ($windowId -ge 0 -and $procId -gt 0 -and $visible -and $width -gt 0 -and $height -gt 0) {
      $windows.Add([pscustomobject]@{
        WindowId = $windowId
        ProcessId = [int]$procId
        Title = $titleBuilder.ToString()
        Left = [int]$rect.Left
        Top = [int]$rect.Top
        Width = [int]$width
        Height = [int]$height
        IsVisible = [bool]$visible
        IsIconic = [bool]$iconic
        IsOnScreen = [bool]($visible -and -not $iconic -and $width -gt 0 -and $height -gt 0)
      })
    }
  } catch {
  }
  return $true
}

[void][XdtWin32WindowSnapshot]::EnumWindows($callback, [IntPtr]::Zero)
$processes = [System.Collections.Generic.List[object]]::new()
$processIds = @($windows | ForEach-Object { $_.ProcessId } | Sort-Object -Unique)
foreach ($procId in $processIds) {
  try {
    $proc = Get-Process -Id $procId -ErrorAction Stop
    $exePath = $null
    try {
      $exePath = $proc.MainModule.FileName
    } catch {
    }
    $processes.Add([pscustomobject]@{
      ProcessId = [int]$procId
      Name = $proc.ProcessName
      ExecutablePath = $exePath
    })
  } catch {
  }
}

[pscustomobject]@{
  Windows = $windows
  Processes = $processes
} | ConvertTo-Json -Compress -Depth 6
`;

const IOS_SIMULATOR_INPUT_HINT =
  'Synthetic clicks and keystrokes are not delivered to iOS Simulator / Device Hub windows (background, foreground or AX). Observe it here if needed, but drive it with `xcrun simctl` (launch, openurl, io screenshot) or AXe.';
const WEB_CONTENT_TEXT_HINT =
  'Electron / web content: type_text into its text fields is refused in background and unreliable in foreground; use set_value with the field\'s element_token.';

let cachedProcessSnapshot: {
  expiresAt: number;
  result: ProcessSnapshotResult;
} | null = null;

let cachedAtMentionWindows: { expiresAt: number; result: unknown } | null = null;

function clearProcessSnapshotCache(): void {
  cachedProcessSnapshot = null;
}

class ComputerDriverError extends Error {
  constructor(message: string, readonly code = 'COMPUTER_DRIVER_ERROR', readonly outcomeUnknown = false) {
    super(message);
    this.name = 'ComputerDriverError';
  }
}

let permissionGrantInFlight: Promise<ExecResult> | null = null;
let permissionGrantStartedAt = 0;
let permissionGrantChild: ChildProcess | null = null;
let lastPermissionGrantResult: ExecResult | null = null;
let lastPermissionGrantError: string | null = null;
/**
 * macOS 权限探测结果缓存(按 daemon pid 门控)。daemon 端回答 `permissions status`
 * 时总会跑一次 ScreenCaptureKit 实测(screen_recording_capturable),该查询在授权
 * 缺失 / 失效状态下每次都会让 macOS 弹「CuaDriver 想要录制屏幕」系统框(status 并非
 * 真正只读,2026-07-03 经 TCC 日志实锤)。缓存 + pid 门控把 status 引发的系统弹窗
 * 压到每个 daemon 生命周期至多一次,详见 getComputerDriverStatus 内的复用条件注释。
 */
let cachedPermissionProbe: {
  daemonPid: number | null;
  raw: unknown;
  state: ComputerDriverPermissionState;
} | null = null;

/** 测试隔离用:清空权限探测缓存与 daemon 自愈启动节流。 */
function resetComputerDriverPermissionProbeCacheForTests(): void {
  cachedPermissionProbe = null;
  lastDaemonAutostartAt = 0;
  daemonAutostartInFlight = null;
  computerDriverPermissionProbePaused = false;
}

// ── macOS daemon 自愈启动 ────────────────────────────────────────────────
// macOS 修改屏幕录制授权会直接杀掉 CuaDriver daemon,而 macOS 侧上游没有
// autostart(仅 Windows 有)。daemon 掉线时 `permissions status` 只能如实报
// unknown,设置面板会一直停在「未知」。因此设置面板的权限探测(带
// forcePermissionProbe 的 status 调用)在 daemon 掉线时先按上游文档的方式把
// 它拉起来(LaunchServices 启动,TCC 归因才是 com.trycua.driver),再做探测。
// --no-permissions-gate 必带:serve 的首启 gate 缺权限时会主动弹授权框、打开
// 系统设置并阻塞启动 —— 「打开设置面板」绝不能触发那一套。
const DAEMON_AUTOSTART_MIN_INTERVAL_MS = 30_000;
const DAEMON_AUTOSTART_OPEN_TIMEOUT_MS = 5_000;
const DAEMON_AUTOSTART_WAIT_MS = 3_000;
const DAEMON_AUTOSTART_POLL_MS = 300;
let lastDaemonAutostartAt = 0;
let daemonAutostartInFlight: Promise<DaemonStatus | null> | null = null;

async function tryAutostartCuaDaemonOnce(): Promise<DaemonStatus | null> {
  const res = await runProcess(
    'open',
    ['-n', '-g', '-a', 'CuaDriver', '--args', 'serve', '--no-permissions-gate'],
    DAEMON_AUTOSTART_OPEN_TIMEOUT_MS,
  );
  // app bundle 不存在(仅 CLI 安装)等情况 open 非零退出:放弃,维持 unknown 现状。
  if (res.exitCode !== 0) return null;
  const deadline = Date.now() + DAEMON_AUTOSTART_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(DAEMON_AUTOSTART_POLL_MS);
    const status = await readDaemonStatus().catch(() => null);
    if (status?.running) {
      logger.info('cua-driver daemon autostarted for permission probe', { pid: status.pid });
      return status;
    }
  }
  logger.warn('cua-driver daemon autostart launched but daemon did not come up in time');
  return null;
}

/**
 * 节流 + 并发去重的 daemon 自愈启动;失败静默返回 null(状态维持 unknown)。
 * ignoreThrottle:fresh 探测(用户显式点重新检查/开关)刚主动停掉 daemon,
 * 必须立刻拉起,不能被 30s 节流挡住。
 */
function tryAutostartCuaDaemon(options: { ignoreThrottle?: boolean } = {}): Promise<DaemonStatus | null> {
  if (daemonAutostartInFlight) return daemonAutostartInFlight;
  if (
    !options.ignoreThrottle &&
    Date.now() - lastDaemonAutostartAt < DAEMON_AUTOSTART_MIN_INTERVAL_MS
  ) {
    return Promise.resolve(null);
  }
  lastDaemonAutostartAt = Date.now();
  const run = tryAutostartCuaDaemonOnce()
    .then((status) => {
      // 节流只针对「起不来」的失败重试(防 spawn 风暴);成功启动后清零冷却——
      // daemon 之后再被 macOS 杀掉(如授权引导中用户授了屏幕录制)时必须能立刻
      // 再拉起,否则引导流程要干等 30s 才能确认「已全部授权」。
      if (status?.running) lastDaemonAutostartAt = 0;
      return status;
    })
    .catch(() => null)
    .finally(() => {
      if (daemonAutostartInFlight === run) daemonAutostartInFlight = null;
    });
  daemonAutostartInFlight = run;
  return run;
}

/**
 * 进行中的权限探测 —— 并发调用(设置面板初载 + 开关切换等同时触发)复用同一次
 * 在途探测,避免坏状态下短时间连出两个系统授权弹窗。结果不做时间缓存,缓存语义
 * 由上面的 pid 门控承担。
 * forceNew:fresh / bypass 这类「必须第一手结论」的调用不许 join 在途探测——
 * 在途的那次可能是对重启前旧 daemon 发起的,会把 stale granted 交给刚做完
 * daemon 重启的 fresh 检查(review P2);新探测会顶替为最新在途,后续被动调用
 * join 到最新的这次。
 */
let permissionProbeInFlight: Promise<unknown> | null = null;

function probeDriverPermissionsOnce(options: { forceNew?: boolean } = {}): Promise<unknown> {
  if (!options.forceNew && permissionProbeInFlight) return permissionProbeInFlight;
  const run = readDriverJsonCommand(['permissions', 'status', '--json'], DOCTOR_TIMEOUT_MS)
    .catch((err) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }))
    .finally(() => {
      if (permissionProbeInFlight === run) permissionProbeInFlight = null;
    });
  permissionProbeInFlight = run;
  return run;
}
const cuaMcpSessions = new Map<string, CuaMcpSessionEntry>();
const cuaMcpSessionCleanups = new Map<string, Promise<void>>();
// 永久的能力/策略拒绝属于逻辑 MCP session，而不是某一代 driver transport。
// applied/pending 仍保留在 entry 内，因为新 generation 必须重新应用成功的设置。
const cuaMcpSessionCursorCapabilities = new Map<string, CuaMcpSessionCursorCapabilities>();
const cuaDriverSessionGenerations = new Map<string, number>();
// Retained across transport retries; cleared only when the owning run closes.
const cuaDriverSessionNames = new Map<string, string>();
let cuaDriverNamedRunSequence = 0;
const cuaMcpSessionCloseVersions = new Map<string, number>();
// The away cover keeps its Touch ID prompt off while the Agent drives this desktop:
// Computer Use screenshots cover the whole display and desktop clicks are global.
const computerUseListeners = new Set<() => void>();
function onComputerUseSessionsChange(listener: () => void): () => void {
  computerUseListeners.add(listener);
  return () => void computerUseListeners.delete(listener);
}
function openComputerUseSessions(): number {
  // Teardown counts as use: a session being cleaned up keeps native input alive until its
  // client has closed (see the teardown invariant in cleanupComputerDriverSessionEntry),
  // and a late capture or global click must still not meet a freshly armed system sheet.
  return cuaMcpSessions.size + cuaMcpSessionCleanups.size;
}
function notifyComputerUseSessions(): void {
  for (const listener of computerUseListeners) listener();
}

const INSTALL_SCRIPT_FETCH_FAILED = 75;

function getInstallCommand(useUpstream = false): string {
  if (process.platform === 'win32') {
    const url = useUpstream ? `${upstreamScripts}/install.ps1` : windowsInstallUrl;
    const download = `Invoke-RestMethod -ErrorAction Stop -Uri '${url}'`;
    const fallback = mirrorBase && !useUpstream
      ? `try { $cuaScript = ${download} } catch { $cuaScript = Invoke-RestMethod -ErrorAction Stop -Uri '${upstreamScripts}/install.ps1' }`
      : `$cuaScript = ${download}`;
    // Keep upstream install.ps1 from running `cua-driver connect` (which writes
    // raw cua-driver MCP/Skill entries into other local agents) or `cua-driver test`.
    return `$env:CUA_DRIVER_NO_CONNECT='1'; $env:CUA_DRIVER_NO_TEST='1'; ${fallback}; & ([ScriptBlock]::Create($cuaScript))`;
  }
  const url = useUpstream ? `${upstreamScripts}/install.sh` : unixInstallUrl;
  const download = `curl -fsSL '${url}'`;
  const fallback = mirrorBase && !useUpstream ? ` || cua_script="$(curl -fsSL '${upstreamScripts}/install.sh')"` : '';
  // Capture each fetch separately: partial bytes from a failed mirror transfer
  // must never be concatenated with a successful upstream script.
  // Keep upstream install.sh from running `cua-driver connect` or `cua-driver test`.
  return `cua_script="$(${download})"${fallback}; [ $? -eq 0 ] && CUA_DRIVER_NO_CONNECT=1 CUA_DRIVER_NO_TEST=1 /bin/bash -c "$cua_script"`;
}

function getPermissionPlatform(): ComputerDriverPermissionPlatform {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'linux') return 'linux';
  return 'unsupported';
}

function getDriverCandidates(): string[] {
  const envPath = process.env.XDT_CUA_DRIVER_PATH?.trim();
  const candidates = envPath ? [envPath] : [];
  const home = app.getPath('home');
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe'));
    }
    candidates.push(DRIVER_COMMAND);
  } else {
    candidates.push(
      path.join(home, '.local', 'bin', DRIVER_COMMAND),
      '/opt/homebrew/bin/cua-driver',
      '/usr/local/bin/cua-driver',
      DRIVER_COMMAND,
    );
  }
  return Array.from(new Set(candidates.filter(Boolean)));
}

function resolveDriverCommand(): string {
  const candidates = getDriverCandidates();
  for (const candidate of candidates) {
    if (candidate === DRIVER_COMMAND || existsSync(candidate)) {
      return candidate;
    }
  }
  return DRIVER_COMMAND;
}

function resolveDriverInvocation(args: readonly string[]): {
  command: string;
  args: string[];
  env?: Record<string, string>;
} {
  return { command: resolveDriverCommand(), args: [...args] };
}

/** Whether permission onboarding is deliberately waiting for a real app drag. */
function isComputerDriverPermissionProbePaused(): boolean {
  return computerDriverPermissionProbePaused;
}

function assertComputerDriverToolDispatchAvailable(): void {
  if (computerDriverPermissionProbePaused) {
    throw new ComputerDriverError(
      'Computer Use tool calls are paused while permission onboarding is active.',
    );
  }
}

/**
 * Pause permission probes while the app is absent from the current macOS
 * permission pane. Close active agent MCP sessions and reject new tool calls
 * so they cannot re-register a deleted app row while the guide waits for a
 * fresh drag.
 */
async function pauseComputerDriverPermissionProbe(): Promise<void> {
  computerDriverPermissionProbePaused = true;
  cachedPermissionProbe = null;
  lastDaemonAutostartAt = 0;
  await cleanupActiveComputerDriverSessions();
}

/** Resume live permission checks after System Settings contains Computer Use. */
function resumeComputerDriverPermissionProbe(): void {
  computerDriverPermissionProbePaused = false;
  cachedPermissionProbe = null;
  lastDaemonAutostartAt = 0;
}

function runDriver(args: string[], timeoutMs: number, options: RunDriverOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const invocation = resolveDriverInvocation(args);
    const child = spawn(invocation.command, invocation.args, {
      stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: invocation.env
        ? {
            ...process.env,
            ...invocation.env,
          }
        : undefined,
    });
    options.onChild?.(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let exitedSuccessfully = false;
    if (options.acceptExitedOutput) {
      child.once('exit', (code, signal) => {
        exitedSuccessfully = code === 0 && signal === null;
      });
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // A descendant can inherit the pipes and keep 'close' pending after the
      // driver exits. Give normal output the full drain window before falling back.
      if (exitedSuccessfully) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (stdout.length < MAX_STDOUT_BYTES && options.acceptExitedOutput?.(stdout)) {
          resolve({ stdout, stderr, exitCode: 0, signal: null });
          return;
        }
      } else {
        child.kill();
      }
      reject(new ComputerDriverError(`cua-driver timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    if (options.stdin !== undefined) {
      child.stdin?.on('error', () => {
        /* Child process errors are handled through the child error/close events. */
      });
      child.stdin?.end(options.stdin);
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8');
    });
    child.once('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode, signal });
    });
  });
}

/**
 * 安装前清理上游安装脚本残留的 stale 锁。
 *
 * 上游 _install-rust.sh 用 `$HOME/.cua-driver/packages/.install.lock.d`
 * (mkdir 原子锁,info 里写 holder pid)串行化并发安装;持有者被强杀时锁
 * 不会释放,后续安装会卡在 1s 轮询里等它的 600s stale 自愈——2026-07-02
 * 实测这正是「更新一直没进度」的根源。锁路径与 info 格式是上游脚本注释
 * 明确公开的行为;这里只在 holder 确认已死(kill -0 ESRCH)时才敢清,
 * 活着的慢安装绝不抢锁。返回是否清了锁,便于测试与日志。
 */
function isInstallLockHolderAlive(holderPid: number): boolean {
  try {
    process.kill(holderPid, 0);
    return true;
  } catch (err) {
    // EPERM = 存活但无权限探测,保守视为活着
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function clearStaleCuaInstallLock(
  lockDir: string = path.join(os.homedir(), '.cua-driver', 'packages', '.install.lock.d'),
  isHolderAlive: (pid: number) => boolean = isInstallLockHolderAlive,
): boolean {
  try {
    const infoPath = path.join(lockDir, 'info');
    if (!existsSync(infoPath)) return false;
    const info = readFileSync(infoPath, 'utf8');
    const pidMatch = info.match(/^pid=(\d+)/m);
    if (!pidMatch) return false;
    const holderPid = Number(pidMatch[1]);
    if (isHolderAlive(holderPid)) return false; // 真的在装,别动它的锁
    rmSync(lockDir, { recursive: true, force: true });
    logger.warn('cleared stale cua-driver install lock left by a dead installer', {
      lockDir,
      holderPid,
    });
    return true;
  } catch (err) {
    logger.debug('stale cua-driver install lock preflight failed (ignored)', {
      message: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * 采样安装进程树快照(POSIX:同进程组的 pid + 累计 CPU time + 下载文件
 * 字节数)。慢速下载阻塞在网络 IO 时 CPU TIME 的秒值可能长时间不变,单靠
 * 进程快照会误杀健康下载——把 curl `-o` 目标文件的当前大小并入快照,文件
 * 在涨即算活动。Windows 无进程组概念,返回 null(活动检测退化为仅
 * stdout/stderr,硬上限兜底)。导出仅供测试。
 */
async function sampleInstallProcessTree(rootPid: number): Promise<string | null> {
  if (process.platform === 'win32') return null;
  return new Promise((resolve) => {
    const ps = spawn('ps', ['-ax', '-o', 'pgid=,pid=,time=,command='], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    ps.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    ps.once('error', () => resolve(null));
    ps.once('close', () => {
      const lines = out
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith(`${rootPid} `) || line.split(/\s+/)[0] === String(rootPid));
      let snapshot = lines.sort().join('|');
      for (const line of lines) {
        if (line.includes('curl') && line.includes('-o')) {
          const outFile = extractCurlOutputPath(line);
          if (outFile && existsSync(outFile)) {
            try {
              snapshot += `|bytes:${statSync(outFile).size}`;
            } catch {
              /* 下载文件瞬时消失(改名/清理),忽略 */
            }
          }
        }
      }
      resolve(snapshot || null);
    });
  });
}

/** 超时/失败时终止整个安装进程组,防止内层脚本残留并占着安装锁。 */
function killInstallTree(child: { pid?: number; kill: (signal?: NodeJS.Signals) => boolean }): void {
  const pid = child.pid;
  if (process.platform === 'win32') {
    if (pid) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill();
    return;
  }
  try {
    if (pid) process.kill(-pid, 'SIGTERM');
    else child.kill();
  } catch {
    child.kill();
  }
  if (pid) {
    setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* 进程组已退出 */
      }
    }, 2_000).unref();
  }
}

/**
 * 活动感知地运行安装命令:stdout/stderr 有输出、或安装进程树快照有变化,
 * 都视为「有进度」并重置 idle 计时;连续 idleTimeoutMs 无任何活动才判失败,
 * hardTimeoutMs 是防僵死的总时长兜底。POSIX 下 detached 起新进程组,超时
 * 时整组终止(而不是只杀外层 bash 留下持锁孤儿)。
 */
function runProcessWithActivityTimeout(
  command: string,
  args: string[],
  options: ActivityTimeoutOptions,
): Promise<ExecResult> {
  const { idleTimeoutMs, hardTimeoutMs, pollIntervalMs } = options;
  const sampleTree = options.sampleTree ?? sampleInstallProcessTree;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        CUA_DRIVER_NO_MODIFY_PATH: '1',
        CUA_DRIVER_RS_NO_MODIFY_PATH: '1',
        // Cindy owns desktop automation via cindy_computer. Never let the
        // upstream installer auto-run `cua-driver connect` (which registers raw
        // cua-driver MCP in Claude/Codex/Cursor and links the cua-driver Skill
        // into ~/.agents/skills + ~/.claude/skills) or `cua-driver test`.
        CUA_DRIVER_NO_CONNECT: '1',
        CUA_DRIVER_NO_TEST: '1',
        ...options.extraEnv,
      },
    });
    options.onSpawn?.(child.pid);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let lastActivityAt = Date.now();
    let lastTreeSnapshot: string | null = null;
    let pollTimer: NodeJS.Timeout | null = null;
    let idleTimer: NodeJS.Timeout | null = null;

    const cleanupTimers = () => {
      clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (pollTimer) clearTimeout(pollTimer);
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      killInstallTree(child);
      reject(new ComputerDriverError(message));
    };
    const markActivity = () => {
      lastActivityAt = Date.now();
    };
    const armIdleCheck = () => {
      if (settled) return;
      const idleFor = Date.now() - lastActivityAt;
      if (idleFor >= idleTimeoutMs) {
        fail(`${command} showed no install progress for ${Math.round(idleFor / 1000)}s`);
        return;
      }
      idleTimer = setTimeout(armIdleCheck, Math.max(1_000, idleTimeoutMs - idleFor));
    };
    const pollTree = () => {
      if (settled) return;
      pollTimer = setTimeout(() => {
        void sampleTree(child.pid ?? -1)
          .then((snapshot) => {
            if (snapshot !== null && snapshot !== lastTreeSnapshot) {
              lastTreeSnapshot = snapshot;
              markActivity();
            }
          })
          .catch(() => {
            /* 采样失败不算活动,也不判死 */
          })
          .finally(() => pollTree());
      }, pollIntervalMs);
      pollTimer.unref?.();
    };

    const hardTimer = setTimeout(() => {
      fail(`${command} timed out after ${hardTimeoutMs}ms (hard cap)`);
    }, hardTimeoutMs);
    hardTimer.unref?.();
    armIdleCheck();
    pollTree();

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      markActivity();
      if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      markActivity();
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8');
    });
    child.once('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve({ stdout, stderr, exitCode, signal });
    });
  });
}

/**
 * Windows 上没有进程组/ps 的活动采样,且上游 install.ps1 在下载 asset 阶段
 * 静默(Invoke-WebRequest 进度被关掉)—— idle 检测只剩 stdout/stderr 一个
 * 信号,慢网下载会被误杀。因此 Windows 退化为「仅硬上限兜底」:idle 窗口
 * 拉满到硬上限,等价于不做 idle 判死。POSIX 保持 3 分钟无活动即失败。
 */
function installIdleTimeoutForPlatform(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? INSTALL_HARD_TIMEOUT_MS : INSTALL_IDLE_TIMEOUT_MS;
}

/** Translate Cindy's validated system proxy decision into env understood by installer tools. */
function buildCuaInstallerProxyEnv(
  proxyUrl: string | null | undefined,
): Record<string, string> | undefined {
  const proxy = parseOutboundProxyUrl(proxyUrl);
  if (!proxy) return undefined;
  if (proxy.kind === 'socks5') {
    const proxyUrlWithRemoteDns = proxy.url.replace(/^socks5:/, 'socks5h:');
    return { ALL_PROXY: proxyUrlWithRemoteDns, all_proxy: proxyUrlWithRemoteDns };
  }
  return {
    HTTPS_PROXY: proxy.url,
    HTTP_PROXY: proxy.url,
    https_proxy: proxy.url,
    http_proxy: proxy.url,
  };
}

async function resolveCuaInstallerProxyEnv(
  installUrl: string,
): Promise<Record<string, string> | undefined> {
  // Explicit env already reaches the child unchanged and keeps its per-host NO_PROXY semantics.
  if (hasProxyEnvConfig()) return undefined;
  try {
    return buildCuaInstallerProxyEnv(await resolveDesktopOutboundProxy(installUrl));
  } catch (err) {
    logger.debug('cua-driver installer proxy resolution failed (using inherited environment)', {
      message: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

async function runInstallCommand(
  onSpawn?: (pid: number | undefined) => void,
  targetVersion?: string,
): Promise<ExecResult> {
  clearStaleCuaInstallLock();
  const useUpstream = Boolean(targetVersion && targetVersion === upstreamFallbackVersion);
  const versionEnv: Record<string, string> = targetVersion ? { CUA_DRIVER_RS_VERSION: targetVersion } : {};
  const activityOptions: ActivityTimeoutOptions = {
    idleTimeoutMs: installIdleTimeoutForPlatform(),
    hardTimeoutMs: INSTALL_HARD_TIMEOUT_MS,
    pollIntervalMs: INSTALL_ACTIVITY_POLL_MS,
    onSpawn,
    // 更新场景把检测到的版本 pin 给上游脚本(env 是其最高优先级版本源)。
    // 不 pin 时上游会用脚本内 baked 默认值,该值可能滞后于真实最新版,
    // 导致「更新到 0.7.0」实际装回旧版(review P1)。
    extraEnv: versionEnv,
  };
  if (process.platform === 'win32') {
    return runProcessWithActivityTimeout(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        getInstallCommand(useUpstream),
      ],
      activityOptions,
    );
  }
  // A PAC can choose a different proxy for each origin. Keep the bootstrap
  // fetch and its installer in the same environment, scoped to this attempt.
  const deadline = Date.now() + INSTALL_HARD_TIMEOUT_MS;
  const runFrom = async (url: string) => {
    const proxyEnv = await resolveCuaInstallerProxyEnv(url);
    // Reserve one status for bootstrap fetch failure. Once an installer starts,
    // even a signature failure or an identical exit code must never retry it.
    const command = `cua_script="$(curl -fsSL '${url}')" || exit ${INSTALL_SCRIPT_FETCH_FAILED}
      /bin/bash -c "$cua_script"
      status=$?
      [ "$status" -ne ${INSTALL_SCRIPT_FETCH_FAILED} ] || exit 1
      exit "$status"`;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ComputerDriverError('CuaDriver installer timed out');
    return runProcessWithActivityTimeout('/bin/bash', ['-c', command], {
      ...activityOptions,
      hardTimeoutMs: remaining,
      extraEnv: { ...proxyEnv, ...versionEnv },
    });
  };
  const upstreamUrl = `${upstreamScripts}/install.sh`;
  if (useUpstream || !mirrorBase) return runFrom(upstreamUrl);
  const regional = await runFrom(unixInstallUrl);
  return regional.exitCode === INSTALL_SCRIPT_FETCH_FAILED ? runFrom(upstreamUrl) : regional;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 收割在途的 grant 流程(幂等)。触发时机:流程 stale(用户走开后再回来点授权)、
 * 权限已被 status 确认 granted(上游 grant 子进程还在傻等,留着只会占住 in-flight
 * 复用位)、以及应用清理。
 */
function stopPermissionGrantFlow(
  reason: string,
  options: { expectedFlow?: Promise<ExecResult> | null } = {},
): void {
  // expectedFlow 门控:调用方基于「某一代 grant 流程」的证据要求收割时,只有该流程
  // 仍是当前在途流程才执行。否则一个过期 status 探测的晚到 continuation(stale
  // granted)会误杀用户刚发起的新 grant 子进程 —— 引导弹窗还开着,原生授权流程却被
  // 静默终止(review P2)。不传 expectedFlow 表示无条件收割(stale 重启 / 用户取消 /
  // 应用清理这类不依赖探测证据的场景)。
  if (options.expectedFlow !== undefined && permissionGrantInFlight !== options.expectedFlow) {
    return;
  }
  const child = permissionGrantChild;
  const ageMs = permissionGrantStartedAt > 0 ? Date.now() - permissionGrantStartedAt : 0;
  permissionGrantInFlight = null;
  permissionGrantStartedAt = 0;
  permissionGrantChild = null;
  if (!child) return;

  if (!child.killed) {
    logger.info('stopping cua-driver permission grant flow', { reason, ageMs });
    try {
      child.kill();
    } catch {
      /* 进程已退出 */
    }
  }
}

function startPermissionGrantFlow(): Promise<ExecResult> {
  if (permissionGrantInFlight) {
    const ageMs = Date.now() - permissionGrantStartedAt;
    if (ageMs < PERMISSIONS_GRANT_REUSE_MAX_AGE_MS) {
      logger.info('cua-driver permission grant flow already in flight; reusing it', { ageMs });
      return permissionGrantInFlight;
    }
    // 旧流程可能已在等一个用户早就关掉的系统弹窗——复用它等于按钮无响应。
    logger.warn('cua-driver permission grant flow is stale; restarting it', {
      ageMs,
      staleAfterMs: PERMISSIONS_GRANT_REUSE_MAX_AGE_MS,
    });
    stopPermissionGrantFlow('stale');
  }

  lastPermissionGrantResult = null;
  lastPermissionGrantError = null;
  permissionGrantStartedAt = Date.now();
  let flowChild: ChildProcess | null = null;
  logger.info('starting cua-driver permission grant flow');
  const flow = runDriver(['permissions', 'grant'], PERMISSIONS_GRANT_TIMEOUT_MS, {
    onChild: (child) => {
      flowChild = child;
      permissionGrantChild = child;
    },
  })
    .then((res) => {
      // 已被 stopPermissionGrantFlow 换代的旧流程不许覆盖新流程的结果。
      if (permissionGrantInFlight === flow) {
        lastPermissionGrantResult = res;
      }
      logger.info('cua-driver permission grant flow exited', {
        exitCode: res.exitCode,
        signal: res.signal,
      });
      return res;
    })
    .catch((err) => {
      if (permissionGrantInFlight === flow) {
        lastPermissionGrantError = err instanceof Error ? err.message : String(err);
      }
      logger.warn('cua-driver permission grant flow failed', err);
      throw err;
    })
    .finally(() => {
      if (permissionGrantInFlight === flow) {
        permissionGrantInFlight = null;
        permissionGrantStartedAt = 0;
      }
      if (permissionGrantChild === flowChild) {
        permissionGrantChild = null;
      }
    });
  permissionGrantInFlight = flow;
  return flow;
}

function runProcess(command: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        CUA_DRIVER_NO_MODIFY_PATH: '1',
        CUA_DRIVER_RS_NO_MODIFY_PATH: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new ComputerDriverError(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8');
    });
    child.once('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode, signal });
    });
  });
}

// cua-driver's running status has a mandatory socket and PID line. Versions
// that report authorization diagnostics append a block; require the whole
// known block when present. Unknown output can still use the normal close path.
const daemonStatusHeader = /^Cua Driver daemon is running\r?\n {2}socket: [^\r\n\x00\uFFFD]+\r?\n {2}pid: (?:[1-9]\d*|unknown \(no pid file\))\r?\n/;
const statusAuthorizationDetails = new RegExp([
  String.raw`^ {2}permission mode: [\w -]+ \([\w -]+\)\r?\n`,
  String.raw` {2}user policy: configured=(?:true|false), active=(?:true|false), valid=(?:true|false)\r?\n`,
  String.raw`(?: {2}user policy sha256: [a-f0-9]{64}\r?\n)?`,
  String.raw` {2}managed policy: configured=(?:true|false), active=(?:true|false), valid=(?:true|false)\r?\n`,
  String.raw`(?: {2}managed policy sha256: [a-f0-9]{64}\r?\n)?`,
  String.raw` {2}authorization host: [\w -]+ \([\w -]+\)\r?\n`,
  String.raw` {2}capability manifest: configured=(?:true|false), approved_at_startup=(?:true|false), valid=(?:true|false)\r?\n`,
  String.raw`(?: {2}capability manifest sha256: (?:[a-f0-9]{64}|unknown)\r?\n)?(?![\s\S])`,
].join(''));

function isCompleteDaemonStatus(stdout: string): boolean {
  const header = daemonStatusHeader.exec(stdout);
  if (!header) return false;
  const details = stdout.slice(header[0].length);
  return details === '' || statusAuthorizationDetails.test(details);
}

async function readDaemonStatus(): Promise<DaemonStatus> {
  const res = await runDriver(['status'], STATUS_TIMEOUT_MS, {
    acceptExitedOutput: isCompleteDaemonStatus,
  });
  const message = (res.stdout || res.stderr).trim();
  // 输出形如 "  pid: 58564"。pid 用作 daemon 生命周期标识(权限探测缓存的门控键):
  // macOS 改屏幕录制授权必然杀掉目标进程,pid 变化 = 授权状态可能已变,需要重新实测。
  const pidMatch = message.match(/^\s*pid:\s*(\d+)\s*$/m);
  return {
    running: res.exitCode === 0,
    message,
    pid: pidMatch ? Number(pidMatch[1]) : null,
  };
}

async function readDriverVersion(): Promise<string | null> {
  const res = await runDriver(['--version'], STATUS_TIMEOUT_MS);
  if (res.exitCode !== 0) {
    throw new ComputerDriverError(res.stderr.trim() || `cua-driver --version exited ${res.exitCode}`);
  }
  return res.stdout.trim() || null;
}

async function readDriverJsonCommand(args: string[], timeoutMs: number): Promise<unknown> {
  const res = await runDriver(args, timeoutMs);
  if (res.exitCode !== 0) {
    throw new ComputerDriverError(res.stderr.trim() || `cua-driver ${args.join(' ')} exited ${res.exitCode}`);
  }
  return parseJsonOutput(res.stdout);
}

async function callCuaCliTool(name: ComputerMcpToolName): Promise<unknown> {
  const res = await runDriver(['call', name], CLI_FALLBACK_TIMEOUT_MS, { stdin: '{}\n' });
  if (res.exitCode !== 0) {
    throw new ComputerDriverError(res.stderr.trim() || `cua-driver call ${name} exited ${res.exitCode}`);
  }
  return parseJsonOutput(res.stdout);
}

function parseJsonOutput(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function outputPreview(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= LOG_OUTPUT_PREVIEW_CHARS) return trimmed;
  return `${trimmed.slice(0, LOG_OUTPUT_PREVIEW_CHARS)}... [truncated ${trimmed.length - LOG_OUTPUT_PREVIEW_CHARS} chars]`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new ComputerDriverError(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function defaultScreenshotOutputPath(name: ComputerMcpToolName, args: Record<string, unknown>): string {
  const windowId = typeof args.window_id === 'number' ? String(args.window_id) : 'window';
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = path.join(app.getPath('temp'), 'xdt-maker-cua');
  mkdirSync(dir, { recursive: true });
  return path.join(dir, `${name}-${windowId}-${suffix}.png`);
}

function processPath(): typeof path.posix {
  return process.platform === 'win32' ? path.win32 : path.posix;
}

function normalizePathForCompare(value: string): string {
  const resolved = processPath().resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrChildPath(candidate: string, parent: string): boolean {
  const pathApi = processPath();
  const normalizedCandidate = normalizePathForCompare(candidate);
  const normalizedParent = normalizePathForCompare(parent);
  if (normalizedCandidate === normalizedParent) return true;
  const relative = pathApi.relative(normalizedParent, normalizedCandidate);
  return Boolean(relative && !relative.startsWith('..') && !pathApi.isAbsolute(relative));
}

function commandContainsSameOrChildPath(command: string | undefined, parent: string): boolean {
  if (!command) return false;
  const normalizeText = (value: string) => (
    process.platform === 'win32' ? value.toLowerCase() : value
  ).replace(/\\/g, '/');
  const normalizedCommand = normalizeText(command);
  const normalizedParent = normalizeText(normalizePathForCompare(parent));
  let index = normalizedCommand.indexOf(normalizedParent);
  while (index >= 0) {
    const before = index === 0 ? '' : normalizedCommand[index - 1];
    const after = normalizedCommand[index + normalizedParent.length] ?? '';
    const startsOnBoundary = !before || /\s|["'=]/.test(before);
    const endsOnBoundary = !after || after === '/' || /\s|["']/.test(after);
    if (startsOnBoundary && endsOnBoundary) return true;
    index = normalizedCommand.indexOf(normalizedParent, index + 1);
  }
  return false;
}

function basenameFromCommand(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  const firstToken = trimmed.startsWith('"')
    ? trimmed.slice(1).split('"')[0]
    : trimmed.split(/\s+/)[0];
  return firstToken ? processPath().basename(firstToken) : undefined;
}

function executableFromCommand(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('"')) {
    const quoted = trimmed.slice(1).split('"')[0];
    return quoted || undefined;
  }
  const appMatch = trimmed.match(/^(\/.+?\.app\/Contents\/MacOS\/[^\s]+(?: [^\s]+)*?)(?:\s+\/|\s+-|$)/);
  if (appMatch?.[1]) return appMatch[1];
  return trimmed.split(/\s+/)[0];
}

function commandPathCandidates(command: string | undefined): string[] {
  if (!command) return [];
  const matches = process.platform === 'win32'
    ? command.match(/[A-Za-z]:\\[^\s"]+/g)
    : command.match(/\/[^\s"']+/g);
  return matches ?? [];
}

function pathHasSegment(candidate: string, segment: string): boolean {
  const pathApi = processPath();
  return pathApi.resolve(candidate).split(pathApi.sep).includes(segment);
}

function findWorkspaceRootFromPath(candidate: string, cache: Map<string, string | undefined>): string | undefined {
  const pathApi = processPath();
  const normalized = pathApi.resolve(candidate);
  if (cache.has(normalized)) return cache.get(normalized);
  let current = pathApi.extname(normalized) ? pathApi.dirname(normalized) : normalized;
  const packageJsonFallbacks: string[] = [];
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      existsSync(pathApi.join(current, '.git')) ||
      existsSync(pathApi.join(current, 'pnpm-workspace.yaml'))
    ) {
      cache.set(normalized, current);
      return current;
    }
    if (
      existsSync(pathApi.join(current, 'package.json')) &&
      !pathHasSegment(current, 'node_modules')
    ) {
      packageJsonFallbacks.push(current);
    }
    const parent = pathApi.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const fallback = packageJsonFallbacks[packageJsonFallbacks.length - 1];
  cache.set(normalized, fallback);
  return fallback;
}

function parsePosixProcesses(stdout: string): ProcessSnapshotEntry[] {
  const processes: ProcessSnapshotEntry[] = [];
  for (const line of stdout.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)\s*$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const command = match[3]?.trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const executable = executableFromCommand(command);
    processes.push({
      pid,
      parent_pid: Number.isInteger(parentPid) && parentPid > 0 ? parentPid : undefined,
      name: executable ? processPath().basename(executable) : basenameFromCommand(command),
      command,
      executable,
    });
  }
  return processes;
}

function withLinuxProcessCwd(processInfo: ProcessSnapshotEntry | undefined): ProcessSnapshotEntry | undefined {
  if (!processInfo || process.platform !== 'linux' || processInfo.cwd) return processInfo;
  try {
    return {
      ...processInfo,
      cwd: readlinkSync(`/proc/${processInfo.pid}/cwd`),
    };
  } catch {
    return processInfo;
  }
}

function parseWindowsProcesses(stdout: string): ProcessSnapshotEntry[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new ComputerDriverError('PowerShell process snapshot returned invalid JSON');
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const processes: ProcessSnapshotEntry[] = [];
  for (const row of rows) {
    const obj = objectValue(row);
    if (!obj) continue;
    const pid = Number(obj.ProcessId);
    const parentPid = Number(obj.ParentProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const command = typeof obj.CommandLine === 'string' ? obj.CommandLine : undefined;
    const executable = typeof obj.ExecutablePath === 'string' ? obj.ExecutablePath : undefined;
    processes.push({
      pid,
      parent_pid: Number.isInteger(parentPid) && parentPid > 0 ? parentPid : undefined,
      name: typeof obj.Name === 'string' ? obj.Name : basenameFromCommand(command),
      command,
      executable,
    });
  }
  return processes;
}

async function readProcessSnapshotResult(options: {
  forceFresh?: boolean;
} = {}): Promise<ProcessSnapshotResult> {
  if (!options.forceFresh && cachedProcessSnapshot && cachedProcessSnapshot.expiresAt > Date.now()) {
    return cachedProcessSnapshot.result;
  }
  const result = await readProcessSnapshotUncached();
  if (result.available) {
    cachedProcessSnapshot = {
      expiresAt: Date.now() + PROCESS_SNAPSHOT_CACHE_MS,
      result,
    };
  }
  return result;
}

async function readProcessSnapshotUncached(): Promise<ProcessSnapshotResult> {
  try {
    const result = process.platform === 'win32'
      ? await runProcess(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress',
        ],
        WINDOWS_PROCESS_SNAPSHOT_TIMEOUT_MS,
      )
      : await runProcess(
        'ps',
        ['-eo', 'pid=,ppid=,command='],
        POSIX_PROCESS_SNAPSHOT_TIMEOUT_MS,
      );
    if (result.exitCode !== 0) {
      throw new ComputerDriverError(
        result.stderr.trim() || result.stdout.trim() || `process snapshot command exited ${result.exitCode}`,
      );
    }
    const processes = process.platform === 'win32'
      ? parseWindowsProcesses(result.stdout)
      : parsePosixProcesses(result.stdout);
    return {
      available: true,
      processes: new Map(processes.map((processInfo) => [processInfo.pid, processInfo])),
    };
  } catch (err) {
    logger.debug('failed to read process snapshot for computer-use window enrichment', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      available: false,
      processes: new Map(),
    };
  }
}

function parseWindowsWin32FallbackSnapshot(stdout: string): WindowsWin32FallbackSnapshot {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new ComputerDriverError('PowerShell Win32 fallback returned no output');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new ComputerDriverError('PowerShell Win32 fallback returned invalid JSON');
  }

  const root = objectValue(parsed);
  if (!root) {
    throw new ComputerDriverError('PowerShell Win32 fallback returned an invalid payload');
  }
  const processRows = Array.isArray(root.Processes)
    ? root.Processes
    : root.Processes
      ? [root.Processes]
      : [];
  const processEntries: ProcessSnapshotEntry[] = [];
  for (const row of processRows) {
    const obj = objectValue(row);
    if (!obj) continue;
    const pid = Number(obj.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    processEntries.push({
      pid,
      name: typeof obj.Name === 'string' ? obj.Name : undefined,
      executable: typeof obj.ExecutablePath === 'string' ? obj.ExecutablePath : undefined,
    });
  }
  const processes = new Map(processEntries.map((processInfo) => [processInfo.pid, processInfo]));
  const windowRows = Array.isArray(root.Windows)
    ? root.Windows
    : root.Windows
      ? [root.Windows]
      : [];
  const windows: Record<string, unknown>[] = [];
  for (const row of windowRows) {
    const obj = objectValue(row);
    if (!obj) continue;
    const windowId = Number(obj.WindowId);
    const pid = Number(obj.ProcessId);
    const left = Number(obj.Left);
    const top = Number(obj.Top);
    const width = Number(obj.Width);
    const height = Number(obj.Height);
    if (
      !Number.isSafeInteger(windowId) ||
      windowId < 0 ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height)
    ) {
      continue;
    }
    const processInfo = processes.get(pid);
    windows.push({
      window_id: windowId,
      hwnd: windowId,
      pid,
      app_name: processInfo?.name ?? `pid:${pid}`,
      title: typeof obj.Title === 'string' ? obj.Title : '',
      bounds: {
        x: left,
        y: top,
        width,
        height,
      },
      is_visible: obj.IsVisible === true,
      is_minimized: obj.IsIconic === true,
      is_on_screen: obj.IsOnScreen === true,
      source: WIN32_FALLBACK_SOURCE,
      accessibility_unavailable: true,
    });
  }
  return {
    windows,
    processSnapshot: {
      available: true,
      processes,
    },
  };
}

async function readWindowsWin32FallbackSnapshot(): Promise<WindowsWin32FallbackSnapshot> {
  if (process.platform !== 'win32') {
    throw new ComputerDriverError('Win32 fallback is only available on Windows');
  }
  const result = await runProcess(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      WINDOWS_WIN32_WINDOW_SNAPSHOT_SCRIPT,
    ],
    WINDOWS_WIN32_FALLBACK_TIMEOUT_MS,
  );
  if (result.exitCode !== 0) {
    throw new ComputerDriverError(
      result.stderr.trim() || result.stdout.trim() || `PowerShell Win32 fallback exited ${result.exitCode}`,
    );
  }
  return parseWindowsWin32FallbackSnapshot(result.stdout);
}

function mergeProcessSnapshots(
  primary: ProcessSnapshotResult,
  fallback: ProcessSnapshotResult,
): ProcessSnapshotResult {
  const processes = new Map(fallback.processes);
  for (const [pid, processInfo] of primary.processes) {
    const fallbackProcess = processes.get(pid);
    const definedProcessInfo = Object.fromEntries(
      Object.entries(processInfo).filter(([, value]) => value !== undefined),
    ) as ProcessSnapshotEntry;
    processes.set(pid, {
      ...fallbackProcess,
      ...definedProcessInfo,
    });
  }
  return {
    available: primary.available || fallback.available,
    processes,
  };
}

async function getWindowsWin32FallbackProcessSnapshot(
  fallbackSnapshot: WindowsWin32FallbackSnapshot,
  args: Record<string, unknown>,
): Promise<ProcessSnapshotResult> {
  if (!(typeof args.workspace_root === 'string' && args.workspace_root.trim().length > 0)) {
    return fallbackSnapshot.processSnapshot;
  }
  const processSnapshot = await readProcessSnapshotResult({ forceFresh: true });
  if (!processSnapshot.available) {
    return fallbackSnapshot.processSnapshot;
  }
  return mergeProcessSnapshots(processSnapshot, fallbackSnapshot.processSnapshot);
}

function inferWorkspaceRoot(
  processInfo: ProcessSnapshotEntry | undefined,
  workspaceRootCache: Map<string, string | undefined>,
): string | undefined {
  const candidates = [
    processInfo?.cwd,
    ...commandPathCandidates(processInfo?.command),
    processInfo?.executable,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  for (const candidate of candidates) {
    const workspaceRoot = findWorkspaceRootFromPath(candidate, workspaceRootCache);
    if (workspaceRoot) return workspaceRoot;
  }
  return undefined;
}

function inferWindowIdentity(
  window: Record<string, unknown>,
  processInfo: ProcessSnapshotEntry | undefined,
  workspaceRootCache: Map<string, string | undefined>,
): WindowIdentity {
  const labels: string[] = [];
  // Every kind comes from the app and its process only. A window title is page or
  // document content: a Chrome tab titled "Node.js documentation" or "iOS Simulator
  // guide" must not be classified (or routed) as the thing it talks about.
  const haystack = [
    typeof window.app_name === 'string' ? window.app_name : '',
    processInfo?.name ?? '',
    processInfo?.command ?? '',
    processInfo?.executable ?? '',
  ].join(' ').toLowerCase();
  const appName = (typeof window.app_name === 'string' ? window.app_name : '').trim().toLowerCase();
  const executableText = `${processInfo?.name ?? ''} ${processInfo?.command ?? ''} ${processInfo?.executable ?? ''}`.toLowerCase();
  const isIosSimulator =
    appName === 'simulator' ||
    appName === 'device hub' ||
    /(?:^|[\\/])simulator\.app[\\/]|(?:^|[\\/])device hub\.app[\\/]|com\.apple\.(?:iphonesimulator|coresimulator)/.test(executableText);

  let kind: WindowIdentity['kind'] = 'unknown';
  let confidence = 0;
  const hints: string[] = [];
  // Simulator first: its process line also mentions node/electron-free paths,
  // and a Device Hub (Cindy's simulator surface) window must never fall into
  // the generic branches below.
  if (isIosSimulator) {
    kind = 'ios-simulator';
    confidence = 0.8;
    labels.push('simulator');
    hints.push(IOS_SIMULATOR_INPUT_HINT);
  } else if (/\b(electron|electron-forge)\b/.test(haystack)) {
    kind = 'electron-dev';
    confidence = 0.75;
    labels.push('electron');
    hints.push(WEB_CONTENT_TEXT_HINT);
  } else if (/\b(pnpm|npm|yarn|node|tsx|vite)\b/.test(haystack)) {
    kind = 'node-dev';
    confidence = 0.65;
    labels.push('node');
  } else if (/\b(chrome|chromium|safari|firefox|edge|msedge)\b/.test(haystack)) {
    kind = 'browser';
    confidence = 0.7;
    labels.push('browser');
    hints.push(WEB_CONTENT_TEXT_HINT);
  } else if (/\b(terminal|iterm|powershell|cmd\.exe|windows terminal|wt\.exe)\b/.test(haystack)) {
    kind = 'terminal';
    confidence = 0.7;
    labels.push('terminal');
  }

  const workspaceRoot = inferWorkspaceRoot(processInfo, workspaceRootCache);
  if (workspaceRoot) labels.push('workspace');
  return {
    kind,
    workspace_root: workspaceRoot,
    confidence,
    labels,
    ...(hints.length > 0 ? { hints } : {}),
  };
}

function stripLocalListWindowsArgs(
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (name !== 'list_windows') return args;
  return Object.fromEntries(
    Object.entries(args).filter(([key]) => !LIST_WINDOWS_LOCAL_ARG_NAMES.has(key)),
  );
}

function searchableWindowText(window: Record<string, unknown>): string {
  const processInfo = objectValue(window.process);
  const identity = objectValue(window.identity);
  return [
    window.window_id,
    window.pid,
    window.title,
    window.app_name,
    processInfo?.pid,
    processInfo?.parent_pid,
    processInfo?.name,
    processInfo?.command,
    processInfo?.cwd,
    processInfo?.executable,
    identity?.kind,
    identity?.workspace_root,
    ...(Array.isArray(identity?.labels) ? identity.labels : []),
  ]
    .filter((value) => value !== undefined && value !== null)
    .join(' ')
    .toLowerCase();
}

function processNameMatches(window: Record<string, unknown>, filter: string): boolean {
  const needle = filter.trim().toLowerCase();
  if (!needle) return true;
  const processInfo = objectValue(window.process);
  const candidates = [
    processInfo?.name,
    processInfo?.command,
    processInfo?.executable ? processPath().basename(String(processInfo.executable)) : undefined,
  ]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.toLowerCase());
  return candidates.some((candidate) => candidate.includes(needle));
}

function workspaceMatches(window: Record<string, unknown>, filter: string): boolean {
  const processInfo = objectValue(window.process);
  const identity = objectValue(window.identity);
  const candidates = [
    processInfo?.cwd,
    processInfo?.executable,
    identity?.workspace_root,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  return (
    candidates.some((candidate) => isSameOrChildPath(candidate, filter)) ||
    commandContainsSameOrChildPath(typeof processInfo?.command === 'string' ? processInfo.command : undefined, filter)
  );
}

function filterEnrichedWindows(
  windows: Record<string, unknown>[],
  args: Record<string, unknown>,
  options: { applyDriverSideFilters?: boolean } = {},
): Record<string, unknown>[] {
  const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const workspaceRoot = typeof args.workspace_root === 'string' ? args.workspace_root.trim() : '';
  const processName = typeof args.process_name === 'string' ? args.process_name.trim() : '';
  const pid = typeof args.pid === 'number' && Number.isInteger(args.pid) && args.pid > 0 ? args.pid : null;
  const onScreenOnly = args.on_screen_only === true;
  return windows.filter((window) => {
    if (options.applyDriverSideFilters && pid !== null && window.pid !== pid) return false;
    if (
      options.applyDriverSideFilters &&
      onScreenOnly &&
      typeof window.is_on_screen === 'boolean' &&
      !window.is_on_screen
    ) {
      return false;
    }
    if (query && !searchableWindowText(window).includes(query)) return false;
    if (workspaceRoot && !workspaceMatches(window, workspaceRoot)) return false;
    if (processName && !processNameMatches(window, processName)) return false;
    return true;
  });
}

function needsProcessBackedFilter(args: Record<string, unknown>): boolean {
  return (
    (typeof args.workspace_root === 'string' && args.workspace_root.trim().length > 0) ||
    (typeof args.process_name === 'string' && args.process_name.trim().length > 0)
  );
}

async function enrichAndFilterListWindowsResult(
  result: unknown,
  args: Record<string, unknown>,
  options: {
    processSnapshot?: ProcessSnapshotResult;
    applyDriverSideFilters?: boolean;
  } = {},
): Promise<unknown> {
  const obj = objectValue(result);
  if (!obj || !Array.isArray(obj.windows)) return result;
  const windowObjects = obj.windows.filter(objectValue) as Record<string, unknown>[];
  const needsProcessSnapshot = windowObjects.some((window) => typeof window.pid === 'number');
  const processSnapshot = needsProcessSnapshot
    ? options.processSnapshot ?? await readProcessSnapshotResult({ forceFresh: needsProcessBackedFilter(args) })
    : { available: true, processes: new Map<number, ProcessSnapshotEntry>() };
  const workspaceRootCache = new Map<string, string | undefined>();
  const windows = windowObjects.map((windowObject) => {
    const pid = typeof windowObject.pid === 'number' ? windowObject.pid : undefined;
    const processInfo = pid ? withLinuxProcessCwd(processSnapshot.processes.get(pid)) : undefined;
    const processPayload = processInfo
      ? {
          pid: processInfo.pid,
          parent_pid: processInfo.parent_pid,
          name: processInfo.name,
          command: processInfo.command,
          cwd: processInfo.cwd,
          executable: processInfo.executable,
        }
      : pid
        ? { pid }
        : undefined;
    return {
      ...windowObject,
      ...(processPayload ? { process: processPayload } : {}),
      ...(processInfo ? { identity: inferWindowIdentity(windowObject, processInfo, workspaceRootCache) } : {}),
    };
  });
  return {
    ...obj,
    ...(!processSnapshot.available && needsProcessBackedFilter(args) ? { enrichment: 'unavailable' } : {}),
    windows: filterEnrichedWindows(windows, args, {
      applyDriverSideFilters: options.applyDriverSideFilters,
    }),
  };
}

async function buildWindowsWin32ListWindowsFallback(args: Record<string, unknown>): Promise<unknown> {
  const fallbackSnapshot = await readWindowsWin32FallbackSnapshot();
  const processSnapshot = await getWindowsWin32FallbackProcessSnapshot(fallbackSnapshot, args);
  return enrichAndFilterListWindowsResult(
    {
      ok: true,
      source: WIN32_FALLBACK_SOURCE,
      degraded: true,
      accessibility_unavailable: true,
      windows: fallbackSnapshot.windows,
    },
    args,
    {
      processSnapshot,
      applyDriverSideFilters: true,
    },
  );
}

async function buildWindowsWin32ListAppsFallback(): Promise<unknown> {
  const fallbackSnapshot = await readWindowsWin32FallbackSnapshot();
  const apps = Array.from(fallbackSnapshot.processSnapshot.processes.values())
    .flatMap((processInfo): Record<string, unknown>[] => {
      const windows = fallbackSnapshot.windows.filter((window) => window.pid === processInfo.pid);
      if (windows.length === 0) return [];
      return [{
        pid: processInfo.pid,
        name: processInfo.name ?? `pid:${processInfo.pid}`,
        app_name: processInfo.name ?? `pid:${processInfo.pid}`,
        process_name: processInfo.name,
        executable: processInfo.executable,
        is_running: true,
        running_windows_only: true,
        installed_app_metadata_unavailable: true,
        source: WIN32_FALLBACK_SOURCE,
        accessibility_unavailable: true,
        window_count: windows.length,
        windows: windows.map((window) => ({
          window_id: window.window_id,
          hwnd: window.hwnd,
          title: window.title,
          bounds: window.bounds,
          is_on_screen: window.is_on_screen,
          source: WIN32_FALLBACK_SOURCE,
          accessibility_unavailable: true,
        })),
      }];
    });

  return {
    ok: true,
    source: WIN32_FALLBACK_SOURCE,
    degraded: true,
    running_apps_only: true,
    installed_app_metadata_unavailable: true,
    accessibility_unavailable: true,
    apps,
  };
}

async function readLinuxX11EwmhFallbackSnapshot(): Promise<LinuxX11EwmhFallbackSnapshot> {
  if (!isLinuxX11EwmhSession(process.platform, process.env)) {
    throw new ComputerDriverError('Linux X11 EWMH fallback is only available on local X11 sessions');
  }
  const result = await runProcess(
    LINUX_X11_EWMH_PYTHON_PATH,
    ['-I', '-B', '-c', LINUX_X11_EWMH_SNAPSHOT_SCRIPT],
    LINUX_X11_EWMH_TIMEOUT_MS,
  );
  if (result.exitCode !== 0) {
    throw new ComputerDriverError(
      result.stderr.trim() || result.stdout.trim() || `Linux X11 EWMH fallback exited ${result.exitCode}`,
    );
  }
  try {
    return parseLinuxX11EwmhSnapshot(result.stdout);
  } catch (error) {
    throw new ComputerDriverError(error instanceof Error ? error.message : String(error));
  }
}

async function buildLinuxX11EwmhListWindowsFallback(args: Record<string, unknown>): Promise<unknown> {
  const fallbackSnapshot = await readLinuxX11EwmhFallbackSnapshot();
  return enrichAndFilterListWindowsResult(
    {
      ok: true,
      source: LINUX_X11_EWMH_FALLBACK_SOURCE,
      degraded: true,
      accessibility_unavailable: true,
      ...(fallbackSnapshot.truncated ? { truncated: true } : {}),
      ...(fallbackSnapshot.truncated && fallbackSnapshot.totalWindowCount !== undefined
        ? { total_window_count: fallbackSnapshot.totalWindowCount }
        : {}),
      windows: fallbackSnapshot.windows,
    },
    args,
    {
      processSnapshot: fallbackSnapshot.processSnapshot,
      applyDriverSideFilters: true,
    },
  );
}

async function buildLinuxX11EwmhListAppsFallback(): Promise<unknown> {
  const fallbackSnapshot = await readLinuxX11EwmhFallbackSnapshot();
  const apps = Array.from(fallbackSnapshot.processSnapshot.processes.values())
    .flatMap((processInfo): Record<string, unknown>[] => {
      const windows = fallbackSnapshot.windows.filter((window) => window.pid === processInfo.pid);
      if (windows.length === 0) return [];
      return [{
        pid: processInfo.pid,
        name: processInfo.name ?? `pid:${processInfo.pid}`,
        app_name: processInfo.name ?? `pid:${processInfo.pid}`,
        process_name: processInfo.name,
        executable: processInfo.executable,
        is_running: true,
        running_windows_only: true,
        installed_app_metadata_unavailable: true,
        source: LINUX_X11_EWMH_FALLBACK_SOURCE,
        accessibility_unavailable: true,
        window_count: windows.length,
        windows: windows.map((window) => ({
          window_id: window.window_id,
          title: window.title,
          bounds: window.bounds,
          z_index: window.z_index,
          is_on_screen: window.is_on_screen,
          source: LINUX_X11_EWMH_FALLBACK_SOURCE,
          accessibility_unavailable: true,
        })),
      }];
    });

  return {
    ok: true,
    source: LINUX_X11_EWMH_FALLBACK_SOURCE,
    degraded: true,
    running_apps_only: true,
    installed_app_metadata_unavailable: true,
    accessibility_unavailable: true,
    ...(fallbackSnapshot.truncated ? { truncated: true } : {}),
    ...(fallbackSnapshot.truncated && fallbackSnapshot.totalWindowCount !== undefined
      ? { total_window_count: fallbackSnapshot.totalWindowCount }
      : {}),
    apps,
  };
}

/**
 * Cheap, read-only window catalog for the Composer's `@` palette.
 *
 * Windows uses the bounded Win32 snapshot directly instead of starting a CUA
 * MCP session. On macOS a cold app cache first refreshes permission state via
 * the driver's strictly read-only status command; unsupported/older drivers
 * fail closed, so opening the palette can never become a permission prompt.
 * On local Linux X11 sessions, a failing/unavailable CUA CLI falls back to
 * the read-only EWMH (_NET_CLIENT_LIST + /proc) snapshot.
 * Results are briefly cached because the palette rescans while the user types.
 */
async function listComputerWindowsForAtMention(): Promise<unknown> {
  const now = Date.now();
  if (cachedAtMentionWindows && cachedAtMentionWindows.expiresAt > now) {
    return cachedAtMentionWindows.result;
  }

  let result: unknown;
  if (process.platform === 'win32') {
    result = await buildWindowsWin32ListWindowsFallback({});
  } else {
    if (process.platform === 'darwin' && cachedPermissionProbe === null) {
      // App restarts clear the in-memory permission cache even when TCC still
      // grants Accessibility. Bootstrap it once through the read-only status
      // command; older drivers fail closed without probing or prompting.
      await getComputerDriverStatus({
        passivePermissionProbeOnly: true,
      });
    }
    if (
      process.platform === 'darwin'
      && cachedPermissionProbe?.state.accessibility !== 'granted'
    ) {
      result = { ok: true, windows: [] };
    } else {
      try {
        const response = await runDriver(
          ['call', 'list_windows'],
          WINDOWS_WIN32_FALLBACK_TIMEOUT_MS,
          { stdin: '{}\n' },
        );
        if (response.exitCode !== 0) {
          throw new ComputerDriverError(
            response.stderr.trim()
            || response.stdout.trim()
            || `cua-driver call list_windows exited ${response.exitCode}`,
          );
        }
        result = parseJsonOutput(response.stdout);
      } catch (driverErr) {
        if (!isLinuxX11EwmhSession(process.platform, process.env)) {
          throw driverErr;
        }
        result = await buildLinuxX11EwmhListWindowsFallback({});
      }
    }
  }

  cachedAtMentionWindows = {
    expiresAt: Date.now() + AT_MENTION_WINDOW_CACHE_MS,
    result,
  };
  return result;
}

function resetAtMentionWindowCacheForTests(): void {
  cachedAtMentionWindows = null;
}

const MAX_OWNED_WINDOW_SCREENSHOTS_PER_SESSION = 12;
const STALE_WINDOW_SCREENSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STALE_WINDOW_SCREENSHOT_SWEEP_LIMIT = 256;
const HOST_TEMP_SCREENSHOT_NAME_RE = /^get_(?:window|desktop)_state-[^-]+-\d+-[a-z0-9]+\.png$/;

const windowScreenshots = new Map<string, string[]>();
let staleWindowScreenshotsSwept = false;

function unlinkHostWindowScreenshot(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.warn('Window screenshot cleanup failed', {
        filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function sweepStaleWindowScreenshotsOnce(dir: string): void {
  if (staleWindowScreenshotsSwept) return;
  staleWindowScreenshotsSwept = true;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_WINDOW_SCREENSHOT_MAX_AGE_MS;
  let inspected = 0;
  for (const name of entries) {
    if (inspected >= STALE_WINDOW_SCREENSHOT_SWEEP_LIMIT) break;
    if (!HOST_TEMP_SCREENSHOT_NAME_RE.test(name)) continue;
    inspected += 1;
    const candidate = path.join(dir, name);
    try {
      const stat = lstatSync(candidate);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.mtimeMs < cutoff) {
        unlinkSync(candidate);
      }
    } catch {
      // Best-effort sweep only.
    }
  }
}

function trackWindowScreenshot(sessionId: string, filePath: string): void {
  let owned = windowScreenshots.get(sessionId);
  if (!owned) {
    owned = [];
    windowScreenshots.set(sessionId, owned);
  }
  owned.push(filePath);
  while (owned.length > MAX_OWNED_WINDOW_SCREENSHOTS_PER_SESSION) {
    const oldest = owned.shift();
    if (oldest) unlinkHostWindowScreenshot(oldest);
  }
}

function forgetAndUnlinkWindowScreenshot(sessionId: string, filePath: string): void {
  const owned = windowScreenshots.get(sessionId);
  if (owned) {
    const index = owned.lastIndexOf(filePath);
    if (index >= 0) owned.splice(index, 1);
    if (owned.length === 0) windowScreenshots.delete(sessionId);
  }
  unlinkHostWindowScreenshot(filePath);
}

function retireWindowScreenshots(sessionId: string): void {
  const owned = windowScreenshots.get(sessionId);
  if (!owned) return;
  windowScreenshots.delete(sessionId);
  for (const filePath of owned) {
    unlinkHostWindowScreenshot(filePath);
  }
}

function normalizeToolArgsForDriver(
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  sessionId?: string,
): { args: Record<string, unknown>; managedWindowScreenshotPath?: string } {
  if (!SCREENSHOT_OUTPUT_TOOL_NAMES.has(name) || typeof args.screenshot_out_file === 'string') {
    return { args };
  }
  if (args.include_screenshot === false || (args.include_screenshot === undefined && args.capture_mode === 'ax')) {
    return { args };
  }
  const outputPath = defaultScreenshotOutputPath(name, args);
  sweepStaleWindowScreenshotsOnce(path.dirname(outputPath));
  if (name === 'get_window_state' && sessionId) {
    trackWindowScreenshot(sessionId, outputPath);
    return {
      args: {
        ...args,
        screenshot_out_file: outputPath,
      },
      managedWindowScreenshotPath: outputPath,
    };
  }
  return {
    args: {
      ...args,
      screenshot_out_file: outputPath,
    },
  };
}

type DesktopScreenshot = { directory: string; pending: boolean; current: boolean };
const desktopScreenshots = new Map<string, Set<DesktopScreenshot>>();

function removeDesktopScreenshot(sessionId: string, screenshot: DesktopScreenshot): void {
  try {
    // Only directories created by this host call are owned here. Never trust
    // a returned driver path or an explicit screenshot_out_file for deletion.
    rmSync(screenshot.directory, { recursive: true, force: true });
    const owned = desktopScreenshots.get(sessionId);
    owned?.delete(screenshot);
    if (owned?.size === 0) desktopScreenshots.delete(sessionId);
  } catch (err) {
    // Keep ownership so the next observation or session cleanup can retry.
    logger.warn('Desktop screenshot cleanup failed', { sessionId, error: err instanceof Error ? err.message : String(err) });
  }
}

function retireDesktopScreenshots(sessionId: string): void {
  for (const screenshot of desktopScreenshots.get(sessionId) ?? []) {
    screenshot.current = false;
    // An in-flight driver may still write its file. Its finally owns cleanup;
    // it must not delete a later read's directory, even if the session reopened.
    if (!screenshot.pending) removeDesktopScreenshot(sessionId, screenshot);
  }
}

async function readDesktopState(args: Record<string, unknown>, context?: ComputerMcpCallContext): Promise<unknown> {
  const sessionId = readSessionIdFromContext(context);
  if (!sessionId) return callComputerDriverToolImpl('get_desktop_state', args, context);
  retireDesktopScreenshots(sessionId);
  if (typeof args.screenshot_out_file === 'string') {
    return callComputerDriverToolImpl('get_desktop_state', args, context);
  }
  const screenshot: DesktopScreenshot = {
    directory: mkdtempSync(path.join(app.getPath('temp'), 'xdt-maker-cua-desktop-')),
    pending: true,
    current: true,
  };
  let owned = desktopScreenshots.get(sessionId);
  if (!owned) {
    owned = new Set();
    desktopScreenshots.set(sessionId, owned);
  }
  owned.add(screenshot);
  let usable = false;
  try {
    const result = await callComputerDriverToolImpl('get_desktop_state', {
      ...args,
      screenshot_out_file: path.join(screenshot.directory, 'get_desktop_state.png'),
    }, context);
    usable = !context?.signal?.aborted && !isUnavailableDesktopObservation(result);
    return result;
  } finally {
    screenshot.pending = false;
    if (!usable || !screenshot.current) removeDesktopScreenshot(sessionId, screenshot);
  }
}

function readSessionIdFromContext(
  context: ComputerMcpCallContext | undefined,
): string | null {
  if (typeof context?.sessionId === 'string' && context.sessionId.trim()) {
    return context.sessionId.trim();
  }
  return null;
}

function firstTextFromMcpResult(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  const firstText = content.find((item) => (
    item
    && typeof item === 'object'
    && (item as { type?: unknown }).type === 'text'
    && typeof (item as { text?: unknown }).text === 'string'
  ));
  return firstText ? (firstText as { text: string }).text : null;
}

function structuredContentFromMcpResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return undefined;
  if (!Object.hasOwn(result, 'structuredContent')) return undefined;
  return (result as { structuredContent?: unknown }).structuredContent;
}

function hasNonTextMcpContent(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some((item) => (
    item
    && typeof item === 'object'
    && (item as { type?: unknown }).type !== 'text'
  ));
}

function parseMcpToolResult(result: unknown): unknown {
  const structuredContent = structuredContentFromMcpResult(result);
  if (structuredContent !== undefined) return structuredContent;
  if (hasNonTextMcpContent(result)) return result;
  const text = firstTextFromMcpResult(result);
  if (text === null) return result;
  return parseJsonOutput(text);
}

function getDriverSessionId(sessionId: string): string {
  const generation = cuaDriverSessionGenerations.get(sessionId) ?? 0;
  const name = cuaDriverSessionNames.get(sessionId) ?? sessionId;
  return `${name}-cua-${CUA_DRIVER_SESSION_PROCESS_NONCE}-${generation}`;
}

function rotateDriverSessionId(sessionId: string, failedDriverSessionId: string): void {
  if (getDriverSessionId(sessionId) !== failedDriverSessionId) return;
  const generation = cuaDriverSessionGenerations.get(sessionId) ?? 0;
  cuaDriverSessionGenerations.set(sessionId, generation + 1);
}

function applyDriverSessionArgs(
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  driverSessionId: string,
  schemas: ReadonlyMap<string, ComputerDriverToolSchema>,
): Record<string, unknown> {
  if (!DRIVER_SESSION_ARG_TOOL_NAMES.has(name)) return args;
  const result = { ...args };
  const schema = schemas.get(name);
  const keys = name === 'get_agent_cursor_state'
    ? ['cursor_id', ...(schema?.properties && 'session' in schema.properties ? ['session'] : [])]
    : name === 'move_cursor' ? ['cursor_id', 'session'] : ['session'];
  for (const key of keys) {
    // Host-owned routing metadata is injected only when the installed tool accepts it.
    if (schema?.additionalProperties === false && !(key in (schema.properties ?? {}))) delete result[key];
    else result[key] = driverSessionId;
  }
  return result;
}

function splitTypeTextChunks(text: string, chunkChars = TYPE_TEXT_CHUNK_CHARS): string[] {
  const chars = Array.from(text);
  if (chars.length <= chunkChars) return [text];
  const chunks: string[] = [];
  for (let index = 0; index < chars.length; index += chunkChars) {
    chunks.push(chars.slice(index, index + chunkChars).join(''));
  }
  return chunks;
}

/**
 * Cua MCP session 已失效时可能出现的错误标记。这里同时供
 * `callCuaMcpTool` 和 `shouldRetryWithFreshCuaSession` 使用，避免某种
 * plain text 结果被提升成错误后却没有进入一次性重试分支。
 */
const STALE_CUA_SESSION_MARKER_RE =
  /session(?:\s+['"`][^'"`\r\n]+['"`])?\s+(?:has\s+)?ended\b|not connected/i;

function shouldCleanupCuaMcpSessionAfterError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (/timed out after/.test(message)) return true;
  return (
    STALE_CUA_SESSION_MARKER_RE.test(message) ||
    /transport (?:closed|error)|read ECONNRESET|write EPIPE|connection closed|stream closed/i.test(message)
  );
}

function shouldRetryWithFreshCuaSession(name: ComputerMcpToolName, err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (getComputerTool(name)?.readOnly === true && (
    STALE_CUA_SESSION_MARKER_RE.test(message) ||
    (/timed out after/i.test(message) && LIGHTWEIGHT_TIMEOUT_RETRY_TOOL_NAMES.has(name))
  ));
}

function getCuaMcpToolTimeoutMs(name: ComputerMcpToolName): number {
  return LIGHTWEIGHT_TIMEOUT_RETRY_TOOL_NAMES.has(name) ? LIGHTWEIGHT_CALL_TIMEOUT_MS : CALL_TIMEOUT_MS;
}

function shouldUseCliFallbackAfterError(name: ComputerMcpToolName, err: unknown): boolean {
  if (!CLI_FALLBACK_TOOL_NAMES.has(name)) return false;
  const message = err instanceof Error ? err.message : String(err);
  return /timed out after|not connected/i.test(message);
}

function shouldUsePlatformDegradedFallbackAfterError(name: ComputerMcpToolName, err: unknown): boolean {
  const supportedPlatform =
    process.platform === 'win32' || isLinuxX11EwmhSession(process.platform, process.env);
  if (!supportedPlatform || !WINDOWS_WIN32_FALLBACK_TOOL_NAMES.has(name)) return false;
  const message = err instanceof Error ? err.message : String(err);
  if (!/timed out after/i.test(message)) return false;
  if (STALE_CUA_SESSION_MARKER_RE.test(message)) return false;
  if (/transport (?:closed|error)|read ECONNRESET|write EPIPE|connection closed|stream closed|session ended/i.test(message)) {
    return false;
  }
  if (/permission denied|access denied|unauthorized|forbidden/i.test(message)) return false;
  return true;
}

async function tryWindowsWin32Fallback(
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  cause: unknown,
): Promise<unknown> {
  if (!shouldUsePlatformDegradedFallbackAfterError(name, cause)) {
    throw cause;
  }
  try {
    if (process.platform === 'win32') {
      if (name === 'list_windows') {
        return await buildWindowsWin32ListWindowsFallback(args);
      }
      if (name === 'list_apps') {
        return await buildWindowsWin32ListAppsFallback();
      }
    } else if (isLinuxX11EwmhSession(process.platform, process.env)) {
      if (name === 'list_windows') {
        return await buildLinuxX11EwmhListWindowsFallback(args);
      }
      if (name === 'list_apps') {
        return await buildLinuxX11EwmhListAppsFallback();
      }
    }
  } catch (fallbackErr) {
    logger.warn('Platform degraded computer-use fallback failed', {
      platform: process.platform,
      tool: name,
      cause: cause instanceof Error ? cause.message : String(cause),
      error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
    });
  }
  throw cause;
}

function cleanupCuaMcpSessionAfterError(
  sessionId: string,
  entry: CuaMcpSessionEntry,
): Promise<void> {
  rotateDriverSessionId(sessionId, entry.driverSessionId);
  return cleanupComputerDriverSessionInternal(sessionId, {
    resetGeneration: false,
    expectedEntry: entry,
  });
}

function getCuaMcpSessionCloseVersion(sessionId: string): number {
  return cuaMcpSessionCloseVersions.get(sessionId) ?? 0;
}

function markCuaMcpSessionClosed(sessionId: string): void {
  cuaMcpSessionCloseVersions.set(sessionId, getCuaMcpSessionCloseVersion(sessionId) + 1);
}

function inheritedProcessEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

function logCuaMcpStderr(sessionId: string, stream: Stream): void {
  let buffer = '';
  stream.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) logger.debug('cua-driver mcp stderr', { sessionId, line });
      index = buffer.indexOf('\n');
    }
    if (buffer.length > LOG_OUTPUT_PREVIEW_CHARS) {
      logger.debug('cua-driver mcp stderr', { sessionId, line: outputPreview(buffer) });
      buffer = '';
    }
  });
}

function createCuaMcpSession(sessionId: string): CuaMcpSessionEntry {
  const invocation = resolveDriverInvocation(['mcp']);
  const transport = new StdioClientTransport({
    command: invocation.command,
    args: invocation.args,
    env: {
      ...inheritedProcessEnv(),
      ...(invocation.env ?? {}),
    },
    stderr: 'pipe',
  });
  const stderr = transport.stderr;
  if (stderr) logCuaMcpStderr(sessionId, stderr);
  const jsonSchemaValidator = getSharedMcpJsonSchemaValidator();
  const client = new Client(
    {
      name: 'xdt-maker-cua-driver',
      version: '0.1.0',
    },
    {
      jsonSchemaValidator,
    },
  );
  const capabilities = cuaMcpSessionCursorCapabilities.get(sessionId);
  const entry: CuaMcpSessionEntry = {
    logicalSessionId: sessionId,
    client,
    transport,
    driverSessionId: getDriverSessionId(sessionId),
    toolSchemas: new Map(),
    outputValidators: new Map(),
    cursorSetup: {
      motion: capabilities?.motion === 'unavailable' ? 'unavailable' : 'pending',
      style: capabilities?.style === 'unavailable' ? 'unavailable' : 'pending',
    },
    ready: withTimeout(
      client.connect(transport).then(async () => {
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined);
          for (const tool of page.tools) {
            entry.toolSchemas.set(tool.name, tool.inputSchema as ComputerDriverToolSchema);
            // Required-task tools must stay on SDK callTool's task protocol guard.
            if (tool.outputSchema && tool.execution?.taskSupport !== 'required') {
              entry.outputValidators.set(
                tool.name,
                jsonSchemaValidator.getValidator(tool.outputSchema),
              );
            }
          }
          cursor = page.nextCursor;
          if (cursor && (seen.has(cursor) || seen.size >= 20))
            throw new ComputerDriverError('Driver tools/list pagination did not terminate.');
          if (cursor) seen.add(cursor);
        } while (cursor);
      }),
      MCP_STARTUP_TIMEOUT_MS,
      `cua-driver mcp session ${sessionId} startup`,
    ).catch(async (err) => {
      if (cuaMcpSessions.get(sessionId) === entry) {
        cuaMcpSessions.delete(sessionId);
        notifyComputerUseSessions();
      }
      try {
        await client.close();
      } catch {
        try {
          await transport.close();
        } catch {
          /* ignore startup cleanup failure */
        }
      }
      throw err;
    }),
  };
  cuaMcpSessions.set(sessionId, entry);
  notifyComputerUseSessions();
  return entry;
}

/** Cancel this caller's wait without cancelling shared startup or another caller. */
async function waitForCuaSession<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new ComputerDriverError('Computer Use cancelled while waiting for the driver.', 'REQUEST_CANCELLED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void pending.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

async function getCuaMcpSession(sessionId: string, signal?: AbortSignal): Promise<CuaMcpSessionEntry> {
  signal?.throwIfAborted();
  assertComputerDriverToolDispatchAvailable();
  const existing = cuaMcpSessions.get(sessionId);
  if (existing) {
    await waitForCuaSession(existing.ready, signal);
    return existing;
  }
  const cleanup = cuaMcpSessionCleanups.get(sessionId);
  if (cleanup) {
    await waitForCuaSession(cleanup.catch(() => undefined), signal);
    signal?.throwIfAborted();
    const next = cuaMcpSessions.get(sessionId);
    if (next) {
      await waitForCuaSession(next.ready, signal);
      return next;
    }
  }
  // The installer stops the daemon and swaps the binary. A new session waits for
  // it instead of connecting to the driver that is about to be replaced.
  const installing = driverUpdateInstallInFlight?.promise;
  if (installing) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await waitForCuaSession(Promise.race([
      installing.then(() => true, () => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), DRIVER_UPDATE_SESSION_WAIT_MS);
        timer.unref?.();
      }),
    ]), signal).finally(() => clearTimeout(timer));
    if (!settled) {
      throw new ComputerDriverError(
        'The computer-control driver is still updating. Try again in a minute.',
        'COMPUTER_DRIVER_UPDATING',
      );
    }
    signal?.throwIfAborted();
    const started = cuaMcpSessions.get(sessionId);
    if (started) {
      await waitForCuaSession(started.ready, signal);
      return started;
    }
  }
  assertComputerDriverToolDispatchAvailable();
  const entry = createCuaMcpSession(sessionId);
  await waitForCuaSession(entry.ready, signal);
  return entry;
}

/**
 * AppKit apps answer some AX actions they performed with an error: Finder's AXOpen on a
 * folder navigates the window and returns -25205 (bench 2026-12-05). cua-driver 0.73
 * treats kAXErrorFailure (-25200), AttributeUnsupported (-25205) and ActionUnsupported
 * (-25206) as "may have acted" (click.rs press_error_may_have_acted); older drivers report
 * them as a plain failure. Mark them uncertain so the caller observes instead of retrying.
 * Errors that mean the request never reached the app (-25201/-25202/-25204/-25211) stay failures.
 */
const AX_ACTION_MAY_HAVE_ACTED_RE = /AXUIElementPerformAction\([^)]{0,64}\) returned -252(?:00|05|06)\b/;

async function callCuaMcpTool(
  entry: CuaMcpSessionEntry,
  name: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  if (
    name === 'drag' &&
    process.platform === 'darwin' &&
    args.delivery_mode === undefined &&
    Object.hasOwn(entry.toolSchemas.get(name)?.properties ?? {}, 'delivery_mode')
  ) {
    // Never implicitly take foreground input from the person using this Mac.
    // Older drivers may not accept delivery_mode; adapt only advertised capabilities.
    args = { ...args, delivery_mode: 'background' };
  }
  const driverArgs = adaptComputerDriverArgs(name, args, entry.toolSchemas, {
    // The input queue's assertCurrent has already checked this session's
    // latest capture immediately before dispatching desktop pointer input.
    desktopCaptureValidated: name === 'drag' && isDesktopComputerTarget(args),
  });
  const result = await withTimeout(
    callComputerToolWithOutputValidation(
      entry.client,
      {
        name,
        arguments: driverArgs,
      },
      entry.outputValidators.get(name),
      getComputerTool(name)?.readOnly === true,
      signal,
    ),
    timeoutMs,
    `cua-driver mcp tool ${name}`,
  );
  if ((result as { isError?: unknown }).isError) {
    const text = firstTextFromMcpResult(result);
    const details = objectValue(parseMcpToolResult(result));
    const message = typeof details?.message === 'string'
      ? details.message
      : (text ?? `cua-driver mcp tool ${name} returned an error`);
    const reportedCode = typeof details?.code === 'string'
      ? details.code
      // The driver also reports snake_case codes (tool_invocation_failed);
      // keep them instead of collapsing to the generic code.
      : typeof details?.error === 'string' && /^[A-Za-z][A-Za-z0-9_]+$/.test(details.error)
        ? details.error
        : 'COMPUTER_DRIVER_ERROR';
    throw new ComputerDriverError(
      message,
      // cua-driver 0.37 reports a missing app as the generic tool_invocation_failed;
      // older drivers named it. Keep the stable name the MCP recovery and smoke rely on.
      name === 'launch_app' && reportedCode !== 'APP_NOT_INSTALLED'
        && /^No installed macOS app found (?:for |with )?name\b/i.test(message)
        ? 'APP_NOT_INSTALLED'
        : reportedCode,
      getComputerTool(name)?.readOnly !== true && (
        details?.effect === 'partial' || details?.effect === 'unverifiable' ||
        details?.code === 'type_text_incomplete' ||
        AX_ACTION_MAY_HAVE_ACTED_RE.test(message)
      ),
    );
  }
  const parsed = parseMcpToolResult(result);
  if (typeof parsed === 'string' && STALE_CUA_SESSION_MARKER_RE.test(parsed)) {
    throw new ComputerDriverError(parsed);
  }
  return parsed;
}

async function callCuaMcpToolWithTypeTextChunks(
  entry: CuaMcpSessionEntry,
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
  assertActive: () => void = () => {},
  settleFailedInput: () => Promise<void> = async () => {},
  onDispatch: () => void = () => {},
): Promise<unknown> {
  signal?.throwIfAborted();
  assertActive();
  const dispatch = async (input: Record<string, unknown>) => {
    signal?.throwIfAborted();
    assertActive();
    onDispatch();
    try {
      return await callCuaMcpTool(entry, name, input, timeoutMs, signal);
    } catch (error) {
      // Cancellation/timeout is not proof that native input stopped. Keep
      // all competing input waiting through the existing driver-session teardown.
      if (getComputerTool(name)?.readOnly !== true
        && (signal?.aborted || shouldCleanupCuaMcpSessionAfterError(error))) {
        await settleFailedInput();
      }
      throw error;
    }
  };
  if (name !== 'type_text' || typeof args.text !== 'string') {
    return dispatch(args);
  }

  // Slow per-character typing must also offer frequent handoff boundaries.
  const chunkChars = hasRemoteDesktopInput() && typeof args.delay_ms === 'number' && args.delay_ms > 0
    ? Math.max(1, Math.min(TYPE_TEXT_CHUNK_CHARS, Math.floor(300 / args.delay_ms)))
    : TYPE_TEXT_CHUNK_CHARS;
  const chunks = splitTypeTextChunks(args.text, chunkChars);
  if (chunks.length === 1) {
    return dispatch(args);
  }

  let lastResult: unknown = null;
  let inserted = 0;
  let processedChunks = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    let attempted = false;
    try {
      signal?.throwIfAborted();
      assertActive();
      attempted = true;
      lastResult = await dispatch({ ...args, text: chunk });
    } catch (error) {
      // A completed prefix must survive cancellation/yield/transport errors.
      // Never encourage replay of the whole string or guess the in-flight chunk.
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        outcomeUnknown: attempted || inserted > 0,
        inputProgress: {
          completed_chars: inserted,
          attempted_chars: attempted ? Array.from(chunk).length : 0,
          remaining_chars: Array.from(chunks.slice(index + (attempted ? 1 : 0)).join('')).length,
        },
      });
    }
    const resultObject = objectValue(lastResult);
    processedChunks += 1;
    const outcome = computerResultOutcome(name, lastResult);
    if (resultObject?.effect !== undefined && outcome.outcome?.status !== 'confirmed') {
      return { ...resultObject, chunks: processedChunks, completed_chars: inserted,
        attempted_chars: Array.from(chunk).length, remaining_chars: Array.from(chunks.slice(index + 1).join('')).length };
    }
    if (!outcome.ok) {
      if (typeof resultObject?.inserted === 'number') {
        inserted += resultObject.inserted;
      }
      return {
        ...resultObject,
        inserted,
        chunks: processedChunks,
        chars: inserted,
        lastResult,
      };
    }
    if (typeof resultObject?.inserted === 'number') {
      inserted += resultObject.inserted;
    } else {
      inserted += Array.from(chunk).length;
    }
  }
  const lastResultObject = objectValue(lastResult);
  return {
    ...(lastResultObject ?? {}),
    ok: true,
    inserted,
    chunks: processedChunks,
    chars: inserted,
    lastResult,
  };
}

async function initializeDefaultCursorStyle(
  name: ComputerMcpToolName,
  _args: Record<string, unknown>,
  entry: CuaMcpSessionEntry,
  session: string,
  sessionCloseVersion: number,
  signal?: AbortSignal,
  assertActive: () => void = () => {},
): Promise<void> {
  if (!CURSOR_STYLED_TOOL_NAMES.has(name)) return;

  const motionSchema = entry.toolSchemas.get('set_agent_cursor_motion');
  const motionProps = motionSchema?.properties;
  const usesModernMotionSchema = Boolean(
    motionProps
    && Object.hasOwn(motionProps, 'session')
    && Object.hasOwn(motionProps, 'style')
    && Object.hasOwn(motionProps, 'timing')
    && Object.hasOwn(motionProps, 'effects')
    && !Object.hasOwn(motionProps, 'cursor_color'),
  );

  const calls: Array<{
    stateKey: keyof CuaMcpSessionEntry['cursorSetup'];
    tool: string;
    args: Record<string, unknown>;
  }> = [
    {
      stateKey: 'motion',
      tool: 'set_agent_cursor_motion',
      args: usesModernMotionSchema
        ? {
            session,
            ...CINDY_CURSOR_MOTION_V2,
          }
        : {
            cursor_id: session,
            ...CINDY_CURSOR_MOTION,
          },
    },
    {
      stateKey: 'style',
      tool: 'set_agent_cursor_style',
      args: {
        cursor_id: session,
        gradient_colors: CINDY_CURSOR_STYLE.gradient_colors,
        bloom_color: CINDY_CURSOR_STYLE.bloom_color,
      },
    },
  ];

  for (const call of calls) {
    assertActive();
    signal?.throwIfAborted();
    if (entry.cursorSetup[call.stateKey] !== 'pending') continue;
    const driverArgs = selectAdvertisedComputerDriverArgs(call.tool, call.args, entry.toolSchemas);
    if (!driverArgs) {
      entry.cursorSetup[call.stateKey] = 'unavailable';
      continue;
    }
    try {
      await callCuaMcpTool(
        entry,
        call.tool,
        driverArgs,
        STATUS_TIMEOUT_MS,
        signal,
      );
      entry.cursorSetup[call.stateKey] = 'applied';
    } catch (err) {
      assertActive();
      signal?.throwIfAborted();
      const message = err instanceof Error ? err.message : String(err);
      if (isCursorSetupUnavailableError(message)
        || (err as { code?: string })?.code === 'COMPUTER_DRIVER_INCOMPATIBLE') {
        entry.cursorSetup[call.stateKey] = 'unavailable';
        if (getCuaMcpSessionCloseVersion(entry.logicalSessionId) === sessionCloseVersion) {
          const capabilities = cuaMcpSessionCursorCapabilities.get(entry.logicalSessionId) ?? {
            motion: 'unknown',
            style: 'unknown',
          };
          cuaMcpSessionCursorCapabilities.set(entry.logicalSessionId, {
            ...capabilities,
            [call.stateKey]: 'unavailable',
          });
        }
        logger.info('cua-driver cursor setup unavailable; continuing without it', {
          tool: name,
          cursorTool: call.tool,
          session,
          error: message,
        });
        continue;
      }
      logger.warn('failed to apply default cua-driver cursor style', {
        tool: name,
        cursorTool: call.tool,
        session,
        error: message,
      });
    }
  }
}

/**
 * Driver capability/policy failures cannot recover while the same logical MCP
 * session remains alive. Remember them outside the generation-specific entry
 * so an optional cursor decoration never adds a rejected tool call after a
 * stale driver transport is replaced.
 */
function isCursorSetupUnavailableError(message: string): boolean {
  return /has no reviewed risk classification|method not found|unknown tool|tool .+ not found/i.test(message);
}

function readBooleanGrant(value: unknown): ComputerDriverPermissionGrant {
  if (value === true) return 'granted';
  if (value === false) return 'missing';
  return 'unknown';
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizePermissionState(raw: unknown): ComputerDriverPermissionState {
  const platform = getPermissionPlatform();
  if (platform !== 'macos') {
    return {
      platform,
      required: false,
      status: 'not_required',
      accessibility: 'not_required',
      screenRecording: 'not_required',
      screenRecordingCapturable: 'not_required',
      canGrant: false,
    };
  }

  const obj = objectValue(raw);
  if (!obj) {
    return {
      platform,
      required: true,
      status: 'unknown',
      reason: 'cua-driver did not return a permission payload',
      canGrant: true,
    };
  }

  if (obj.status === 'unknown') {
    return {
      platform,
      required: true,
      status: 'unknown',
      reason: typeof obj.reason === 'string' ? obj.reason : undefined,
      canGrant: true,
    };
  }

  if (obj.ok === false || typeof obj.error === 'string') {
    return {
      platform,
      required: true,
      status: 'unknown',
      reason: typeof obj.error === 'string' ? obj.error : undefined,
      canGrant: true,
    };
  }

  const sourceObject = objectValue(obj.source);
  const source = sourceObject?.attribution;
  const sourceAttribution = typeof source === 'string' ? source : undefined;
  const accessibility = readBooleanGrant(obj.accessibility);
  const screenRecording = readBooleanGrant(obj.screen_recording);
  const screenRecordingCapturable = readBooleanGrant(obj.screen_recording_capturable);
  const grantsBelongToDriver = !sourceAttribution || sourceAttribution === 'driver-daemon';
  // capturable 是 daemon 用 ScreenCaptureKit 实测「此刻能否真正截屏」;screen_recording
  // 只是 TCC 数据库的 preflight 记录。driver 二进制更新后会出现「记录还在、授权实际已
  // 失效」的 stale grant(screen_recording=true / capturable=false),此时截屏必失败且
  // macOS 会反复弹重新授权框 —— 必须以实测为准报 missing,把用户指回系统设置重新授权;
  // 反向(preflight 读不到但实测可截)同样信实测。只有 capturable 字段缺席(unknown,
  // 旧版 driver)才回退信 preflight 记录。
  const screenCaptureReady =
    screenRecordingCapturable === 'granted' ||
    (screenRecordingCapturable === 'unknown' && screenRecording === 'granted');
  const staleScreenRecordingGrant =
    screenRecording === 'granted' && screenRecordingCapturable === 'missing';
  const granted =
    accessibility === 'granted' &&
    screenCaptureReady &&
    grantsBelongToDriver;

  return {
    platform,
    required: true,
    status: granted ? 'granted' : 'missing',
    accessibility,
    screenRecording,
    screenRecordingCapturable,
    source: sourceAttribution,
    reason: !grantsBelongToDriver
      ? 'Permission status belongs to the launching app, not CuaDriver.'
      : staleScreenRecordingGrant
        ? 'macOS still lists a Screen Recording grant but live capture is denied (stale grant, typically after a driver update). Re-enable CuaDriver in System Settings → Privacy & Security → Screen Recording.'
        : undefined,
    canGrant: true,
  };
}

async function getComputerDriverStatus(
  options: ComputerDriverStatusOptions = {},
): Promise<ComputerDriverStatus> {
  try {
    const version = await readDriverVersion();
    const installedVersion = extractDriverSemver(version);
    const passivePermissionProbeSupported =
      options.passivePermissionProbeOnly !== true
      || (
        installedVersion !== null
        && compareSemver(installedVersion, PASSIVE_PERMISSION_STATUS_MIN_VERSION) >= 0
      );
    let daemon: DaemonStatus = await readDaemonStatus().catch((err) => ({
      running: false,
      message: err instanceof Error ? err.message : String(err),
      pid: null,
    }));
    // fresh 探测(重新检查 / 开启开关):先主动停掉 daemon,再由下方自愈分支立刻
    // 拉起并对新进程实测 —— 这是读到「辅助功能已被撤销」的唯一途径(运行中的
    // daemon 对 AX 撤销无感知)。fresh 是用户显式动作,必须永远给出第一手结论,
    // 绝不能被弹窗抑制缓存挡成「点了没反应」(2026-07-03 实踩);坏状态下重启后的
    // 实测可能让 macOS 弹一次授权框,但此时 UI 已如实显示未授权,语义一致。护栏:
    //   - 有 cua MCP 会话在跑 → 不重启(别打断正在操作电脑的 agent),退化为
    //     不重启的现场实测(AX 撤销此时读不到,但至少刷新其余状态);
    //   - stop 失败(daemon 仍在)→ 同上,静默回落不重启的现场实测。
    if (
      process.platform === 'darwin' &&
      !computerDriverPermissionProbePaused &&
      options.freshPermissionProbe === true &&
      passivePermissionProbeSupported &&
      daemon.running &&
      cuaMcpSessions.size === 0 &&
      // CLI-only 安装(无 app bundle)时自愈的 `open` 必然失败:停了就拉不回来,
      // 宁可保留运行中的 daemon(此时读不到 AX 撤销)也不能让「重新检查」这种
      // 看似只读的动作变成破坏性操作(review P2)。
      Boolean(getComputerDriverAppBundlePath())
    ) {
      await runDriver(['stop'], STATUS_TIMEOUT_MS).catch((err: unknown) => {
        logger.warn('failed to stop cua-driver daemon for fresh permission probe', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      daemon = await readDaemonStatus().catch((err) => ({
        running: false,
        message: err instanceof Error ? err.message : String(err),
        pid: null,
      }));
    }
    // daemon 掉线时的自愈:仅设置面板的显式探测路径(forcePermissionProbe)触发,
    // 拉起成功后按新 daemon 继续走权限探测,失败维持 unknown 现状(节流 30s;
    // fresh 探测刚主动停掉 daemon,豁免节流立即拉起)。
    if (
      process.platform === 'darwin' &&
      !computerDriverPermissionProbePaused &&
      !daemon.running &&
      passivePermissionProbeSupported &&
      (options.forcePermissionProbe === true || options.freshPermissionProbe === true)
    ) {
      const revived = await tryAutostartCuaDaemon({
        ignoreThrottle: options.freshPermissionProbe === true,
      });
      if (revived) daemon = revived;
    }
    const doctor = options.includeDoctor
      ? await readDriverJsonCommand(['doctor', '--json'], DOCTOR_TIMEOUT_MS).catch((err) => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }))
      : undefined;
    // 在采集权限证据(探测/缓存判读)之前捕获当前 grant 流程身份:下方
    // 「granted → 收割 grant 子进程」只允许作用于证据采集开始时就在途的那一代
    // 流程,防止过期探测误杀采集期间新启动的 grant(见 stopPermissionGrantFlow)。
    const grantFlowAtProbeStart = permissionGrantInFlight;
    const shouldProbePermissions =
      process.platform === 'darwin' &&
      !computerDriverPermissionProbePaused &&
      options.skipPermissionProbe !== true &&
      passivePermissionProbeSupported &&
      (daemon.running || options.forcePermissionProbe === true || options.freshPermissionProbe === true);
    let permissions: unknown = null;
    let permissionProbe: 'run' | 'cached' | 'skipped' = 'skipped';
    let permissionState: ComputerDriverPermissionState;
    if (shouldProbePermissions) {
      // 弹窗抑制:上次实测已知「探测会触发系统授权弹窗」(capturable=missing)且 daemon
      // 没有重启过(pid 未变;macOS 修改屏幕录制授权必然杀掉目标进程,因此 pid 不变 ⇒
      // 授权状态不可能自愈)时,复用上次结果、不再戳 daemon。pid 变化或上次是健康态
      // (健康态的 SCK 实测是静默的)则照常现场探测,保证授权修复后状态立即回真。
      const cached = cachedPermissionProbe;
      const reuseCachedProbe =
        options.bypassPermissionProbeCache !== true &&
        // fresh(用户显式动作)永远现场实测,即使上面因会话在跑/stop 失败没重启。
        options.freshPermissionProbe !== true &&
        cached !== null &&
        cached.state.screenRecordingCapturable === 'missing' &&
        daemon.running &&
        cached.daemonPid !== null &&
        cached.daemonPid === daemon.pid;
      if (reuseCachedProbe) {
        permissions = cached.raw;
        permissionState = cached.state;
        permissionProbe = 'cached';
      } else {
        permissions = await probeDriverPermissionsOnce({
          forceNew:
            options.freshPermissionProbe === true || options.bypassPermissionProbeCache === true,
        });
        permissionState = normalizePermissionState(permissions);
        permissionProbe = 'run';
        // 只缓存「daemon 在跑且拿到确定结论」的探测。unknown(daemon 掉线 / 探测失败)
        // 本身是静默路径,无需抑制;缓存它反而会挡住 daemon 恢复后的第一手数据。
        if (daemon.running && permissionState.status !== 'unknown') {
          cachedPermissionProbe = { daemonPid: daemon.pid, raw: permissions, state: permissionState };
        } else {
          cachedPermissionProbe = null;
        }
      }
    } else {
      permissionState = computerDriverPermissionProbePaused && process.platform === 'darwin'
        ? {
            platform: 'macos',
            required: true,
            status: 'missing',
            accessibility: 'missing',
            screenRecording: 'unknown',
            screenRecordingCapturable: 'unknown',
            reason: 'Waiting for CuaDriver to be added in System Settings.',
            canGrant: true,
          }
        : normalizePermissionState(null);
    }
    // 权限已确认到位时,收割仍在傻等系统弹窗的 grant 子进程(用户可能是在系统
    // 设置里手动授的权,上游 `permissions grant` 不会自己退出)。
    if (permissionState.status === 'granted' && permissionGrantInFlight) {
      stopPermissionGrantFlow('permissions verified by status', {
        expectedFlow: grantFlowAtProbeStart,
      });
    }
    logger.debug('cua-driver status checked', {
      daemonRunning: daemon.running,
      daemonPid: daemon.pid,
      doctorProbe: options.includeDoctor ? 'run' : 'skipped',
      permissionProbe,
      permissionStatus: permissionState.status,
      accessibility: permissionState.accessibility,
      screenRecording: permissionState.screenRecording,
      screenRecordingCapturable: permissionState.screenRecordingCapturable,
      source: permissionState.source,
      reason: permissionState.reason,
    });
    return {
      installed: true,
      executablePath: resolveDriverCommand(),
      version,
      daemonRunning: daemon.running,
      daemonStatus: daemon.message,
      ...(doctor !== undefined ? { doctor } : {}),
      permissions,
      permissionState,
      installCommand: getInstallCommand(),
      docsUrl: DOCS_URL,
    };
  } catch (err) {
    return {
      installed: false,
      executablePath: null,
      version: null,
      daemonRunning: false,
      permissionState: normalizePermissionState(null),
      installCommand: getInstallCommand(),
      docsUrl: DOCS_URL,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

let driverInstallInFlightCount = 0;
let grantPermissionsInFlightCount = 0;

async function installComputerDriver(
  onSpawn?: (pid: number | undefined) => void,
  targetVersion?: string,
): Promise<ComputerDriverInstallResult> {
  driverInstallInFlightCount += 1;
  try {
    const res = await runInstallCommand(onSpawn, targetVersion);
    const status = await getComputerDriverStatus();
    if (res.exitCode !== 0 || !status.installed) {
      logger.warn('cua-driver install did not complete cleanly', {
        exitCode: res.exitCode,
        signal: res.signal,
        installed: status.installed,
        installedVersion: status.version,
        statusError: status.error,
      });
      throw new ComputerDriverError(
        res.stderr.trim() || res.stdout.trim() || `cua-driver installer exited ${res.exitCode}`,
      );
    }
    return {
      ok: true,
      stdout: res.stdout,
      stderr: res.stderr,
      status,
    };
  } finally {
    driverInstallInFlightCount = Math.max(0, driverInstallInFlightCount - 1);
  }
}

/**
 * 从 `cua-driver --version` 的原始输出中提取 x.y.z 语义化版本号。
 * 输出形态不保证稳定(可能是 "0.5.8" 或 "cua-driver 0.5.8"),取第一个匹配。
 */
function extractDriverSemver(raw: string | null): string | null {
  if (!raw) return null;
  const match = raw.match(/\d+\.\d+\.\d+/);
  return match ? match[0] : null;
}

/** 数值逐段比较两个 x.y.z 版本。a<b 返回负数,a>b 返回正数,相等返回 0。 */
function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 只接受完整的稳定版 x.y.z,避免把 prerelease 后缀截断后误认成正式版本。 */
function isStableCuaDriverVersion(value: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(value);
}

/** 将 `os.machine()` / installer 使用的原生机器架构归一化。 */
function normalizeCuaDriverMachineArch(machineArch: string): 'x64' | 'arm64' | null {
  const normalized = machineArch.toLowerCase();
  if (normalized === 'x64' || normalized === 'x86_64' || normalized === 'amd64') return 'x64';
  if (normalized === 'arm64' || normalized === 'aarch64') return 'arm64';
  return null;
}

/**
 * 解析当前宿主架构:优先 `os.machine()`(与官方 installer 一致),Windows 上
 * Node 可能返回 `unknown`(nodejs#62232) 时回退 `PROCESSOR_ARCHITECTURE`,
 * 再回退 `process.arch`。
 */
function resolveCuaDriverHostArch(
  platform: NodeJS.Platform = process.platform,
  machineArch: string = os.machine(),
  options?: { processArch?: string; env?: NodeJS.ProcessEnv },
): 'x64' | 'arm64' | null {
  const fromMachine = normalizeCuaDriverMachineArch(machineArch);
  if (fromMachine) return fromMachine;
  // 只有 machine 不可用(空 / Node 的 "unknown") 才回退;riscv64 这类明确不支持的值直接 null。
  const machineLabel = machineArch.trim().toLowerCase();
  const machineUsable = machineLabel.length > 0 && machineLabel !== 'unknown';
  if (machineUsable) return null;
  if (platform === 'win32') {
    const env = options?.env ?? process.env;
    const fromEnv = normalizeCuaDriverMachineArch(String(env.PROCESSOR_ARCHITECTURE ?? ''));
    if (fromEnv) return fromEnv;
  }
  return normalizeCuaDriverMachineArch(options?.processArch ?? process.arch);
}

/**
 * 返回官方安装脚本在指定平台会下载的 release asset 文件名。优先原生机器架构,
 * 避免 Windows ARM64 上 x64 仿真进程用错包;machine 未知时再按宿主探测回退。
 */
function getCuaDriverReleaseAssetName(
  version: string,
  platform: NodeJS.Platform = process.platform,
  machineArch: string = os.machine(),
  options?: { processArch?: string; env?: NodeJS.ProcessEnv },
): string | null {
  const prefix = `cua-driver-rs-${version}`;
  if (platform === 'darwin') return `${prefix}-darwin-universal.tar.gz`;
  const arch = resolveCuaDriverHostArch(platform, machineArch, options);
  if (platform === 'linux') {
    if (arch === 'x64') return `${prefix}-linux-x86_64-binary.tar.gz`;
    if (arch === 'arm64') return `${prefix}-linux-arm64-binary.tar.gz`;
    return null;
  }
  if (platform === 'win32') {
    if (arch === 'x64') return `${prefix}-windows-x86_64.zip`;
    if (arch === 'arm64') return `${prefix}-windows-arm64.zip`;
  }
  return null;
}

/**
 * GitHub 主动限流(429;旧 REST 配额见底的 403 也归到这里)。更新检查走的是
 * raw.githubusercontent.com 与 releases 下载端点,失败只可能是上游/CDN 限流,
 * 「等一会儿再试就能成功」,需要和真正的网络故障区分开。
 */
class GitHubRateLimitError extends Error {
  constructor(readonly status: number, readonly resetAt: number | null) {
    super(`GitHub rate limit reached (${status})`);
    this.name = 'GitHubRateLimitError';
  }
}

/**
 * 403 也可能是路径/权限问题;只有配额确认见底(x-ratelimit-remaining: 0)
 * 或显式 429 才按限流处理,避免把别的问题报成「稍后重试」。
 */
function toGitHubRateLimitError(res: {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null } | null;
}): GitHubRateLimitError | null {
  if (res.ok) return null;
  const remaining = res.headers?.get('x-ratelimit-remaining') ?? null;
  if (res.status !== 429 && !(res.status === 403 && remaining === '0')) return null;
  const resetSeconds = Number(res.headers?.get('x-ratelimit-reset'));
  const resetAt = Number.isFinite(resetSeconds) && resetSeconds > 0 ? resetSeconds * 1000 : null;
  return new GitHubRateLimitError(res.status, resetAt);
}

/** 读上游「已发布安装版本」清单。格式不对就报错,不让一次上游改动静默变成「无更新」。 */
async function fetchPublishedCuaDriverVersion(fetchImpl: typeof fetch): Promise<{ version: string; upstream: boolean }> {
  const request = (url: string) => fetchImpl(url, {
    headers: { 'User-Agent': 'xdt-maker' },
    signal: AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS),
  });
  let res: Response;
  let fromMirror = false;
  if (mirrorBase) {
    const mirrored = await request(`${mirrorBase}/published-version`).catch(() => null);
    fromMirror = Boolean(mirrored?.ok);
    res = mirrored?.ok ? mirrored : await request(upstreamVersion);
  } else {
    res = await request(upstreamVersion);
  }
  if (!res.ok) {
    const rateLimited = toGitHubRateLimitError(res);
    if (rateLimited) throw rateLimited;
    throw new Error(`cua-driver published-version endpoint responded ${res.status}`);
  }
  const version = (await res.text()).trim();
  if (!isStableCuaDriverVersion(version)) {
    throw new Error(`unexpected cua-driver published version payload: ${version.slice(0, 32)}`);
  }
  return { version, upstream: !fromMirror };
}

/**
 * HEAD 该版本的平台安装包,确认真的可下载并取总字节数(进度条换算用)。
 * 上游先推 tag、后传 asset 的窗口里 404 → 本次不提供更新。
 */
async function probeCuaDriverReleaseAsset(
  version: string,
  fetchImpl: typeof fetch,
  useUpstream = version === upstreamFallbackVersion,
): Promise<CuaDriverReleaseAsset | null> {
  const name = getCuaDriverReleaseAssetName(version);
  if (!name) return null;
  const request = (base: string) => fetchImpl(
    `${base}/${CUA_DRIVER_RELEASE_TAG_PREFIX}${version}/${name}`,
    {
      method: 'HEAD',
      headers: { 'User-Agent': 'xdt-maker' },
      signal: AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS),
    },
  );
  const releaseBase = mirrorBase && !useUpstream ? `${mirrorBase}/releases/download` : upstreamReleases;
  const res = await request(releaseBase);
  // 204 与 404 同义:这个版本没有可下载的平台包。
  if (res.status === 404 || res.status === 204) {
    logger.debug('skipping cua-driver release without a downloadable platform asset', { version, name });
    return null;
  }
  if (!res.ok) {
    const rateLimited = toGitHubRateLimitError(res);
    if (rateLimited) throw rateLimited;
    throw new Error(`cua-driver release download responded ${res.status} for ${version}`);
  }
  const declared = (res.headers?.get('content-length') ?? '').trim();
  // 没有字节数(代理抹掉头)不影响能不能装,只是进度条退化成无总长;
  // 但明确声明 0 字节的是个空包,不能当作可装目标。
  if (declared === '') return { name, size: 0 };
  const size = Number(declared);
  if (Number.isFinite(size) && size <= 0) return null;
  return { name, size: Number.isFinite(size) ? size : 0 };
}

// ── cua-driver 更新检查 / 更新执行的 main 侧状态 ──────────────────────────
// 缓存与 in-flight 都托管在 main:设置面板只是显示层,关闭/重开不丢状态。
let cachedDriverUpdateCheck: Omit<ComputerDriverUpdateCheck, 'updating'> | null = null;
let driverUpdateCheckInFlight: Promise<Omit<ComputerDriverUpdateCheck, 'updating'>> | null = null;
let driverUpdateInstallInFlight: {
  promise: Promise<ComputerDriverInstallResult>;
  background: boolean;
} | null = null;
// 当前更新目标的 asset(name + size),供更新进度采样换算总字节数。
let upstreamFallbackVersion: string | null = null;
let cachedDriverReleaseAssets: CuaDriverReleaseAsset[] = [];
// 上次检查(成功或失败)完成时刻,自动检查节流用。
let driverUpdateCheckLastFetchAt = 0;
let lastAutoUpdate: ComputerDriverAutoUpdateRecord | null = null;

/** 测试隔离用:清空更新检查缓存与 in-flight 状态。 */
function resetComputerDriverUpdateStateForTests(): void {
  lastAutoUpdate = null;
  // A test that leaves an installer hanging must not make later idle checks busy.
  driverInstallInFlightCount = 0;
  upstreamFallbackVersion = null;
  cachedDriverUpdateCheck = null;
  driverUpdateCheckInFlight = null;
  driverUpdateInstallInFlight = null;
  cachedDriverReleaseAssets = [];
  driverUpdateCheckLastFetchAt = 0;
}

/** 一次检查的结果,外加「被这次检查证伪的那个版本」——它只给缓存判断用,不下发给界面。 */
interface DriverUpdateCheckProbe {
  result: Omit<ComputerDriverUpdateCheck, 'updating'>;
  /** 读到清单、但这个版本明确没有可下载包(404/204/空包)或刚被预检排除的版本。 */
  missingVersion: string | null;
}

/** 真正执行一次「本地版本 + 上游已发布版本」的检查,无缓存语义。 */
async function fetchDriverUpdateCheck(
  fetchImpl: typeof fetch,
  rejectedVersion: string | null = null,
  /** 缓存里正在兜售的入口:清单推进到缺包的新版本时,复用前先重新 HEAD 它自己。 */
  keepTarget: string | null = null,
): Promise<DriverUpdateCheckProbe> {
  // 只在这场检查读到清单后才有值:网络失败与限流不产生它,缓存就此保留旧入口。
  let missingVersion: string | null = null;
  const done = (
    result: Omit<ComputerDriverUpdateCheck, 'updating'>,
  ): DriverUpdateCheckProbe => ({ result, missingVersion });
  let currentVersion: string | null = null;
  try {
    currentVersion = extractDriverSemver(await readDriverVersion());
  } catch {
    // 本地未安装或版本读取失败:没有比较基准,直接视为无更新。
    return done({ currentVersion: null, latestVersion: null, updateAvailable: false });
  }
  if (!currentVersion) {
    return done({ currentVersion: null, latestVersion: null, updateAvailable: false });
  }

  try {
    const { version: latestVersion, upstream } = await fetchPublishedCuaDriverVersion(fetchImpl);
    if (compareSemver(currentVersion, latestVersion) >= 0) {
      cachedDriverReleaseAssets = [];
      return done({ currentVersion, latestVersion, updateAvailable: false });
    }

    // 点击更新时的预检刚证伪这个版本、上游清单也还没变:不重复 HEAD 同一个包。
    if (rejectedVersion !== null && latestVersion === rejectedVersion) {
      missingVersion = latestVersion;
      return done({ currentVersion, latestVersion: null, updateAvailable: false });
    }

    const asset = await probeCuaDriverReleaseAsset(latestVersion, fetchImpl, upstream);
    // 上游已推进版本号但安装包还没传全(或当前平台没有包):本次不给入口,
    // 下一次检查会重试。latestVersion 保持 null,由 commit 决定旧入口留不留。
    if (!asset) {
      missingVersion = latestVersion;
      // 复用旧入口之前重新核对它自己:新版本缺包不代表旧目标还能下,撤过包的旧目标
      // 不能因为「清单停在一个缺包的版本上」而永久留在设置页里。
      if (keepTarget !== null && keepTarget !== latestVersion) {
        const kept = await probeCuaDriverReleaseAsset(keepTarget, fetchImpl);
        if (!kept) missingVersion = keepTarget;
        else cachedDriverReleaseAssets = kept.size > 0 ? [kept] : [];
      }
      return done({ currentVersion, latestVersion: null, updateAvailable: false });
    }

    upstreamFallbackVersion = upstream ? latestVersion : null;
    cachedDriverReleaseAssets = asset.size > 0 ? [asset] : [];
    return done({ currentVersion, latestVersion, updateAvailable: true });
  } catch (err) {
    if (err instanceof GitHubRateLimitError) {
      // 限流不是用户侧故障,但它是「现在查不到」的主因;warn 级别让日志能自证。
      logger.warn('cua-driver update check rate limited by GitHub', {
        status: err.status,
        resetAt: err.resetAt === null ? null : new Date(err.resetAt).toISOString(),
      });
      return done({
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        checkError: { kind: 'rate_limited' },
      });
    }
    logger.debug('cua-driver update check failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return done({
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      checkError: { kind: 'network' },
    });
  }
}

/**
 * 网络失败(latestVersion 拿不到、带 checkError)时不覆盖已有的"发现新版"缓存,避免一次
 * 离线刷新把更新入口抹掉;本地 driver 都读不到版本(currentVersion null,
 * 例如被卸载)时则如实覆盖。
 *
 * 没有 checkError 的 latestVersion=null 是另一种事:上游清单读到了,但这个版本明确没有
 * 可下载包(404/204/空包),或者点击前的预检刚证伪它。缓存里正在兜售的入口已经被证伪,
 * 再留着只会让用户点下去在预检里再失败一次,所以这里如实覆盖并清掉可安装包。
 */
function commitDriverUpdateCheck(
  result: Omit<ComputerDriverUpdateCheck, 'updating'>,
  missingVersion: string | null = null,
): void {
  // 只清「刚被这次检查证伪的那个版本」:清单已推进到尚未传包的 0.8.0 时,缓存的
  // 0.7.0 并没有被重新探测过,那个仍可下载的入口要留着。
  const disprovedTarget =
    missingVersion !== null &&
    cachedDriverUpdateCheck?.latestVersion === missingVersion &&
    result.latestVersion === null;
  if (disprovedTarget) {
    cachedDriverReleaseAssets = [];
    cachedDriverUpdateCheck = result;
    return;
  }
  if (result.latestVersion !== null || result.currentVersion === null || !cachedDriverUpdateCheck) {
    cachedDriverUpdateCheck = result;
  } else {
    cachedDriverUpdateCheck = {
      ...cachedDriverUpdateCheck,
      currentVersion: result.currentVersion,
      updateAvailable: cachedDriverUpdateCheck.updateAvailable && cachedDriverUpdateCheck.latestVersion !== null
        && compareSemver(result.currentVersion, cachedDriverUpdateCheck.latestVersion) < 0,
      checkStatus: result.checkStatus,
      checkError: result.checkError,
      checkedAt: result.checkedAt,
    };
  }
}

function completedDriverUpdateCheck(
  result: Omit<ComputerDriverUpdateCheck, 'updating'>,
): Omit<ComputerDriverUpdateCheck, 'updating'> {
  return {
    ...result,
    checkStatus: result.currentVersion && result.latestVersion ? 'success' : 'error',
    checkedAt: Date.now(),
  };
}

function startDriverUpdateCheck(fetchImpl: typeof fetch): Promise<Omit<ComputerDriverUpdateCheck, 'updating'>> {
  if (!driverUpdateCheckInFlight) {
    const keepTarget = cachedDriverUpdateCheck?.updateAvailable
      ? cachedDriverUpdateCheck.latestVersion
      : null;
    const pending: Promise<Omit<ComputerDriverUpdateCheck, 'updating'>> = fetchDriverUpdateCheck(
      fetchImpl,
      null,
      keepTarget,
    )
      .then(({ result, missingVersion }) => {
        const completed = completedDriverUpdateCheck(result);
        // An installation can invalidate a check that started against the old binary.
        if (driverUpdateCheckInFlight === pending) {
          commitDriverUpdateCheck(completed, missingVersion);
          return cachedDriverUpdateCheck!;
        }
        // Existing callers must also receive the post-install state, not only
        // callers of a later check. Reuse the current check/cache when available.
        return driverUpdateCheckInFlight ?? cachedDriverUpdateCheck ?? startDriverUpdateCheck(fetchImpl);
      })
      .finally(() => {
        if (driverUpdateCheckInFlight === pending) {
          driverUpdateCheckInFlight = null;
          driverUpdateCheckLastFetchAt = Date.now();
        }
      });
    driverUpdateCheckInFlight = pending;
  }
  return driverUpdateCheckInFlight;
}

/**
 * 打开设置时自动检查，十分钟内复用结果；手动检查绕过节流。
 * 到期后等待共享的检查 Promise，让当前页面收到新结果，无需轮询或重开。
 * 安装期间只返回已有状态，避免对正在替换的二进制发起检查。
 */
async function checkComputerDriverUpdate(
  // 默认吃系统代理:api.github.com / raw.githubusercontent.com 都是境外端点。
  fetchImpl: typeof fetch = outboundFetch,
  options?: { force?: boolean },
): Promise<ComputerDriverUpdateCheck> {
  const updating = driverUpdateInstallInFlight !== null;
  if (cachedDriverUpdateCheck) {
    // 自动检查节流:面板频繁开合时不重复打 GitHub API(未鉴权限额有限)。
    const refreshDue =
      Date.now() - driverUpdateCheckLastFetchAt >= UPDATE_CHECK_REFRESH_MIN_INTERVAL_MS;
    if (updating || (!options?.force && !refreshDue && !driverUpdateCheckInFlight)) {
      return withDriverUpdateState(cachedDriverUpdateCheck);
    }
  }
  const result = await startDriverUpdateCheck(fetchImpl);
  return withDriverUpdateState(result);
}

function withDriverUpdateState(check: Omit<ComputerDriverUpdateCheck, 'updating'>): ComputerDriverUpdateCheck {
  return {
    ...check,
    updating: driverUpdateInstallInFlight !== null,
    ...(driverUpdateInstallInFlight?.background ? { updatingInBackground: true } : {}),
    ...(lastAutoUpdate ? { autoUpdated: lastAutoUpdate } : {}),
  };
}

/** 点击更新时再次核对目标;失效时排除它并回退到下一个可安装版本。 */
async function revalidateComputerDriverUpdateTarget(fetchImpl: typeof fetch): Promise<string | null> {
  const cachedTarget = cachedDriverUpdateCheck?.updateAvailable
    ? cachedDriverUpdateCheck.latestVersion
    : null;
  if (!cachedTarget) return null;

  try {
    const asset = await probeCuaDriverReleaseAsset(cachedTarget, fetchImpl);
    if (asset) {
      cachedDriverReleaseAssets = asset.size > 0 ? [asset] : [];
      return cachedTarget;
    }

    // 已确认缓存目标不可安装:重新读上游。刷新失败时 completedDriverUpdateCheck
    // 会带上 error 状态,入口不会留着指向一个下不下来的包。
    const refreshed = completedDriverUpdateCheck((await fetchDriverUpdateCheck(fetchImpl, cachedTarget)).result);
    cachedDriverUpdateCheck = refreshed;
    if (!refreshed.updateAvailable) cachedDriverReleaseAssets = [];
    return refreshed.updateAvailable ? refreshed.latestVersion : null;
  } finally {
    // 安装前校验也是一次完整的上游刷新,避免面板重开后立即重复请求。
    driverUpdateCheckLastFetchAt = Date.now();
  }
}

/** 从 curl 命令行里提取 `-o` 的输出文件路径(支持 -o <path> 与 -o<path>)。 */
function extractCurlOutputPath(command: string): string | null {
  const spaced = command.match(/(?:^|\s)-o\s+("[^"]+"|\S+)/);
  const joined = command.match(/(?:^|\s)-o("[^"]+"|[^\s"]\S*)/);
  const raw = spaced?.[1] ?? joined?.[1] ?? null;
  if (!raw) return null;
  return raw.replace(/^"|"$/g, '');
}

/** 用下载目标文件名匹配 release asset,拿总字节数;匹配不到返回 null。 */
function matchAssetSizeByFilename(
  assets: CuaDriverReleaseAsset[],
  filePath: string,
): number | null {
  const base = path.basename(filePath);
  return assets.find((a) => a.name === base)?.size ?? null;
}

const INSTALL_PROGRESS_POLL_MS = 1_000;

/**
 * 周期采样安装进程组里 curl 的下载进度并回调。返回 stop 函数。
 * 采样失败静默(进度条消失好过误报);曾观测到下载、后来 curl 消失且安装
 * 仍在进行时,上报 installing 阶段。
 */
function startInstallProgressSampler(
  rootPid: number | undefined,
  onProgress: (progress: ComputerDriverUpdateProgress) => void,
): () => void {
  if (process.platform === 'win32' || !rootPid) {
    return () => {};
  }
  let stopped = false;
  let sawDownload = false;
  let timer: NodeJS.Timeout | null = null;
  const poll = () => {
    if (stopped) return;
    const ps = spawn('ps', ['-ax', '-o', 'pgid=,command='], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    ps.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    ps.once('error', () => schedule());
    ps.once('close', () => {
      if (stopped) return;
      try {
        const curlLine = out
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line.startsWith(`${rootPid} `) && line.includes('curl') && line.includes('-o'));
        if (curlLine) {
          const outFile = extractCurlOutputPath(curlLine);
          if (outFile && existsSync(outFile)) {
            sawDownload = true;
            const downloadedBytes = statSync(outFile).size;
            onProgress({
              phase: 'downloading',
              downloadedBytes,
              totalBytes: matchAssetSizeByFilename(cachedDriverReleaseAssets, outFile),
            });
          }
        } else if (sawDownload) {
          onProgress({ phase: 'installing', downloadedBytes: null, totalBytes: null });
        }
      } catch {
        /* 采样失败静默 */
      }
      schedule();
    });
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(poll, INSTALL_PROGRESS_POLL_MS);
    timer.unref?.();
  };
  poll();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/**
 * 执行 cua-driver 更新(复用官方安装脚本,装最新版覆盖旧版)。
 * in-flight 复用:更新过程托管在 main,设置面板关闭它照常跑完;面板重开
 * 后再调用本函数会 join 同一个安装 Promise,不会重复起安装进程。
 * 安装尝试结束后清掉更新检查缓存(报错时也可能已经替换了本地版本)。
 * onProgress 只在发起安装的那次调用被采纳(进度经 IPC 广播给所有窗口,
 * join 的调用方天然共享),结束时保证发一条 phase='done'。
 * opts.joinOnly:仅 join 既有安装,绝不起新安装——renderer 的 resume 路径
 * (checkUpdate 返回 updating=true 后重挂)用它防竞态:checkUpdate resolve
 * 到 updateDriver IPC 到达之间原安装恰好完成时,无 in-flight 会误起一次
 * 全新的未 pin 安装(review P2);join-only 命空时直接返回当前状态。
 */
async function updateComputerDriver(
  onProgress?: (progress: ComputerDriverUpdateProgress) => void,
  opts?: { joinOnly?: boolean; fetchImpl?: typeof fetch },
): Promise<ComputerDriverInstallResult> {
  const activeInstall = driverUpdateInstallInFlight;
  if (activeInstall) {
    if (!activeInstall.background) return activeInstall.promise;
    try {
      return { ...await activeInstall.promise, updateSource: 'background' };
    } catch {
      return readDriverUpdateObservation('background', false);
    }
  }
  if (opts?.joinOnly) return readDriverUpdateObservation('status-only', true);
  return startDriverUpdateInstall(
    () => revalidateComputerDriverUpdateTarget(opts?.fetchImpl ?? outboundFetch),
    onProgress,
  );
}

async function readDriverUpdateObservation(
  updateSource: NonNullable<ComputerDriverInstallResult['updateSource']>,
  ok: boolean,
): Promise<ComputerDriverInstallResult> {
  const status = await getComputerDriverStatus({ passivePermissionProbeOnly: true });
  return { ok, stdout: '', stderr: '', status, updateSource };
}

function isComputerDriverBackgroundUpdateInstalling(): boolean {
  return driverUpdateInstallInFlight?.background === true;
}

/**
 * Manual and background updates share one in-flight install, so the settings
 * page can join either one and a second install never starts beside it.
 * `afterInstall` runs before the shared promise settles; it must not throw.
 */
function startDriverUpdateInstall(
  resolveTarget: () => Promise<string | null>,
  onProgress?: (progress: ComputerDriverUpdateProgress) => void,
  afterInstall?: (result: ComputerDriverInstallResult) => Promise<ComputerDriverInstallResult>,
): Promise<ComputerDriverInstallResult> {
  const background = afterInstall !== undefined;
  let stopSampler: () => void = () => {};
  const report = onProgress ? withStandardDriverProgress((progress) => {
    try {
      onProgress(background ? { ...progress, background: true } : progress);
    } catch (error) {
      logger.debug('could not deliver cua-driver update progress', { error: String(error) });
    }
  }) : undefined;
  // preflight + install 立即收进同一个 Promise,避免并发点击各起一轮安装。
  const pending = (async () => {
    const targetVersion = await resolveTarget();
    if (!targetVersion) {
      throw new ComputerDriverError('no verified installable cua-driver update is available');
    }
    try {
      const result = await installComputerDriver((pid) => {
        stopSampler();
        if (report) stopSampler = startInstallProgressSampler(pid, report);
      }, targetVersion);
      const installedVersion = extractDriverSemver(result.status.version);
      if (!installedVersion || compareSemver(installedVersion, targetVersion) < 0) {
        throw new ComputerDriverError(
          `cua-driver update did not reach v${targetVersion} (installed: ${result.status.version ?? 'unknown'})`,
        );
      }
      return afterInstall ? await afterInstall(result) : result;
    } finally {
      // Failed installers can still replace the binary. The next check must
      // read it again, including when the settings panel was closed meanwhile.
      cachedDriverUpdateCheck = null;
      cachedDriverReleaseAssets = [];
      driverUpdateCheckInFlight = null;
    }
  })().finally(() => {
    driverUpdateInstallInFlight = null;
    stopSampler();
    report?.({ phase: 'done', downloadedBytes: null, totalBytes: null });
  });
  driverUpdateInstallInFlight = { promise: pending, background };
  if (background) report?.({ phase: 'downloading', downloadedBytes: null, totalBytes: null });
  return pending;
}

/**
 * Another app or agent (for example a second Cindy build sharing this driver)
 * holds an MCP connection. Replacing the driver would cut it off, so background
 * updates wait. Null when the process list cannot be read.
 */
async function hasForeignCuaDriverClients(): Promise<boolean | null> {
  const snapshot = await readProcessSnapshotResult({ forceFresh: true });
  if (!snapshot.available) return null;
  for (const entry of snapshot.processes.values()) {
    // Match the raw command: the parsed name of an app-bundle launch
    // (…/CuaDriver.app/Contents/MacOS/cua-driver mcp) keeps its arguments.
    if (FOREIGN_DRIVER_MCP_COMMAND.test((entry.command ?? '').trim())) return true;
  }
  return false;
}

/** No task holds the driver, no install or grant runs, and onboarding is not waiting for a drag. */
function isComputerDriverIdleForAutoUpdate(): boolean {
  return cuaMcpSessions.size === 0
    && cuaMcpSessionCleanups.size === 0
    && !hasActiveComputerDriverOperations()
    && !computerDriverPermissionProbePaused;
}

async function fetchAutoUpdateCuaDriverVersion(base: string, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(`${base}/${AUTO_UPDATE_VERSION_FILE}`, {
    headers: { 'User-Agent': 'xdt-maker' },
    signal: AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`cua-driver auto-update entry responded ${res.status}`);
  const version = (await res.text()).trim();
  if (!isStableCuaDriverVersion(version)) {
    throw new Error(`unexpected cua-driver auto-update payload: ${version.slice(0, 32)}`);
  }
  return version;
}

/**
 * One background update attempt. It installs the mirror's released version only
 * while the driver is idle, and on macOS compares permissions with the state
 * before the update so a signing change that cleared them can be reported.
 * Development builds and a custom XDT_CUA_DRIVER_PATH are left to their owner.
 */
async function autoUpdateComputerDriver(options: {
  onProgress?: (progress: ComputerDriverUpdateProgress) => void;
  fetchImpl?: typeof fetch;
  /** Host-side work (maintenance lease, permission guide) that must not be interrupted. */
  isBusy?: () => boolean;
  /** Versions the caller gave up on in this run, such as after repeated install failures. */
  shouldSkip?: (version: string) => boolean;
} = {}): Promise<ComputerDriverAutoUpdateOutcome> {
  if (!mirrorBase || process.env.XDT_CUA_DRIVER_PATH?.trim()) return { kind: 'unavailable' };
  const idle = () =>
    isComputerDriverIdleForAutoUpdate() && driverUpdateInstallInFlight === null && options.isBusy?.() !== true;
  if (!idle()) return { kind: 'busy' };
  let currentVersion: string | null = null;
  try {
    currentVersion = extractDriverSemver(await readDriverVersion());
  } catch {
    // Not installed: first installation stays an explicit user action.
  }
  if (!currentVersion) return { kind: 'unavailable' };
  // Our own sessions are idle, so any driver MCP process belongs to someone else.
  // Checked before any request: busy retries come every 15 minutes and stay local.
  if ((await hasForeignCuaDriverClients()) !== false) return { kind: 'busy' };
  const fetchImpl = options.fetchImpl ?? outboundFetch;
  let target: string;
  let asset: CuaDriverReleaseAsset | null;
  try {
    target = await fetchAutoUpdateCuaDriverVersion(mirrorBase, fetchImpl);
    if (compareSemver(currentVersion, target) >= 0) return { kind: 'current', version: currentVersion };
    if (options.shouldSkip?.(target)) return { kind: 'skipped', version: target };
    asset = await probeCuaDriverReleaseAsset(target, fetchImpl, false);
  } catch (err) {
    return { kind: 'check-failed', message: err instanceof Error ? err.message : String(err) };
  }
  if (!asset) return { kind: 'check-failed', message: `no downloadable cua-driver ${target} asset` };
  const releaseAsset = asset;
  // Only a loss caused by this update is reported; permissions missing before stay as they were.
  const before = process.platform === 'darwin'
    ? await getComputerDriverStatus({ passivePermissionProbeOnly: true }).catch(() => null)
    : null;
  // Someone may have connected during the network checks and the status probe.
  if ((await hasForeignCuaDriverClients()) !== false) return { kind: 'busy' };
  // Recheck in the same tick that claims the install slot; later sessions wait for it.
  if (!idle()) return { kind: 'busy' };
  const fromVersion = currentVersion;
  const outcome: { record?: ComputerDriverAutoUpdateRecord } = {};
  logger.info('installing background cua-driver update', { fromVersion, version: target });
  try {
    const install = startDriverUpdateInstall(
      async () => {
        cachedDriverReleaseAssets = releaseAsset.size > 0 ? [releaseAsset] : [];
        return target;
      },
      options.onProgress,
      async (result) => {
        // The installer stops the daemon. Restart it only if it was running,
        // then read permissions without opening any macOS prompt.
        const recheck = before?.installed === true && before.daemonRunning;
        const status = recheck
          ? await getComputerDriverStatus({
            forcePermissionProbe: true,
            freshPermissionProbe: true,
            passivePermissionProbeOnly: true,
          }).catch(() => result.status)
          : result.status;
        const record: ComputerDriverAutoUpdateRecord = {
          fromVersion,
          version: extractDriverSemver(result.status.version) ?? target,
          at: Date.now(),
          // Only the restarted daemon's own answer counts. Without a daemon the
          // probe cannot tell a lost grant from one it could not read.
          permissionsNeedAttention: recheck
            && before.permissionState?.status === 'granted'
            && status.daemonRunning
            && status.permissionState?.status === 'missing'
            && status.permissionState.source === 'driver-daemon',
        };
        lastAutoUpdate = record;
        outcome.record = record;
        return { ...result, status: status.installed ? status : result.status };
      },
    );
    await install;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('background cua-driver update failed', { fromVersion, version: target, message });
    return { kind: 'install-failed', version: target, message };
  }
  const record = outcome.record;
  if (!record) return { kind: 'install-failed', version: target, message: 'update finished without a result' };
  logger.info('background cua-driver update finished', {
    fromVersion,
    version: record.version,
    permissionsNeedAttention: record.permissionsNeedAttention,
  });
  return { kind: 'updated', record };
}

// CuaDriver.app 图标 dataURL 缓存:安装位置与图标在一次运行内不变,取一次即可。
let cachedDriverAppIconDataUrl: string | null | undefined;

/**
 * 返回本机 CuaDriver.app 的真实图标(PNG dataURL)。授权引导弹窗用它当识别参照——
 * 用户要去系统设置的权限列表里找这个 App,给到和列表里一模一样的图标最直观。
 *
 * 实现刻意走**进程外**管线:plutil 读 Info.plist 拿 icns 文件名 → sips(macOS 自带)
 * 转成 64px PNG → 读文件转 dataURL。不用 Electron app.getFileIcon —— 该调用在
 * Chromium ThreadPool 工作线程执行原生取图,2026-07-03 在 macOS 26.5 上首次调用后
 * 主进程即 SIGTRAP 崩溃(DiagnosticReports Electron-*-161054.ips,崩溃线程正是
 * ThreadPoolForegroundWorker;符号缺失无法完全定罪,但它是当次改动唯一的新增
 * 进程内原生调用)。子进程方案再怎么失败也只是取不到图标,绝不可能带崩应用。
 * 非 macOS / 未装 app bundle / 任一步失败一律返回 null,调用方降级为通用图标。
 */
async function getComputerDriverAppIcon(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  if (cachedDriverAppIconDataUrl !== undefined) return cachedDriverAppIconDataUrl;
  cachedDriverAppIconDataUrl = null;
  try {
    const appPath = CUA_DRIVER_APP_BUNDLE_PATH;
    if (!existsSync(appPath)) return null;
    let iconName: string | null = null;
    const plistRes = await runProcess(
      '/usr/bin/plutil',
      ['-extract', 'CFBundleIconFile', 'raw', '-o', '-', path.join(appPath, 'Contents', 'Info.plist')],
      STATUS_TIMEOUT_MS,
    ).catch(() => null);
    if (plistRes && plistRes.exitCode === 0) iconName = plistRes.stdout.trim() || null;
    const resourcesDir = path.join(appPath, 'Contents', 'Resources');
    const icnsCandidates = [
      ...(iconName
        ? [path.join(resourcesDir, iconName.endsWith('.icns') ? iconName : `${iconName}.icns`)]
        : []),
      path.join(resourcesDir, 'AppIcon.icns'),
    ];
    const icnsPath = icnsCandidates.find((candidate) => existsSync(candidate));
    if (!icnsPath) return null;
    const outPng = path.join(app.getPath('temp'), `xdt-cua-driver-icon-${Date.now()}.png`);
    // 128px:UI 里按 40px 显示,Retina @2x/@3x 下仍然清晰;圆角遮罩由 renderer CSS
    // 负责(icns 原始画布是无圆角的方形,系统列表里的圆角是 macOS 显示时加的)。
    const sipsRes = await runProcess(
      '/usr/bin/sips',
      ['-s', 'format', 'png', '-z', '128', '128', icnsPath, '--out', outPng],
      DOCTOR_TIMEOUT_MS,
    );
    if (sipsRes.exitCode !== 0 || !existsSync(outPng)) return null;
    try {
      cachedDriverAppIconDataUrl = `data:image/png;base64,${readFileSync(outPng).toString('base64')}`;
    } finally {
      rmSync(outPng, { force: true });
    }
  } catch (err) {
    logger.debug('failed to extract CuaDriver.app icon (fallback to generic)', {
      error: err instanceof Error ? err.message : String(err),
    });
    cachedDriverAppIconDataUrl = null;
  }
  return cachedDriverAppIconDataUrl;
}

/** 测试隔离用:清空图标缓存。 */
function resetComputerDriverAppIconCacheForTests(): void {
  cachedDriverAppIconDataUrl = undefined;
}

/**
 * 用户在授权引导弹窗点「取消」时调用:收割在途的 `permissions grant` 子进程,
 * 让原生授权流程真正停下——否则它会继续等待/驱动系统弹窗直至 210s 超时,
 * 且 15s 复用窗口内下一次点击会复用这个已被放弃的流程(review P2)。幂等。
 */
function cancelComputerDriverPermissionGrant(): void {
  stopPermissionGrantFlow('user cancelled permission guide');
}

async function grantComputerDriverPermissions(
  knownStatus?: ComputerDriverStatus,
): Promise<ComputerDriverPermissionGrantResult> {
  grantPermissionsInFlightCount += 1;
  try {
    if (process.platform !== 'darwin') {
      const status = await getComputerDriverStatus();
      return {
        ok: true,
        stdout: '',
        stderr: '',
        status,
      };
    }

    // The phase-one macOS guide owns the drag/enable interaction. While it is
    // waiting for the real CuaDriver.app row, do not run upstream
    // `permissions grant`: that command would recreate the row and replace the
    // designed drag step with its own legacy onboarding.
    if (computerDriverPermissionProbePaused) {
      const status = knownStatus
        ?? await getComputerDriverStatus({ skipPermissionProbe: true });
      return {
        ok: false,
        stdout: '',
        stderr: '',
        status,
      };
    }

    // Legacy callers without the new guide retain upstream CuaDriver's grant.
    const grantFlow = startPermissionGrantFlow();
    await Promise.race([
      grantFlow.catch(() => null),
      sleep(PERMISSIONS_GRANT_SETTLE_WAIT_MS),
    ]);
    // 授权流程本就伴随系统弹窗,这里必须拿第一手状态(同时刷新弹窗抑制缓存)。
    const status = await getComputerDriverStatus({
      forcePermissionProbe: true,
      bypassPermissionProbeCache: true,
    });
    const granted = status.permissionState?.status === 'granted';
    if (granted && permissionGrantInFlight) {
      // 只收割本次调用发起/复用的那一代流程;若期间已被 stale 重启换代,新流程归新调用管。
      stopPermissionGrantFlow('permissions verified', { expectedFlow: grantFlow });
    }
    const res = lastPermissionGrantResult;
    return {
      ok: granted,
      stdout: res?.stdout ?? '',
      stderr: res?.stderr ?? lastPermissionGrantError ?? '',
      status,
    };
  } finally {
    grantPermissionsInFlightCount = Math.max(0, grantPermissionsInFlightCount - 1);
  }
}

/** Whether any CuaDriver install, update, or permission-grant operation is in flight. */
function hasActiveComputerDriverOperations(): boolean {
  return (
    driverInstallInFlightCount > 0
    || driverUpdateInstallInFlight !== null
    || permissionGrantInFlight !== null
    || grantPermissionsInFlightCount > 0
  );
}

// Human input and other tasks invalidate observed targets after ownership ends.
// Own sequential primitives retain their observations; overlapping reads do not.
const inputObservations = new Map<string, {
  windows: Map<string, number | symbol>;
  requiresObservation: boolean;
  desktopCapture?: { id: string; startedAt: number };
}>();

/**
 * Foreground delivery shares the keyboard and mouse with whoever is at this
 * Mac. The 2026-10 audit found eight sessions where the Agent's foreground
 * input landed while the person was typing in Slack / Chrome / another Cindy;
 * the model only noticed from a later screenshot. Foreground admission must
 * use the unadjusted system idle clock: it cannot distinguish the person's
 * input from Agent HID events, including during dispatch and its delivery tail.
 * Unknown activity is not permission to take the keyboard or pointer.
 */
const USER_INPUT_ACTIVE_WINDOW_MS = 3_000;
/**
 * The tail after an Agent HID action returns in which the driver may still be
 * delivering its own events (2026-10-31 smoke run: a background click that had
 * returned 2.2 s earlier left the idle clock at 1 s). Input inside this tail is
 * indistinguishable from the Agent's and is attributed to it; the cost is that a
 * person's input within this long of an Agent action is not seen by one check.
 * This heuristic is for presence detection only, never foreground admission.
 */
const AGENT_INPUT_ATTRIBUTION_SLACK_MS = 1_500;
let lastAgentInputEndedAt = 0;
let agentInputsInFlight = 0;
let screenLockedByEvent: boolean | undefined;
let powerMonitorHooked = false;

/**
 * Tools that synthesize keyboard / pointer events and therefore move the system
 * idle clock. `set_value` (AX write), `launch_app`, recording and the like do not,
 * so they must not take the credit for a person's input that follows them.
 */
const HID_SYNTHESIZING_TOOLS: ReadonlySet<string> = new Set([
  'click', 'double_click', 'right_click', 'drag', 'type_text', 'press_key', 'hotkey', 'scroll',
]);

function isRefusedDriverResult(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const candidate = result as { effect?: unknown; ok?: unknown };
  return candidate.effect === 'refused' || candidate.ok === false;
}

/**
 * Called around every non-read driver dispatch. Only an input that may really
 * have produced HID events is attributed to the Agent: the tool must synthesize
 * events, and the call must have returned or failed with an unknown outcome
 * (partial typing). A refusal (background_unavailable, USER_INPUT_ACTIVE, stale
 * snapshot) sent nothing and leaves the person's activity record untouched.
 */
async function trackAgentInputDispatch<T>(name: string, run: () => Promise<T>): Promise<T> {
  if (!HID_SYNTHESIZING_TOOLS.has(name)) return run();
  agentInputsInFlight += 1;
  let attributable = false;
  try {
    const result = await run();
    // A driver refusal comes back as a normal result (`effect: "refused"`, e.g.
    // background_unavailable) and sent nothing, so it must not take the credit either.
    attributable = !isRefusedDriverResult(result);
    return result;
  } catch (err) {
    attributable = (err as { outcomeUnknown?: unknown } | null)?.outcomeUnknown === true;
    throw err;
  } finally {
    agentInputsInFlight -= 1;
    if (attributable) lastAgentInputEndedAt = Date.now();
  }
}

function resetDesktopInputGuardStateForTests(): void {
  lastAgentInputEndedAt = 0;
  agentInputsInFlight = 0;
  screenLockedByEvent = undefined;
}

const onScreenLocked = () => { screenLockedByEvent = true; };
const onScreenUnlocked = () => { screenLockedByEvent = false; };
function hookPowerMonitor(): void {
  if (powerMonitorHooked) return;
  powerMonitorHooked = true;
  try {
    powerMonitor.on('lock-screen', onScreenLocked);
    powerMonitor.on('unlock-screen', onScreenUnlocked);
  } catch {
    // powerMonitor is unavailable before app ready in some test harnesses; the
    // idle-state probe below still answers.
  }
}

/**
 * Lock state read from the console session at startup, before any lock/unlock event:
 * Electron's idle-state probe never reports 'locked' on macOS, so a Cindy started on a
 * locked screen would otherwise believe it is unlocked. A later event always wins.
 */
function seedDesktopScreenLocked(locked: boolean): void {
  hookPowerMonitor();
  if (screenLockedByEvent === undefined) screenLockedByEvent = locked;
}

/** True when the screen is locked, from events (or the startup seed), else the idle-state probe. */
function isDesktopScreenLocked(): boolean {
  hookPowerMonitor();
  if (screenLockedByEvent !== undefined) return screenLockedByEvent;
  try {
    return powerMonitor.getSystemIdleState(1) === 'locked';
  } catch {
    return false;
  }
}

/**
 * Milliseconds since the last system HID input not explained by the Agent's own dispatch, or null when unknown.
 * Also tells the away guard whether its owner is still at this Mac.
 */
function msSinceForeignDesktopInput(now = Date.now()): number | null {
  let idleSeconds: number;
  try {
    idleSeconds = powerMonitor.getSystemIdleTime();
  } catch {
    return null;
  }
  if (!Number.isFinite(idleSeconds) || idleSeconds < 0) return null;
  // Another Agent input is still being delivered: its events are ours.
  if (agentInputsInFlight > 0) return Number.POSITIVE_INFINITY;
  // The idle clock is floored to whole seconds: the last input happened at or before
  // this instant, and at most a second earlier. Only when even the latest possible
  // moment lies within the Agent's delivery tail is the whole range the Agent's.
  const latestInputAt = now - idleSeconds * 1000;
  if (latestInputAt <= lastAgentInputEndedAt + AGENT_INPUT_ATTRIBUTION_SLACK_MS) return Number.POSITIVE_INFINITY;
  return idleSeconds * 1000;
}

let physicalInputShielded: () => boolean = () => false;
/**
 * The away cover swallows all physical input and locks on a deliberate press, so
 * device noise under it (a drifting mouse) is not a person using this computer.
 */
function setPhysicalInputShielded(isShielded: () => boolean): void {
  physicalInputShielded = isShielded;
}

/** Refuse foreground delivery while a person is using this computer. */
function assertNoRecentUserInput(name: ComputerMcpToolName, args: Record<string, unknown>): void {
  if (
    getComputerTool(name)?.readOnly === true
    || (name !== 'bring_to_front' && args.delivery_mode !== 'foreground' && !isDesktopComputerTarget(args))
  ) return;
  ports.assertAvailable?.();
  if (physicalInputShielded()) return;
  let idleSeconds: number;
  try {
    idleSeconds = powerMonitor.getSystemIdleTime();
  } catch {
    idleSeconds = Number.NaN;
  }
  const known = Number.isFinite(idleSeconds) && idleSeconds >= 0;
  if (known && idleSeconds * 1000 >= USER_INPUT_ACTIVE_WINDOW_MS) return;
  const activity = known
    ? `Recent keyboard or mouse input (${idleSeconds}s ago) may be from the person using this computer.`
    : 'Keyboard and mouse activity could not be determined.';
  throw new ComputerDriverError(
    `${activity} Foreground input was not sent so it cannot compete for their pointer or land in their window. Continue in the background: background delivery, window-local coordinates, double_click, a menu bar item, set_value, or files and command-line tools for the same change. Wait or ask them before taking the foreground only when none of these can do it.`,
    'USER_INPUT_ACTIVE',
  );
}

/** A quiet user is not proof that an earlier desktop picture is still current. */
function hasNoInputSinceDesktopCapture(startedAt: number): boolean {
  try {
    const idleSeconds = powerMonitor.getSystemIdleTime();
    const now = Date.now();
    // Unlike the busy guard, do not attribute HID events to our previous action:
    // even its late events can invalidate a picture taken in the meantime.
    // Subtracting floored idle seconds gives the latest possible input instant.
    // When it overlaps capture, require another observation, not a grace period.
    return Number.isFinite(idleSeconds) && idleSeconds >= 0 && now >= startedAt
      && now - idleSeconds * 1000 < startedAt;
  } catch {
    return false;
  }
}

async function callComputerDriverTool(
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  context?: ComputerMcpCallContext,
): Promise<unknown> {
  const targetError = computerPointerTargetError(name, args);
  if (targetError) throw new ComputerDriverError(targetError, 'INVALID_ARGS');
  if (getComputerTool(name)?.readOnly !== true) ports.assertInputAvailable?.();
  const sessionId = readSessionIdFromContext(context);
  const revision = desktopInputRevision();
  let observations = sessionId ? inputObservations.get(sessionId) : undefined;
  if (sessionId && !observations) {
    observations = { windows: new Map(), requiresObservation: agentDesktopInputRevision() > 0 };
    inputObservations.set(sessionId, observations);
  }
  const desktop = name === 'get_desktop_state' || isDesktopComputerTarget(args);
  const window = desktop ? 'desktop:primary' : `${args.pid}:${args.window_id}`;
  if (getComputerTool(name)?.readOnly === true) {
    const observationStartedAt = Date.now();
    const agentRevision = agentDesktopInputRevision();
    const startedIdle = !isHumanDesktopInputActive() && !isAgentDesktopInputActive();
    const explicitObservation = (name === 'get_window_state' || name === 'get_desktop_state') && context?.observationPurpose !== 'recovery';
    const observation = Symbol('pending observation');
    const app = `${args.pid}:undefined`;
    if (explicitObservation) {
      if (observations) observations.requiresObservation = true;
      if (desktop && observations) observations.desktopCapture = undefined;
      // Revoke old permission and prevent an older concurrent read from
      // restoring it after this read fails or is cancelled.
      observations?.windows.set(window, observation);
      if (!desktop) observations?.windows.set(app, observation);
    }
    const result = name === 'get_desktop_state'
      ? await readDesktopState(args, context)
      : await callComputerDriverToolImpl(name, args, context);
    if (explicitObservation && startedIdle && !context?.signal?.aborted
      && !(desktop ? isUnavailableDesktopObservation(result) : isUnavailableWindowObservation(result, args)) && computerResultOutcome(name, result).ok
      && revision === desktopInputRevision() && !isHumanDesktopInputActive()
      && agentRevision === agentDesktopInputRevision() && !isAgentDesktopInputActive()) {
      if (observations?.windows.get(window) === observation) {
        observations.windows.set(window, revision);
        if (desktop) observations.desktopCapture = {
          id: (result as { capture_id: string }).capture_id,
          startedAt: observationStartedAt,
        };
      }
      // App-scoped actions may omit window_id; a successful observation of
      // that app also refreshes its focus, without refreshing other windows.
      if (!desktop && observations?.windows.get(app) === observation) observations.windows.set(app, revision);
    }
    return result;
  }
  // Preparation can be slow and does not inject input. Reserve ownership only
  // around the logical input, and recheck this observation after queue admission.
  const assertCurrent = () => {
    if (desktopInputRevision() !== revision) {
      throw new ComputerDriverError('Remote desktop input arrived. Agent yielded before further input; previous input may have completed. Get fresh window state before continuing.', 'DESKTOP_INPUT_YIELDED');
    }
    assertNoRecentUserInput(name, args);
    if (isHumanDesktopInputActive()) {
      throw new ComputerDriverError('Remote desktop input is active. Yield briefly, then get fresh window state before retrying; the remote connection can stay open.', 'DESKTOP_INPUT_BUSY');
    }
    if (name !== 'bring_to_front' && (desktop || args.pid !== undefined) && observations && (desktop || revision > 0 || observations.requiresObservation)
      && observations.windows.get(window) !== revision) {
      throw new ComputerDriverError(desktop
        ? 'Desktop input or a newer observation invalidated this target. Call get_desktop_state before acting again.'
        : 'Desktop input or a newer observation invalidated this target. Get fresh state for this window before acting again.', 'STALE_SNAPSHOT');
    }
    if (desktop) {
      const capture = observations?.desktopCapture;
      if (!observations || !capture || args.capture_id !== capture.id) {
        throw new ComputerDriverError('Desktop capture is stale or already used. Call get_desktop_state again before pointer input.', 'STALE_SNAPSHOT');
      }
      if (!hasNoInputSinceDesktopCapture(capture.startedAt)) {
        observations.desktopCapture = undefined;
        throw new ComputerDriverError('System input may have occurred since this desktop capture. Call get_desktop_state again after input settles; no pointer input was sent.', 'STALE_SNAPSHOT');
      }
    }
  };
  assertCurrent();
  return callComputerDriverToolImpl(name, args, context, assertCurrent);
}

async function callComputerDriverToolImpl(
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  context?: ComputerMcpCallContext,
  assertInputCurrent: () => void = () => {},
): Promise<unknown> {
  const signal = context?.signal;
  signal?.throwIfAborted();
  assertComputerDriverToolDispatchAvailable();
  const sessionId = readSessionIdFromContext(context);
  if (!sessionId) {
    throw new ComputerDriverError(`Computer Use tool calls require an active ${BRAND_NAME} session.`);
  }
  const sessionCloseVersion = getCuaMcpSessionCloseVersion(sessionId);
  const assertActive = () => {
    context?.assertCurrent?.();
    if (getComputerTool(name)?.readOnly !== true) ports.assertInputAvailable?.();
    assertInputCurrent();
    signal?.throwIfAborted();
    assertComputerDriverToolDispatchAvailable();
    if (getCuaMcpSessionCloseVersion(sessionId) !== sessionCloseVersion) {
      throw new ComputerDriverError('Computer Use session closed; no further action was dispatched.', 'REQUEST_CANCELLED');
    }
  };
  const rawArgs = args ?? {};
  const { session_goal: sessionGoal, ...operationArgs } = rawArgs;
  // Claim synchronously before shared startup, so concurrent first calls cannot
  // rename an in-flight cursor. Even callers without a goal lock their old name.
  if (!cuaDriverSessionNames.has(sessionId)) {
    const goal = typeof sessionGoal === 'string'
      ? Array.from(sessionGoal.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim()).slice(0, 40).join('')
      : '';
    cuaDriverSessionNames.set(sessionId, goal ? `${goal} · ${++cuaDriverNamedRunSequence}` : sessionId);
  }
  const driverInputArgs = stripLocalListWindowsArgs(name, operationArgs);
  const { args: normalizedArgs, managedWindowScreenshotPath } = normalizeToolArgsForDriver(
    name,
    driverInputArgs,
    sessionId,
  );
  const cleanupManagedWindowScreenshot = () => {
    if (managedWindowScreenshotPath) {
      forgetAndUnlinkWindowScreenshot(sessionId, managedWindowScreenshotPath);
    }
  };
  let entry: CuaMcpSessionEntry;
  try {
    entry = await getCuaMcpSession(sessionId, signal);
    // The session is registered and announced now, so whatever overlay was holding this
    // display has already been told to go (the away cover's Touch ID panel): wait for that
    // helper to close before the first native read, and re-check ownership afterwards.
    if (captureBarrier) {
      await captureBarrier();
      assertActive();
    }
  } catch (err) {
    cleanupManagedWindowScreenshot();
    throw err;
  }
  let driverArgs: Record<string, unknown>;
  try {
    driverArgs = applyDriverSessionArgs(name, normalizedArgs, entry.driverSessionId, entry.toolSchemas);
  } catch (err) {
    cleanupManagedWindowScreenshot();
    throw err;
  }
  const timeoutMs = getCuaMcpToolTimeoutMs(name);
  let inputDispatched = false;
  try {
    await initializeDefaultCursorStyle(name, driverArgs, entry, entry.driverSessionId, sessionCloseVersion, signal, assertActive);
    const invoke = () => callCuaMcpToolWithTypeTextChunks(entry, name, driverArgs, timeoutMs, signal, assertActive,
      () => cleanupCuaMcpSessionAfterError(sessionId, entry), () => { inputDispatched = true; });
    const result = getComputerTool(name)?.readOnly === true ? await invoke()
      : await withAgentDesktopInput(async () => {
        for (const [otherSessionId, observation] of inputObservations) {
          if (otherSessionId === sessionId) continue;
          observation.requiresObservation = true;
          observation.windows.clear();
        }
        // Only HID-synthesizing input moves the system idle clock; neither a read nor
        // an AX write may mask a person's input.
        try {
          return await trackAgentInputDispatch(name, invoke);
        } finally {
          // CUA 0.47.6 can retain earlier captures. Any input (including own
          // window input) may change the desktop; require a new picture next.
          const observation = inputObservations.get(sessionId);
          if (observation) observation.desktopCapture = undefined;
        }
      }, { signal, assertCurrent: assertActive });
    if (
      managedWindowScreenshotPath
      && (
        signal?.aborted
        || getCuaMcpSessionCloseVersion(sessionId) !== sessionCloseVersion
        || isUnavailableWindowObservation(result, normalizedArgs)
      )
    ) {
      cleanupManagedWindowScreenshot();
    }
    return name === 'list_windows' ? enrichAndFilterListWindowsResult(result, rawArgs) : result;
  } catch (err) {
    logger.warn('cua-driver MCP tool call failed', {
      tool: name,
      sessionId,
      driverSessionId: entry.driverSessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    if (signal?.aborted) {
      cleanupManagedWindowScreenshot();
      if (inputDispatched) await cleanupCuaMcpSessionAfterError(sessionId, entry).catch(() => undefined);
      throw Object.assign(new ComputerDriverError(
        inputDispatched ? 'Computer Use cancelled. An action already dispatched may have taken effect; observe before acting again.'
          : 'Computer Use cancelled before dispatch; no input was sent.',
        'REQUEST_CANCELLED', inputDispatched && getComputerTool(name)?.readOnly !== true),
      { inputProgress: (err as { inputProgress?: unknown })?.inputProgress });
    }
    if (shouldCleanupCuaMcpSessionAfterError(err)) {
      const cleanup = cleanupCuaMcpSessionAfterError(sessionId, entry);
      if (getComputerTool(name)?.readOnly !== true) {
        cleanupManagedWindowScreenshot();
        await cleanup.catch(() => undefined);
        throw Object.assign(new ComputerDriverError('Driver connection failed during an action. Its outcome is unknown; the action was not replayed. Take fresh state before continuing.', 'ACTION_OUTCOME_UNKNOWN', true),
          { inputProgress: (err as { inputProgress?: unknown })?.inputProgress });
      }
      if (shouldUseCliFallbackAfterError(name, err)) {
        try {
          return await callCuaCliTool(name);
        } catch (fallbackErr) {
          logger.warn('cua-driver CLI fallback failed', {
            tool: name,
            sessionId,
            driverSessionId: entry.driverSessionId,
            error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          });
        }
      }
      if (shouldRetryWithFreshCuaSession(name, err)) {
        await cleanup.catch(() => undefined);
        try {
          assertActive();
        } catch (activeErr) {
          cleanupManagedWindowScreenshot();
          throw activeErr;
        }
        if (getCuaMcpSessionCloseVersion(sessionId) !== sessionCloseVersion) {
          cleanupManagedWindowScreenshot();
          throw err;
        }
        let freshEntry: CuaMcpSessionEntry;
        try {
          freshEntry = await getCuaMcpSession(sessionId, signal);
          // The failed generation closed with a zero-session notification, so the away cover can
          // be re-arming its panel right now: wait it out again before this generation's first
          // native I/O, exactly like the first dispatch above.
          if (captureBarrier) await captureBarrier();
        } catch (freshErr) {
          cleanupManagedWindowScreenshot();
          throw freshErr;
        }
        let retryResult: unknown;
        try {
          assertActive();
          const freshArgs = applyDriverSessionArgs(name, normalizedArgs, freshEntry.driverSessionId, freshEntry.toolSchemas);
          await initializeDefaultCursorStyle(name, freshArgs, freshEntry, freshEntry.driverSessionId,
            sessionCloseVersion, signal, assertActive);
          retryResult = await callCuaMcpToolWithTypeTextChunks(freshEntry, name, freshArgs, timeoutMs, signal, assertActive);
        } catch (retryErr) {
          cleanupManagedWindowScreenshot();
          if (signal?.aborted || getCuaMcpSessionCloseVersion(sessionId) !== sessionCloseVersion
            || shouldCleanupCuaMcpSessionAfterError(retryErr)) {
            await cleanupCuaMcpSessionAfterError(sessionId, freshEntry).catch(() => undefined);
          }
          return tryWindowsWin32Fallback(name, rawArgs, retryErr);
        }
        if (
          managedWindowScreenshotPath
          && (
            signal?.aborted
            || getCuaMcpSessionCloseVersion(sessionId) !== sessionCloseVersion
            || isUnavailableWindowObservation(retryResult, normalizedArgs)
          )
        ) {
          cleanupManagedWindowScreenshot();
        }
        return name === 'list_windows' ? enrichAndFilterListWindowsResult(retryResult, rawArgs) : retryResult;
      }
      void cleanup;
    }
    cleanupManagedWindowScreenshot();
    return tryWindowsWin32Fallback(name, rawArgs, err);
  }
}

async function cleanupComputerDriverSessionEntry(sessionId: string, entry: CuaMcpSessionEntry): Promise<void> {
  try {
    await entry.ready;
  } catch {
    // Startup failed; close below is still best-effort.
  }
  try {
    await callCuaMcpTool(
      entry,
      'end_session',
      { session: entry.driverSessionId },
      MCP_END_SESSION_TIMEOUT_MS,
    );
  } catch (err) {
    logger.warn('cua-driver MCP end_session failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    await entry.client.close();
  } catch (err) {
    logger.warn('cua-driver MCP client close failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function cleanupComputerDriverSession(sessionId: string): Promise<void> {
  retireDesktopScreenshots(sessionId);
  retireWindowScreenshots(sessionId);
  inputObservations.delete(sessionId);
  cuaMcpSessionCursorCapabilities.delete(sessionId);
  markCuaMcpSessionClosed(sessionId);
  const entry = cuaMcpSessions.get(sessionId);
  if (entry) {
    rotateDriverSessionId(sessionId, entry.driverSessionId);
  }
  cuaDriverSessionNames.delete(sessionId);
  return cleanupComputerDriverSessionInternal(sessionId, { resetGeneration: false });
}

function cleanupComputerDriverSessionInternal(
  sessionId: string,
  options: { resetGeneration: boolean; expectedEntry?: CuaMcpSessionEntry },
): Promise<void> {
  if (options.resetGeneration) {
    cuaDriverSessionGenerations.delete(sessionId);
  }
  const entry = cuaMcpSessions.get(sessionId);
  if (!entry) return Promise.resolve();
  if (options.expectedEntry && entry !== options.expectedEntry) {
    return Promise.resolve();
  }
  cuaMcpSessions.delete(sessionId);
  const cleanup = cleanupComputerDriverSessionEntry(sessionId, entry)
    .finally(() => {
      if (cuaMcpSessionCleanups.get(sessionId) === cleanup) {
        cuaMcpSessionCleanups.delete(sessionId);
        // Only now is the native side done with this desktop: let the cover re-arm.
        notifyComputerUseSessions();
      }
    });
  // Register the teardown before publishing the change: a listener that reads
  // `openComputerUseSessions() === 0` re-arms the Touch ID panel, and the native side is
  // still driving this desktop until `cleanup` settles.
  cuaMcpSessionCleanups.set(sessionId, cleanup);
  notifyComputerUseSessions();
  return cleanup;
}

async function cleanupActiveComputerDriverSessions(): Promise<void> {
  const sessionIds = [...new Set([...cuaMcpSessions.keys(), ...desktopScreenshots.keys(), ...windowScreenshots.keys()])];
  await Promise.allSettled(sessionIds.map((sessionId) => cleanupComputerDriverSession(sessionId)));
  await Promise.allSettled(Array.from(cuaMcpSessionCleanups.values()));
}

async function cleanupAllComputerDriverSessions(): Promise<void> {
  inputObservations.clear();
  staleWindowScreenshotsSwept = false;
  stopPermissionGrantFlow('cleanup');
  clearProcessSnapshotCache();
  await cleanupActiveComputerDriverSessions();
  cuaMcpSessionCursorCapabilities.clear();
  cuaDriverSessionGenerations.clear();
  cuaDriverSessionNames.clear();
  cuaMcpSessionCloseVersions.clear();
}

function setCaptureBarrier(barrier: (() => Promise<void>) | null): void {
  captureBarrier = barrier;
}

function getComputerMcpDeps(options: ComputerMcpDepsOptions = {}): ComputerMcpDeps {
  let runtimePreparation: Promise<void> | null = null;
  const ensureRuntime = async (): Promise<void> => {
    if (options.prepareRuntimeBeforeUse) {
      runtimePreparation ??= Promise.resolve().then(options.prepareRuntimeBeforeUse);
      await runtimePreparation;
    }
    await ports.beforeCall?.();
  };
  return {
    closeContext: async context => {
      if (context?.hostCaller) await cleanupComputerDriverSession(pluginDriverScope(context.hostCaller));
    },
    getStatus: async () => {
      await ensureRuntime();
      return getComputerDriverStatus();
    },
    callTool: async (name, args, context) => {
      const caller = context?.hostCaller;
      const plugin = caller ? getPluginHostToolCaller() : undefined;
      if (caller) {
        if (!plugin || context?.sessionId !== undefined || caller.pluginId !== plugin.caller.pluginId ||
            caller.dataOwnerId !== plugin.caller.dataOwnerId || caller.ownerGeneration !== plugin.caller.ownerGeneration)
          throw new Error('PERMISSION_DENIED');
        // Only the native driver's connection key: no Cindy task is created or looked up.
        context = { ...context, sessionId: pluginDriverScope(caller), assertCurrent: plugin.assertCurrent };
      }
      if (options.isComputerUseEnabled && !options.isComputerUseEnabled(context)) {
        throw new ComputerDriverError(
          'Computer automation is disabled in Settings > Automation. Tell the person this step needs it: Use cindy_helper get_settings_link with page=computer-use and show its returned device-bound Markdown link (macOS also asks for Accessibility and Screen Recording there). Only they can enable it; do not simulate input from the shell.',
          'COMPUTER_USE_DISABLED',
        );
      }
      await ensureRuntime();
      plugin?.assertCurrent();
      return callComputerDriverTool(name, args, context);
    },
    isSecureTarget: async target => { await ensureRuntime(); return ports.isSecureTarget(target); },

    describeDesktop: async () => { await ensureRuntime(); return { screen_locked: isDesktopScreenLocked() }; },
    logger,
  };
}

function pluginDriverScope(caller: NonNullable<ComputerMcpCallContext['hostCaller']>): string {
  return `plugin:${JSON.stringify([caller.dataOwnerId, caller.ownerGeneration, caller.pluginId])}`;
}
async function dispose(): Promise<void> {
  powerMonitor.removeListener?.('lock-screen', onScreenLocked);
  powerMonitor.removeListener?.('unlock-screen', onScreenUnlocked);
  powerMonitorHooked = false;
  await cleanupAllComputerDriverSessions();
}
return { dispose, openComputerUseSessions, setCaptureBarrier, onComputerUseSessionsChange, getComputerDriverAppBundlePath, resetComputerDriverPermissionProbeCacheForTests, isComputerDriverPermissionProbePaused, pauseComputerDriverPermissionProbe, resumeComputerDriverPermissionProbe, isInstallLockHolderAlive, clearStaleCuaInstallLock, sampleInstallProcessTree, runProcessWithActivityTimeout, installIdleTimeoutForPlatform, buildCuaInstallerProxyEnv, listComputerWindowsForAtMention, resetAtMentionWindowCacheForTests, getComputerDriverStatus, installComputerDriver, extractDriverSemver, compareSemver, resolveCuaDriverHostArch, getCuaDriverReleaseAssetName, resetComputerDriverUpdateStateForTests, checkComputerDriverUpdate, extractCurlOutputPath, matchAssetSizeByFilename, updateComputerDriver, autoUpdateComputerDriver, isComputerDriverBackgroundUpdateInstalling, getComputerDriverAppIcon, resetComputerDriverAppIconCacheForTests, cancelComputerDriverPermissionGrant, grantComputerDriverPermissions, USER_INPUT_ACTIVE_WINDOW_MS, resetDesktopInputGuardStateForTests, seedDesktopScreenLocked, isDesktopScreenLocked, msSinceForeignDesktopInput, setPhysicalInputShielded, assertNoRecentUserInput, callComputerDriverTool, cleanupComputerDriverSession, cleanupAllComputerDriverSessions, getComputerMcpDeps, hasActiveComputerDriverOperations };
}
