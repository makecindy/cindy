import { execFile } from 'node:child_process';
import { createConnection } from 'node:net';
import { win32 as windowsPath } from 'node:path';
import { promisify } from 'node:util';

import WebSocket from 'ws';

import { findPortOwnerPids, killPortOwner } from '../../cindy-brain/portReclaim.js';
import { splitWindowsCommandLine } from '../../openWithApps.js';
import {
  listWin32LoopbackTcpListenerPidsNative,
  normalizeWin32ExecutablePath,
  readWin32ProcessCreationTimeMsNative,
  readWin32ProcessIdentityNative,
  readWin32ProcessLaunchInfoNative,
  type Win32NativeProbe,
} from '../../utils/win32NativeProbe.js';

import {
  isBrowserProxyRequestUrlAllowedAsync,
  ManagedChromeOwnershipError,
  ManagedChromeVerificationError,
  managedProfilePidOwnsCdpPort,
  pidIsManagedChromeForProfile,
  readManagedProfileOwnerPid,
  type BrowserProxyRoute,
  type LookupFn,
  type WindowsChromeProcessControl,
  type WindowsChromeProxyGuard,
} from '@cindy/browser-control-runtime';

type CdpResponse = {
  id?: number;
  result?: unknown;
  error?: { message?: string };
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const execFileAsync = promisify(execFile);

const COMMAND_TIMEOUT_MS = 10_000;

const NETWORK_CAPABLE_TARGET_TYPES = new Set([
  'page',
  'iframe',
  'service_worker',
  'shared_worker',
  'worker',
  'shared_storage_worklet',
  'worklet',
]);

const WORKER_TARGET_TYPES = new Set([
  'service_worker',
  'shared_worker',
  'worker',
  'shared_storage_worklet',
  'worklet',
]);

function isWorkerTargetType(type: unknown): boolean {
  return typeof type === 'string' && WORKER_TARGET_TYPES.has(type);
}

function isNetworkCapableTargetType(type: unknown): boolean {
  return typeof type === 'string' && NETWORK_CAPABLE_TARGET_TYPES.has(type);
}

export async function fetchBrowserWebSocketUrl(cdpHttpUrl: string): Promise<string> {
  const base = new URL(cdpHttpUrl);
  if (
    base.protocol !== 'http:'
    || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(base.hostname)
  ) {
    throw new Error('managed browser CDP endpoint must be loopback HTTP');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMMAND_TIMEOUT_MS);
  try {
    const response = await fetch(`${base.toString().replace(/\/$/, '')}/json/version`, {
      signal: controller.signal,
    });
    if (!response.ok) throw new Error('CDP endpoint unavailable');
    const body = (await response.json()) as { webSocketDebuggerUrl?: unknown };
    if (typeof body.webSocketDebuggerUrl !== 'string' || !body.webSocketDebuggerUrl) {
      throw new Error('CDP websocket endpoint unavailable');
    }
    const ws = new URL(body.webSocketDebuggerUrl);
    if (
      ws.protocol !== 'ws:'
      || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(ws.hostname)
      || ws.port !== base.port
      || !ws.pathname.startsWith('/devtools/browser/')
      || ws.username
      || ws.password
      || ws.search
      || ws.hash
    ) {
      throw new Error('CDP websocket endpoint is not the managed loopback browser');
    }
    return ws.toString();
  } finally {
    clearTimeout(timer);
  }
}

async function isCdpReachable(cdpHttpUrl: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 250);
  try {
    const response = await fetch(`${cdpHttpUrl.replace(/\/$/, '')}/json/version`, {
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const MAX_TRACKED_AUTH_ATTEMPTS = 512;

const CDP_GONE_CONFIRM_WINDOW_MS = 1_500;
const CDP_GONE_PROBE_INTERVAL_MS = 100;
const CDP_PORT_FREE_WAIT_MS = 3_000;

async function confirmNoManagedChromeProcess(cdpHttpUrl: string): Promise<boolean> {
  return !(await isCdpPortListening(cdpHttpUrl));
}

export function commandLineHasExactArgument(commandLine: string, argument: string): boolean {
  let offset = commandLine.indexOf(argument);
  while (offset >= 0) {
    const before = offset === 0 ? '' : commandLine[offset - 1];
    const after = commandLine[offset + argument.length] ?? '';
    if ((!before || /[\s"']/.test(before)) && (!after || /[\s"']/.test(after))) return true;
    offset = commandLine.indexOf(argument, offset + 1);
  }
  return false;
}

export function commandLineHasArgumentValue(
  commandLine: string,
  key: string,
  value: string,
): boolean {
  const marker = `${key}=`;
  let offset = commandLine.indexOf(marker);
  while (offset >= 0) {
    const before = offset === 0 ? '' : commandLine[offset - 1];
    const rest = commandLine.slice(offset + marker.length);
    const isDelimited = (end: number): boolean => {
      const after = rest[end] ?? '';
      return after === '' || /[\s"']/.test(after);
    };
    const quoted = [`"${value}"`, `'${value}'`].some((form) =>
      rest.startsWith(form) && isDelimited(form.length));
    const bare = rest.startsWith(value) && isDelimited(value.length);
    if ((!before || /[\s"']/.test(before)) && (quoted || bare)) return true;
    offset = commandLine.indexOf(marker, offset + 1);
  }
  return false;
}

export type ManagedChromeCommandRunner = (
  file: string,
  args: string[],
  options: { encoding: 'utf8'; timeout: number; windowsHide: boolean; maxBuffer: number },
) => Promise<{ stdout: string }>;

export type WindowsChromeNativeProbe = Pick<
  Win32NativeProbe,
  'listLoopbackTcpListenerPids' | 'readProcessLaunchInfo' | 'readProcessCreationTimeMs'
>;

type WindowsProcessQueryResult =
  | { status: 'ok'; stdout: string }
  | { status: 'empty' }
  | { status: 'indeterminate'; reason: string };

async function queryWindowsProcessDetailed(
  pid: number,
  output: string,
  timeout: number,
  runCommand: ManagedChromeCommandRunner,
): Promise<WindowsProcessQueryResult> {
  if (!Number.isSafeInteger(pid) || pid <= 4 || pid === process.pid) return { status: 'empty' };
  if (timeout <= 0) return { status: 'indeterminate', reason: 'timeout' };
  try {
    const powershell = `${process.env.SystemRoot ?? 'C:\\Windows'}`
      + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const { stdout } = await runCommand(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
          + `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop; `
          + output,
      ],
      { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 64 * 1024 },
    );
    const text = stdout.trim();
    return text === '' ? { status: 'empty' } : { status: 'ok', stdout: text };
  } catch {
    return { status: 'indeterminate', reason: 'command-failed' };
  }
}

export async function readWindowsProcessCommandLine(
  pid: number,
  runCommand?: ManagedChromeCommandRunner,
): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 4 || pid === process.pid) return null;
  if (!runCommand && process.platform === 'win32') {
    const native = readWin32ProcessIdentityNative(pid);
    if (native.status === 'ok') return native.commandLine;
    if (native.status === 'missing') return null;
  }
  const result = await queryWindowsProcessDetailed(
    pid,
    'if ($p) { [string]$p.CommandLine }',
    5_000,
    runCommand ?? execFileAsync,
  );
  return result.status === 'ok' ? result.stdout : null;
}

type WindowsChromeTarget = {
  cdpPort: number;
  userDataDir: string;
  executablePath?: string;
  launchedAt?: number;
};

type WindowsListener = NonNullable<Awaited<ReturnType<WindowsChromeProcessControl['find']>>>;

export type ManagedWindowsChromeListenerProbeResult =
  | { status: 'found'; listener: WindowsListener }
  | { status: 'not-found' }
  | { status: 'indeterminate'; reason: string };

export type ManagedWindowsChromeListenerDeps = {
  findPortOwners?: typeof findPortOwnerPids;
  runCommand?: ManagedChromeCommandRunner;
  nativeProbe?: WindowsChromeNativeProbe;
};

export async function probeManagedWindowsChromeListener(
  target: WindowsChromeTarget,
  timeoutMs: number,
  deps: ManagedWindowsChromeListenerDeps = {},
): Promise<ManagedWindowsChromeListenerProbeResult> {
  const deadline = Date.now() + timeoutMs;
  const findPortOwners = deps.findPortOwners ?? findPortOwnerPids;
  const useNativePortProbe = Boolean(deps.nativeProbe) || !deps.findPortOwners;
  const useNativeProcessProbe = Boolean(deps.nativeProbe) || !deps.runCommand;
  const readPids = async (): Promise<
    | { status: 'ok'; pids: number[] }
    | { status: 'indeterminate'; reason: string }
  > => {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { status: 'indeterminate', reason: 'timeout' };
    if (useNativePortProbe) {
      const nativePids = deps.nativeProbe
        ? deps.nativeProbe.listLoopbackTcpListenerPids(target.cdpPort)
        : listWin32LoopbackTcpListenerPidsNative(target.cdpPort);
      if (nativePids !== null) return { status: 'ok', pids: nativePids };
    }
    try {
      const pids = await findPortOwners(target.cdpPort, {
        includeAllLoopbackListeners: true,
        timeoutMs: remainingMs,
      });
      if (pids.length === 0 && Date.now() >= deadline) {
        return { status: 'indeterminate', reason: 'port-probe-timeout' };
      }
      return { status: 'ok', pids };
    } catch {
      return { status: 'indeterminate', reason: 'port-probe-failed' };
    }
  };

  try {
    const initial = await readPids();
    if (initial.status !== 'ok') return initial;
    if (initial.pids.length !== 1) return { status: 'not-found' };
    const [pid] = initial.pids;
    if (!Number.isSafeInteger(pid) || pid <= 4 || pid === process.pid) {
      return { status: 'not-found' };
    }

    let commandLine: string | undefined;
    let executablePath: string | undefined;
    let creationTime: number | undefined;

    if (useNativeProcessProbe) {
      const nativeInfo = deps.nativeProbe
        ? deps.nativeProbe.readProcessLaunchInfo(pid)
        : readWin32ProcessLaunchInfoNative(pid);
      if (nativeInfo.status === 'missing') return { status: 'not-found' };
      if (nativeInfo.status === 'ok') {
        if (nativeInfo.sessionId !== nativeInfo.currentSessionId) {
          return { status: 'not-found' };
        }
        commandLine = nativeInfo.commandLine;
        executablePath = nativeInfo.executablePath;
        creationTime = nativeInfo.createdAtMs;
      }
    }

    if (commandLine === undefined || executablePath === undefined || creationTime === undefined) {
      const query = await queryWindowsProcessDetailed(
        pid,
        'if ($p -and $p.CreationDate -and $p.SessionId -eq (Get-Process -Id $PID -ErrorAction Stop).SessionId) { '
          + '@{commandLine=$p.CommandLine; executablePath=$p.ExecutablePath; '
          + 'createdAt=$p.CreationDate.ToUniversalTime().ToString("o")} | ConvertTo-Json -Compress }',
        Math.min(5_000, deadline - Date.now()),
        deps.runCommand ?? execFileAsync,
      );
      if (query.status === 'indeterminate') return query;
      if (query.status === 'empty') return { status: 'not-found' };
      const parsed = JSON.parse(query.stdout) as Record<string, unknown>;
      if (
        typeof parsed.commandLine !== 'string'
        || typeof parsed.executablePath !== 'string'
        || typeof parsed.createdAt !== 'string'
      ) {
        return { status: 'not-found' };
      }
      commandLine = parsed.commandLine;
      executablePath = parsed.executablePath;
      creationTime = Date.parse(parsed.createdAt);
    }

    if (!Number.isFinite(creationTime) || creationTime <= 0 || creationTime < (target.launchedAt ?? 0)) {
      return { status: 'not-found' };
    }

    const normalizedExecutable = normalizeWin32ExecutablePath(executablePath);
    const knownExecutable = target.executablePath
      ? normalizedExecutable === normalizeWin32ExecutablePath(target.executablePath)
      : /^(?:chrome|chromium|msedge|brave)\.exe$/.test(windowsPath.basename(normalizedExecutable));
    if (!knownExecutable) return { status: 'not-found' };

    const args = splitWindowsCommandLine(commandLine).slice(1);
    const exactArg = (name: string, value: string) => {
      const matches = args.filter((arg) => arg === name || arg.startsWith(name + '='));
      return matches.length === 1 && matches[0] === name + '=' + value;
    };
    if (!exactArg('--user-data-dir', target.userDataDir)
      || !exactArg('--remote-debugging-port', String(target.cdpPort))
      || args.some((arg) => arg === '--type' || arg.startsWith('--type='))) {
      return { status: 'not-found' };
    }

    const current = await readPids();
    if (current.status !== 'ok') return current;
    if (Date.now() >= deadline) return { status: 'indeterminate', reason: 'timeout' };
    return current.pids.length === 1 && current.pids[0] === pid
      ? { status: 'found', listener: { pid, createdAt: creationTime } }
      : { status: 'not-found' };
  } catch {
    return { status: 'not-found' };
  }
}

export async function findManagedWindowsChromeListener(
  target: WindowsChromeTarget,
  timeoutMs: number,
  deps: ManagedWindowsChromeListenerDeps = {},
): Promise<WindowsListener | null> {
  const result = await probeManagedWindowsChromeListener(target, timeoutMs, deps);
  return result.status === 'found' ? result.listener : null;
}

async function verifyWindowsListener(
  target: WindowsChromeTarget,
  listener: WindowsListener,
  deps: ManagedWindowsChromeListenerDeps = {},
): Promise<boolean> {
  const current = await probeManagedWindowsChromeListener(target, 5_000, deps);
  return current.status === 'found'
    && current.listener.pid === listener.pid
    && current.listener.createdAt === listener.createdAt;
}

export function createWindowsChromeProcessControl(
  deps: ManagedWindowsChromeListenerDeps & {
    closeAdoptedBrowser?: typeof closeAdoptedManagedBrowser;
    isPortListening?: typeof isCdpPortListening;
    sleep?: (ms: number) => Promise<void>;
    exitWaitMs?: number;
  } = {},
): WindowsChromeProcessControl {
  const closeAdopted = deps.closeAdoptedBrowser ?? closeAdoptedManagedBrowser;
  const checkPortListening = deps.isPortListening ?? isCdpPortListening;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const exitWaitMs = deps.exitWaitMs ?? CDP_PORT_FREE_WAIT_MS;
  return {
    async find(launch, timeoutMs) {
      const result = await probeManagedWindowsChromeListener(launch, timeoutMs, deps);
      if (result.status === 'found') return result.listener;
      if (result.status === 'indeterminate') {
        throw new ManagedChromeVerificationError('', result.reason);
      }
      return null;
    },
    async close(launch, listener) {
      const probe = await probeManagedWindowsChromeListener(launch, 5_000, deps);
      if (probe.status === 'indeterminate') return false;
      const owned = probe.status === 'found'
        && probe.listener.pid === listener.pid
        && probe.listener.createdAt === listener.createdAt;
      const closed = owned
        ? await closeAdopted(
          launch.cdpUrl,
          launch.userDataDir,
          () => verifyWindowsListener(launch, listener, deps),
        )
        : !(await checkPortListening(launch.cdpUrl));
      if (!closed) return false;

      const deadline = Date.now() + exitWaitMs;
      const useNativeExitProbe = Boolean(deps.nativeProbe) || !deps.runCommand;
      while (Date.now() < deadline) {
        if (useNativeExitProbe) {
          const nativeTime = deps.nativeProbe
            ? deps.nativeProbe.readProcessCreationTimeMs(listener.pid)
            : readWin32ProcessCreationTimeMsNative(listener.pid);
          if (nativeTime.status === 'missing') return true;
          if (nativeTime.status === 'ok') {
            if (nativeTime.createdAtMs !== listener.createdAt) return true;
            await sleep(CDP_GONE_PROBE_INTERVAL_MS);
            continue;
          }
        }
        const query = await queryWindowsProcessDetailed(
          listener.pid,
          'if (!$p) { "gone" } elseif ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") }',
          deadline - Date.now(),
          deps.runCommand ?? execFileAsync,
        );
        if (query.status !== 'ok') return false;
        if (query.stdout === 'gone') return true;
        const creationTime = Date.parse(query.stdout);
        if (!Number.isFinite(creationTime)) return false;
        if (creationTime !== listener.createdAt) return true;
        await sleep(CDP_GONE_PROBE_INTERVAL_MS);
      }
      return false;
    },
  };
}

export const windowsChromeProcessControl: WindowsChromeProcessControl = createWindowsChromeProcessControl();

async function isManagedChromeProcess(params: {
  pid: number;
  cdpPort: number;
  userDataDir: string;
}): Promise<boolean> {
  if (process.platform !== 'win32') {
    return pidIsManagedChromeForProfile(params);
  }
  const commandLine = await readWindowsProcessCommandLine(params.pid);
  if (!commandLine) return false;
  return commandLineHasArgumentValue(commandLine, '--user-data-dir', params.userDataDir)
    && commandLineHasArgumentValue(commandLine, '--remote-debugging-port', String(params.cdpPort));
}

async function isCdpPortListening(cdpHttpUrl: string): Promise<boolean> {
  let target: URL;
  try {
    target = new URL(cdpHttpUrl);
  } catch {
    return false;
  }
  const port = Number(target.port || 80);
  const host = target.hostname.replace(/^\[|\]$/g, '');
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (listening: boolean) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { }
      resolve(listening);
    };
    const socket = createConnection({ port, host });
    socket.setTimeout(1_000);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function confirmCdpGone(cdpHttpUrl: string): Promise<boolean> {
  const deadline = Date.now() + COMMAND_TIMEOUT_MS;
  let unreachableSince: number | undefined;
  while (Date.now() < deadline) {
    if (await isCdpReachable(cdpHttpUrl)) {
      unreachableSince = undefined;
    } else {
      unreachableSince ??= Date.now();
      if (Date.now() - unreachableSince >= CDP_GONE_CONFIRM_WINDOW_MS) {
        return await confirmNoManagedChromeProcess(cdpHttpUrl);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, CDP_GONE_PROBE_INTERVAL_MS));
  }
  return false;
}

export async function isManagedBrowserGone(cdpHttpUrl: string): Promise<boolean> {
  return await confirmCdpGone(cdpHttpUrl);
}

export async function waitForCdpPortFree(
  cdpHttpUrl: string,
  options?: {
    probe?: () => Promise<boolean>;
    deadlineMs?: number;
    intervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<boolean> {
  const probe = options?.probe ?? (async () => await isCdpPortListening(cdpHttpUrl));
  const deadlineMs = options?.deadlineMs ?? CDP_PORT_FREE_WAIT_MS;
  const intervalMs = options?.intervalMs ?? CDP_GONE_PROBE_INTERVAL_MS;
  const sleep = options?.sleep
    ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    if (!(await probe())) return true;
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

export async function terminateManagedChromePortOwner(params: {
  cdpHttpUrl: string;
  cdpPort: number;
  userDataDir: string;
  logger?: { warn: (message: string, meta?: Record<string, unknown>) => void };
}): Promise<boolean> {
  const reclaimLogger = {
    info: (message: string, meta?: Record<string, unknown>) => params.logger?.warn(message, meta),
    warn: (message: string, meta?: Record<string, unknown>) => params.logger?.warn(message, meta),
  };
  if (process.platform === 'win32') {
    const owner = await findManagedWindowsChromeListener(params, 5_000);
    if (owner && await verifyWindowsListener(params, owner)) {
      await killPortOwner(owner.pid, reclaimLogger);
    }
    return await waitForCdpPortFree(params.cdpHttpUrl);
  }
  for (const owner of await findPortOwnerPids(params.cdpPort)) {
    if (!(await isManagedChromeProcess({
      pid: owner,
      cdpPort: params.cdpPort,
      userDataDir: params.userDataDir,
    }))) {
      params.logger?.warn('skipping CDP port owner: not the managed browser', { pid: owner });
      continue;
    }
    await killPortOwner(owner, reclaimLogger);
  }
  return await waitForCdpPortFree(params.cdpHttpUrl);
}

export async function readCdpBrowserCommandLine(cdpHttpUrl: string): Promise<string | null> {
  let wsUrl: string;
  try {
    wsUrl = await fetchBrowserWebSocketUrl(cdpHttpUrl);
  } catch {
    return null;
  }
  const socket = new WebSocket(wsUrl, { handshakeTimeout: COMMAND_TIMEOUT_MS });
  const commandLine = await new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), COMMAND_TIMEOUT_MS);
    const finish = (value: string | null) => {
      clearTimeout(timer);
      resolve(value);
    };
    socket.once('open', () => {
      socket.send(JSON.stringify({ id: 1, method: 'SystemInfo.getInfo' }), (error) => {
        if (error) finish(null);
      });
    });
    socket.on('message', (data) => {
      try {
        const message = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)) as CdpResponse;
        if (message.id !== 1) return;
        const value = (message.result as { commandLine?: unknown } | undefined)?.commandLine;
        finish(typeof value === 'string' ? value : null);
      } catch {
      }
    });
    socket.once('close', () => finish(null));
    socket.once('error', () => finish(null));
  });
  try { socket.close(); } catch { }
  return commandLine;
}

export async function closeAdoptedManagedBrowser(
  cdpHttpUrl: string,
  expectedUserDataDir: string,
  verifyOwner?: () => Promise<boolean>,
): Promise<boolean> {
  let wsUrl: string;
  try {
    wsUrl = await fetchBrowserWebSocketUrl(cdpHttpUrl);
  } catch {
    return await confirmCdpGone(cdpHttpUrl);
  }

  const expectedCdpPort = new URL(cdpHttpUrl).port || '80';
  if (process.platform === 'win32' && !verifyOwner) {
    const target = { cdpPort: Number(expectedCdpPort), userDataDir: expectedUserDataDir };
    const listener = await findManagedWindowsChromeListener(target, 5_000);
    if (!listener) return await confirmCdpGone(cdpHttpUrl);
    verifyOwner = () => verifyWindowsListener(target, listener);
  }
  const socket = new WebSocket(wsUrl, { handshakeTimeout: COMMAND_TIMEOUT_MS });
  let commandSent = false;
  const closeRequested = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      try { socket.terminate(); } catch { }
      resolve(false);
    }, COMMAND_TIMEOUT_MS);
    const finish = (value: boolean) => {
      clearTimeout(timer);
      resolve(value);
    };
    socket.once('open', () => {
      socket.send(JSON.stringify({ id: 1, method: 'SystemInfo.getInfo' }), (error) => {
        if (error) finish(false);
      });
    });
    socket.on('message', async (data) => {
      try {
        const message = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)) as CdpResponse;
        if (message.id === 1 && !commandSent) {
          const commandLine = (message.result as { commandLine?: unknown } | undefined)?.commandLine;
          const owned = typeof commandLine === 'string'
            && commandLineHasArgumentValue(commandLine, '--remote-debugging-port', expectedCdpPort)
            && commandLineHasArgumentValue(commandLine, '--user-data-dir', expectedUserDataDir);
          if (!owned || (verifyOwner && !(await verifyOwner())) || socket.readyState !== WebSocket.OPEN) {
            finish(false);
            return;
          }
          if (commandSent) return;
          commandSent = true;
          socket.send(JSON.stringify({ id: 2, method: 'Browser.close' }), (error) => {
            if (error) finish(false);
          });
        } else if (message.id === 2) {
          finish(!message.error);
        }
      } catch {
      }
    });
    socket.once('close', () => finish(commandSent));
    socket.once('error', () => finish(false));
  });
  const requested = await closeRequested;
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    try { socket.close(); } catch { }
  }
  if (!requested) return false;

  return await confirmCdpGone(cdpHttpUrl);
}

