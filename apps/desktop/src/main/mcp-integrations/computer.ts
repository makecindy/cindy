import path from 'node:path';
import { agentDesktopInputRevision, desktopInputRevision, hasRemoteDesktopInput, isAgentDesktopInputActive, isHumanDesktopInputActive, withAgentDesktopInput } from '../remote-desktop/inputOwnership';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, unlinkSync } from 'node:fs';
import type { Stream } from 'node:stream';
import { hasProxyEnvConfig, parseOutboundProxyUrl } from '@cindy/anthropic-compat-proxy';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import type { ComputerToolErrorCode } from '@cindy/maker-shared/tool-result-compaction';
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
import { createDownloadProgressReporter } from '../downloader/progressReporter.js';
import type { DownloadProgress } from '../../shared/downloadProgress.js';
import {
  adaptComputerDriverArgs,
  ComputerContractError,
  HostWindowInputRefusal,
  selectAdvertisedComputerDriverArgs,
  type ComputerDriverToolSchema,
} from './computer-contract.js';
import { buildDesktopOverview, isVerifiedComputerDriverVersion, resolveComputerDriverRequest } from './computer-driver-compat.js';
import { cropZoomRegion, mapZoomPoints, type ZoomFrame, type ZoomRegion } from './computer-zoom.js';
import {
  computerResultOutcome, computerPointerTargetError, getComputerTool, isDesktopComputerTarget,
  WindowReadTiming, isTextEntryStep, readManagedPng, isUnavailableDesktopObservation, isUnavailableWindowObservation, SECURE_FIELD_MESSAGES,
} from '@cindy/mcps/computer';
import { probeWindowsInputTarget, type WindowsInputRefusalReason } from './windowsSecureInput.js';
import { callComputerToolWithOutputValidation } from './computer-output.js';
import { resolveCuaMcpArgs } from './computer-mcp-args.js';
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
  acceptExitedOutput?: (stdout: string) => boolean;
  onChild?: (child: ChildProcess) => void;
}

interface DaemonStatus {
  running: boolean;
  message: string;
  pid: number | null;
}

interface CuaMcpSessionEntry {
  logicalSessionId: string;
  client: Client;
  ready: Promise<void>;
  driverSessionId: string;
  toolSchemas: Map<string, ComputerDriverToolSchema>;
  outputValidators: Map<string, JsonSchemaValidator<unknown>>;
  cursorSetup: {
    motion: CursorSetupState;
    style: CursorSetupState;
  };
  connectionClosed?: boolean;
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

export interface ComputerDriverUpdateCheck {
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  updating: boolean;
  updatingInBackground?: true;
  checkStatus?: 'success' | 'error';
  checkedAt?: number;
  checkError?: { kind: 'rate_limited' | 'network' };
  autoUpdated?: ComputerDriverAutoUpdateRecord;
}

export interface ComputerDriverAutoUpdateRecord {
  fromVersion: string;
  version: string;
  at: number;
  permissionsNeedAttention: boolean;
}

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
  prepareRuntimeBeforeUse?: () => Promise<void>;
}

interface ComputerDriverStatusOptions {
  includeDoctor?: boolean;
  forcePermissionProbe?: boolean;
  skipPermissionProbe?: boolean;
  freshPermissionProbe?: boolean;
  bypassPermissionProbeCache?: boolean;
  passivePermissionProbeOnly?: boolean;
}

export interface ActivityTimeoutOptions {
  idleTimeoutMs: number;
  hardTimeoutMs: number;
  pollIntervalMs: number;
  sampleTree?: (rootPid: number) => Promise<string | null>;
  sampleDescendantPids?: (rootPid: number) => Promise<number[] | null>;
  maxDescendantProcesses?: number;
  onSpawn?: (pid: number | undefined) => void;
  extraEnv?: Record<string, string>;
}

export interface CuaDriverReleaseAsset {
  name: string;
  size: number;
}

export interface ComputerDriverUpdateProgress {
  phase: 'downloading' | 'installing' | 'done';
  downloadedBytes: number | null;
  totalBytes: number | null;
  background?: true;
  download?: DownloadProgress;
}

const DRIVER_SPEED_WINDOW_MS = 5_000;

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
  assertAvailable?(): void;
  assertInputAvailable?(): void;
  beforeCall?(): Promise<void>;
  prepareIdleSample?(options?: { ifExpired?: boolean }): Promise<void> | void;
  getPath(name: 'home' | 'temp'): string;
  powerMonitor: {
    getSystemIdleTime(): number;
    getSystemIdleState(threshold: number): string;
    on(event: 'lock-screen' | 'unlock-screen', listener: () => void): unknown;
    removeListener?(event: 'lock-screen' | 'unlock-screen', listener: () => void): unknown;
  };
  outboundFetch: typeof fetch;
  resolveOutboundProxy(url: string): string | null | undefined | Promise<string | null | undefined>;
  isSecureTarget: NonNullable<ComputerMcpDeps['isSecureTarget']> | 'unavailable';
}

export function desktopSecureInputGuard(probe: NonNullable<ComputerMcpDeps['isSecureTarget']>):
  Pick<ComputerMcpDeps, 'isSecureTarget' | 'checksSecureFocusOnDispatch'> {
  if (process.platform === 'darwin') return { isSecureTarget: probe };
  if (process.platform === 'win32') return { checksSecureFocusOnDispatch: true };
  return {};
}