export class BrowserProxyAuthCoordinator {
  private socket: WebSocket | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly authAttempts = new Map<string, number>();
  private readonly sessions = new Set<string>();
  private readonly targetSetups = new Map<string, Promise<void>>();
  private readonly workerClosures = new Map<string, Promise<void>>();
  private readonly sessionTargets = new Map<string, string | undefined>();
  private readonly eventTasks = new Set<Promise<void>>();
  private ready = false;
  private verificationRetryDelay: Promise<void> | undefined;
  private closing = false;
  private failed = false;
  private cdpHttpUrl: string | undefined;
  private teardown: Promise<void> | undefined;
  private stopWatchingOwnership: (() => void) | undefined;
  private ownershipFailure: ManagedChromeOwnershipError | undefined;

  constructor(
    private readonly route: BrowserProxyRoute,
    private readonly logger: { warn(message: string, ...args: unknown[]): void },
    private readonly onFailure: (error?: ManagedChromeOwnershipError) => void = () => {},
    private readonly lookupFn?: LookupFn,
    private readonly managedUserDataDir?: string,
    private readonly windowsHandoff?: WindowsChromeProxyGuard,
  ) {}

  private get hasCredentials(): boolean {
    return this.route.username !== undefined || this.route.password !== undefined;
  }