export function createComputerRuntime(ports: ComputerRuntimePorts) {
const app = { getPath: ports.getPath };
const { powerMonitor, outboundFetch } = ports;
const resolveDesktopOutboundProxy = ports.resolveOutboundProxy;


const logger = createLogger('mcp/cindy_computer');
const DRIVER_COMMAND = 'cua-driver';
const STATUS_TIMEOUT_MS = 3_000;
const DOCTOR_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 45_000;
const LIGHTWEIGHT_CALL_TIMEOUT_MS = 10_000;
const CLI_FALLBACK_TIMEOUT_MS = 8_000;
const WINDOWS_WIN32_FALLBACK_TIMEOUT_MS = 4_000;
const AT_MENTION_WINDOW_CACHE_MS = 3_000;
const INSTALL_IDLE_TIMEOUT_MS = 180_000;
const INSTALL_HARD_TIMEOUT_MS = 1_800_000;
const BACKGROUND_INSTALL_HARD_TIMEOUT_MS = 600_000;
const INSTALL_ACTIVITY_POLL_MS = 15_000;
const WINDOWS_INSTALL_MAX_DESCENDANT_PROCESSES = 16;
const WINDOWS_TASKKILL_MAX_LEAF_PIDS = 63;
const PERMISSIONS_GRANT_TIMEOUT_MS = 210_000;
const PERMISSIONS_GRANT_SETTLE_WAIT_MS = 750;
const PERMISSIONS_GRANT_REUSE_MAX_AGE_MS = 15_000;
const MAX_STDOUT_BYTES = 5 * 1024 * 1024;
const MAX_STDERR_BYTES = 512 * 1024;
const DOCS_URL = 'https://cua.ai/docs/cua-driver';
const mirrorBase = ports.downloadEdition === 'dev' ? null : ports.downloadEdition === 'cn'
  ? 'https://hotfix.cindy.com.cn/cindy/dependencies/cua-driver'
  : 'https://hotfix.cindy.app/cindy/dependencies/cua-driver';
const upstreamScripts = 'https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts';
const upstreamVersion = 'https://raw.githubusercontent.com/trycua/cua/main/.github/release-state/cua-driver-rs-published-version';
const upstreamReleases = 'https://github.com/trycua/cua/releases/download';
const unixInstallUrl = `${mirrorBase ?? upstreamScripts}/install.sh`;
const windowsInstallUrl = `${mirrorBase ?? upstreamScripts}/install.ps1`;
const UPDATE_CHECK_REFRESH_MIN_INTERVAL_MS = 10 * 60_000;
const AUTO_UPDATE_VERSION_FILE = 'auto-update-version';
const FOREIGN_DRIVER_MCP_COMMAND = /(?:^|[\\/])cua-driver(?:\.exe)?"?\s+mcp(?:\s|$)/i;
const DRIVER_UPDATE_SESSION_WAIT_MS = 120_000;
const CUA_DRIVER_RELEASE_TAG_PREFIX = 'cua-driver-rs-v';
const UPDATE_CHECK_TIMEOUT_MS = 10_000;
const LOG_OUTPUT_PREVIEW_CHARS = 2_000;
const TYPE_TEXT_CHUNK_CHARS = 400;
const CUA_DRIVER_SESSION_PROCESS_NONCE = randomUUID().replace(/-/g, '').slice(0, 12);
const PASSIVE_PERMISSION_STATUS_MIN_VERSION = '0.12.2';
const SCREENSHOT_OUTPUT_TOOL_NAMES = new Set<ComputerMcpToolName>(['get_window_state', 'get_desktop_state']);
const DRIVER_SESSION_ARG_TOOL_NAMES = new Set<ComputerMcpToolName>([
  'get_desktop_state',
  'list_windows',
  'get_window_state',
  'zoom',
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
const CUA_DRIVER_APP_BUNDLE_PATH = '/Applications/CuaDriver.app';

let computerDriverPermissionProbePaused = false;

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
  constructor(message: string, readonly code: ComputerToolErrorCode = 'COMPUTER_DRIVER_ERROR', readonly outcomeUnknown = false) {
    super(message);
    this.name = 'ComputerDriverError';
  }
}

class ComputerDriverTimeoutError extends ComputerDriverError {}

let permissionGrantInFlight: Promise<ExecResult> | null = null;
let permissionGrantStartedAt = 0;
let permissionGrantChild: ChildProcess | null = null;
let lastPermissionGrantResult: ExecResult | null = null;
let lastPermissionGrantError: string | null = null;
let cachedPermissionProbe: {
  daemonPid: number | null;
  raw: unknown;
  state: ComputerDriverPermissionState;
} | null = null;

function resetComputerDriverPermissionProbeCacheForTests(): void {
  cachedPermissionProbe = null;
  lastDaemonAutostartAt = 0;
  daemonAutostartInFlight = null;
  computerDriverPermissionProbePaused = false;
}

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
const cuaMcpSessionCursorCapabilities = new Map<string, CuaMcpSessionCursorCapabilities>();
const cuaDriverSessionGenerations = new Map<string, number>();
const cuaDriverSessionNames = new Map<string, string>();
let cuaDriverNamedRunSequence = 0;
const cuaMcpSessionCloseVersions = new Map<string, number>();

const INSTALL_SCRIPT_FETCH_FAILED = 75;

function getInstallCommand(useUpstream = false, skipWindowsAutostart = false): string {
  if (process.platform === 'win32') {
    const url = useUpstream ? `${upstreamScripts}/install.ps1` : windowsInstallUrl;
    const download = `Invoke-RestMethod -ErrorAction Stop -Uri '${url}'`;
    const fallback = mirrorBase && !useUpstream
      ? `try { $cuaScript = ${download} } catch { $cuaScript = Invoke-RestMethod -ErrorAction Stop -Uri '${upstreamScripts}/install.ps1' }`
      : `$cuaScript = ${download}`;
    const autostartBypass = skipWindowsAutostart
      ? `if (-not $env:CUA_DRIVER_RS_INSTALL_DIR) { $env:CUA_DRIVER_RS_INSTALL_DIR = Join-Path $env:LOCALAPPDATA 'Programs\\Cua\\cua-driver\\bin' }; `
        + `if (-not $env:CUA_DRIVER_RS_HOME) { $env:CUA_DRIVER_RS_HOME = Join-Path $env:USERPROFILE '.cua-driver' }; `
      : '';
    const scriptArgs = skipWindowsAutostart ? ' -NoAutoStart' : '';
    return `$env:CUA_DRIVER_NO_CONNECT='1'; $env:CUA_DRIVER_NO_TEST='1'; ${autostartBypass}${fallback}; & ([ScriptBlock]::Create($cuaScript))${scriptArgs}`;
  }
  const url = useUpstream ? `${upstreamScripts}/install.sh` : unixInstallUrl;
  const download = `curl -fsSL '${url}'`;
  const fallback = mirrorBase && !useUpstream ? ` || cua_script="$(curl -fsSL '${upstreamScripts}/install.sh')"` : '';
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

async function pauseComputerDriverPermissionProbe(): Promise<void> {
  computerDriverPermissionProbePaused = true;
  cachedPermissionProbe = null;
  lastDaemonAutostartAt = 0;
  await cleanupActiveComputerDriverSessions();
}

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

function isInstallLockHolderAlive(holderPid: number): boolean {
  try {
    process.kill(holderPid, 0);
    return true;
  } catch (err) {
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
    if (isHolderAlive(holderPid)) return false;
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
            }
          }
        }
      }
      resolve(snapshot || null);
    });
  });
}

function collectDescendantProcessPids(
  processes: ReadonlyMap<number, ProcessSnapshotEntry>,
  rootPid: number,
): number[] {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  const childrenByParent = new Map<number, number[]>();
  for (const entry of processes.values()) {
    if (entry.parent_pid === undefined || entry.parent_pid <= 0) continue;
    const children = childrenByParent.get(entry.parent_pid);
    if (children) children.push(entry.pid);
    else childrenByParent.set(entry.parent_pid, [entry.pid]);
  }
  const visited = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  const descendants: number[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current);
    if (!children) continue;
    for (const childPid of children) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      descendants.push(childPid);
      queue.push(childPid);
    }
  }
  return descendants;
}

async function sampleWindowsInstallDescendantPids(rootPid: number): Promise<number[] | null> {
  if (process.platform !== 'win32' || rootPid <= 0) return null;
  const snapshot = await readProcessSnapshotResult({ forceFresh: true });
  if (!snapshot.available) return null;
  return collectDescendantProcessPids(snapshot.processes, rootPid);
}

function killInstallTree(
  child: { pid?: number; kill: (signal?: NodeJS.Signals) => boolean },
  descendantPids?: readonly number[],
): void {
  const pid = child.pid;
  if (process.platform === 'win32') {
    const leafFirstPids = (descendantPids ?? [])
      .filter((candidate) => Number.isInteger(candidate) && candidate > 0 && candidate !== pid)
      .reverse()
      .slice(0, WINDOWS_TASKKILL_MAX_LEAF_PIDS);
    const targetPids = pid && pid > 0 ? [...leafFirstPids, pid] : leafFirstPids;
    if (targetPids.length > 0) {
      const args = ['/F', '/T', ...targetPids.flatMap((targetPid) => ['/PID', String(targetPid)])];
      spawn('taskkill', args, { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill();
    }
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
      }
    }, 2_000).unref();
  }
}

function runProcessWithActivityTimeout(
  command: string,
  args: string[],
  options: ActivityTimeoutOptions,
): Promise<ExecResult> {
  const {
    idleTimeoutMs,
    hardTimeoutMs,
    pollIntervalMs,
    sampleDescendantPids,
    maxDescendantProcesses,
  } = options;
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
    const fail = (message: string, descendantPids?: readonly number[]) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      killInstallTree(child, descendantPids);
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
        const pid = child.pid ?? -1;
        const checkDescendants = sampleDescendantPids && maxDescendantProcesses !== undefined && pid > 0
          ? sampleDescendantPids(pid)
            .then((descendants) => {
              if (settled || descendants === null) return false;
              if (descendants.length > maxDescendantProcesses) {
                logger.warn('cua-driver installer spawned too many descendant processes; aborting', {
                  rootPid: pid,
                  descendantCount: descendants.length,
                  maxDescendantProcesses,
                });
                fail(
                  `${command} spawned ${descendants.length} descendant processes (limit ${maxDescendantProcesses}); aborting runaway installer`,
                  descendants,
                );
                return true;
              }
              return false;
            })
            .catch((err) => {
              logger.debug('cua-driver installer descendant poll failed', err);
              return false;
            })
          : Promise.resolve(false);
        void checkDescendants
          .then((aborted) => {
            if (aborted || settled) return;
            return sampleTree(pid)
              .then((snapshot) => {
                if (settled) return;
                if (snapshot !== null && snapshot !== lastTreeSnapshot) {
                  lastTreeSnapshot = snapshot;
                  markActivity();
                }
              })
              .catch(() => {
              });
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

function installIdleTimeoutForPlatform(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? INSTALL_HARD_TIMEOUT_MS : INSTALL_IDLE_TIMEOUT_MS;
}

function installHardTimeoutForPlatform(platform: NodeJS.Platform = process.platform, background = false): number {
  return platform === 'win32' && background ? BACKGROUND_INSTALL_HARD_TIMEOUT_MS : INSTALL_HARD_TIMEOUT_MS;
}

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
  options: { background?: boolean } = {},
): Promise<ExecResult> {
  clearStaleCuaInstallLock();
  const useUpstream = Boolean(targetVersion && targetVersion === upstreamFallbackVersion);
  const versionEnv: Record<string, string> = targetVersion ? { CUA_DRIVER_RS_VERSION: targetVersion } : {};
  const background = options.background === true;
  const hardTimeoutMs = installHardTimeoutForPlatform(process.platform, background);
  const activityOptions: ActivityTimeoutOptions = {
    idleTimeoutMs: installIdleTimeoutForPlatform(),
    hardTimeoutMs,
    pollIntervalMs: INSTALL_ACTIVITY_POLL_MS,
    onSpawn,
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
        getInstallCommand(useUpstream, background),
      ],
      {
        ...activityOptions,
        sampleDescendantPids: sampleWindowsInstallDescendantPids,
        maxDescendantProcesses: WINDOWS_INSTALL_MAX_DESCENDANT_PROCESSES,
      },
    );
  }
  const deadline = Date.now() + hardTimeoutMs;
  const runFrom = async (url: string) => {
    const proxyEnv = await resolveCuaInstallerProxyEnv(url);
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

function stopPermissionGrantFlow(
  reason: string,
  options: { expectedFlow?: Promise<ExecResult> | null } = {},
): void {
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

async function callCuaCliTool(
  name: ComputerMcpToolName,
  schemas: ReadonlyMap<string, ComputerDriverToolSchema>,
): Promise<unknown> {
  const request = resolveComputerDriverRequest(name, {}, schemas);
  const res = await runDriver(['call', request.name], CLI_FALLBACK_TIMEOUT_MS, { stdin: `${JSON.stringify(request.args)}\n` });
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
      reject(new ComputerDriverTimeoutError(`${label} timed out after ${timeoutMs}ms`));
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
const MAX_ZOOM_WINDOWS_PER_SESSION = 64;
const zoomContexts = new Map<string, {
  driverSessionId: string;
  windows: Map<number, { pid: number; width: number; height: number }>;
  frame?: ZoomFrame & { pid: number; windowId: number };
}>();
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
    rmSync(screenshot.directory, { recursive: true, force: true });
    const owned = desktopScreenshots.get(sessionId);
    owned?.delete(screenshot);
    if (owned?.size === 0) desktopScreenshots.delete(sessionId);
  } catch (err) {
    logger.warn('Desktop screenshot cleanup failed', { sessionId, error: err instanceof Error ? err.message : String(err) });
  }
}

function retireDesktopScreenshots(sessionId: string): void {
  for (const screenshot of desktopScreenshots.get(sessionId) ?? []) {
    screenshot.current = false;
    if (!screenshot.pending) removeDesktopScreenshot(sessionId, screenshot);
  }
}

async function attachManagedScreenshot(context: ComputerMcpCallContext | undefined, file: string, result: unknown) {
  if (!context?.onManagedScreenshot || (result as { screenshot_file_path?: unknown })?.screenshot_file_path !== file) return;
  const png = await readManagedPng(file);
  if (png && !context.signal?.aborted) context.onManagedScreenshot(png);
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
    const outputPath = path.join(screenshot.directory, 'get_desktop_state.png');
    const result = await callComputerDriverToolImpl('get_desktop_state', {
      ...args,
      screenshot_out_file: outputPath,
    }, context);
    usable = !context?.signal?.aborted && !isUnavailableDesktopObservation(result);
    if (usable && screenshot.current) await attachManagedScreenshot(context, outputPath, result);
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

function imageFromMcpResult(result: unknown): { data: string; mimeType: string } | undefined {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return undefined;
  const image = content.map(objectValue).find((item) => item?.type === 'image'
    && typeof item.data === 'string' && (item.mimeType === 'image/jpeg' || item.mimeType === 'image/png'));
  return image ? { data: image.data as string, mimeType: image.mimeType as string } : undefined;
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
  if (name === 'drag' && isMacHostWindow(args) && !Object.hasOwn(schema?.properties ?? {}, 'delivery_mode')) {
    throw new ComputerContractError('The driver cannot guarantee foreground delivery for a host window drag. No input was sent.');
  }
  const keys = name === 'get_agent_cursor_state'
    ? ['cursor_id', ...(schema?.properties && 'session' in schema.properties ? ['session'] : [])]
    : name === 'move_cursor' ? ['cursor_id', 'session'] : ['session'];
  for (const key of keys) {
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

const MISSING_APP_RE = /^(?:No installed macOS app found (?:for |with )?name\b|App "[^\n]*" was not found in shell:AppsFolder\b)/i;
const MISSING_WINDOW_RE = /^No window with window_id \d+ exists\./;
const STALE_CUA_SESSION_MARKER_RE =
  /session(?:\s+['"`][^'"`\r\n]+['"`])?\s+(?:has\s+)?ended\b|not connected/i;

function isMissingListWindowsToolError(err: unknown): boolean {
  return err instanceof ComputerContractError && err.missingTool === 'list_windows';
}

function shouldCleanupCuaMcpSessionAfterError(err: unknown): boolean {
  if (isMissingListWindowsToolError(err)) return true;
  const message = err instanceof Error ? err.message : String(err);
  if (/timed out after/.test(message)) return true;
  return (
    STALE_CUA_SESSION_MARKER_RE.test(message) ||
    /transport (?:closed|error)|read ECONNRESET|write EPIPE|connection closed|stream closed/i.test(message)
  );
}

function isDriverDisconnectedBeforeSend(err: unknown): boolean {
  const completedChars = (err as { inputProgress?: { completed_chars?: unknown } } | null)?.inputProgress?.completed_chars;
  return err instanceof Error && !(err instanceof ComputerDriverError) && err.message === 'Not connected'
    && !(typeof completedChars === 'number' && completedChars > 0);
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
  let transport: StdioClientTransport | undefined;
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
  async function start(): Promise<void> {
    const invocation = resolveDriverInvocation(['mcp']);
    let probeFailed = false;
    const probe = resolveCuaMcpArgs(invocation.command, () => { probeFailed = true; });
    function connect(args: string[]): Promise<void> {
      if (cuaMcpSessions.get(sessionId) !== entry) {
        throw new ComputerDriverError('Computer Use session closed during startup.', 'REQUEST_CANCELLED');
      }
      transport = new StdioClientTransport({
        command: invocation.command,
        args,
        env: {
          ...inheritedProcessEnv(),
          ...(invocation.env ?? {}),
        },
        stderr: 'pipe',
      });
      const stderr = transport.stderr;
      if (stderr) logCuaMcpStderr(sessionId, stderr);
      return client.connect(transport);
    }
    const startupLabel = `cua-driver mcp session ${sessionId} startup`;
    const connected = connect(await withTimeout(probe, MCP_STARTUP_TIMEOUT_MS, startupLabel));
    return withTimeout(
      connected.then(async () => {
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined);
          for (const tool of page.tools) {
            entry.toolSchemas.set(tool.name, tool.inputSchema as ComputerDriverToolSchema);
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
        if (probeFailed
          && entry.toolSchemas.has('apps') && entry.toolSchemas.has('computer')
          && !Array.from(entry.toolSchemas.keys()).some((name) => getComputerTool(name))) {
          throw new ComputerContractError('Installed driver advertises only packed MCP tools after its help probe failed. Request the window list again to re-probe the driver; if the tools are still missing, check for an update or reinstall a compatible driver.');
        }
      }),
      MCP_STARTUP_TIMEOUT_MS,
      startupLabel,
    );
  }
  const entry: CuaMcpSessionEntry = {
    logicalSessionId: sessionId,
    client,
    driverSessionId: getDriverSessionId(sessionId),
    toolSchemas: new Map(),
    outputValidators: new Map(),
    cursorSetup: {
      motion: capabilities?.motion === 'unavailable' ? 'unavailable' : 'pending',
      style: capabilities?.style === 'unavailable' ? 'unavailable' : 'pending',
    },
    ready: start().catch(async (err) => {
      if (cuaMcpSessions.get(sessionId) === entry) cuaMcpSessions.delete(sessionId);
      try {
        await client.close();
      } catch {
        try {
          await transport?.close();
        } catch {
        }
      }
      throw err;
    }),
  };
  client.onclose = () => {
    entry.connectionClosed = true;
    if (cuaMcpSessions.get(sessionId) !== entry) return;
    logger.info('cua-driver MCP connection closed; the next call starts a fresh driver session', {
      sessionId,
      driverSessionId: entry.driverSessionId,
    });
    void cleanupCuaMcpSessionAfterError(sessionId, entry).catch(() => undefined);
  };
  cuaMcpSessions.set(sessionId, entry);
  return entry;
}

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

const AX_ACTION_MAY_HAVE_ACTED_RE = /AXUIElementPerformAction\([^)]{0,64}\) returned -252(?:00|05|06)\b/;
const STALE_DRIVER_ELEMENT_TOKEN_RE = /\belement_token is stale\b/i;
const MENU_WINDOW_NOT_KEY_RE = /did not become stably key and frontmost/i;
const MENU_WINDOW_NOT_KEY_ADVICE = 'Next: The app did not bring this window to the front in time. It may be busy or waiting on a sheet or dialog, so the menu path can still be right. Read the window with get_window_state, finish any sheet or dialog first, then retry the same path once.';

const SYSTEM_DIALOG_REFUSAL_RE = /^That window is a system security or consent prompt\b/i;

function normalizeDriverFailure(name: string, message: string, code: string): { message: string; code: string } {
  if (code === 'COMPUTER_DRIVER_ERROR' && SYSTEM_DIALOG_REFUSAL_RE.test(message)) {
    return { message, code: 'SYSTEM_DIALOG_REQUIRES_PERSON' };
  }
  if (code === 'COMPUTER_DRIVER_ERROR' && STALE_DRIVER_ELEMENT_TOKEN_RE.test(message)) {
    return { message, code: 'STALE_SNAPSHOT' };
  }
  if (name === 'invoke_menu' && MENU_WINDOW_NOT_KEY_RE.test(message)) {
    return { message: `${message.split(/\n\s*Next:/)[0].trimEnd()}\n${MENU_WINDOW_NOT_KEY_ADVICE}`, code };
  }
  return { message, code };
}

async function callCuaMcpTool(
  entry: CuaMcpSessionEntry,
  name: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
  onImage?: (data: string) => void,
): Promise<unknown> {
  signal?.throwIfAborted();
  if (
    name === 'drag' &&
    process.platform === 'darwin' &&
    args.delivery_mode === undefined &&
    Object.hasOwn(entry.toolSchemas.get(name)?.properties ?? {}, 'delivery_mode')
  ) {
    args = { ...args, delivery_mode: 'background' };
  }
  const request = resolveComputerDriverRequest(name, args, entry.toolSchemas);
  const driverArgs = adaptComputerDriverArgs(request.name, request.args, entry.toolSchemas, {
    desktopCaptureValidated: name === 'drag' && isDesktopComputerTarget(args),
  });
  const result = await withTimeout(
    callComputerToolWithOutputValidation(
      entry.client,
      {
        name: request.name,
        arguments: driverArgs,
      },
      entry.outputValidators.get(request.name),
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
    const failure = normalizeDriverFailure(name, message, typeof details?.code === 'string'
      ? details.code
      : typeof details?.error === 'string' && /^[A-Za-z][A-Za-z0-9_]+$/.test(details.error)
        ? details.error
        : 'COMPUTER_DRIVER_ERROR');
    const reportedCode = failure.code;
    throw new ComputerDriverError(
      failure.message,
      name === 'launch_app' && reportedCode !== 'APP_NOT_INSTALLED'
        && MISSING_APP_RE.test(message)
        ? 'APP_NOT_INSTALLED'
        : reportedCode === 'tool_invocation_failed' && MISSING_WINDOW_RE.test(message)
          ? 'window_id_not_found'
          : reportedCode as ComputerToolErrorCode,
      getComputerTool(name)?.readOnly !== true && (
        details?.effect === 'partial' || details?.effect === 'unverifiable' ||
        details?.code === 'type_text_incomplete' ||
        AX_ACTION_MAY_HAVE_ACTED_RE.test(message)
      ),
    );
  }
  const image = name === 'zoom' ? imageFromMcpResult(result) : undefined;
  if (image && !signal?.aborted) onImage?.(image.data);
  const parsed = image && structuredContentFromMcpResult(result) === undefined
    ? { mime_type: image.mimeType }
    : parseMcpToolResult(result);
  if (typeof parsed === 'string' && STALE_CUA_SESSION_MARKER_RE.test(parsed)) {
    throw new ComputerDriverError(parsed);
  }
  return parsed;
}

function rememberZoomSource(sessionId: string, entry: CuaMcpSessionEntry, args: Record<string, unknown>, result: unknown): void {
  const { pid, window_id: windowId } = args;
  if (entry.toolSchemas.has('zoom') || typeof pid !== 'number' || typeof windowId !== 'number') return;
  let context = zoomContexts.get(sessionId);
  if (context?.driverSessionId !== entry.driverSessionId) {
    context = { driverSessionId: entry.driverSessionId, windows: new Map() };
    zoomContexts.set(sessionId, context);
  }
  if (context.frame?.windowId === windowId) context.frame = undefined;
  context.windows.delete(windowId);
  const state = objectValue(result);
  const width = state?.screenshot_width;
  const height = state?.screenshot_height;
  if (typeof width !== 'number' || typeof height !== 'number' || !(width > 0) || !(height > 0)
    || state?.screenshot_frame_valid === false) return;
  context.windows.set(windowId, { pid, width, height });
  const oldest = context.windows.keys().next().value;
  if (context.windows.size > MAX_ZOOM_WINDOWS_PER_SESSION && oldest !== undefined) context.windows.delete(oldest);
}

async function zoomWindow(
  entry: CuaMcpSessionEntry,
  sessionId: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onImage: ((data: string) => void) | undefined,
): Promise<unknown> {
  const windowStateProps = entry.toolSchemas.get('get_window_state')?.properties ?? {};
  if (entry.toolSchemas.has('zoom')
    || !Object.hasOwn(windowStateProps, 'display_only') || !Object.hasOwn(windowStateProps, 'max_image_dimension')) {
    return callCuaMcpTool(entry, 'zoom', args, timeoutMs, signal, onImage);
  }
  const context = zoomContexts.get(sessionId);
  const windowId = args.window_id as number;
  const source = context?.driverSessionId === entry.driverSessionId ? context.windows.get(windowId) : undefined;
  if (!context || !source || (args.pid !== undefined && args.pid !== source.pid)) {
    throw new ComputerDriverError('No current screenshot of this window belongs to this session.', 'screenshot_context_missing');
  }
  const directory = mkdtempSync(path.join(app.getPath('temp'), 'xdt-maker-cua-zoom-'));
  try {
    const file = path.join(directory, 'window.png');
    const captureArgs = applyDriverSessionArgs('get_window_state', {
      pid: source.pid,
      window_id: windowId,
      include_screenshot: true,
      include_accessibility_tree: false,
      display_only: true,
      max_image_dimension: 0,
      screenshot_out_file: file,
    }, entry.driverSessionId, entry.toolSchemas);
    const capture = await callCuaMcpTool(entry, 'get_window_state', captureArgs, timeoutMs, signal);
    if (isUnavailableWindowObservation(capture, captureArgs)) {
      throw new ComputerDriverError('The window could not be captured for zooming.', 'CUA_UNAVAILABLE');
    }
    const image = await cropZoomRegion(file, args as unknown as ZoomRegion, source);
    signal?.throwIfAborted();
    if (context.windows.get(windowId) !== source) {
      throw new ComputerDriverError('A newer screenshot of this window replaced the one being zoomed.', 'screenshot_context_missing');
    }
    context.frame = { ...image.frame, pid: source.pid, windowId };
    onImage?.(image.data);
    return { width: image.width, height: image.height, format: 'jpeg', mime_type: 'image/jpeg' };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function resolveZoomCoordinates(
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  sessionId: string,
  entry: CuaMcpSessionEntry,
): Record<string, unknown> {
  if ((name !== 'click' && name !== 'drag') || args.from_zoom === undefined || entry.toolSchemas.has('zoom')) return args;
  const { from_zoom: fromZoom, ...rest } = args;
  if (fromZoom !== true) return rest;
  const context = zoomContexts.get(sessionId);
  const frame = context?.driverSessionId === entry.driverSessionId ? context.frame : undefined;
  if (!frame || frame.pid !== args.pid || (args.window_id !== undefined && args.window_id !== frame.windowId)) {
    throw new ComputerDriverError(
      'from_zoom needs the latest zoom of this window. Read it with get_window_state and include_screenshot:true, zoom again, then act. No input was sent.',
      'zoom_context_missing',
    );
  }
  return mapZoomPoints({ ...rest, window_id: frame.windowId }, frame);
}

async function readDesktopOverview(entry: CuaMcpSessionEntry, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  const windowArgs = applyDriverSessionArgs('list_windows', { on_screen_only: true }, entry.driverSessionId, entry.toolSchemas);
  const windows = await callCuaMcpTool(entry, 'list_windows', windowArgs, timeoutMs, signal);
  const apps = await callCuaMcpTool(entry, 'list_apps', {}, timeoutMs, signal);
  const overview = buildDesktopOverview(apps, windows);
  if (!overview) throw new ComputerDriverError('The driver did not return its app and window lists.');
  return overview;
}

const WINDOWS_INPUT_REFUSAL_DETAILS: Record<WindowsInputRefusalReason, string> = {
  'focus-unconfirmed': ' Keyboard focus could not be confirmed on a single control in the target window.',
  'password-property-unsupported': ' The focused control does not report whether it is a password field.',
  'control-type-unsupported': ' The focused control does not identify itself as a text field or document.',
  unavailable: '',
};

function windowsInputRefusal(code: keyof typeof SECURE_FIELD_MESSAGES, reason: WindowsInputRefusalReason = 'unavailable') {
  return {
    ok: false, code, message: `${SECURE_FIELD_MESSAGES[code]}${WINDOWS_INPUT_REFUSAL_DETAILS[reason]}`,
    hint: 'Leave this window as it is and ask the user to enter the text manually.',
  };
}

async function resolveWindowsInputWindow(entry: CuaMcpSessionEntry, pid: number, signal?: AbortSignal) {
  const args = applyDriverSessionArgs('list_windows', { pid }, entry.driverSessionId, entry.toolSchemas);
  const result = await callCuaMcpTool(entry, 'list_windows', args, getCuaMcpToolTimeoutMs('list_windows'), signal);
  const windows = objectValue(result)?.windows;
  if (!Array.isArray(windows) || !computerResultOutcome('list_windows', result).ok) return undefined;
  const matches = windows.filter(window => objectValue(window)?.pid === pid);
  if (matches.length > 1) return 'ambiguous';
  const id = objectValue(matches[0])?.window_id;
  return typeof id === 'number' ? id : undefined;
}

async function callCuaMcpToolWithTypeTextChunks(
  entry: CuaMcpSessionEntry,
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
  assertActive: () => void | Promise<void> = () => {},
  settleFailedInput: () => Promise<void> = async () => {},
  onDispatch: () => void = () => {},
  onImage?: (data: string) => void,
): Promise<unknown> {
  signal?.throwIfAborted();
  const initialActive = assertActive();
  if (initialActive) await initialActive;
  const checkFocus = process.platform === 'win32' && isTextEntryStep(name, args)
    && name !== 'set_value' && args.element_token === undefined && args.element_index === undefined;
  let target: { pid: number; windowId: number } | undefined;
  if (checkFocus) {
    if (typeof args.pid !== 'number' || args.target !== undefined || args.x !== undefined || args.y !== undefined) {
      return windowsInputRefusal('SECURE_FIELD_CHECK_UNAVAILABLE');
    }
    const windowId = args.window_id === undefined
      ? await resolveWindowsInputWindow(entry, args.pid, signal).catch((error) => {
          if (isMissingListWindowsToolError(error)) throw error;
          return undefined;
        })
      : args.window_id;
    signal?.throwIfAborted();
    if (windowId === 'ambiguous') {
      return {
        ok: false,
        code: 'ambiguous_window_target' satisfies ComputerToolErrorCode,
        message: 'Multiple windows match this pid. Specify window_id.',
      };
    }
    if (typeof windowId !== 'number') return windowsInputRefusal('SECURE_FIELD_CHECK_UNAVAILABLE');
    target = { pid: args.pid, windowId };
    args = { ...args, window_id: windowId };
  }
  const dispatch = async (input: Record<string, unknown>, markAttempted?: () => void) => {
    signal?.throwIfAborted();
    if (target) {
      const verdict = await probeWindowsInputTarget(target.pid, target.windowId, signal);
      signal?.throwIfAborted();
      if (verdict === 'password') return windowsInputRefusal('SECURE_FIELD');
      if (verdict !== 'ordinary') return windowsInputRefusal('SECURE_FIELD_CHECK_UNAVAILABLE', verdict);
    }
    const dispatchActive = assertActive();
    if (dispatchActive) await dispatchActive;
    markAttempted?.();
    onDispatch();
    try {
      if (name === 'zoom') return await zoomWindow(entry, entry.logicalSessionId, input, timeoutMs, signal, onImage);
      if (name === 'get_accessibility_tree' && !entry.toolSchemas.has(name)) {
        return await readDesktopOverview(entry, timeoutMs, signal);
      }
      const result = await callCuaMcpTool(entry, name, input, timeoutMs, signal);
      if (name === 'get_window_state') rememberZoomSource(entry.logicalSessionId, entry, input, result);
      return result;
    } catch (error) {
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
      const chunkActive = assertActive();
      if (chunkActive) await chunkActive;
      lastResult = await dispatch({ ...args, text: chunk }, () => { attempted = true; });
    } catch (error) {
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
  assertActive: () => void | Promise<void> = () => {},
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
  }> = !motionSchema && entry.toolSchemas.has('set_agent_cursor') ? [
    { stateKey: 'motion', tool: 'set_agent_cursor', args: { session, motion: CINDY_CURSOR_MOTION_V2 } },
  ] : [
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
    const beforeCallActive = assertActive();
    if (beforeCallActive) await beforeCallActive;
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
      const afterErrorActive = assertActive();
      if (afterErrorActive) await afterErrorActive;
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
    if (
      process.platform === 'darwin' &&
      !computerDriverPermissionProbePaused &&
      options.freshPermissionProbe === true &&
      passivePermissionProbeSupported &&
      daemon.running &&
      cuaMcpSessions.size === 0 &&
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
      const cached = cachedPermissionProbe;
      const reuseCachedProbe =
        options.bypassPermissionProbeCache !== true &&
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
const POST_INSTALL_STATUS_ATTEMPTS = 4;
const POST_INSTALL_STATUS_RETRY_MS = 2_000;

async function readDriverStatusAfterInstall(): Promise<ComputerDriverStatus> {
  let status = await getComputerDriverStatus();
  for (let attempt = 1; attempt < POST_INSTALL_STATUS_ATTEMPTS && !status.installed; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, POST_INSTALL_STATUS_RETRY_MS));
    status = await getComputerDriverStatus();
  }
  return status;
}

async function installComputerDriver(
  onSpawn?: (pid: number | undefined) => void,
  targetVersion?: string,
  options: { background?: boolean } = {},
): Promise<ComputerDriverInstallResult> {
  driverInstallInFlightCount += 1;
  try {
    const res = await runInstallCommand(onSpawn, targetVersion, options);
    const status = res.exitCode === 0 ? await readDriverStatusAfterInstall() : await getComputerDriverStatus();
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

function extractDriverSemver(raw: string | null): string | null {
  if (!raw) return null;
  const match = raw.match(/\d+\.\d+\.\d+/);
  return match ? match[0] : null;
}

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function isStableCuaDriverVersion(value: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(value);
}

function normalizeCuaDriverMachineArch(machineArch: string): 'x64' | 'arm64' | null {
  const normalized = machineArch.trim().toLowerCase();
  if (normalized === 'x64' || normalized === 'x86_64' || normalized === 'amd64') return 'x64';
  if (normalized === 'arm64' || normalized === 'aarch64') return 'arm64';
  return null;
}

function resolveCuaDriverHostArch(
  platform: NodeJS.Platform = process.platform,
  machineArch: string = os.machine(),
  options?: { processArch?: string; env?: NodeJS.ProcessEnv },
): 'x64' | 'arm64' | null {
  const fromMachine = normalizeCuaDriverMachineArch(machineArch);
  if (fromMachine) return fromMachine;
  const machineLabel = machineArch.trim().toLowerCase();
  const machineUsable = machineLabel.length > 0 && machineLabel !== 'unknown';
  if (machineUsable) return null;
  if (platform === 'win32') {
    const env = options?.env ?? process.env;
    const fromWow64 = normalizeCuaDriverMachineArch(String(env.PROCESSOR_ARCHITEW6432 ?? ''));
    if (fromWow64) return fromWow64;
    const fromEnv = normalizeCuaDriverMachineArch(String(env.PROCESSOR_ARCHITECTURE ?? ''));
    if (fromEnv) return fromEnv;
  }
  return normalizeCuaDriverMachineArch(options?.processArch ?? process.arch);
}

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

class GitHubRateLimitError extends Error {
  constructor(readonly status: number, readonly resetAt: number | null) {
    super(`GitHub rate limit reached (${status})`);
    this.name = 'GitHubRateLimitError';
  }
}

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
  if (declared === '') return { name, size: 0 };
  const size = Number(declared);
  if (Number.isFinite(size) && size <= 0) return null;
  return { name, size: Number.isFinite(size) ? size : 0 };
}

let cachedDriverUpdateCheck: Omit<ComputerDriverUpdateCheck, 'updating'> | null = null;
let driverUpdateCheckInFlight: Promise<Omit<ComputerDriverUpdateCheck, 'updating'>> | null = null;
let driverUpdateInstallInFlight: {
  promise: Promise<ComputerDriverInstallResult>;
  background: boolean;
} | null = null;
let upstreamFallbackVersion: string | null = null;
let cachedDriverReleaseAssets: CuaDriverReleaseAsset[] = [];
let driverUpdateCheckLastFetchAt = 0;
let lastAutoUpdate: ComputerDriverAutoUpdateRecord | null = null;

function resetComputerDriverUpdateStateForTests(): void {
  lastAutoUpdate = null;
  driverInstallInFlightCount = 0;
  upstreamFallbackVersion = null;
  cachedDriverUpdateCheck = null;
  driverUpdateCheckInFlight = null;
  driverUpdateInstallInFlight = null;
  cachedDriverReleaseAssets = [];
  driverUpdateCheckLastFetchAt = 0;
}

interface DriverUpdateCheckProbe {
  result: Omit<ComputerDriverUpdateCheck, 'updating'>;
  missingVersion: string | null;
}

async function fetchDriverUpdateCheck(
  fetchImpl: typeof fetch,
  rejectedVersion: string | null = null,
  keepTarget: string | null = null,
): Promise<DriverUpdateCheckProbe> {
  let missingVersion: string | null = null;
  const done = (
    result: Omit<ComputerDriverUpdateCheck, 'updating'>,
  ): DriverUpdateCheckProbe => ({ result, missingVersion });
  let currentVersion: string | null = null;
  try {
    currentVersion = extractDriverSemver(await readDriverVersion());
  } catch {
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

    if (rejectedVersion !== null && latestVersion === rejectedVersion) {
      missingVersion = latestVersion;
      return done({ currentVersion, latestVersion: null, updateAvailable: false });
    }

    const asset = await probeCuaDriverReleaseAsset(latestVersion, fetchImpl, upstream);
    if (!asset) {
      missingVersion = latestVersion;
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

function commitDriverUpdateCheck(
  result: Omit<ComputerDriverUpdateCheck, 'updating'>,
  missingVersion: string | null = null,
): void {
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
        if (driverUpdateCheckInFlight === pending) {
          commitDriverUpdateCheck(completed, missingVersion);
          return cachedDriverUpdateCheck!;
        }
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

async function checkComputerDriverUpdate(
  fetchImpl: typeof fetch = outboundFetch,
  options?: { force?: boolean },
): Promise<ComputerDriverUpdateCheck> {
  const updating = driverUpdateInstallInFlight !== null;
  if (cachedDriverUpdateCheck) {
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

    const refreshed = completedDriverUpdateCheck((await fetchDriverUpdateCheck(fetchImpl, cachedTarget)).result);
    cachedDriverUpdateCheck = refreshed;
    if (!refreshed.updateAvailable) cachedDriverReleaseAssets = [];
    return refreshed.updateAvailable ? refreshed.latestVersion : null;
  } finally {
    driverUpdateCheckLastFetchAt = Date.now();
  }
}

function extractCurlOutputPath(command: string): string | null {
  const spaced = command.match(/(?:^|\s)-o\s+("[^"]+"|\S+)/);
  const joined = command.match(/(?:^|\s)-o("[^"]+"|[^\s"]\S*)/);
  const raw = spaced?.[1] ?? joined?.[1] ?? null;
  if (!raw) return null;
  return raw.replace(/^"|"$/g, '');
}

function matchAssetSizeByFilename(
  assets: CuaDriverReleaseAsset[],
  filePath: string,
): number | null {
  const base = path.basename(filePath);
  return assets.find((a) => a.name === base)?.size ?? null;
}

const INSTALL_PROGRESS_POLL_MS = 1_000;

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
  const pending = (async () => {
    const targetVersion = await resolveTarget();
    if (!targetVersion) {
      throw new ComputerDriverError('no verified installable cua-driver update is available');
    }
    try {
      const result = await installComputerDriver((pid) => {
        stopSampler();
        if (report) stopSampler = startInstallProgressSampler(pid, report);
      }, targetVersion, { background });
      const installedVersion = extractDriverSemver(result.status.version);
      if (!installedVersion || compareSemver(installedVersion, targetVersion) < 0) {
        throw new ComputerDriverError(
          `cua-driver update did not reach v${targetVersion} (installed: ${result.status.version ?? 'unknown'})`,
        );
      }
      return afterInstall ? await afterInstall(result) : result;
    } finally {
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

async function hasForeignCuaDriverClients(): Promise<boolean | null> {
  const snapshot = await readProcessSnapshotResult({ forceFresh: true });
  if (!snapshot.available) return null;
  for (const entry of snapshot.processes.values()) {
    if (FOREIGN_DRIVER_MCP_COMMAND.test((entry.command ?? '').trim())) return true;
  }
  return false;
}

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

async function autoUpdateComputerDriver(options: {
  onProgress?: (progress: ComputerDriverUpdateProgress) => void;
  fetchImpl?: typeof fetch;
  isBusy?: () => boolean;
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
  }
  if (!currentVersion) return { kind: 'unavailable' };
  if ((await hasForeignCuaDriverClients()) !== false) return { kind: 'busy' };
  const fetchImpl = options.fetchImpl ?? outboundFetch;
  let target: string;
  let asset: CuaDriverReleaseAsset | null;
  try {
    target = await fetchAutoUpdateCuaDriverVersion(mirrorBase, fetchImpl);
    if (compareSemver(currentVersion, target) >= 0) return { kind: 'current', version: currentVersion };
    if (!isVerifiedComputerDriverVersion(target)) {
      logger.info('background cua-driver update waits for a Cindy version verified with it', { currentVersion, version: target });
      return { kind: 'skipped', version: target };
    }
    if (options.shouldSkip?.(target)) return { kind: 'skipped', version: target };
    asset = await probeCuaDriverReleaseAsset(target, fetchImpl, false);
  } catch (err) {
    return { kind: 'check-failed', message: err instanceof Error ? err.message : String(err) };
  }
  if (!asset) return { kind: 'check-failed', message: `no downloadable cua-driver ${target} asset` };
  const releaseAsset = asset;
  const before = process.platform === 'darwin'
    ? await getComputerDriverStatus({ passivePermissionProbeOnly: true }).catch(() => null)
    : null;
  if ((await hasForeignCuaDriverClients()) !== false) return { kind: 'busy' };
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

let cachedDriverAppIconDataUrl: string | null | undefined;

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

function resetComputerDriverAppIconCacheForTests(): void {
  cachedDriverAppIconDataUrl = undefined;
}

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

    const grantFlow = startPermissionGrantFlow();
    await Promise.race([
      grantFlow.catch(() => null),
      sleep(PERMISSIONS_GRANT_SETTLE_WAIT_MS),
    ]);
    const status = await getComputerDriverStatus({
      forcePermissionProbe: true,
      bypassPermissionProbeCache: true,
    });
    const granted = status.permissionState?.status === 'granted';
    if (granted && permissionGrantInFlight) {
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

function hasActiveComputerDriverOperations(): boolean {
  return (
    driverInstallInFlightCount > 0
    || driverUpdateInstallInFlight !== null
    || permissionGrantInFlight !== null
    || grantPermissionsInFlightCount > 0
  );
}

const inputObservations = new Map<string, {
  windows: Map<string, number | symbol>;
  requiresObservation: boolean;
  desktopCapture?: { id: string; startedAt: number };
}>();

const USER_INPUT_ACTIVE_WINDOW_MS = 3_000;
const AGENT_INPUT_ATTRIBUTION_SLACK_MS = 1_500;
let lastAgentInputEndedAt = 0;
let agentInputsInFlight = 0;
let screenLockedByEvent: boolean | undefined;
let powerMonitorHooked = false;

const HID_SYNTHESIZING_TOOLS: ReadonlySet<string> = new Set([
  'click', 'double_click', 'right_click', 'drag', 'type_text', 'press_key', 'hotkey', 'scroll',
]);

function isRefusedDriverResult(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const candidate = result as { effect?: unknown; ok?: unknown };
  return candidate.effect === 'refused' || candidate.ok === false;
}

async function trackAgentInputDispatch<T>(name: string, run: () => Promise<T>): Promise<T> {
  if (!HID_SYNTHESIZING_TOOLS.has(name)) return run();
  agentInputsInFlight += 1;
  let attributable = false;
  try {
    const result = await run();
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
  }
}

function seedDesktopScreenLocked(locked: boolean): void {
  hookPowerMonitor();
  if (screenLockedByEvent === undefined) screenLockedByEvent = locked;
}

function isDesktopScreenLocked(): boolean {
  hookPowerMonitor();
  if (screenLockedByEvent !== undefined) return screenLockedByEvent;
  try {
    return powerMonitor.getSystemIdleState(1) === 'locked';
  } catch {
    return false;
  }
}

function msSinceForeignDesktopInput(now = Date.now()): number | null {
  let idleSeconds: number;
  try {
    idleSeconds = powerMonitor.getSystemIdleTime();
  } catch {
    return null;
  }
  if (!Number.isFinite(idleSeconds) || idleSeconds < 0) return null;
  if (agentInputsInFlight > 0) return Number.POSITIVE_INFINITY;
  const latestInputAt = now - idleSeconds * 1000;
  if (latestInputAt <= lastAgentInputEndedAt + AGENT_INPUT_ATTRIBUTION_SLACK_MS) return Number.POSITIVE_INFINITY;
  return idleSeconds * 1000;
}

let physicalInputShielded: () => boolean = () => false;
function setPhysicalInputShielded(isShielded: () => boolean): void {
  physicalInputShielded = isShielded;
}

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

function isMacHostWindow(args: Record<string, unknown>): boolean {
  return process.platform === 'darwin' && args.pid === process.pid;
}

function hasNoInputSinceDesktopCapture(startedAt: number): boolean {
  try {
    const idleSeconds = powerMonitor.getSystemIdleTime();
    const now = Date.now();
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
  if (isMacHostWindow(args) && (
    (name === 'drag' && args.delivery_mode !== 'foreground') ||
    (name === 'move_cursor' && args.window_id !== undefined)
  )) {
    throw new HostWindowInputRefusal();
  }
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
      observations?.windows.set(window, observation);
      if (!desktop) observations?.windows.set(app, observation);
    }
    const result = name === 'get_desktop_state'
      ? await readDesktopState(args, context)
      : name === 'get_window_state' ? await readWindowWithTiming(args, context)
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
      if (!desktop && observations?.windows.get(app) === observation) observations.windows.set(app, revision);
    }
    return result;
  }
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
  const prepareIdleSample = (ifExpired: boolean): Promise<void> | void => {
    if (
      physicalInputShielded()
      || (name !== 'bring_to_front' && args.delivery_mode !== 'foreground' && !desktop)
    ) return undefined;
    return ports.prepareIdleSample?.(ifExpired ? { ifExpired: true } : undefined);
  };
  const prepared = prepareIdleSample(false);
  if (prepared) {
    await prepared;
    if (sessionId && inputObservations.get(sessionId) !== observations) {
      throw new ComputerDriverError('Computer Use session closed; no further action was dispatched.', 'REQUEST_CANCELLED');
    }
  }
  assertCurrent();
  return callComputerDriverToolImpl(name, args, context, assertCurrent, () => prepareIdleSample(true));
}

async function readWindowWithTiming(args: Record<string, unknown>, context?: ComputerMcpCallContext) {
  const timing = new WindowReadTiming('session', context?.windowReadId);
  let outcome: 'ok' | 'timeout' | 'failed' = 'failed';
  try {
    const result = await callComputerDriverToolImpl('get_window_state', args, context, undefined, undefined, timing);
    outcome = isUnavailableWindowObservation(result, args) ? 'failed' : 'ok';
    return result;
  } catch (error) {
    if (error instanceof ComputerDriverTimeoutError) outcome = 'timeout';
    throw error;
  } finally {
    timing.finish(logger, 'desktop', context?.signal?.aborted ? 'cancelled' : outcome);
  }
}

async function callComputerDriverToolImpl(
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  context?: ComputerMcpCallContext,
  assertInputCurrent: () => void = () => {},
  prepareIdleIfExpired?: () => Promise<void> | void,
  timing?: WindowReadTiming,
): Promise<unknown> {
  const signal = context?.signal;
  signal?.throwIfAborted();
  assertComputerDriverToolDispatchAvailable();
  const sessionId = readSessionIdFromContext(context);
  if (!sessionId) {
    throw new ComputerDriverError(`Computer Use tool calls require an active ${BRAND_NAME} session.`);
  }
  const sessionCloseVersion = getCuaMcpSessionCloseVersion(sessionId);
  const assertActiveSync = () => {
    signal?.throwIfAborted();
    context?.assertCurrent?.();
    if (getComputerTool(name)?.readOnly !== true) ports.assertInputAvailable?.();
    assertInputCurrent();
    assertComputerDriverToolDispatchAvailable();
    if (getCuaMcpSessionCloseVersion(sessionId) !== sessionCloseVersion) {
      throw new ComputerDriverError('Computer Use session closed; no further action was dispatched.', 'REQUEST_CANCELLED');
    }
  };
  const assertActive = (): void | Promise<void> => {
    signal?.throwIfAborted();
    const prepared = prepareIdleIfExpired?.();
    if (prepared) {
      return prepared.then(() => {
        assertActiveSync();
      });
    }
    assertActiveSync();
  };
  const rawArgs = args ?? {};
  const { session_goal: sessionGoal, ...operationArgs } = rawArgs;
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
  const handleSessionStartFailure = async (error: unknown) => {
    cleanupManagedWindowScreenshot();
    if (process.platform !== 'win32' || name !== 'list_windows' || !(error instanceof ComputerDriverTimeoutError)) {
      throw error;
    }
    assertActiveSync();
    const result = await waitForCuaSession(tryWindowsWin32Fallback(name, rawArgs, error), signal);
    assertActiveSync();
    return result;
  };
  let entry: CuaMcpSessionEntry;
  try {
    entry = await getCuaMcpSession(sessionId, signal);
  } catch (err) {
    return handleSessionStartFailure(err);
  }
  let driverArgs: Record<string, unknown>;
  try {
    driverArgs = applyDriverSessionArgs(
      name, resolveZoomCoordinates(name, normalizedArgs, sessionId, entry), entry.driverSessionId, entry.toolSchemas);
  } catch (err) {
    cleanupManagedWindowScreenshot();
    throw err;
  }
  const timeoutMs = getCuaMcpToolTimeoutMs(name);
  let inputDispatched = false;
  try {
    const activeAfterSession = assertActive();
    if (activeAfterSession) await activeAfterSession;
    await initializeDefaultCursorStyle(name, driverArgs, entry, entry.driverSessionId, sessionCloseVersion, signal, assertActive);
    const activeBeforeDispatch = assertActive();
    if (activeBeforeDispatch) await activeBeforeDispatch;
    const invoke = () => callCuaMcpToolWithTypeTextChunks(entry, name, driverArgs, timeoutMs, signal, assertActive,
      () => cleanupCuaMcpSessionAfterError(sessionId, entry), () => { inputDispatched = true; }, context?.onManagedScreenshot);
    timing?.enter('driver');
    const result = getComputerTool(name)?.readOnly === true ? await invoke()
      : await withAgentDesktopInput(async () => {
        for (const [otherSessionId, observation] of inputObservations) {
          if (otherSessionId === sessionId) continue;
          observation.requiresObservation = true;
          observation.windows.clear();
        }
        try {
          return await trackAgentInputDispatch(name, invoke);
        } finally {
          const observation = inputObservations.get(sessionId);
          if (observation) observation.desktopCapture = undefined;
        }
      }, { signal, assertCurrent: assertActive });
    timing?.enter('result');
    if (
      managedWindowScreenshotPath
      && (
        signal?.aborted
        || getCuaMcpSessionCloseVersion(sessionId) !== sessionCloseVersion
        || isUnavailableWindowObservation(result, normalizedArgs)
      )
    ) {
      cleanupManagedWindowScreenshot();
    } else if (managedWindowScreenshotPath) {
      timing?.enter('image');
      await attachManagedScreenshot(context, managedWindowScreenshotPath, result);
      timing?.enter('result');
    }
    return name === 'list_windows' ? enrichAndFilterListWindowsResult(result, rawArgs) : result;
  } catch (err) {
    timing?.enter('recovery');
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
        if (err instanceof ComputerContractError) throw err;
        if (isDriverDisconnectedBeforeSend(err)) {
          throw new ComputerDriverError('The driver connection had already closed, so this action was not sent. A new driver connection starts with the next call: take fresh state for this window, then retry the action.', 'STALE_SNAPSHOT');
        }
        throw Object.assign(new ComputerDriverError('Driver connection failed during an action. Its outcome is unknown; the action was not replayed. Take fresh state before continuing.', 'ACTION_OUTCOME_UNKNOWN', true),
          { inputProgress: (err as { inputProgress?: unknown })?.inputProgress });
      }
      if (isMissingListWindowsToolError(err)) await cleanup.catch(() => undefined);
      if (shouldUseCliFallbackAfterError(name, err)) {
        try {
          return await callCuaCliTool(name, entry.toolSchemas);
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
          const activeBeforeRetrySession = assertActive();
          if (activeBeforeRetrySession) await activeBeforeRetrySession;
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
          timing?.enter('session');
          freshEntry = await getCuaMcpSession(sessionId, signal);
        } catch (freshErr) {
          return handleSessionStartFailure(freshErr);
        }
        let retryResult: unknown;
        try {
          const activeAfterFreshSession = assertActive();
          if (activeAfterFreshSession) await activeAfterFreshSession;
          const freshArgs = applyDriverSessionArgs(name, normalizedArgs, freshEntry.driverSessionId, freshEntry.toolSchemas);
          await initializeDefaultCursorStyle(name, freshArgs, freshEntry, freshEntry.driverSessionId,
            sessionCloseVersion, signal, assertActive);
          const activeBeforeRetryDispatch = assertActive();
          if (activeBeforeRetryDispatch) await activeBeforeRetryDispatch;
          timing?.enter('driver');
          retryResult = await callCuaMcpToolWithTypeTextChunks(
            freshEntry, name, freshArgs, timeoutMs, signal, assertActive, undefined, undefined, context?.onManagedScreenshot);
          timing?.enter('result');
        } catch (retryErr) {
          timing?.enter('recovery');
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
        } else if (managedWindowScreenshotPath) {
          timing?.enter('image');
          await attachManagedScreenshot(context, managedWindowScreenshotPath, retryResult);
          timing?.enter('result');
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
  }
  if (!entry.connectionClosed) {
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
  zoomContexts.delete(sessionId);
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
      }
    });
  cuaMcpSessionCleanups.set(sessionId, cleanup);
  return cleanup;
}

async function cleanupActiveComputerDriverSessions(): Promise<void> {
  const sessionIds = [...new Set([...cuaMcpSessions.keys(), ...desktopScreenshots.keys(), ...windowScreenshots.keys()])];
  await Promise.allSettled(sessionIds.map((sessionId) => cleanupComputerDriverSession(sessionId)));
  await Promise.allSettled(Array.from(cuaMcpSessionCleanups.values()));
}

async function cleanupAllComputerDriverSessions(): Promise<void> {
  inputObservations.clear();
  zoomContexts.clear();
  staleWindowScreenshotsSwept = false;
  stopPermissionGrantFlow('cleanup');
  clearProcessSnapshotCache();
  await cleanupActiveComputerDriverSessions();
  cuaMcpSessionCursorCapabilities.clear();
  cuaDriverSessionGenerations.clear();
  cuaDriverSessionNames.clear();
  cuaMcpSessionCloseVersions.clear();
}

function getComputerMcpDeps(options: ComputerMcpDepsOptions = {}): ComputerMcpDeps {
  const { isSecureTarget } = ports;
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
    ...(isSecureTarget === 'unavailable'
      ? { isSecureTarget: async () => { throw new Error('HOST_SECURE_INPUT_PROBE_UNAVAILABLE'); } }
      : desktopSecureInputGuard(async target => { await ensureRuntime(); return isSecureTarget(target); })),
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
return { dispose, getComputerDriverAppBundlePath, resetComputerDriverPermissionProbeCacheForTests, isComputerDriverPermissionProbePaused, pauseComputerDriverPermissionProbe, resumeComputerDriverPermissionProbe, isInstallLockHolderAlive, clearStaleCuaInstallLock, sampleInstallProcessTree, runProcessWithActivityTimeout, installIdleTimeoutForPlatform, installHardTimeoutForPlatform, getInstallCommand, buildCuaInstallerProxyEnv, listComputerWindowsForAtMention, resetAtMentionWindowCacheForTests, getComputerDriverStatus, installComputerDriver, extractDriverSemver, compareSemver, resolveCuaDriverHostArch, getCuaDriverReleaseAssetName, resetComputerDriverUpdateStateForTests, checkComputerDriverUpdate, extractCurlOutputPath, matchAssetSizeByFilename, updateComputerDriver, autoUpdateComputerDriver, isComputerDriverBackgroundUpdateInstalling, getComputerDriverAppIcon, resetComputerDriverAppIconCacheForTests, cancelComputerDriverPermissionGrant, grantComputerDriverPermissions, hasActiveComputerDriverOperations, USER_INPUT_ACTIVE_WINDOW_MS, resetDesktopInputGuardStateForTests, seedDesktopScreenLocked, isDesktopScreenLocked, msSinceForeignDesktopInput, setPhysicalInputShielded, assertNoRecentUserInput, callComputerDriverTool, cleanupComputerDriverSession, cleanupAllComputerDriverSessions, getComputerMcpDeps };
}