  async start(cdpHttpUrl: string): Promise<void> {
    if (this.route.mode !== 'proxied') return;
    this.cdpHttpUrl = cdpHttpUrl;
    if (this.windowsHandoff) {
      this.stopWatchingOwnership = this.windowsHandoff.onRevoked?.(error => this.revokeOwnership(error));
      await this.assertProxyOwnership();
    }
    let wsUrl: string;
    try {
      wsUrl = await fetchBrowserWebSocketUrl(cdpHttpUrl);
    } catch {
      throw this.ownershipFailure ?? new Error('proxy authentication setup could not reach the managed browser');
    }
    if (this.closing) throw this.ownershipFailure ?? new Error('proxy authentication channel is closed');

    const socket = new WebSocket(wsUrl, { handshakeTimeout: COMMAND_TIMEOUT_MS });
    this.socket = socket;
    socket.on('message', (data) => this.handleMessage(data));
    socket.on('error', (error) => {
      if (!this.closing) {
        this.logger.warn('browser proxy authentication channel failed', { error: String(error) });
        this.rejectPending(new Error('proxy authentication channel failed'));
        void this.beginTeardown();
      }
    });
    socket.on('close', () => {
      if (!this.closing) {
        this.rejectPending(new Error('proxy authentication channel closed'));
        void this.beginTeardown();
      }
    });
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(this.ownershipFailure ?? new Error('proxy authentication channel could not open'));
      };
      const onClose = () => {
        cleanup();
        reject(this.ownershipFailure ?? new Error('proxy authentication channel closed before setup'));
      };
      const cleanup = () => {
        socket.off('open', onOpen);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
      socket.once('close', onClose);
    });

    if (this.windowsHandoff) await this.assertProxyOwnership();
    await this.command('Target.setDiscoverTargets', { discover: true });
    await this.command('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    const targets = await this.command('Target.getTargets') as {
      targetInfos?: Array<{ targetId?: string; type?: string }>;
    };
    for (const target of targets.targetInfos ?? []) {
      if (target.targetId && isNetworkCapableTargetType(target.type)) {
        try {
          await this.attach(target.targetId);
        } catch (error) {
          if (!isWorkerTargetType(target.type)) throw error;
          this.logger.warn('browser proxy authentication could not prepare a new browser target');
          await this.closeWorkerTarget(target.targetId);
        }
      }
    }
    await this.command('Target.getTargets');
    await this.drainEventTasks();
    if (this.ownershipFailure) throw this.ownershipFailure;
    if (this.failed || this.closing) throw new Error('proxy authentication setup failed');
    this.ready = true;
  }

  async dispose(): Promise<void> {
    const teardown = this.teardown;
    this.teardown = undefined;
    if (teardown) await teardown.catch(() => undefined);
    this.closeConnection();
  }

  private closeConnection(): void {
    if (this.closing) return;
    this.closing = true;
    this.stopWatchingOwnership?.();
    this.stopWatchingOwnership = undefined;
    this.rejectPending(this.ownershipFailure ?? new Error('proxy authentication channel closed'));
    const socket = this.socket;
    this.socket = undefined;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      try {
        socket.close();
      } catch {
      }
    }
    this.sessions.clear();
    this.authAttempts.clear();
    this.targetSetups.clear();
    this.workerClosures.clear();
    this.sessionTargets.clear();
    this.eventTasks.clear();
  }

  private revokeOwnership(error?: ManagedChromeOwnershipError): void {
    if (this.closing) return;
    this.ownershipFailure = error;
    this.closeConnection();
    if (error) this.onFailure(error);
  }

  private async assertProxyOwnership(): Promise<void> {
    try {
      await this.windowsHandoff?.assertOwnership();
    } catch (error) {
      if (error instanceof ManagedChromeOwnershipError) this.revokeOwnership(error);
      throw error;
    }
  }

  private closeWorkerTarget(targetId: string): Promise<void> {
    const inFlight = this.workerClosures.get(targetId);
    if (inFlight) return inFlight;
    const closing = (async () => {
      try {
        await this.command('Target.closeTarget', { targetId });
      } catch (error) {
        const targets = await this.command('Target.getTargets') as {
          targetInfos?: Array<{ targetId?: string }>;
        };
        if ((targets.targetInfos ?? []).some((info) => info.targetId === targetId)) throw error;
      }
    })().finally(() => {
      if (this.workerClosures.get(targetId) === closing) this.workerClosures.delete(targetId);
    });
    this.workerClosures.set(targetId, closing);
    return closing;
  }

  private async attach(targetId: string): Promise<void> {
    const existing = this.targetSetups.get(targetId);
    if (existing) return existing;
    let result: { sessionId?: string };
    try {
      result = await this.command('Target.attachToTarget', { targetId, flatten: true }) as {
        sessionId?: string;
      };
    } catch (error) {
      const targets = await this.command('Target.getTargets') as {
        targetInfos?: Array<{ targetId?: string; type?: string }>;
      };
      await this.drainEventTasks();
      const autoAttached = this.targetSetups.get(targetId);
      if (autoAttached) {
        await autoAttached;
        return;
      }
      const stillLive = (targets.targetInfos ?? []).some(
        (target) => target.targetId === targetId && isNetworkCapableTargetType(target.type),
      );
      if (stillLive) throw error;
      return;
    }
    if (result.sessionId) await this.setupTarget(targetId, result.sessionId);
  }

  private setupTarget(targetId: string, sessionId: string): Promise<void> {
    const existing = this.targetSetups.get(targetId);
    if (existing) return existing;
    const setup = (async () => {
      this.sessionTargets.set(sessionId, targetId);
      await this.enableFetch(sessionId);
      await this.command('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      }, sessionId);
      await this.command('Runtime.runIfWaitingForDebugger', {}, sessionId);
    })();
    this.targetSetups.set(targetId, setup);
    setup.catch(() => {
      if (this.targetSetups.get(targetId) === setup) this.targetSetups.delete(targetId);
      this.sessionTargets.delete(sessionId);
    });
    return setup;
  }

  private async enableFetch(sessionId: string): Promise<void> {
    if (this.sessions.has(sessionId)) return;
    this.sessions.add(sessionId);
    try {
      await this.command('Fetch.enable', { handleAuthRequests: this.hasCredentials }, sessionId);
    } catch (error) {
      this.sessions.delete(sessionId);
      throw error;
    }
  }

  private handleMessage(data: WebSocket.RawData): void {
    if (this.closing) return;
    let message: CdpResponse;
    try {
      message = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)) as CdpResponse;
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error?.message) pending.reject(new Error('CDP proxy authentication command failed'));
      else pending.resolve(message.result);
      return;
    }
    const task = this.handleEvent(message);
    this.eventTasks.add(task);
    void task.finally(() => this.eventTasks.delete(task)).catch(() => {});
  }

  private async handleEvent(message: CdpResponse): Promise<void> {
    const params = message.params ?? {};
    if (message.method === 'Target.attachedToTarget') {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
      const targetInfo = params.targetInfo as { targetId?: string; type?: string } | undefined;
      if (sessionId) {
        try {
          if (isNetworkCapableTargetType(targetInfo?.type) && targetInfo?.targetId) {
            await this.setupTarget(targetInfo.targetId, sessionId);
          } else {
            this.sessionTargets.set(sessionId, undefined);
            try {
              await this.command('Runtime.runIfWaitingForDebugger', {}, sessionId);
            } finally {
              this.sessionTargets.delete(sessionId);
            }
          }
        } catch {
          if (this.closing) return;
          this.logger.warn('browser proxy authentication could not prepare a new browser target');
          if (isWorkerTargetType(targetInfo?.type) && targetInfo?.targetId) {
            try {
              await this.closeWorkerTarget(targetInfo.targetId);
              return;
            } catch {
            }
          }
          await this.beginTeardown();
        }
      }
      return;
    }
    if (message.method === 'Target.detachedFromTarget') {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
      if (sessionId) {
        this.sessions.delete(sessionId);
        const targetId = this.sessionTargets.get(sessionId);
        this.sessionTargets.delete(sessionId);
        if (targetId) this.targetSetups.delete(targetId);
        for (const key of this.authAttempts.keys()) {
          if (key.startsWith(`${sessionId}:`)) this.authAttempts.delete(key);
        }
      }
      return;
    }
    if (message.method === 'Fetch.requestPaused') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : undefined;
      if (requestId && message.sessionId) {
        const sessionId = message.sessionId;
        const request = params.request as { url?: unknown } | undefined;
        const requestUrl = typeof request?.url === 'string' ? request.url : '';
        await this.respondToFetch(sessionId, async () => {
          const allowed = await isBrowserProxyRequestUrlAllowedAsync(requestUrl, this.route, {
            ...(this.lookupFn ? { lookupFn: this.lookupFn } : {}),
          });
          return allowed
            ? this.command('Fetch.continueRequest', { requestId }, sessionId)
            : this.command('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId);
        });
      }
      return;
    }
    if (message.method === 'Fetch.authRequired') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : undefined;
      const challenge = params.authChallenge as { source?: string } | undefined;
      if (!requestId || !message.sessionId) return;
      const attemptKey = `${message.sessionId}:${requestId}`;
      const attempts = (this.authAttempts.get(attemptKey) ?? 0) + 1;
      this.authAttempts.set(attemptKey, attempts);
      this.evictOldestAuthAttempts();
      const response = challenge?.source !== 'Proxy'
        ? 'Default'
        : this.hasCredentials && attempts === 1
          ? 'ProvideCredentials'
          : 'CancelAuth';
      const sessionId = message.sessionId;
      await this.respondToFetch(sessionId, () => this.command(
        'Fetch.continueWithAuth',
        {
          requestId,
          authChallengeResponse: {
            response,
            ...(response === 'ProvideCredentials'
              ? { username: this.route.username ?? '', password: this.route.password ?? '' }
              : {}),
          },
        },
        sessionId,
      ));
      if (response !== 'ProvideCredentials') this.authAttempts.delete(attemptKey);
    }
  }

  private async respondToFetch(sessionId: string, respond: () => Promise<unknown>): Promise<void> {
    if (this.closing || this.failed || !this.sessions.has(sessionId)) return;
    try {
      await respond();
    } catch (error) {
      if (!(error instanceof ManagedChromeVerificationError) || !this.windowsHandoff
        || this.windowsHandoff.isRevoked()) return;
      void this.waitForVerificationRetry().then(() => this.respondToFetch(sessionId, respond));
    }
  }

  private waitForVerificationRetry(): Promise<void> {
    this.verificationRetryDelay ??= new Promise<void>((resolve) => {
      setTimeout(() => {
        this.verificationRetryDelay = undefined;
        resolve();
      }, 250);
    });
    return this.verificationRetryDelay;
  }

  private canSetupTarget(sessionId: string): boolean {
    return !this.closing && !this.failed && this.sessionTargets.has(sessionId) && !this.windowsHandoff?.isRevoked();
  }

  private async verifyTargetSetup(sessionId: string): Promise<boolean> {
    const deadline = Date.now() + COMMAND_TIMEOUT_MS;
    while (this.canSetupTarget(sessionId)) {
      try {
        await this.assertProxyOwnership();
        return true;
      } catch (error) {
        if (!(error instanceof ManagedChromeVerificationError)) throw error;
        if (!this.canSetupTarget(sessionId)) return false;
        if (!this.ready && Date.now() >= deadline) {
          this.closeConnection();
          throw error;
        }
        await this.waitForVerificationRetry();
      }
    }
    return false;
  }

  private evictOldestAuthAttempts(): void {
    while (this.authAttempts.size > MAX_TRACKED_AUTH_ATTEMPTS) {
      const oldest = this.authAttempts.keys().next();
      if (oldest.done) return;
      this.authAttempts.delete(oldest.value);
    }
  }

  private beginTeardown(): Promise<void> {
    this.teardown ??= this.failClosed();
    return this.teardown;
  }

  private async failClosed(): Promise<void> {
    if (this.failed || this.closing) return;
    this.failed = true;
    this.onFailure();
    if (this.windowsHandoff) {
      await this.windowsHandoff.close().catch(() => false);
      return;
    }
    await this.command('Browser.close').catch(() => {});
    await this.closeBrowserWithoutOwnSocket();
  }

  private async closeBrowserWithoutOwnSocket(): Promise<void> {
    const cdpHttpUrl = this.cdpHttpUrl;
    const expectedUserDataDir = this.managedUserDataDir;
    if (!cdpHttpUrl || !expectedUserDataDir) return;
    let closed = false;
    try {
      closed = await closeAdoptedManagedBrowser(cdpHttpUrl, expectedUserDataDir);
    } catch {
      closed = false;
    }
    if (closed) return;
    await this.terminateManagedChromeProcess(expectedUserDataDir);
  }

  private async terminateManagedChromeProcess(managedUserDataDir: string): Promise<void> {
    if (this.closing) return;
    const cdpPort = Number(new URL(this.cdpHttpUrl ?? 'http://127.0.0.1:18800').port || 80);
    const pid = readManagedProfileOwnerPid(managedUserDataDir);
    if (pid === null) {
      const gone = await terminateManagedChromePortOwner({
        cdpHttpUrl: this.cdpHttpUrl ?? 'http://127.0.0.1:18800',
        cdpPort,
        userDataDir: managedUserDataDir,
        logger: this.logger,
      });
      if (!gone) {
        this.logger.warn(
          'managed browser survived proxy-guard teardown; route stays blocked until a verified stop',
        );
      }
      return;
    }
    const lockedPidIsOurs = async (): Promise<boolean> => managedProfilePidOwnsCdpPort(pid, cdpPort)
      && await isManagedChromeProcess({ pid, cdpPort, userDataDir: managedUserDataDir });
    if (!(await lockedPidIsOurs())) {
      this.logger.warn(
        'skipping managed browser termination: locked PID is not the managed browser',
      );
      return;
    }
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (!(await lockedPidIsOurs())) return;
      try {
        process.kill(pid, signal);
      } catch {
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (readManagedProfileOwnerPid(managedUserDataDir) !== null) {
      this.logger.warn(
        'managed browser survived proxy-guard teardown; route stays blocked until a verified stop',
      );
    }
  }

  private async drainEventTasks(): Promise<void> {
    await Promise.allSettled([...this.eventTasks]);
  }

  private async command(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    const socket = this.socket;
    if (socket && this.windowsHandoff) {
      if (sessionId && (method === 'Fetch.enable' || method === 'Target.setAutoAttach'
        || method === 'Runtime.runIfWaitingForDebugger')) {
        if (!await this.verifyTargetSetup(sessionId) || !this.canSetupTarget(sessionId)) return;
      } else {
        await this.assertProxyOwnership();
      }
    }
    if (sessionId && method.startsWith('Fetch.') && method !== 'Fetch.enable'
      && (this.failed || !this.sessions.has(sessionId))) return;
    if (!socket || this.socket !== socket || socket.readyState !== WebSocket.OPEN
      || this.closing || this.windowsHandoff?.isRevoked()) {
      throw this.ownershipFailure ?? new Error('proxy authentication channel is not open');
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('proxy authentication command timed out'));
      }, COMMAND_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('proxy authentication command failed'));
      }
    });
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}
