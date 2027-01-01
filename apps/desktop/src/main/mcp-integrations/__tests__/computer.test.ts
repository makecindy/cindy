import { EventEmitter, once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { linuxDesktopIdentity } from '../../linuxPasswordStore.js';
import path from 'node:path';
import os from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { app, powerMonitor } from 'electron';
import { PassThrough } from 'node:stream';
import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { decodeComputerRpcError, encodeComputerRpcError } from '../computer-contract.js';
import { COMPUTER_TOOLS, createComputerMcpServer } from '@cindy/mcps/computer';
import { readForRecovery } from '../../../../../../packages/lizi-mcps/src/computer/recovery';
import { HumanDesktopInput, HUMAN_INPUT_QUIET_MS } from '../../remote-desktop/inputOwnership';
import * as inputOwnership from '../../remote-desktop/inputOwnership';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { runPluginHostToolCall } from '../hostToolCaller.js';
import { readComputerStatusForSettings } from '../../maker-ipc/computerStatusHandler.js';
import { isSecureInputTarget } from '../../input-handoff/macDriver.js';
import { probeWindowsInputTarget } from '../windowsSecureInput.js';
import { createComputerRuntime } from '../computer.js';
import driver086 from './fixtures/cua-driver-0.86.0.json';

vi.mock('../windowsSecureInput.js', () => ({ probeWindowsInputTarget: vi.fn() }));

const {
  existsSyncMock,
  readlinkSyncMock,
  spawnMock,
  mcpCallToolMock,
  mcpCloseMock,
  mcpConnectMock,
  mcpListToolsMock,
  transportCloseMock,
  transportCtorMock,
  resolveCuaMcpArgsMock,
  resolveDesktopOutboundProxyMock,
} = vi.hoisted(() => ({
  existsSyncMock: vi.fn(),
  readlinkSyncMock: vi.fn(),
  spawnMock: vi.fn(),
  mcpCallToolMock: vi.fn(),
  mcpCloseMock: vi.fn(),
  mcpConnectMock: vi.fn(),
  mcpListToolsMock: vi.fn(),
  transportCloseMock: vi.fn(),
  transportCtorMock: vi.fn(),
  resolveCuaMcpArgsMock: vi.fn<typeof import('../computer-mcp-args.js').resolveCuaMcpArgs>(async () => ['mcp']),
  resolveDesktopOutboundProxyMock: vi.fn(),
}));

const originalPlatform = process.platform;
const driverResolutionEnvKeys = [
  'XDT_CUA_DRIVER_PATH',
  'LOCALAPPDATA',
  'LocalAppData',
  'CUA_DRIVER_RS_HOME',
  'CUA_DRIVER_RS_INSTALL_DIR',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const;
const originalDriverResolutionEnv = new Map<string, string | undefined>(
  driverResolutionEnvKeys.map((key) => [key, process.env[key]]),
);

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

vi.mock('../../../shared/brandRegion.js', () => ({ CURRENT_CINDY_REGION: 'cn' }));

vi.mock('../../linuxPasswordStore.js', () => ({ linuxDesktopIdentity: vi.fn(() => '') }));

vi.mock('../../remote-desktop/inputHost.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../remote-desktop/inputHost.js')>(),
  resolveDesktopInputBinary: async () => 'mock-desktop-input',
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: spawnMock,
  execFile: vi.fn(),
}));

vi.mock('../computer-mcp-args.js', () => ({ resolveCuaMcpArgs: resolveCuaMcpArgsMock }));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    existsSync: existsSyncMock,
    readlinkSync: readlinkSyncMock,
  };
});

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: vi.fn().mockImplementation(() => ({
    callTool: mcpCallToolMock,
    request: (request: { params: unknown }, _schema: unknown, options: unknown) =>
      mcpCallToolMock(request.params, undefined, options),
    close: mcpCloseMock,
    connect: mcpConnectMock,
    listTools: mcpListToolsMock,
  })),
}));

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: vi.fn().mockImplementation((params) => {
    transportCtorMock(params);
    return {
      close: transportCloseMock,
      stderr: new PassThrough(),
    };
  }),
}));

vi.mock('../../maker-host/outbound-proxy-resolver.js', () => ({
  resolveDesktopOutboundProxy: resolveDesktopOutboundProxyMock,
}));

const hostTempRoot = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule('node:fs');
  const { tmpdir } = process.getBuiltinModule('node:os');
  return mkdtempSync(process.getBuiltinModule('node:path').join(tmpdir(), 'cindy-computer-test-'));
});

afterAll(() => rmSync(hostTempRoot, { recursive: true, force: true }));

const powerMonitorState = vi.hoisted(() => ({
  idleSeconds: 3600,
  idleState: 'active' as 'active' | 'idle' | 'locked' | 'unknown',
  listeners: new Map<string, () => void>(),
}));

vi.mock('electron', () => ({
  app: {
    getAppPath: () => fileURLToPath(new URL('../../../../', import.meta.url)),
    getPath: vi.fn((name: string) => (name === 'temp' ? hostTempRoot : '/Users/tester')),
  },
  powerMonitor: {
    getSystemIdleTime: () => powerMonitorState.idleSeconds,
    getSystemIdleState: () => powerMonitorState.idleState,
    on: (event: string, listener: () => void) => { powerMonitorState.listeners.set(event, listener); },
  },
}));

import {
  callComputerDriverTool,
  cancelComputerDriverPermissionGrant,
  checkComputerDriverUpdate,
  cleanupAllComputerDriverSessions,
  cleanupComputerDriverSession,
  compareSemver,
  buildCuaInstallerProxyEnv,
  extractDriverSemver,
  getCuaDriverReleaseAssetName,
  resolveCuaDriverHostArch,
  getComputerMcpDeps,
  getComputerDriverStatus,
  grantComputerDriverPermissions,
  installComputerDriver,
  listComputerWindowsForAtMention,
  pauseComputerDriverPermissionProbe,
  resumeComputerDriverPermissionProbe,
  resetComputerDriverPermissionProbeCacheForTests,
  resetAtMentionWindowCacheForTests,
  resetDesktopInputGuardStateForTests,
  seedDesktopScreenLocked,
  setPhysicalInputShielded,
  resetComputerDriverUpdateStateForTests,
  runProcessWithActivityTimeout,
  sampleInstallProcessTree,
  clearStaleCuaInstallLock,
  extractCurlOutputPath,
  installIdleTimeoutForPlatform,
  installHardTimeoutForPlatform,
  getInstallCommand,
  matchAssetSizeByFilename,
  updateComputerDriver,
  autoUpdateComputerDriver,
} from '../computer.desktop.js';

interface MockSpawnOptions {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  error?: Error;
  stdinError?: Error;
  keepOutputOpen?: boolean;
  onSpawn?: () => void;
}

const driverStdinWrites: string[] = [];

function mockDriverSpawn(options: MockSpawnOptions) {
  spawnMock.mockImplementationOnce(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
      unref: ReturnType<typeof vi.fn>;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn();
    child.unref = vi.fn();
    child.stdin.on('data', (chunk: Buffer) => {
      driverStdinWrites.push(chunk.toString('utf8'));
      if (options.stdinError) {
        child.stdin.emit('error', options.stdinError);
      }
    });

    queueMicrotask(() => {
      if (options.error) {
        child.emit('error', options.error);
        return;
      }
      if (options.stdout) child.stdout.emit('data', Buffer.from(options.stdout));
      if (options.stderr) child.stderr.emit('data', Buffer.from(options.stderr));
      child.emit('exit', options.exitCode ?? 0, null);
      if (!options.keepOutputOpen) child.emit('close', options.exitCode ?? 0, null);
    });

    options.onSpawn?.();
    return child;
  });
}

function mockNeverSettlingSpawn() {
  spawnMock.mockImplementationOnce(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
      unref: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    child.unref = vi.fn();
    return child;
  });
}

function mockProcessSnapshotSpawn(processes: Array<{
  pid: number;
  parentPid?: number;
  name: string;
  command: string;
  executable?: string;
}>) {
  if (process.platform === 'win32') {
    mockDriverSpawn({
      stdout: JSON.stringify(processes.map((processInfo) => ({
        ProcessId: processInfo.pid,
        ParentProcessId: processInfo.parentPid ?? 0,
        Name: processInfo.name,
        ExecutablePath: processInfo.executable ?? null,
        CommandLine: processInfo.command,
      }))),
    });
    return;
  }
  mockDriverSpawn({
    stdout: processes
      .map((processInfo) => (
        `${processInfo.pid} ${processInfo.parentPid ?? 0} ${processInfo.command}`
      ))
      .join('\n'),
  });
}

function mockWin32FallbackSpawn(input: {
  windows: Array<{
    windowId: number;
    pid: number;
    title: string;
    left: number;
    top: number;
    width: number;
    height: number;
    isVisible?: boolean;
    isIconic?: boolean;
    isOnScreen?: boolean;
  }>;
  processes: Array<{
    pid: number;
    name: string;
    executable?: string;
  }>;
}) {
  mockDriverSpawn({
    stdout: JSON.stringify({
      Windows: input.windows.map((windowInfo) => ({
        WindowId: windowInfo.windowId,
        ProcessId: windowInfo.pid,
        Title: windowInfo.title,
        Left: windowInfo.left,
        Top: windowInfo.top,
        Width: windowInfo.width,
        Height: windowInfo.height,
        IsVisible: windowInfo.isVisible ?? true,
        IsIconic: windowInfo.isIconic ?? false,
        IsOnScreen: windowInfo.isOnScreen ?? true,
      })),
      Processes: input.processes.map((processInfo) => ({
        ProcessId: processInfo.pid,
        Name: processInfo.name,
        ExecutablePath: processInfo.executable ?? null,
      })),
    }),
  });
}

function isWin32FallbackSpawnCall(call: unknown[]): boolean {
  return call[0] === 'powershell.exe' &&
    Array.isArray(call[1]) &&
    call[1].some((part) => typeof part === 'string' && part.includes('XdtWin32WindowSnapshot'));
}

function mockRawProcessSnapshotSpawn(stdout: string) {
  mockDriverSpawn({ stdout });
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > 1_000) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

function driverSessionGeneration(session: string, base: string): number | null {
  const prefix = `${base}-cua-`;
  if (!session.startsWith(prefix)) return null;
  const rest = session.slice(prefix.length);
  const separatorIndex = rest.lastIndexOf('-');
  if (separatorIndex < 0) return null;
  const nonce = rest.slice(0, separatorIndex);
  const generation = Number(rest.slice(separatorIndex + 1));
  if (!/^[a-f0-9]{12}$/.test(nonce) || !Number.isInteger(generation)) return null;
  return generation;
}

function expectDriverSessionGenerations(sessions: string[], base: string, generations: number[]): void {
  expect(sessions.map((session) => driverSessionGeneration(session, base))).toEqual(generations);
  const nonces = new Set(sessions.map((session) => session.slice(`${base}-cua-`.length, session.lastIndexOf('-'))));
  expect(nonces.size).toBe(1);
}

function mockWorkspaceRootExists(workspaceRoot: string): void {
  const markers = new Set([
    path.win32.normalize(path.win32.join(workspaceRoot, '.git')).toLowerCase(),
    path.win32.normalize(path.win32.join(workspaceRoot, 'pnpm-workspace.yaml')).toLowerCase(),
  ]);
  existsSyncMock.mockImplementation((candidate) => (
    markers.has(path.win32.normalize(String(candidate)).toLowerCase())
  ));
}

describe('computer mcp integration', () => {
  const runningStatus = 'Cua Driver daemon is running\r\n  socket: \\\\.\\pipe\\cua-driver\r\n  pid: 4242\r\n';
  const statusWithDetails = runningStatus + [
    '  permission mode: standard (built_in_default)',
    '  user policy: configured=false, active=false, valid=false',
    '  managed policy: configured=false, active=false, valid=false',
    '  authorization host: unavailable (unavailable)',
    '  capability manifest: configured=false, approved_at_startup=false, valid=false',
    '',
  ].join('\r\n');
  it.each([
    { scenario: 'valid status after exit', stdout: runningStatus, exitCode: 0, running: true },
    { scenario: 'status with complete diagnostics after exit', stdout: statusWithDetails, exitCode: 0, running: true },
    { scenario: 'status with incomplete diagnostics after exit', stdout: statusWithDetails.slice(0, -4), exitCode: 0, running: false },
    { scenario: 'short status after exit', stdout: 'Cua Driver daemon is running\n', exitCode: 0, running: false },
    { scenario: 'corrupt status after exit', stdout: runningStatus.replace('4242', 'broken'), exitCode: 0, running: false },
    { scenario: 'nonzero exit with running text', stdout: runningStatus, exitCode: 1, running: false },
    { scenario: 'live driver with running text', stdout: runningStatus, running: false },
    { scenario: 'version pipe held open', stdout: 'cua-driver 0.54.0\n', exitCode: 0, running: false, version: true },
  ])('handles $scenario at the original probe deadline', async ({ stdout, exitCode, running, version }) => {
    vi.useFakeTimers();
    try {
      if (!version) mockDriverSpawn({ stdout: 'cua-driver 0.54.0\n' });
      if (exitCode === undefined) {
        mockNeverSettlingSpawn();
      } else {
        mockDriverSpawn({ stdout, exitCode, keepOutputOpen: true });
      }
      const pending = readComputerStatusForSettings({ skipPermissionProbe: true }, {
        getStatus: getComputerDriverStatus,
        refreshPermissionGuide: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(0);
      const child = spawnMock.mock.results.at(-1)?.value;
      if (exitCode === undefined) child.stdout.emit('data', Buffer.from(stdout));
      await vi.advanceTimersByTimeAsync(3_000);
      const result = await pending;
      expect(result).toMatchObject({ installed: !version, daemonRunning: running });
      if (version) {
        expect(result.error).toContain('timed out after 3000ms');
      } else {
        expect(result.daemonStatus).toBe(running ? stdout.trim() : 'cua-driver timed out after 3000ms');
      }
      if (exitCode === undefined) expect(child.kill).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('requires fresh desktop evidence and yields after other input or failed capture', async () => {
    mcpListToolsMock.mockResolvedValue({ tools: COMPUTER_TOOLS.map((tool) => ({
      name: tool.name, inputSchema: { type: 'object', properties: { target: {}, capture_id: {} }, additionalProperties: true },
    })) });
    mcpCallToolMock.mockImplementation(async ({ name }) => ({ structuredContent: name === 'get_desktop_state'
      ? { capture_id: 'capture-1', screenshot_frame_valid: true } : { ok: true, effect: 'confirmed' } }));
    const context = { sessionId: 'desktop-evidence' };
    const pointer = { target: { kind: 'desktop', display_id: 'primary' }, capture_id: 'capture-1', delivery_mode: 'foreground', x: 10, y: 20 };
    powerMonitorState.idleSeconds = 3600;
    await expect(callComputerDriverTool('click', pointer, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
    await callComputerDriverTool('get_window_state', { pid: 123, window_id: 7 }, context);
    await expect(callComputerDriverTool('click', pointer, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
    await callComputerDriverTool('get_desktop_state', {}, context);
    await expect(callComputerDriverTool('click', { ...pointer, capture_id: 'older-capture' }, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
    await expect(callComputerDriverTool('click', pointer, context)).resolves.toBeDefined();
    await expect(callComputerDriverTool('click', pointer, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
    expect(mcpCallToolMock.mock.calls.find(([call]) => call.name === 'click')?.[0].arguments)
      .toMatchObject(pointer);
    const read = mcpCallToolMock.mock.calls.find(([call]) => call.name === 'get_desktop_state')?.[0].arguments;
    expect(read?.screenshot_out_file).toMatch(/get_desktop_state/);
    expect(read?.session).toBe(mcpCallToolMock.mock.calls.find(([call]) => call.name === 'click')?.[0].arguments.session);
    await callComputerDriverTool('get_desktop_state', {}, context);
    await callComputerDriverTool('launch_app', { name: 'Own app' }, context);
    await expect(callComputerDriverTool('click', pointer, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
    await callComputerDriverTool('get_desktop_state', {}, context);
    await callComputerDriverTool('launch_app', { name: 'Other app' }, { sessionId: 'other-input' });
    await expect(callComputerDriverTool('click', pointer, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
    await callComputerDriverTool('get_desktop_state', {}, context);
    mcpCallToolMock.mockImplementation(async () => ({ structuredContent: { screenshot_frame_valid: false } }));
    await callComputerDriverTool('get_desktop_state', {}, context);
    await expect(callComputerDriverTool('click', pointer, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
  });
  it.each(['click', 'drag'] as const)('rejects %s from before physical input even after the person pauses', async (tool) => {
    vi.useFakeTimers();
    resetDesktopInputGuardStateForTests();
    try {
      mcpListToolsMock.mockResolvedValue({ tools: COMPUTER_TOOLS.map((entry) => ({
        name: entry.name, inputSchema: { type: 'object', properties: { target: {}, capture_id: {} }, additionalProperties: true },
      })) });
      mcpCallToolMock.mockImplementation(async ({ name }) => ({ structuredContent: name === 'get_desktop_state'
        ? { capture_id: 'physical-input-capture', screenshot_frame_valid: true } : { ok: true, effect: 'confirmed' } }));
      const context = { sessionId: `physical-input-${tool}` };
      const pointer = { target: { kind: 'desktop', display_id: 'primary' }, capture_id: 'physical-input-capture',
        delivery_mode: 'foreground', ...(tool === 'click' ? { x: 10, y: 20 } : { from_x: 10, from_y: 20, to_x: 30, to_y: 20 }) };
      powerMonitorState.idleSeconds = 10;
      await callComputerDriverTool('get_desktop_state', {}, context);
      vi.advanceTimersByTime(6_000);
      powerMonitorState.idleSeconds = 4;
      await expect(callComputerDriverTool(tool, pointer, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === tool)).toHaveLength(0);
      await callComputerDriverTool('get_desktop_state', {}, context);
      await expect(callComputerDriverTool(tool, pointer, context)).resolves.toBeDefined();
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === tool)).toHaveLength(1);
    } finally {
      powerMonitorState.idleSeconds = 3600;
      resetDesktopInputGuardStateForTests();
      vi.useRealTimers();
    }
  });

  it('keeps input during a slow desktop capture stale and rejects unknown idle time', async () => {
    vi.useFakeTimers();
    resetDesktopInputGuardStateForTests();
    try {
      mcpListToolsMock.mockResolvedValue({ tools: COMPUTER_TOOLS.map((entry) => ({
        name: entry.name, inputSchema: { type: 'object', properties: { target: {}, capture_id: {} }, additionalProperties: true },
      })) });
      let duringCapture = true;
      mcpCallToolMock.mockImplementation(async ({ name }) => {
        if (name === 'get_desktop_state' && duringCapture) {
          vi.advanceTimersByTime(6_000);
          powerMonitorState.idleSeconds = 4;
        }
        return { structuredContent: name === 'get_desktop_state'
          ? { capture_id: 'slow-capture', screenshot_frame_valid: true } : { ok: true, effect: 'confirmed' } };
      });
      const context = { sessionId: 'physical-input-during-capture' };
      const pointer = { target: { kind: 'desktop', display_id: 'primary' }, capture_id: 'slow-capture', delivery_mode: 'foreground', x: 10, y: 20 };
      powerMonitorState.idleSeconds = 10;
      await callComputerDriverTool('get_desktop_state', {}, context);
      await expect(callComputerDriverTool('click', pointer, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      duringCapture = false;
      await callComputerDriverTool('get_desktop_state', {}, context);
      powerMonitorState.idleSeconds = Number.NaN;
      await expect(callComputerDriverTool('click', pointer, context)).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(0);
    } finally {
      powerMonitorState.idleSeconds = 3600;
      resetDesktopInputGuardStateForTests();
      vi.useRealTimers();
    }
  });
  let revisionSpy: ReturnType<typeof vi.spyOn>;
  describe('desktop screenshot lifetime', () => {
    let tempRoot: string;
    let pathSpy: MockInstance<typeof app.getPath>;
    let files: string[];
    beforeEach(() => {
      tempRoot = mkdtempSync(path.join(os.tmpdir(), 'cindy-capture-test-'));
      const getPath = app.getPath;
      pathSpy = vi.spyOn(app, 'getPath').mockImplementation((name) => name === 'temp' ? tempRoot : getPath(name));
      files = [];
      mcpCallToolMock.mockImplementation(async ({ name, arguments: args }) => {
        if (name !== 'get_desktop_state') return { structuredContent: { ok: true } };
        const file = args.screenshot_out_file as string;
        writeFileSync(file, 'capture');
        files.push(file);
        return { structuredContent: { capture_id: file, screenshot_frame_valid: true, screenshot_file_path: file } };
      });
    });
    afterEach(async () => {
      await cleanupAllComputerDriverSessions();
      pathSpy.mockRestore();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    it('correlates slow window reads across layers without logging target, session or screenshot data', async () => {
      let now = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
      const deps = getComputerMcpDeps();
      const info = vi.spyOn(deps.logger!, 'info').mockImplementation(() => {});
      const server = createComputerMcpServer({
        ...deps,
        callTool: (name, args, context) => deps.callTool(name, args, {
          ...context,
          onManagedScreenshot: png => { now += 750; context?.onManagedScreenshot?.(png); },
        }),
      }, { sessionId: 'private-session' });
      mcpConnectMock.mockImplementationOnce(async () => { now += 1500; });
      mcpCallToolMock.mockImplementation(async ({ name, arguments: args }) => {
        if (name !== 'get_window_state') return { structuredContent: { ok: true } };
        const file = args.screenshot_out_file as string;
        if (file) {
          now += 3500;
          writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
        }
        return { structuredContent: { screenshot_file_path: file, tree_markdown: 'private-title' } };
      });
      try {
        const call = (include_screenshot: boolean) =>
          server.hostTools.call('get_window_state', { pid: 42, window_id: 7, include_screenshot });
        expect((await call(true)).content).toHaveLength(2);
        expect((await call(false)).isError).toBeFalsy();
        const traces = info.mock.calls.filter(([label]) => label === 'slow Computer Use window read').map(([, value]) => value);
        const readId = (traces[0] as { readId: string }).readId;
        expect(readId).toMatch(/^[a-f0-9-]{36}$/);
        expect(traces).toEqual([
          { readId, layer: 'desktop', outcome: 'ok', totalMs: 5750, attempts: 1,
            phasesMs: { session: 1500, driver: 3500, image: 750, result: 0 } },
          { readId, layer: 'server', outcome: 'ok', totalMs: 5750, phasesMs: { prepare: 0, host: 5750, result: 0 } },
        ]);
      } finally {
        info.mockRestore();
        clock.mockRestore();
        await server.close();
      }
    });

    it('attaches only the current managed PNG to reads and final observations', async () => {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      const server = createComputerMcpServer(getComputerMcpDeps(), { getSessionContext: () => ({ sessionId: 'capture-a', workingDir: tempRoot, agentKind: 'claude-code' }) });
      const target = { pid: 42, window_id: 7 };
      const observe = { include_screenshot: true };
      const step = { tool: 'click', args: { x: 15, y: 20, delivery_mode: 'background' } };
      let mode = 'normal';
      const other = path.join(tempRoot, 'other.png');
      writeFileSync(other, Buffer.from(png, 'base64'));
      mcpCallToolMock.mockImplementation(async ({ name, arguments: args }) => {
        if (name !== 'get_window_state' && name !== 'get_desktop_state') return { structuredContent: { effect: 'confirmed' } };
        const file = args.screenshot_out_file as string;
        if (file) writeFileSync(file, Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(mode === 'large' ? 140000 : 0)]));
        return { structuredContent: {
          capture_id: 'current', screenshot_frame_valid: mode !== 'failed',
          screenshot_file_path: mode === 'foreign' || !file ? other : file,
        } };
      });
      try {
        for (const [name, args] of [
          ['get_desktop_state', {}],
          ['get_window_state', { ...target, ...observe }],
          ['click', { ...target, ...step.args, observe }],
          ['run_steps', { ...target, steps: [step], observe }],
        ] as const) {
          const result = await server.hostTools.call(name, args);
          expect(result.content).toEqual([expect.objectContaining({ type: 'text', text: expect.stringContaining('"capture_id":"current"') }),
            { type: 'image', mimeType: 'image/png', data: png }]);
        }
        for (mode of ['large', 'foreign', 'failed', 'text', 'export']) {
          const result = await server.hostTools.call('get_window_state', {
            ...target, include_screenshot: mode !== 'text',
            ...(mode === 'export' ? { screenshot_out_file: other } : {}),
          });
          expect(result.content).toHaveLength(1);
          expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('screenshot_file_path') });
          expect(Boolean(result.isError)).toBe(mode === 'failed');
        }
      } finally {
        await server.hostTools.close();
      }
    });

    it('replaces generated files per session and preserves explicit exports', async () => {
      await callComputerDriverTool('get_desktop_state', {}, { sessionId: 'capture-a' });
      await callComputerDriverTool('get_desktop_state', {}, { sessionId: 'capture-b' });
      await callComputerDriverTool('get_desktop_state', {}, { sessionId: 'capture-a' });
      expect(() => readFileSync(files[0])).toThrow(expect.objectContaining({ code: 'ENOENT' }));
      expect(readFileSync(files[1], 'utf8')).toBe('capture');
      expect(readFileSync(files[2], 'utf8')).toBe('capture');
      const exported = path.join(tempRoot, 'keep.png');
      await callComputerDriverTool('get_desktop_state', { screenshot_out_file: exported }, { sessionId: 'capture-a' });
      expect(() => readFileSync(files[2])).toThrow(expect.objectContaining({ code: 'ENOENT' }));
      await cleanupComputerDriverSession('capture-a');
      expect(readFileSync(exported, 'utf8')).toBe('capture');
      expect(readFileSync(files[1], 'utf8')).toBe('capture');
      await cleanupAllComputerDriverSessions();
      expect(() => readFileSync(files[1])).toThrow(expect.objectContaining({ code: 'ENOENT' }));
      expect(readFileSync(exported, 'utf8')).toBe('capture');
    });

    it.each(['unavailable', 'error', 'cancelled'])('removes generated files after a read is %s', async (outcome) => {
      const controller = new AbortController();
      const capture = mcpCallToolMock.getMockImplementation()!;
      mcpCallToolMock.mockImplementation(async (call, ...rest) => {
        const result = await capture(call, ...rest);
        if (call.name !== 'get_desktop_state') return result;
        if (outcome === 'error') throw new Error('capture failed');
        if (outcome === 'cancelled') controller.abort();
        if (outcome === 'unavailable') result.structuredContent.screenshot_frame_valid = false;
        return result;
      });
      await callComputerDriverTool('get_desktop_state', {}, { sessionId: 'capture-failure', signal: controller.signal }).catch(() => undefined);
      expect(files).toHaveLength(1);
      expect(() => readFileSync(files[0])).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    });

    it.each([false, true])('cleans a late read without deleting its successor (session closed: %s)', async (close) => {
      const entered = createDeferred<void>();
      const release = createDeferred<void>();
      const capture = mcpCallToolMock.getMockImplementation()!;
      let first = true;
      mcpCallToolMock.mockImplementation(async (call, ...rest) => {
        if (call.name === 'get_desktop_state' && first) {
          first = false;
          entered.resolve();
          await release.promise;
        }
        return capture(call, ...rest);
      });
      const context = { sessionId: 'capture-race' };
      const pending = callComputerDriverTool('get_desktop_state', {}, context);
      await entered.promise;
      if (close) await cleanupComputerDriverSession(context.sessionId);
      await callComputerDriverTool('get_desktop_state', {}, context);
      release.resolve();
      await pending;
      expect(readFileSync(files[0], 'utf8')).toBe('capture');
      expect(() => readFileSync(files[1])).toThrow(expect.objectContaining({ code: 'ENOENT' }));
      await cleanupComputerDriverSession(context.sessionId);
      expect(() => readFileSync(files[0])).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    });
  });

  let agentRevisionSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    const readRevision = inputOwnership.desktopInputRevision;
    const initialRevision = readRevision();
    revisionSpy = vi.spyOn(inputOwnership, 'desktopInputRevision')
      .mockImplementation(() => readRevision() - initialRevision);
    const readAgentRevision = inputOwnership.agentDesktopInputRevision;
    const initialAgentRevision = readAgentRevision();
    agentRevisionSpy = vi.spyOn(inputOwnership, 'agentDesktopInputRevision')
      .mockImplementation(() => readAgentRevision() - initialAgentRevision);
    setPlatform(originalPlatform);
    vi.mocked(probeWindowsInputTarget).mockReset().mockResolvedValue('ordinary');
    await cleanupAllComputerDriverSessions();
    resetComputerDriverPermissionProbeCacheForTests();
    resetAtMentionWindowCacheForTests();
    existsSyncMock.mockReset().mockReturnValue(false);
    spawnMock.mockReset();
    driverStdinWrites.length = 0;
    readlinkSyncMock.mockReset();
    mcpCallToolMock.mockReset();
    mcpCloseMock.mockReset().mockResolvedValue(undefined);
    mcpConnectMock.mockReset().mockResolvedValue(undefined);
    mcpListToolsMock
      .mockReset()
      .mockResolvedValue({
        tools: [
          ...COMPUTER_TOOLS.map((tool) => tool.name),
          'set_agent_cursor_motion',
          'set_agent_cursor_style',
          'end_session',
        ].map((name) => ({ name, inputSchema: { type: 'object', additionalProperties: true } })),
      });
    transportCloseMock.mockReset().mockResolvedValue(undefined);
    transportCtorMock.mockReset();
    resolveDesktopOutboundProxyMock.mockReset().mockResolvedValue(null);
    for (const key of driverResolutionEnvKeys) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    revisionSpy.mockRestore();
    agentRevisionSpy.mockRestore();
    for (const key of driverResolutionEnvKeys) {
      const value = originalDriverResolutionEnv.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('reports installed when cua-driver --version succeeds', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.1.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    if (process.platform === 'darwin') {
      mockDriverSpawn({
        stdout:
          '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
      });
    }

    await expect(getComputerDriverStatus()).resolves.toMatchObject({
      installed: true,
      executablePath: expect.any(String),
      version: 'cua-driver 0.1.0',
      daemonRunning: true,
      installCommand: expect.stringContaining('cua-driver'),
      docsUrl: 'https://cua.ai/docs/cua-driver',
      permissionState: {
        platform: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
        status: process.platform === 'darwin' ? 'granted' : 'not_required',
      },
    });
    expect(spawnMock).toHaveBeenCalledWith(expect.stringContaining('cua-driver'), ['--version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    expect(spawnMock.mock.calls.some((call) => call[1]?.[0] === 'doctor')).toBe(false);
  });

  it('does not probe or autostart the permission daemon while waiting for the real app drag', async () => {
    setPlatform('darwin');
    await pauseComputerDriverPermissionProbe();
    mockDriverSpawn({ stdout: 'cua-driver 0.7.1\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });

    await expect(getComputerDriverStatus({
      forcePermissionProbe: true,
      freshPermissionProbe: true,
      bypassPermissionProbeCache: true,
    })).resolves.toMatchObject({
      installed: true,
      daemonRunning: true,
      permissionState: {
        platform: 'macos',
        status: 'missing',
        accessibility: 'missing',
        reason: 'Waiting for CuaDriver to be added in System Settings.',
      },
    });

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(driverStdinWrites).toEqual([]);
  });

  it('runs cua-driver doctor only for explicit deep status checks', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.1.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    mockDriverSpawn({ stdout: '{"ok":true,"probes":[]}\n' });
    if (process.platform === 'darwin') {
      mockDriverSpawn({
        stdout:
          '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
      });
    }

    await expect(getComputerDriverStatus({ includeDoctor: true })).resolves.toMatchObject({
      installed: true,
      doctor: {
        ok: true,
        probes: [],
      },
    });
    expect(spawnMock).toHaveBeenCalledWith(expect.stringContaining('cua-driver'), ['doctor', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  });

  it('reports not installed when the driver cannot be spawned', async () => {
    mockDriverSpawn({ error: new Error('ENOENT') });

    await expect(getComputerDriverStatus()).resolves.toMatchObject({
      installed: false,
      executablePath: null,
      version: null,
      daemonRunning: false,
      installCommand: expect.stringContaining('cua-driver'),
      docsUrl: 'https://cua.ai/docs/cua-driver',
      error: 'ENOENT',
    });
  });

  it.each([
    ['darwin', 'CUA_DRIVER_NO_CONNECT=1 CUA_DRIVER_NO_TEST=1'],
    ['win32', "$env:CUA_DRIVER_NO_CONNECT='1'; $env:CUA_DRIVER_NO_TEST='1';"],
  ] as const)('disables upstream agent connect and self-test in %s fallback installCommand and installer env', async (platform, expectedSnippet) => {
    setPlatform(platform);
    mockDriverSpawn({ error: new Error('ENOENT') });
    const status = await getComputerDriverStatus();
    expect(status.installCommand).toContain(expectedSnippet);

    mockDriverSpawn({ stdout: 'installed\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    if (platform === 'darwin') {
      mockDriverSpawn({
        stdout: '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
      });
    }
    const before = spawnMock.mock.calls.length;
    await installComputerDriver();
    const installerCall = spawnMock.mock.calls
      .slice(before)
      .find((call) => String(call[0]).match(/bash|powershell/i));
    expect(installerCall?.[2]?.env?.CUA_DRIVER_NO_CONNECT).toBe('1');
    expect(installerCall?.[2]?.env?.CUA_DRIVER_NO_TEST).toBe('1');
  });

  it('passes tool calls through a long-lived cua-driver MCP session and parses JSON output', async () => {
    const oldDisplay = process.env.DISPLAY;
    process.env.DISPLAY = ':99';
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"window_id":7}' }],
    });

    try {
      await expect(callComputerDriverTool('list_windows', {
        on_screen_only: true,
        session: 'session-1',
      }, { sessionId: 'session-1' })).resolves.toEqual({
        ok: true,
        window_id: 7,
      });
    } finally {
      if (oldDisplay === undefined) {
        delete process.env.DISPLAY;
      } else {
        process.env.DISPLAY = oldDisplay;
      }
    }
    expect(transportCtorMock).toHaveBeenCalledWith(expect.objectContaining({
      command: expect.stringContaining('cua-driver'),
      args: ['mcp'],
      env: expect.objectContaining({
        DISPLAY: ':99',
        PATH: expect.any(String),
      }),
      stderr: 'pipe',
    }));
    expect(mcpConnectMock).toHaveBeenCalledTimes(1);
    const payload = mcpCallToolMock.mock.calls[0]?.[0]?.arguments as {
      on_screen_only?: boolean;
      session: string;
    };
    expect(payload.on_screen_only).toBe(true);
    expectDriverSessionGenerations([payload.session], 'session-1', [0]);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('prefers structured MCP content over human-readable text summaries', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '✅ Listed 2 windows' }],
      structuredContent: {
        ok: true,
        windows: [
          { window_id: 7, title: 'XDMaker' },
          { window_id: 8, title: 'Terminal' },
        ],
      },
    });

    await expect(callComputerDriverTool('list_windows', {
      on_screen_only: true,
      session: 'session-1',
    }, { sessionId: 'session-1' })).resolves.toEqual({
      ok: true,
      windows: [
        { window_id: 7, title: 'XDMaker' },
        { window_id: 8, title: 'Terminal' },
      ],
    });
  });

  it('does not invoke Win32 fallback when Cua list_windows succeeds on Windows', async () => {
    setPlatform('win32');
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":123,"window_id":7,"app_name":"Electron","title":"XDMaker"}]}' }],
    });
    mockProcessSnapshotSpawn([
      {
        pid: 123,
        name: 'Electron',
        command: 'C:\\Tools\\electron.exe D:\\xdt-maker',
        executable: 'C:\\Tools\\electron.exe',
      },
    ]);

    await expect(callComputerDriverTool('list_windows', {
      process_name: 'electron',
      session: 'session-windows-cua-success',
    }, { sessionId: 'session-windows-cua-success' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          window_id: 7,
          pid: 123,
          process: {
            name: 'Electron',
          },
        },
      ],
    });

    expect(spawnMock.mock.calls.some(isWin32FallbackSpawnCall)).toBe(false);
  });

  it('does not use the reserved PowerShell $PID variable in the Win32 fallback script', async () => {
    setPlatform('win32');
    mcpCallToolMock.mockRejectedValueOnce(new Error('cua-driver mcp tool list_windows timed out after 45000ms'));
    mockWin32FallbackSpawn({ windows: [], processes: [] });

    await expect(callComputerDriverTool('list_windows', {}, { sessionId: 'session-win32-script-static' })).resolves.toMatchObject({
      ok: true,
      windows: [],
    });

    const scriptArgs = spawnMock.mock.calls.find(isWin32FallbackSpawnCall)?.[1] as unknown[] | undefined;
    const script = scriptArgs
      ?.find((part): part is string => typeof part === 'string' && part.includes('XdtWin32WindowSnapshot'));
    expect(script).toContain('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)');
    expect(script).toContain('$procId');
    expect(script).not.toMatch(/\$pid\b/i);
  });

  it('enriches list_windows with generic process identity without forwarding local filters', async () => {
    const workspaceRoot = path.resolve(process.cwd(), '../..');
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":123,"window_id":7,"app_name":"Electron","title":"XDMaker"},{"pid":456,"window_id":8,"app_name":"Terminal","title":"zsh"}]}' }],
    });
    mockProcessSnapshotSpawn([
      {
        pid: 123,
        parentPid: 42,
        name: 'Electron',
        command: `/Applications/Electron.app/Contents/MacOS/Electron ${workspaceRoot} --inspect`,
        executable: '/Applications/Electron.app/Contents/MacOS/Electron',
      },
      {
        pid: 456,
        parentPid: 1,
        name: 'Terminal',
        command: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal',
        executable: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal',
      },
    ]);

    await expect(callComputerDriverTool('list_windows', {
      on_screen_only: true,
      query: 'xdmaker',
      workspace_root: workspaceRoot,
      process_name: 'electron',
      session: 'session-1',
    }, { sessionId: 'session-1' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          pid: 123,
          window_id: 7,
          process: {
            pid: 123,
            parent_pid: 42,
            name: 'Electron',
            command: expect.stringContaining(workspaceRoot),
          },
          identity: {
            kind: 'electron-dev',
            confidence: 0.75,
            labels: expect.arrayContaining(['electron']),
          },
        },
      ],
    });

    const payload = mcpCallToolMock.mock.calls[0]?.[0]?.arguments as Record<string, unknown>;
    expect(payload.on_screen_only).toBe(true);
    expect(payload.query).toBeUndefined();
    expect(payload.workspace_root).toBeUndefined();
    expect(payload.process_name).toBeUndefined();
  });

  it('labels iOS Simulator / Device Hub windows and names the simctl route', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":77,"window_id":9,"app_name":"Simulator","title":"iPhone 17 Pro"},{"pid":88,"window_id":10,"app_name":"Device Hub","title":"iPhone"},{"pid":99,"window_id":11,"app_name":"Google Chrome","title":"Docs"}]}' }],
    });
    mockProcessSnapshotSpawn([
      { pid: 77, name: 'Simulator', command: '/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator' },
      { pid: 88, name: 'Device Hub', command: '/Applications/Cindy.app/Contents/Frameworks/Device Hub.app/Contents/MacOS/Device Hub' },
      { pid: 99, name: 'Google Chrome', command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
    ]);

    const result = await callComputerDriverTool('list_windows', { session: 'sim' }, { sessionId: 'sim' }) as {
      windows: Array<{ pid: number; identity: { kind: string; hints?: string[] } }>;
    };
    const byPid = Object.fromEntries(result.windows.map((window) => [window.pid, window.identity]));
    expect(byPid[77]).toMatchObject({ kind: 'ios-simulator', hints: [expect.stringContaining('xcrun simctl')] });
    expect(byPid[88]).toMatchObject({ kind: 'ios-simulator', hints: [expect.stringContaining('xcrun simctl')] });
    expect(byPid[99]).toMatchObject({ kind: 'browser', hints: [expect.stringContaining('set_value')] });
  });

  it('does not label a browser window as ios-simulator because of its title', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":99,"window_id":11,"app_name":"Google Chrome","title":"iOS Simulator – Simulator.app guide"},{"pid":55,"window_id":12,"app_name":"Cursor","title":"simulator-notes.md"}]}' }],
    });
    mockProcessSnapshotSpawn([
      { pid: 99, name: 'Google Chrome', command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { pid: 55, name: 'Cursor', command: '/Users/x/ios-simulator-tools/node_modules/.bin/cursor' },
    ]);
    const result = await callComputerDriverTool('list_windows', { session: 'sim-title' }, { sessionId: 'sim-title' }) as {
      windows: Array<{ pid: number; identity: { kind: string } }>;
    };
    const byPid = Object.fromEntries(result.windows.map((window) => [window.pid, window.identity.kind]));
    expect(byPid[99]).toBe('browser');
    expect(byPid[55]).not.toBe('ios-simulator');
  });

  it('classifies a browser by its process even when the tab title names node or vite', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":99,"window_id":11,"app_name":"Google Chrome","title":"Node.js documentation – npm and vite guide"}]}' }],
    });
    mockProcessSnapshotSpawn([
      { pid: 99, name: 'Google Chrome', command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
    ]);
    const result = await callComputerDriverTool('list_windows', { session: 'title-node' }, { sessionId: 'title-node' }) as {
      windows: Array<{ identity: { kind: string; hints?: string[] } }>;
    };
    expect(result.windows[0]!.identity.kind).toBe('browser');
    expect(result.windows[0]!.identity.hints).toEqual([expect.stringContaining('set_value')]);
  });

  it('filters list_windows locally by process name', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":123,"window_id":7,"app_name":"Electron","title":"App"},{"pid":456,"window_id":8,"app_name":"Safari","title":"Docs"}]}' }],
    });
    mockProcessSnapshotSpawn([
      {
        pid: 123,
        name: 'Electron',
        command: '/Applications/Electron.app/Contents/MacOS/Electron',
      },
      {
        pid: 456,
        name: 'Safari',
        command: '/Applications/Safari.app/Contents/MacOS/Safari',
      },
    ]);

    await expect(callComputerDriverTool('list_windows', {
      process_name: 'safari',
      session: 'session-filter',
    }, { sessionId: 'session-filter' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          pid: 456,
          window_id: 8,
          process: {
            name: 'Safari',
          },
        },
      ],
    });
  });

  it('keeps macOS app paths with spaces intact when enriching windows', async () => {
    if (process.platform === 'win32') return;

    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":789,"window_id":9,"app_name":"Google Chrome","title":"Docs"}]}' }],
    });
    mockRawProcessSnapshotSpawn(
      '789 1 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer\n',
    );

    await expect(callComputerDriverTool('list_windows', {
      process_name: 'chrome',
      session: 'session-spaced-app',
    }, { sessionId: 'session-spaced-app' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          pid: 789,
          process: {
            name: 'Google Chrome',
            command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer',
            executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          },
          identity: {
            kind: 'browser',
          },
        },
      ],
    });
  });

  it('keeps list_windows usable when process enrichment is unavailable', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":123,"window_id":7,"app_name":"Electron","title":"XDMaker"}]}' }],
    });
    mockDriverSpawn({ error: new Error('ps unavailable') });

    await expect(callComputerDriverTool('list_windows', {
      query: 'xdmaker',
      session: 'session-no-processes',
    }, { sessionId: 'session-no-processes' })).resolves.toEqual({
      ok: true,
      windows: [
        {
          pid: 123,
          window_id: 7,
          app_name: 'Electron',
          title: 'XDMaker',
          process: { pid: 123 },
        },
      ],
    });
  });

  it('marks process-backed list_windows filters unavailable when enrichment fails', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":123,"window_id":7,"app_name":"Electron","title":"XDMaker"}]}' }],
    });
    mockDriverSpawn({ error: new Error('ps unavailable') });

    await expect(callComputerDriverTool('list_windows', {
      workspace_root: '/repo',
      process_name: 'electron',
      session: 'session-no-process-filter',
    }, { sessionId: 'session-no-process-filter' })).resolves.toEqual({
      ok: true,
      enrichment: 'unavailable',
      windows: [],
    });
  });

  it('marks process-backed list_windows filters unavailable when process snapshot exits non-zero', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":123,"window_id":7,"app_name":"Electron","title":"XDMaker"}]}' }],
    });
    mockDriverSpawn({ stderr: 'ps permission denied', exitCode: 1 });

    await expect(callComputerDriverTool('list_windows', {
      workspace_root: '/repo',
      session: 'session-process-exit-failure',
    }, { sessionId: 'session-process-exit-failure' })).resolves.toEqual({
      ok: true,
      enrichment: 'unavailable',
      windows: [],
    });
  });

  it('bypasses cached process snapshots for process-backed list_windows filters', async () => {
    const workspaceRoot = path.join(process.cwd(), 'fixtures', 'fresh-app');
    mcpCallToolMock
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":111,"window_id":1,"app_name":"Electron","title":"Old"}]}' }],
      })
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":222,"window_id":2,"app_name":"Electron","title":"Fresh"}]}' }],
      });
    mockProcessSnapshotSpawn([
      {
        pid: 111,
        name: 'Electron',
        command: '/Applications/Electron.app/Contents/MacOS/Electron /tmp/old-app',
      },
    ]);
    mockProcessSnapshotSpawn([
      {
        pid: 222,
        name: 'Electron',
        command: `/Applications/Electron.app/Contents/MacOS/Electron ${workspaceRoot}`,
      },
    ]);

    await expect(callComputerDriverTool('list_windows', {
      query: 'old',
      session: 'session-process-cache',
    }, { sessionId: 'session-process-cache' })).resolves.toMatchObject({
      ok: true,
      windows: [{ pid: 111 }],
    });
    await expect(callComputerDriverTool('list_windows', {
      workspace_root: workspaceRoot,
      session: 'session-process-cache',
    }, { sessionId: 'session-process-cache' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          pid: 222,
          title: 'Fresh',
        },
      ],
    });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('marks process-backed list_windows filters unavailable when Windows process JSON is invalid', async () => {
    setPlatform('win32');
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":123,"window_id":7,"app_name":"Electron","title":"XDMaker"}]}' }],
    });
    mockDriverSpawn({ stdout: '{not-json', exitCode: 0 });

    await expect(callComputerDriverTool('list_windows', {
      process_name: 'electron',
      session: 'session-windows-invalid-json',
    }, { sessionId: 'session-windows-invalid-json' })).resolves.toEqual({
      ok: true,
      enrichment: 'unavailable',
      windows: [],
    });
    expect(spawnMock.mock.calls.at(-1)?.[0]).toBe('powershell.exe');
  });

  it('keeps workspace_root matching case-sensitive outside Windows', async () => {
    if (originalPlatform === 'win32') return;

    setPlatform('linux');
    const workspaceRoot = '/workspace/XDMaker';
    const lowerCaseRoot = '/workspace/xdmaker';
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":123,"window_id":7,"app_name":"Electron","title":"Upper"},{"pid":456,"window_id":8,"app_name":"Electron","title":"Lower"}]}' }],
    });
    mockProcessSnapshotSpawn([
      {
        pid: 123,
        name: 'Electron',
        command: `/usr/bin/electron ${workspaceRoot}`,
      },
      {
        pid: 456,
        name: 'Electron',
        command: `/usr/bin/electron ${lowerCaseRoot}`,
      },
    ]);

    await expect(callComputerDriverTool('list_windows', {
      workspace_root: workspaceRoot,
      session: 'session-case-sensitive-workspace',
    }, { sessionId: 'session-case-sensitive-workspace' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          pid: 123,
          title: 'Upper',
        },
      ],
    });
  });

  it('reads Linux process cwd only for returned window pids', async () => {
    setPlatform('linux');
    readlinkSyncMock.mockImplementation((target: string) => {
      if (target === '/proc/222/cwd') return '/workspace/fresh-app';
      throw new Error(`unexpected readlink ${target}`);
    });
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":222,"window_id":2,"app_name":"Electron","title":"Fresh"}]}' }],
    });
    mockProcessSnapshotSpawn([
      {
        pid: 111,
        name: 'Electron',
        command: '/usr/bin/electron /tmp/old-app',
      },
      {
        pid: 222,
        name: 'Electron',
        command: '/usr/bin/electron',
      },
    ]);

    await expect(callComputerDriverTool('list_windows', {
      workspace_root: '/workspace/fresh-app',
      session: 'session-linux-lazy-cwd',
    }, { sessionId: 'session-linux-lazy-cwd' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          pid: 222,
          process: {
            cwd: '/workspace/fresh-app',
          },
        },
      ],
    });
    expect(readlinkSyncMock).toHaveBeenCalledTimes(1);
    expect(readlinkSyncMock).toHaveBeenCalledWith('/proc/222/cwd');
  });

  it('matches workspace_root on path boundaries instead of raw prefixes', async () => {
    const workspaceRoot = path.join(process.cwd(), 'fixtures', 'XDMaker');
    const siblingRoot = `${workspaceRoot}-old`;
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[{"pid":123,"window_id":7,"app_name":"Electron","title":"Target"},{"pid":456,"window_id":8,"app_name":"Electron","title":"Sibling"}]}' }],
    });
    mockProcessSnapshotSpawn([
      {
        pid: 123,
        name: 'Electron',
        command: `/Applications/Electron.app/Contents/MacOS/Electron ${workspaceRoot}`,
      },
      {
        pid: 456,
        name: 'Electron',
        command: `/Applications/Electron.app/Contents/MacOS/Electron ${siblingRoot}`,
      },
    ]);

    await expect(callComputerDriverTool('list_windows', {
      workspace_root: workspaceRoot,
      session: 'session-workspace-boundary',
    }, { sessionId: 'session-workspace-boundary' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          pid: 123,
          window_id: 7,
          title: 'Target',
        },
      ],
    });
  });

  it('preserves non-text MCP content when no structured payload is available', async () => {
    const mcpResult = {
      content: [
        { type: 'text', text: '✅ Captured screenshot' },
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      ],
    };
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce(mcpResult);

    await expect(callComputerDriverTool('get_window_state', {
      pid: 123,
      window_id: 7,
      capture_mode: 'vision',
      session: 'session-1',
    }, { sessionId: 'session-1' })).resolves.toEqual(mcpResult);
  });

  it('requires a host session before dispatching computer-use tool calls', async () => {
    await expect(callComputerDriverTool('list_windows', {})).rejects.toThrow(
      `Computer Use tool calls require an active ${BRAND_NAME} session`,
    );

    expect(mcpConnectMock).not.toHaveBeenCalled();
    expect(mcpCallToolMock).not.toHaveBeenCalled();
  });

  it('binds an approved plugin to its own driver connection and closes that connection', async () => {
    const caller = { kind: 'plugin' as const, pluginId: 'driver-plugin', dataOwnerId: 'owner', ownerGeneration: 3 };
    const context = { hostCaller: caller, agentKind: 'claude-code' };
    const deps = getComputerMcpDeps();
    mcpCallToolMock.mockResolvedValue({ content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }] });
    await expect(deps.callTool('list_windows', {}, context)).rejects.toThrow('PERMISSION_DENIED');
    const run = () => runPluginHostToolCall({ caller, server: 'cindy_computer', tool: 'list_windows', argsJson: '{}', assertCurrent() {} },
      () => deps.callTool('list_windows', {}, context));
    await expect(run()).resolves.toEqual({ ok: true, windows: [] });
    await expect(run()).resolves.toEqual({ ok: true, windows: [] });
    expect(mcpConnectMock).toHaveBeenCalledOnce();
    await deps.closeContext?.(context);
    expect(mcpCloseMock).toHaveBeenCalledOnce();
    await expect(run()).resolves.toEqual({ ok: true, windows: [] });
    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
  });

  it('distinguishes overlapping cancelled and timed out window reads', async () => {
    const info = vi.spyOn(getComputerMcpDeps().logger!, 'info').mockImplementation(() => {});
    const controller = new AbortController();
    const pending = createDeferred<unknown>();
    mcpCallToolMock.mockImplementation(({ name, arguments: args }) => name !== 'get_window_state'
      ? { structuredContent: { ok: true } }
      : args.window_id === 1 ? pending.promise : new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const read = (window_id: number, signal?: AbortSignal) => callComputerDriverTool('get_window_state',
        { pid: 42, window_id, include_screenshot: false }, { sessionId: 'slow-reads', signal });
      const cancelled = expect(read(1, controller.signal)).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
      const timeout = expect(read(2)).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(6_000);
      controller.abort();
      pending.reject(new Error('cancelled'));
      await cancelled;
      await vi.advanceTimersByTimeAsync(39_000);
      await timeout;
      const traces = info.mock.calls.filter(([label]) => label === 'slow Computer Use window read').map(([, value]) => value);
      expect(traces).toMatchObject([
        { layer: 'desktop', outcome: 'cancelled', totalMs: 6000 },
        { layer: 'desktop', outcome: 'timeout', totalMs: 45000 },
      ]);
      expect(new Set(traces.map(value => (value as { readId: string }).readId)).size).toBe(2);
    } finally {
      vi.useRealTimers();
      info.mockRestore();
    }
  });

  it('writes get_window_state screenshots to a temp file by default', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"ok":true,"screenshot_file_path":"/tmp/xdt-maker-cua/window.png"}' }],
      });

    await expect(callComputerDriverTool('get_window_state', {
      pid: 123,
      window_id: 7,
      capture_mode: 'vision',
      session: 'session-1',
    }, { sessionId: 'session-1' })).resolves.toEqual({
      ok: true,
      screenshot_file_path: '/tmp/xdt-maker-cua/window.png',
    });

    const payload = mcpCallToolMock.mock.calls[2]?.[0]?.arguments as {
      screenshot_out_file?: string;
    };
    expect(payload.screenshot_out_file).toMatch(/xdt-maker-cua[/\\]get_window_state-7-/);
  });

  it('preserves explicit get_window_state screenshot output paths', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"ok":true,"screenshot_file_path":"/tmp/custom.png"}' }],
      });

    await callComputerDriverTool('get_window_state', {
      pid: 123,
      window_id: 7,
      capture_mode: 'vision',
      screenshot_out_file: '/tmp/custom.png',
      session: 'session-1',
    }, { sessionId: 'session-1' });

    const payload = mcpCallToolMock.mock.calls[2]?.[0]?.arguments as {
      pid?: number;
      window_id?: number;
      capture_mode?: string;
      screenshot_out_file?: string;
      session: string;
    };
    expect(payload).toMatchObject({
      pid: 123,
      window_id: 7,
      capture_mode: 'vision',
      screenshot_out_file: '/tmp/custom.png',
    });
    expectDriverSessionGenerations([payload.session], 'session-1', [0]);
  });

  it('does not add screenshot output paths for ax-only window state reads', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"ok":true,"tree_markdown":"button"}' }],
      });

    await callComputerDriverTool('get_window_state', {
      pid: 123,
      window_id: 7,
      capture_mode: 'ax',
      session: 'session-1',
    }, { sessionId: 'session-1' });

    const payload = mcpCallToolMock.mock.calls[2]?.[0]?.arguments as {
      pid?: number;
      window_id?: number;
      capture_mode?: string;
      session: string;
    };
    expect(payload).toMatchObject({
      pid: 123,
      window_id: 7,
      capture_mode: 'ax',
    });
    expectDriverSessionGenerations([payload.session], 'session-1', [0]);
  });

  it('styles the Cindy cursor once per long-lived MCP session before actions', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] });

    await expect(callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 10,
      y: 20,
      session: 'session-1',
    }, { sessionId: 'session-1' })).resolves.toEqual({ ok: true, clicked: true });
    await expect(callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 11,
      y: 21,
      session: 'session-1',
    }, { sessionId: 'session-1' })).resolves.toEqual({ ok: true, clicked: true });

    const toolCalls = mcpCallToolMock.mock.calls.map((call) => call[0]?.name);
    expect(toolCalls).toEqual([
      'set_agent_cursor_motion',
      'set_agent_cursor_style',
      'click',
      'click',
    ]);
    expect(mcpCallToolMock.mock.calls[0]?.[0]?.arguments).toMatchObject({
      cursor_color: '#DF0C27',
      cursor_label: BRAND_NAME,
    });
    expect(mcpCallToolMock.mock.calls[1]?.[0]?.arguments).toMatchObject({
      gradient_colors: ['#DF0C27', '#A61629'],
      bloom_color: '#DF0C27',
    });
    expect(mcpConnectMock).toHaveBeenCalledTimes(1);
  });

  it('skips incompatible optional cursor setup before dispatching the requested action', async () => {
    mcpListToolsMock.mockResolvedValueOnce({
      tools: [
        ...COMPUTER_TOOLS.map((tool) => ({
          name: tool.name,
          inputSchema: { type: 'object', additionalProperties: true },
        })),
        {
          name: 'set_agent_cursor_motion',
          inputSchema: {
            type: 'object',
            properties: { arc_flow: {}, style: {}, timing: {} },
            additionalProperties: false,
          },
        },
        { name: 'end_session', inputSchema: { type: 'object', additionalProperties: true } },
      ],
    });
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }],
    });

    await expect(callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 10,
      y: 20,
    }, { sessionId: 'session-cursor-v038' })).resolves.toEqual({ ok: true, clicked: true });

    expect(mcpCallToolMock.mock.calls.map((call) => call[0]?.name)).toEqual(['click']);
  });

  it('dispatches only cursor fields advertised by a closed driver schema', async () => {
    mcpListToolsMock.mockResolvedValueOnce({
      tools: [
        ...COMPUTER_TOOLS.map((tool) => ({
          name: tool.name,
          inputSchema: { type: 'object', additionalProperties: true },
        })),
        {
          name: 'set_agent_cursor_motion',
          inputSchema: {
            type: 'object',
            properties: { cursor_color: {} },
            additionalProperties: false,
          },
        },
        { name: 'end_session', inputSchema: { type: 'object', additionalProperties: true } },
      ],
    });
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] });

    await expect(callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 10,
      y: 20,
    }, { sessionId: 'session-cursor-partial' })).resolves.toEqual({ ok: true, clicked: true });

    expect(mcpCallToolMock.mock.calls.map((call) => call[0]?.name)).toEqual([
      'set_agent_cursor_motion',
      'click',
    ]);
    expect(mcpCallToolMock.mock.calls[0]?.[0]?.arguments).toEqual({ cursor_color: '#DF0C27' });
  });

  it('applies modern cua-driver 0.45+ cursor motion schema without calling removed cursor style tool', async () => {
    mcpListToolsMock.mockResolvedValueOnce({
      tools: [
        ...COMPUTER_TOOLS.map((tool) => ({
          name: tool.name,
          inputSchema: { type: 'object', additionalProperties: true },
        })),
        {
          name: 'set_agent_cursor_motion',
          inputSchema: {
            type: 'object',
            required: ['session'],
            properties: {
              session: { type: 'string' },
              style: { type: 'string' },
              timing: { type: 'string' },
              effects: { type: 'object' },
            },
            additionalProperties: false,
          },
        },
        { name: 'end_session', inputSchema: { type: 'object', additionalProperties: true } },
      ],
    });
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] });

    await expect(callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 10,
      y: 20,
    }, { sessionId: 'session-cursor-v045' })).resolves.toEqual({ ok: true, clicked: true });

    expect(mcpCallToolMock.mock.calls.map((call) => call[0]?.name)).toEqual([
      'set_agent_cursor_motion',
      'click',
    ]);
    expect(mcpCallToolMock.mock.calls[0]?.[0]?.arguments).toMatchObject({
      session: expect.stringContaining('session-cursor-v045'),
      style: 'signature_arc',
      timing: 'relaxed',
      effects: { trail: 'on', glow: 'on', ripple: 'on', squish: 'on' },
    });
  });

  it('cleans up host-managed get_window_state screenshots on cap, failure, and session close without deleting explicit files', async () => {
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const createdPaths: string[] = [];
    const explicitFile = path.join(hostTempRoot, `explicit-window-shot-${Date.now()}.png`);
    actualFs.writeFileSync(explicitFile, 'explicit');

    mcpCallToolMock.mockImplementation(async (call) => {
      if (call.name === 'get_window_state' && typeof call.arguments?.screenshot_out_file === 'string') {
        const target = call.arguments.screenshot_out_file;
        if (target !== explicitFile) {
          actualFs.writeFileSync(target, 'shot');
          createdPaths.push(target);
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, screenshot_file_path: target }) }] };
      }
      return { content: [{ type: 'text', text: '{"ok":true}' }] };
    });

    try {
      for (let i = 0; i < 14; i += 1) {
        await callComputerDriverTool('get_window_state', { pid: 10, window_id: 7, include_screenshot: true }, { sessionId: 'win-shot-sess' });
      }
      expect(createdPaths).toHaveLength(14);
      expect(actualFs.existsSync(createdPaths[0]!)).toBe(false);
      expect(actualFs.existsSync(createdPaths[1]!)).toBe(false);
      expect(actualFs.existsSync(createdPaths[13]!)).toBe(true);

      await callComputerDriverTool('get_window_state', {
        pid: 10,
        window_id: 7,
        include_screenshot: true,
        screenshot_out_file: explicitFile,
      }, { sessionId: 'win-shot-sess' });

      await cleanupComputerDriverSession('win-shot-sess');
      for (const filePath of createdPaths) {
        expect(actualFs.existsSync(filePath)).toBe(false);
      }
      expect(actualFs.existsSync(explicitFile)).toBe(true);
    } finally {
      actualFs.rmSync(explicitFile, { force: true });
      for (const filePath of createdPaths) actualFs.rmSync(filePath, { force: true });
    }
  });

  it('guards bring_to_front against recent user input without deadlocking after an off-screen read failure', async () => {
    powerMonitorState.idleSeconds = 0;
    await expect(callComputerDriverTool('bring_to_front', {
      pid: 123,
      window_id: 7,
    }, { sessionId: 'front-busy' })).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
    expect(mcpCallToolMock).not.toHaveBeenCalled();

    powerMonitorState.idleSeconds = 30;
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":false,"screenshot_frame_valid":false}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"effect":"confirmed"}' }] });

    await callComputerDriverTool('get_window_state', { pid: 123, window_id: 7, include_screenshot: true }, { sessionId: 'front-recover' });
    await expect(callComputerDriverTool('bring_to_front', { pid: 123, window_id: 7 }, { sessionId: 'front-recover' }))
      .resolves.toMatchObject({ ok: true, effect: 'confirmed' });
    await cleanupComputerDriverSession('front-recover');
  });

  it('names the run after its first goal and ignores later step descriptions', async () => {
    mcpCallToolMock.mockResolvedValue({ content: [{ type: 'text', text: '{"ok":true}' }] });
    await callComputerDriverTool('list_windows', { session_goal: '提交报销申请' }, { sessionId: 'goal-a' });
    await callComputerDriverTool('type_text', { pid: 1, window_id: 7, text: 'x'.repeat(850), session_goal: '输入文字' }, { sessionId: 'goal-a' });
    const calls = mcpCallToolMock.mock.calls.map(([call]) => call)
      .filter((call) => ['list_windows', 'type_text'].includes(call.name));
    expect(calls).toHaveLength(4);
    const driverSession = calls[0].arguments.session;
    expect(driverSession).toMatch(/^提交报销申请 · \d+-cua-[a-f0-9]{12}-0$/);
    expect(calls.every((call) => call.arguments.session === driverSession)).toBe(true);
    expect(calls.every((call) => !('session_goal' in call.arguments))).toBe(true);
    await cleanupComputerDriverSession('goal-a');
    expect(mcpCallToolMock.mock.lastCall![0]).toEqual({ name: 'end_session', arguments: { session: driverSession } });
    await callComputerDriverTool('list_windows', { session_goal: '调整通知设置' }, { sessionId: 'goal-a' });
    expect(mcpCallToolMock.mock.lastCall![0].arguments.session).toMatch(/^调整通知设置 · \d+-cua-[a-f0-9]{12}-1$/);
  });

  it('claims the first goal before asynchronous startup and isolates identical goals', async () => {
    const startup = createDeferred<void>();
    mcpConnectMock.mockReturnValueOnce(startup.promise);
    mcpCallToolMock.mockResolvedValue({ content: [{ type: 'text', text: '{"ok":true}' }] });
    const first = callComputerDriverTool('list_windows', { session_goal: 'Configure notifications' }, { sessionId: 'goal-a' });
    const second = callComputerDriverTool('list_windows', { session_goal: 'Click button' }, { sessionId: 'goal-a' });
    startup.resolve();
    await Promise.all([first, second]);
    await callComputerDriverTool('list_windows', { session_goal: 'Configure notifications' }, { sessionId: 'goal-b' });
    const ids = mcpCallToolMock.mock.calls.map(([call]) => call.arguments.session);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).toMatch(/^Configure notifications · /);
    expect(ids[2]).toMatch(/^Configure notifications · /);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('preserves the goal through transport recovery and only rotates the generation', async () => {
    mcpCallToolMock.mockImplementation(async (call) => {
      if (call.name === 'list_windows' && call.arguments.session.endsWith('-0')) {
        return { content: [{ type: 'text', text: '"session ended; tool call ignored"' }] };
      }
      return { content: [{ type: 'text', text: '{"ok":true}' }] };
    });
    await callComputerDriverTool('list_windows', { session_goal: 'Submit report' }, { sessionId: 'goal-retry' });
    const ids = mcpCallToolMock.mock.calls.map(([call]) => call)
      .filter((call) => call.name === 'list_windows').map((call) => call.arguments.session);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/^Submit report · /);
    expect(ids[1]).toBe(ids[0].replace(/-0$/, '-1'));
  });

  it('keeps legacy identity when the first call omits a goal and strips host metadata on old drivers', async () => {
    mcpCallToolMock.mockResolvedValue({ content: [{ type: 'text', text: '{"ok":true}' }] });
    await callComputerDriverTool('list_windows', {}, { sessionId: 'legacy' });
    await callComputerDriverTool('list_windows', { session_goal: 'Late name' }, { sessionId: 'legacy' });
    const calls = mcpCallToolMock.mock.calls.map(([call]) => call.arguments);
    expectDriverSessionGenerations(calls.map((args) => args.session), 'legacy', [0, 0]);
    expect(calls.every((args) => !('session_goal' in args))).toBe(true);
  });

  it('retries Cindy cursor styling after a transient styling failure', async () => {
    mcpCallToolMock
      .mockRejectedValueOnce(new Error('motion unavailable'))
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] });

    await expect(callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 10,
      y: 20,
      session: 'session-1',
    }, { sessionId: 'session-1' })).resolves.toEqual({ ok: true, clicked: true });
    await expect(callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 11,
      y: 21,
      session: 'session-1',
    }, { sessionId: 'session-1' })).resolves.toEqual({ ok: true, clicked: true });

    const toolCalls = mcpCallToolMock.mock.calls.map((call) => call[0]?.name);
    expect(toolCalls).toEqual([
      'set_agent_cursor_motion',
      'set_agent_cursor_style',
      'click',
      'set_agent_cursor_motion',
      'click',
    ]);
  });

  it('stops retrying unsupported cursor setup tools for the current MCP session', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'text', text: "Permission denied: tool 'set_agent_cursor_style' has no reviewed risk classification" }],
      })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] });

    await expect(callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 10,
      y: 20,
    }, { sessionId: 'session-unsupported-style' })).resolves.toEqual({ ok: true, clicked: true });
    await expect(callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 11,
      y: 21,
    }, { sessionId: 'session-unsupported-style' })).resolves.toEqual({ ok: true, clicked: true });

    expect(mcpCallToolMock.mock.calls.map((call) => call[0]?.name)).toEqual([
      'set_agent_cursor_motion',
      'set_agent_cursor_style',
      'click',
      'click',
    ]);
    expect(mcpConnectMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry unsupported cursor setup after stale driver recovery', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'text', text: "Permission denied: tool 'set_agent_cursor_style' has no reviewed risk classification" }],
      })
      .mockImplementationOnce((call: { name: string; arguments: Record<string, unknown> }) => ({
        isError: true,
        content: [{
          type: 'text',
          text: `session '${String(call.arguments.session)}' has ended; tool call '${call.name}' was rejected`,
        }],
      }))
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] });

    await expect(callComputerDriverTool('get_window_state', {
      pid: 123,
      window_id: 7,
      x: 10,
      y: 20,
    }, { sessionId: 'session-style-stale-recovery' })).resolves.toEqual({ ok: true, clicked: true });

    expect(mcpCallToolMock.mock.calls.map((call) => call[0]?.name)).toEqual([
      'set_agent_cursor_motion',
      'set_agent_cursor_style',
      'get_window_state',
      'end_session',
      'set_agent_cursor_motion',
      'get_window_state',
    ]);
    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
    expect(mcpCloseMock).toHaveBeenCalledTimes(1);
    const clickSessions = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'get_window_state')
      .map((call) => (call?.arguments as { session: string }).session);
    expectDriverSessionGenerations(clickSessions, 'session-style-stale-recovery', [0, 1]);
  });

  it('re-probes unsupported cursor setup after the logical MCP session is closed', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'text', text: "Permission denied: tool 'set_agent_cursor_style' has no reviewed risk classification" }],
      })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"clicked":true}' }] });

    await callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 10,
      y: 20,
    }, { sessionId: 'session-style-recreated' });
    await cleanupComputerDriverSession('session-style-recreated');
    mcpCallToolMock.mockResolvedValueOnce({ structuredContent: { ok: true, clicked: true } });
    await callComputerDriverTool('get_window_state', { pid: 123, window_id: 7 }, { sessionId: 'session-style-recreated' });
    await callComputerDriverTool('click', {
      pid: 123,
      window_id: 7,
      x: 11,
      y: 21,
    }, { sessionId: 'session-style-recreated' });

    expect(mcpCallToolMock.mock.calls.map((call) => call[0]?.name)).toEqual([
      'set_agent_cursor_motion',
      'set_agent_cursor_style',
      'click',
      'end_session',
      'set_agent_cursor_motion',
      'set_agent_cursor_style',
      'get_window_state',
      'click',
    ]);
    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
  });

  it('throws the driver stderr when a tool call exits non-zero', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      isError: true,
      content: [{ type: 'text', text: 'permission denied' }],
    });

    await expect(callComputerDriverTool('list_windows', { session: 'session-1' }, { sessionId: 'session-1' })).rejects.toThrow(
      'permission denied',
    );
  });

  it('cleans up a broken CUA MCP client after transport failures so the session can recover', async () => {
    mcpCallToolMock
      .mockRejectedValueOnce(new Error('transport closed'))
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"windows":[{"window_id":7}]}' }] });

    await expect(callComputerDriverTool('list_windows', { session: 'session-recover' }, { sessionId: 'session-recover' })).rejects.toThrow(
      'transport closed',
    );
    await expect(callComputerDriverTool('list_windows', { session: 'session-recover' }, { sessionId: 'session-recover' })).resolves.toEqual({
      ok: true,
      windows: [{ window_id: 7 }],
    });

    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
    expect(mcpCloseMock).toHaveBeenCalledTimes(1);
  });

  it('preserves a structured driver error after discovering output schemas', async () => {
    mcpListToolsMock.mockResolvedValue({
      tools: [
        {
          name: 'list_windows',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object', required: ['windows'] },
        },
      ],
    });
    mcpCallToolMock.mockResolvedValue({
      isError: true,
      content: [],
      structuredContent: {
        code: 'ax_window_unresolved',
        message: 'Cannot resolve the target AX window',
      },
    });
    await expect(
      callComputerDriverTool('list_windows', {}, { sessionId: 'structured-error' }),
    ).rejects.toMatchObject({
      code: 'ax_window_unresolved',
      message: 'Cannot resolve the target AX window',
    });
    expect(mcpCallToolMock).toHaveBeenCalledTimes(1);
  });

  it('marks partial error delivery as unknown and never sends the next input chunk', async () => {
    mcpCallToolMock.mockResolvedValue({
      isError: true,
      content: [{ type: 'text', text: 'type_text incomplete: delivered 12 of 13 characters' }],
      structuredContent: { code: 'type_text_incomplete', effect: 'partial', delivered_chars: 12, requested_chars: 13 },
    });
    await expect(callComputerDriverTool('type_text', { pid: 1, window_id: 2, text: 'a'.repeat(850) }, { sessionId: 'partial-input-error' })).rejects.toMatchObject({
      code: 'type_text_incomplete',
      outcomeUnknown: true,
    });
    expect(mcpCallToolMock.mock.calls.filter(([request]) => request.name === 'type_text')).toHaveLength(1);
  });

  it.each([
    ['AXOpen', -25205, true],
    ['AXPress', -25200, true],
    ['AXPress', -25206, true],
    ['AXPress', -25204, false],
    ['AXPress', -25202, false],
  ])('classifies %s returning %i as outcome unknown: %s', async (action, code, unknown) => {
    mcpCallToolMock.mockResolvedValue({
      isError: true,
      content: [{ type: 'text', text: `AX action failed: AXUIElementPerformAction(${action}) returned ${code}` }],
    });
    await expect(callComputerDriverTool('click', { pid: 1, window_id: 2, element_index: 3 }, { sessionId: `ax-error-${code}` }))
      .rejects.toMatchObject({ outcomeUnknown: unknown });
  });

  it('stops long input on malformed successful output and never sends the next chunk', async () => {
    mcpListToolsMock.mockResolvedValue({
      tools: [
        {
          name: 'type_text',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object', required: ['effect'] },
        },
      ],
    });
    mcpCallToolMock.mockResolvedValue({ content: [], structuredContent: { unexpected: true } });
    await expect(
      callComputerDriverTool(
        'type_text',
        { pid: 1, window_id: 2, text: 'a'.repeat(850) },
        { sessionId: 'malformed-input-result' },
      ),
    ).rejects.toMatchObject({
      code: 'DRIVER_OUTPUT_SCHEMA_MISMATCH',
      outcomeUnknown: true,
    });
    expect(mcpCallToolMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['darwin', undefined, 'background'],
    ['darwin', 'background', 'background'],
    ['darwin', 'foreground', 'foreground'],
    ['win32', undefined, undefined],
    ['linux', undefined, undefined],
  ] as const)(
    'uses the platform drag default without overriding explicit mode: %s/%s',
    async (platform, mode, expected) => {
      setPlatform(platform);
      mcpListToolsMock.mockResolvedValue({
        tools: [
          {
            name: 'drag',
            inputSchema: {
              type: 'object',
              properties: { delivery_mode: {} },
              additionalProperties: true,
            },
          },
        ],
      });
      mcpCallToolMock.mockResolvedValue({
        content: [],
        structuredContent: { effect: 'confirmed' },
      });
      const args = {
        pid: 1,
        window_id: 2,
        from_x: 1,
        from_y: 1,
        to_x: 5,
        to_y: 5,
        ...(mode ? { delivery_mode: mode } : {}),
      };
      await callComputerDriverTool('drag', args, { sessionId: 'drag-default' });
      const calls = mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'drag');
      expect(calls).toHaveLength(1);
      expect(calls[0]![0].arguments.delivery_mode).toBe(expected);
      expect(args).toEqual({
        pid: 1,
        window_id: 2,
        from_x: 1,
        from_y: 1,
        to_x: 5,
        to_y: 5,
        ...(mode ? { delivery_mode: mode } : {}),
      });
    },
  );

  describe('macOS host window input', () => {
    const target = { pid: process.pid, window_id: 7 };
    const drag = { ...target, from_x: 10, from_y: 20, to_x: 30, to_y: 20 };
    const context = { sessionId: 'host-window' };

    beforeEach(() => {
      setPlatform('darwin');
      mcpCallToolMock.mockResolvedValue({ content: [], structuredContent: { effect: 'confirmed' } });
    });

    it.each([
      ['drag', drag],
      ['drag', { ...drag, delivery_mode: 'background' }],
      ['move_cursor', { ...target, x: 10, y: 20 }],
    ] as const)('refuses %s before the driver can signal the host (%#)', async (name, args) => {
      const revision = inputOwnership.agentDesktopInputRevision();
      await expect(getComputerMcpDeps().callTool(name, args, context)).rejects.toMatchObject({
        code: 'background_unavailable',
        outcomeUnknown: false,
      });
      expect(mcpConnectMock).not.toHaveBeenCalled();
      expect(mcpCallToolMock).not.toHaveBeenCalled();
      expect(inputOwnership.agentDesktopInputRevision()).toBe(revision);
    });

    it('stops a batch at a drag that inherits the host PID without dispatching the next click', async () => {
      const server = createComputerMcpServer(getComputerMcpDeps(), context);
      try {
        const result = await server.hostTools.call('run_steps', {
          ...target,
          steps: [
            { tool: 'drag', args: { from_x: 10, from_y: 20, to_x: 30, to_y: 20 } },
            { tool: 'click', args: { x: 30, y: 20 } },
          ],
        });
        expect(result.isError).toBe(true);
        const block = result.content[0];
        if (block.type !== 'text') throw new Error('Expected a batch result');
        expect(JSON.parse(block.text)).toMatchObject({
          errorCode: 'background_unavailable',
          outcome: { status: 'failed' },
          data: { attempted: 1, succeeded: 0, stopped_at_step: 0 },
        });
        expect(mcpCallToolMock).not.toHaveBeenCalled();
      } finally {
        await server.hostTools.close();
      }
    });

    it('preserves host window refusals across platform RPC without forwarding arbitrary errors', async () => {
      const desktop = new EventEmitter();
      const host = new EventEmitter();
      const deps = getComputerMcpDeps();
      const replies: string[] = [];
      const executor = createHostPlatformRpc(Object.assign(desktop, {
        send(data: string) { replies.push(data); host.emit('message', data); },
        terminate() {},
      }), {
        assertCurrent() {},
        async execute(operation) {
          const { name, args } = operation as { name: 'drag' | 'click' | 'hotkey' | 'get_window_state' | 'list_windows'; args: Record<string, unknown> };
          if (name === 'get_window_state') {
            encodeComputerRpcError(Object.assign(new Error('private window detail'), { code: 'window_id_not_found' }));
          }
          if (name === 'list_windows') return { windows: [{ pid: 7, window_id: 99, is_on_screen: true }] };
          if (name === 'click') {
            encodeComputerRpcError(Object.assign(new Error('private detail'), { code: 'background_unavailable' }));
          }
          return deps.callTool(name, args, context).catch(encodeComputerRpcError);
        },
      });
      const caller = createHostPlatformRpc(Object.assign(host, {
        send(data: string) { desktop.emit('message', data); },
        terminate() {},
      }), { assertCurrent() {} });
      const server = createComputerMcpServer({
        ...deps,
        describeDesktop: async () => ({ screen_locked: false }),
        callTool: (name, args) => caller.call({ method: 'computer.call', name, args }).catch(decodeComputerRpcError),
      }, context);
      try {
        const single = await server.hostTools.call('drag', drag);
        const batch = await server.hostTools.call('run_steps', {
          ...target,
          steps: [
            { tool: 'drag', args: { from_x: 10, from_y: 20, to_x: 30, to_y: 20 } },
            { tool: 'click', args: { x: 10, y: 20 } },
          ],
        });
        expect(single.isError).toBe(true);
        expect(batch.isError).toBe(true);
        const [one] = single.content;
        const [many] = batch.content;
        if (one.type !== 'text' || many.type !== 'text') throw new Error('Expected two refusals');
        expect(JSON.parse(one.text)).toEqual({
          ok: false,
          errorCode: 'background_unavailable',
          data: { message: expect.stringContaining('perform this gesture manually') },
        });
        expect(JSON.parse(many.text)).toMatchObject({
          ok: false,
          errorCode: 'background_unavailable',
          outcome: { status: 'failed' },
          data: { attempted: 1, succeeded: 0, stopped_at_step: 0 },
        });
        expect(replies).toHaveLength(2);
        await expect(caller.call({ method: 'computer.call', name: 'click', args: target }).catch(decodeComputerRpcError))
          .rejects.toMatchObject({ code: 'PLATFORM_OPERATION_FAILED', message: 'Platform operation failed' });
        const gone = await server.hostTools.call('get_window_state', { pid: 7, window_id: 1, include_screenshot: false });
        const block = gone.content[0];
        if (block.type !== 'text') throw new Error('Expected window recovery');
        expect(JSON.parse(block.text)).toMatchObject({
          errorCode: 'window_id_not_found',
          reason: 'window_gone',
          data: { hint: expect.stringContaining('no longer exists') },
          recovery: { discovery: { ok: true, data: { windows: [{ window_id: 99 }] } } },
        });
        expect(replies.join('')).not.toMatch(/private detail|private window detail|SIGUSR1/);
        expect(mcpCallToolMock).not.toHaveBeenCalled();
        mcpCallToolMock.mockResolvedValue({
          isError: true,
          content: [{ type: 'text', text: 'private shortcut detail' }],
          structuredContent: { code: 'window_not_key', effect: 'refused' },
        });
        const shortcut = await server.hostTools.call('hotkey', { pid: 7, window_id: 1, keys: ['cmd', 's'] });
        const [refusal] = shortcut.content;
        if (refusal.type !== 'text') throw new Error('Expected shortcut refusal');
        expect(JSON.parse(refusal.text)).toMatchObject({
          ok: false,
          errorCode: 'window_not_key',
          data: { hint: expect.stringContaining('invoke_menu') },
        });
        expect(replies.join('')).not.toContain('private shortcut detail');
        expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'hotkey')).toHaveLength(1);
      } finally {
        caller.close();
        executor.close();
        await server.hostTools.close();
      }
    });

    it('does not let a legacy driver drop foreground mode on a host drag', async () => {
      mcpListToolsMock.mockResolvedValue({ tools: [{
        name: 'drag',
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(Object.keys(drag).map(key => [key, {}])),
          additionalProperties: false,
        },
      }] });
      await expect(callComputerDriverTool('drag', { ...drag, delivery_mode: 'foreground' }, context))
        .rejects.toMatchObject({ code: 'COMPUTER_DRIVER_INCOMPATIBLE' });
      expect(mcpCallToolMock).not.toHaveBeenCalled();
    });

    it('keeps explicit foreground drag subject to the user input guard', async () => {
      mcpListToolsMock.mockResolvedValue({ tools: [{
        name: 'drag', inputSchema: { type: 'object', properties: { delivery_mode: {} } },
      }] });
      const args = { ...drag, delivery_mode: 'foreground' };
      const idle = vi.spyOn(powerMonitor, 'getSystemIdleTime').mockReturnValue(0);
      try {
        await expect(callComputerDriverTool('drag', args, context)).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
        expect(mcpCallToolMock).not.toHaveBeenCalled();
        idle.mockReturnValue(30);
        await callComputerDriverTool('drag', args, context);
        expect(mcpCallToolMock).toHaveBeenCalledTimes(1);
        expect(mcpCallToolMock.mock.calls[0]![0]).toMatchObject({ name: 'drag', arguments: args });
      } finally {
        idle.mockRestore();
      }
    });

    it('keeps background field edits and cursor overlay movement available after a refusal', async () => {
      await expect(callComputerDriverTool('drag', drag, context)).rejects.toMatchObject({ code: 'background_unavailable' });
      await callComputerDriverTool('set_value', { ...target, element_token: 's1:1', value: 'test' }, context);
      await callComputerDriverTool('move_cursor', { x: 10, y: 20 }, context);
      expect(mcpCallToolMock.mock.calls.map(([call]) => call.name)).toEqual([
        'set_agent_cursor_motion', 'set_agent_cursor_style', 'set_value', 'move_cursor',
      ]);
    });

    it.each(['linux', 'win32'] as const)('preserves host drag on %s', async platform => {
      setPlatform(platform);
      await callComputerDriverTool('drag', drag, context);
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'drag')).toHaveLength(1);
    });
  });

  it('does not inject a delivery mode into a legacy driver that does not advertise it', async () => {
    setPlatform('darwin');
    const args = { pid: 1, window_id: 2, from_x: 1, from_y: 1, to_x: 5, to_y: 5 };
    mcpListToolsMock.mockResolvedValue({
      tools: [
        {
          name: 'drag',
          inputSchema: {
            type: 'object',
            properties: Object.fromEntries(Object.keys(args).map((key) => [key, {}])),
            additionalProperties: false,
          },
        },
      ],
    });
    mcpCallToolMock.mockResolvedValue({ content: [], structuredContent: { effect: 'confirmed' } });
    await callComputerDriverTool('drag', args, { sessionId: 'legacy-drag' });
    expect(mcpCallToolMock).toHaveBeenCalledTimes(1);
    expect(mcpCallToolMock.mock.calls[0]![0].arguments).toEqual(args);
  });

  it.each(['tool_invocation_failed', undefined])(
    'names a missing app APP_NOT_INSTALLED when the driver reports it as %s', async (error) => {
      mcpCallToolMock.mockResolvedValue({
        isError: true,
        content: [{ type: 'text', text: "No installed macOS app found for name 'Example'." }],
        structuredContent: { ...(error ? { error } : {}), name: 'Example' },
      });
      await expect(
        callComputerDriverTool('launch_app', { name: 'Example' }, { sessionId: 'app-error-generic' }),
      ).rejects.toMatchObject({ code: 'APP_NOT_INSTALLED' });
    },
  );

  it('names a missing Windows app APP_NOT_INSTALLED', async () => {
    mcpCallToolMock.mockResolvedValue({
      isError: true,
      content: [{ type: 'text', text: 'App "Example" was not found in shell:AppsFolder or by Windows PATH/association lookup: 系统找不到指定的文件。 (0x80070002)' }],
      structuredContent: { error: 'tool_invocation_failed' },
    });
    await expect(
      callComputerDriverTool('launch_app', { name: 'Example' }, { sessionId: 'app-error-windows' }),
    ).rejects.toMatchObject({ code: 'APP_NOT_INSTALLED' });
  });

  it.each([
    ['No window with window_id 1442374 exists. Call `list_windows({"pid": 46732})` for candidates.', 'window_id_not_found'],
    ['Last error: No window with window_id 1442374 exists.', 'tool_invocation_failed'],
  ])('names only a closed Windows target window_id_not_found: %s', async (text, code) => {
    mcpCallToolMock.mockResolvedValue({
      isError: true,
      content: [{ type: 'text', text }],
      structuredContent: { error: 'tool_invocation_failed' },
    });
    await expect(
      callComputerDriverTool('get_window_state', { pid: 46732, window_id: 1442374 }, { sessionId: 'closed-window' }),
    ).rejects.toMatchObject({ code });
  });

  it('keeps other snake_case driver codes instead of the generic code', async () => {
    mcpCallToolMock.mockResolvedValue({
      isError: true,
      content: [{ type: 'text', text: 'step 1 of 1 failed' }],
      structuredContent: { error: 'tool_invocation_failed' },
    });
    await expect(
      callComputerDriverTool('get_window_state', { pid: 1, window_id: 2 }, { sessionId: 'snake-code' }),
    ).rejects.toMatchObject({ code: 'tool_invocation_failed' });
  });

  it('preserves a named driver error stored in the error field', async () => {
    mcpCallToolMock.mockResolvedValue({
      isError: true,
      content: [{ type: 'text', text: "No installed macOS app found for name 'Example'." }],
      structuredContent: { error: 'APP_NOT_INSTALLED', name: 'Example' },
    });
    await expect(
      callComputerDriverTool('launch_app', { name: 'Example' }, { sessionId: 'app-error-code' }),
    ).rejects.toMatchObject({ code: 'APP_NOT_INSTALLED' });
    expect(mcpCallToolMock).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'background'] as const)('does not escalate or repeat a refused background drag (%s)', async (mode) => {
    setPlatform('darwin');
    mcpListToolsMock.mockResolvedValue({
      tools: [{
        name: 'drag',
        inputSchema: {
          type: 'object',
          properties: { delivery_mode: {} },
          additionalProperties: true,
        },
      }],
    });
    mcpCallToolMock.mockImplementation(async ({ name }) =>
      name === 'drag'
        ? {
            isError: true,
            content: [{ type: 'text', text: 'background unavailable' }],
            structuredContent: { code: 'background_unavailable' },
          }
        : { content: [], structuredContent: { ok: true } },
    );
    await expect(
      callComputerDriverTool(
        'drag',
        {
          pid: 1,
          window_id: 2,
          from_x: 1,
          from_y: 1,
          to_x: 5,
          to_y: 5,
          ...(mode ? { delivery_mode: mode } : {}),
        },
        { sessionId: 'explicit-background' },
      ),
    ).rejects.toMatchObject({ code: 'background_unavailable' });
    const calls = mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'drag');
    expect(calls).toHaveLength(1);
    expect(calls[0]![0].arguments.delivery_mode).toBe('background');
  });

  it('uses snapshot focus on Linux when a live secure probe is unavailable', async () => {
    setPlatform('linux');
    await expect(isSecureInputTarget({ pid: 7 })).rejects.toThrow('INPUT_HANDOFF_SECURE_PROBE_UNSUPPORTED');
    let focused = false;
    mcpCallToolMock.mockImplementation(({ name }) => ({
      structuredContent: name === 'get_window_state' ? { elements: [
        { element_index: 1, role: 'Edit', is_password: true },
        { element_index: 2, role: 'Edit', focused },
      ] } : { effect: 'confirmed' },
    }));
    const server = createComputerMcpServer(getComputerMcpDeps(), { sessionId: 'linux-unknown-focus' });
    const call = async (name: string, args = {}) => {
      const result = await server.hostTools.call(name, { pid: 7, window_id: 9, ...args });
      const first = result.content[0];
      if (first.type !== 'text') throw new Error('Expected a Computer Use result');
      return JSON.parse(first.text);
    };
    try {
      expect(await call('get_window_state')).toMatchObject({ ok: true });
      expect(await call('hotkey', { keys: ['shift', 'a'] })).toMatchObject({ errorCode: 'SECURE_FIELD' });
      expect(await call('type_text', { text: 'fixture' })).toMatchObject({
        errorCode: 'SECURE_FIELD', data: { message: expect.stringContaining('unknown'), hint: expect.stringContaining('manually') },
      });
      expect(mcpCallToolMock.mock.calls.map(([call]) => call.name)).not.toContain('type_text');
      focused = true;
      expect(await call('get_window_state')).toMatchObject({ ok: true });
      expect(await call('type_text', { text: 'fixture' })).toMatchObject({ ok: true });
    } finally {
      await server.close();
    }
  });

  describe('Windows focused text input', () => {
    const target = { pid: 123, window_id: 7 };
    const context = { sessionId: 'windows-input' };
    const probe = vi.mocked(probeWindowsInputTarget);
    const sent = () => mcpCallToolMock.mock.calls.map(([call]) => call)
      .filter(call => ['type_text', 'press_key', 'hotkey', 'set_value'].includes(call.name));

    beforeEach(() => {
      setPlatform('win32');
      mcpListToolsMock.mockResolvedValue({
        tools: COMPUTER_TOOLS.map(({ name }) => ({
          name, inputSchema: { type: 'object', properties: name === 'get_window_state' ? { since: {}, include_screenshot: {} } : {} },
        })),
      });
      mcpCallToolMock.mockImplementation(({ name, arguments: args }) => ({
        structuredContent: name !== 'get_window_state' ? { effect: 'unverifiable' }
          : args.since ? { since: args.since, since_status: 'no_change', snapshot_id: 's12345679', tree_diff: 'no change since s12345678' }
          : { snapshot_id: 's12345678', elements: [
            { element_index: 1, role: 'Edit', is_password: true, element_token: 's12345678:1' },
            { element_index: 2, role: 'Edit', element_token: 's12345678:2' },
          ] },
      }));
    });

    it('checks the live recipient on fresh and carried reads and after a focus change', async () => {
      const server = createComputerMcpServer(getComputerMcpDeps(), context);
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await server.hostTools.call(name, { ...target, ...args });
        const first = result.content[0];
        if (first.type !== 'text') throw new Error('Expected a Computer Use result');
        return JSON.parse(first.text);
      };
      try {
        probe.mockResolvedValue('password');
        expect(await call('get_window_state', { include_screenshot: false })).toMatchObject({ ok: true });
        const refusal = { ok: false, errorCode: 'SECURE_FIELD', data: {
          message: 'This element is a password field. Cindy does not let the agent type into password fields.',
          hint: expect.stringContaining('manually'),
        } };
        expect(await call('type_text', { text: 'fixture' })).toMatchObject(refusal);
        expect(await call('hotkey', { keys: ['ctrl', 'a'] })).toMatchObject({ ok: true, postcheck: { reusable_snapshot: true } });
        expect(await call('type_text', { text: 'fixture' })).toMatchObject(refusal);
        expect(await call('hotkey', { keys: ['Control', 'V'] })).toMatchObject(refusal);
        expect(await call('press_key', { modifiers: ['shift'], key: 'insert' })).toMatchObject(refusal);
        expect(await call('press_key', { key: 'x' })).toMatchObject(refusal);
        expect(await call('hotkey', { keys: ['control+option', 'x'] })).toMatchObject(refusal);
        expect(probe).toHaveBeenCalledTimes(6);
        expect(probe.mock.calls.every(([pid, windowId]) => pid === 123 && windowId === 7)).toBe(true);
        expect(sent().map(call => call.name)).toEqual(['hotkey']);
        probe.mockResolvedValue('ordinary');
        expect(await call('type_text', { text: 'fixture' })).toMatchObject({ ok: true });
        expect(sent().map(call => call.name)).toEqual(['hotkey', 'type_text']);
        const fresh = await call('get_window_state', { include_screenshot: false });
        expect(fresh).toMatchObject({ ok: true, snapshot_id: expect.any(String) });
        expect(await call('set_value', { snapshot_id: fresh.snapshot_id, element_token: 's12345678:1', value: 'fixture' }))
          .toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
        expect(await call('type_text', { snapshot_id: fresh.snapshot_id, element_token: 's12345678:2', text: 'fixture' }))
          .toMatchObject({ ok: true });
        expect(probe).toHaveBeenCalledTimes(7);
      } finally {
        await server.hostTools.close();
      }
    });

    it('guards printable hotkeys like physical keys while preserving focus navigation', async () => {
      const server = createComputerMcpServer(getComputerMcpDeps(), context);
      const hotkey = async (keys: string[]) => {
        const result = await server.hostTools.call('hotkey', { ...target, keys });
        const first = result.content[0];
        if (first.type !== 'text') throw new Error('Expected a Computer Use result');
        return JSON.parse(first.text);
      };
      try {
        probe.mockResolvedValue('password');
        for (const keys of [['shift', '1'], ['a', 'Shift'], ['shift', 'space'], ['ctrl', 'alt', 'q']]) {
          expect(await hotkey(keys)).toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
        }
        expect(sent()).toHaveLength(0);
        expect(await hotkey(['shift', 'tab'])).toMatchObject({ ok: true });
        expect(probe).toHaveBeenCalledTimes(4);
        probe.mockResolvedValue('ordinary');
        expect(await hotkey(['shift', '1'])).toMatchObject({ ok: true });
        expect(probe).toHaveBeenCalledTimes(5);
        expect(sent().map(call => call.arguments.keys)).toEqual([['shift', 'tab'], ['shift', '1']]);
      } finally {
        await server.hostTools.close();
      }
    });

    it('pins a unique window from the driver and refuses an ambiguous or missing recipient', async () => {
      const args = { pid: target.pid, text: 'fixture' };
      const windows = [target, { ...target, window_id: 8 }];
      mcpCallToolMock.mockImplementation(({ name }) => ({
        structuredContent: name === 'list_windows' ? { windows } : { ok: true },
      }));
      await expect(callComputerDriverTool('type_text', args, context)).resolves.toMatchObject({ code: 'ambiguous_window_target' });
      expect(probe).not.toHaveBeenCalled();
      windows.pop();
      probe.mockResolvedValueOnce('password');
      await expect(callComputerDriverTool('type_text', args, context)).resolves.toMatchObject({ code: 'SECURE_FIELD' });
      expect(sent()).toHaveLength(0);
      await expect(callComputerDriverTool('type_text', args, context)).resolves.toMatchObject({ ok: true });
      expect(probe).toHaveBeenLastCalledWith(123, 7, undefined);
      expect(sent()[0].arguments).toMatchObject(target);
      windows.pop();
      await expect(callComputerDriverTool('type_text', args, context)).resolves.toMatchObject({ code: 'SECURE_FIELD_CHECK_UNAVAILABLE' });
      expect(sent()).toHaveLength(1);
    });

    it('stops a batch on a failed probe and rechecks each chunk under input ownership', async () => {
      const server = createComputerMcpServer(getComputerMcpDeps(), context);
      try {
        probe.mockResolvedValueOnce('unavailable');
        const result = await server.hostTools.call('run_steps', { ...target, steps: [
          { tool: 'hotkey', args: { keys: ['ctrl', 'v'] } },
          { tool: 'type_text', args: { text: 'fixture' } },
        ] });
        expect(result.isError).toBe(true);
        expect(result.content[0]).toMatchObject({ text: expect.stringContaining('SECURE_FIELD_CHECK_UNAVAILABLE') });
        expect(sent()).toHaveLength(0);
        probe.mockResolvedValueOnce('ordinary').mockResolvedValueOnce('password');
        mcpCallToolMock.mockResolvedValue({ structuredContent: { effect: 'confirmed' } });
        await expect(callComputerDriverTool('type_text', { ...target, text: 'a'.repeat(850) }, context))
          .resolves.toMatchObject({ ok: false, code: 'SECURE_FIELD', inserted: 400 });
        expect(sent()).toHaveLength(1);
      } finally {
        await server.hostTools.close();
      }
    });

    it.each([
      ['focus-unconfirmed', ' Keyboard focus could not be confirmed on a single control in the target window.'],
      ['password-property-unsupported', ' The focused control does not report whether it is a password field.'],
      ['control-type-unsupported', ' The focused control does not identify itself as a text field or document.'],
      ['unavailable', ''],
    ] as const)('explains a %s refusal without sending or echoing input', async (verdict, reason) => {
      const server = createComputerMcpServer(getComputerMcpDeps(), context);
      try {
        for (const [name, args] of [
          ['type_text', { text: 'synthetic-private-input' }],
          ['hotkey', { keys: ['ctrl', 'v'] }],
          ['press_key', { key: 'x' }],
        ] as const) {
          probe.mockResolvedValueOnce(verdict);
          const result = await server.hostTools.call(name, { ...target, ...args });
          const first = result.content[0];
          if (first.type !== 'text') throw new Error('Expected a Computer Use result');
          expect(result.isError).toBe(true);
          expect(JSON.parse(first.text)).toMatchObject({
            ok: false, errorCode: 'SECURE_FIELD_CHECK_UNAVAILABLE', data: {
              message: `Cindy could not verify whether the target is a password field, so text input was not sent.${reason}`,
              hint: 'Leave this window as it is and ask the user to enter the text manually.',
            },
          });
          expect(first.text).not.toContain('synthetic-private-input');
        }
        expect(probe).toHaveBeenCalledTimes(3);
        expect(sent()).toHaveLength(0);
      } finally {
        await server.hostTools.close();
      }
    });

    it('does not count a cancelled probe as a dispatched text chunk', async () => {
      const controller = new AbortController();
      probe.mockImplementationOnce(async (_pid, _windowId, signal) => {
        expect(signal).toBe(controller.signal);
        controller.abort();
        return 'ordinary';
      });
      await expect(callComputerDriverTool('type_text', { ...target, text: 'a'.repeat(850) }, {
        ...context, signal: controller.signal,
      })).rejects.toMatchObject({
        code: 'REQUEST_CANCELLED', outcomeUnknown: false,
        inputProgress: { completed_chars: 0, attempted_chars: 0, remaining_chars: 850 },
      });
      expect(sent()).toHaveLength(0);
    });

    it('closes a cached driver connection that lacks list_windows and reprobes on the next text input', async () => {
      mcpListToolsMock.mockResolvedValueOnce({ tools: [
        { name: 'type_text', inputSchema: { type: 'object', additionalProperties: true } },
        { name: 'end_session', inputSchema: { type: 'object', additionalProperties: true } },
      ] });
      mcpCallToolMock.mockImplementation(({ name, arguments: args }) => ({
        structuredContent: name === 'list_windows'
          ? { windows: [target] }
          : { ok: true, effect: 'confirmed', received: args },
      }));
      const args = { pid: target.pid, text: 'fixture' };

      await expect(callComputerDriverTool('type_text', args, context))
        .rejects.toMatchObject({
          code: 'COMPUTER_DRIVER_INCOMPATIBLE',
          message: expect.stringMatching(/does not advertise list_windows[\s\S]*request the window list again to re-probe/i),
        });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name !== 'end_session')).toHaveLength(0);
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);

      await expect(callComputerDriverTool('type_text', args, context)).resolves.toMatchObject({ ok: true });
      expect(mcpListToolsMock).toHaveBeenCalledTimes(2);
      expect(mcpConnectMock).toHaveBeenCalledTimes(2);
      expect(mcpCallToolMock.mock.calls.map(([call]) => call.name).filter((name) => name !== 'end_session'))
        .toEqual(['list_windows', 'type_text']);
    });
  });

  it('chunks long type_text calls before sending them to cua-driver', async () => {
    const longText = 'a'.repeat(850);
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"inserted":400}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"inserted":400}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"inserted":50}' }] });

    await expect(callComputerDriverTool('type_text', {
      pid: 123,
      window_id: 7,
      text: longText,
      session: 'caller-supplied',
    }, { sessionId: 'session-long-text' })).resolves.toEqual({
      ok: true,
      inserted: 850,
      chunks: 3,
      chars: 850,
      lastResult: { ok: true, inserted: 50 },
    });

    const typeCalls = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'type_text');
    expect(typeCalls).toHaveLength(3);
    expect(typeCalls.map((call) => (call?.arguments as { text: string }).text.length)).toEqual([400, 400, 50]);
    expectDriverSessionGenerations(
      typeCalls.map((call) => (call?.arguments as { session: string }).session),
      'session-long-text',
      [0, 0, 0],
    );
  });

  it('preserves a failed type_text chunk result without forcing aggregate success', async () => {
    const longText = 'a'.repeat(850);
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"inserted":400}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":false,"error":"focused element rejected input","inserted":12}' }] });

    await expect(callComputerDriverTool('type_text', {
      pid: 123,
      window_id: 7,
      text: longText,
      session: 'caller-supplied',
    }, { sessionId: 'session-long-text-failure' })).resolves.toEqual({
      ok: false,
      error: 'focused element rejected input',
      inserted: 412,
      chunks: 2,
      chars: 412,
      lastResult: { ok: false, error: 'focused element rejected input', inserted: 12 },
    });

    const typeCalls = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'type_text');
    expect(typeCalls).toHaveLength(2);
    expect(typeCalls.map((call) => (call?.arguments as { text: string }).text.length)).toEqual([400, 400]);
  });

  it('does not replay remaining text after an interrupted action', async () => {
    let typed = 0;
    mcpCallToolMock.mockImplementation(({ name }) => {
      if (name === 'type_text' && ++typed === 2) throw new Error('session ended; tool call ignored');
      return { content: [{ type: 'text', text: '{"ok":true,"inserted":400}' }] };
    });
    await expect(callComputerDriverTool('type_text', {
      pid: 123, window_id: 7, text: 'a'.repeat(850),
    }, { sessionId: 'text-interrupted' })).rejects.toMatchObject({
      code: 'ACTION_OUTCOME_UNKNOWN', outcomeUnknown: true,
    });
    expect(typed).toBe(2);
    expect(mcpConnectMock).toHaveBeenCalledTimes(1);
  });

  it('stops chunked text on unknown effect and preserves the driver evidence', async () => {
    mcpCallToolMock.mockImplementation(({ name }) => ({ structuredContent: name === 'type_text'
      ? { effect: 'unverifiable', route: 'synthesized', event_count: 400 } : { ok: true } }));
    const result = await callComputerDriverTool('type_text', { pid: 123, window_id: 7, text: 'a'.repeat(850) }, { sessionId: 'text-unknown' });
    expect(result).toMatchObject({ effect: 'unverifiable', event_count: 400, completed_chars: 0, remaining_chars: 450 });
    expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'type_text')).toHaveLength(1);
  });

  it('propagates cancellation and never dispatches the next text chunk', async () => {
    const controller = new AbortController();
    mcpCallToolMock.mockImplementation(({ name }, _schema, options) => {
      if (name === 'type_text') {
        expect(options.signal).toBe(controller.signal);
        controller.abort();
      }
      return { structuredContent: { ok: true, effect: 'confirmed' } };
    });
    await expect(callComputerDriverTool('type_text', { pid: 123, window_id: 7, text: 'a'.repeat(850) }, {
      sessionId: 'text-cancel', signal: controller.signal,
    })).rejects.toMatchObject({ code: 'REQUEST_CANCELLED', outcomeUnknown: true });
    expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'type_text')).toHaveLength(1);
  });

  it.each([false, true])('invalidates other tasks after Agent input, including session recreation=%s', async (recreate) => {
    mcpCallToolMock.mockResolvedValue({ structuredContent: { ok: true } });
    const target = { pid: 123, window_id: 7 };
    const a = { sessionId: 'agent-a' }, b = { sessionId: 'agent-b' };
    await callComputerDriverTool('get_window_state', target, a);
    await callComputerDriverTool('get_window_state', target, b);
    await callComputerDriverTool('click', { ...target, x: 1, y: 1 }, b);
    if (recreate) await cleanupComputerDriverSession(a.sessionId);
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1 }, a))
      .rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
    await callComputerDriverTool('get_window_state', target, a);
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1 }, a)).resolves.toBeDefined();
    await expect(callComputerDriverTool('type_text', { ...target, text: 'hello' }, a)).resolves.toBeDefined();
  });

  it.each(['read-first', 'input-first'] as const)('does not authorize observations overlapping Agent input: %s', async (order) => {
    const target = { pid: 123, window_id: 7 };
    const read = createDeferred<unknown>();
    const input = createDeferred<unknown>();
    mcpCallToolMock.mockImplementation(({ name }) => name === 'get_window_state' ? read.promise
      : name === 'click' ? input.promise : { structuredContent: { ok: true } });
    const observe = () => callComputerDriverTool('get_window_state', target, { sessionId: 'reader' });
    const act = () => callComputerDriverTool('click', { ...target, x: 1, y: 1 }, { sessionId: 'writer' });
    const first = order === 'read-first' ? observe() : act();
    await waitForCondition(() => mcpCallToolMock.mock.calls.some(([call]) => call.name === (order === 'read-first' ? 'get_window_state' : 'click')));
    const second = order === 'read-first' ? act() : observe();
    await waitForCondition(() => mcpCallToolMock.mock.calls.some(([call]) => call.name === 'click')
      && mcpCallToolMock.mock.calls.some(([call]) => call.name === 'get_window_state'));
    input.resolve({ structuredContent: { ok: true } });
    read.resolve({ structuredContent: { ok: true } });
    await Promise.all([first, second]);
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1 }, { sessionId: 'reader' }))
      .rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
  });

  it('keeps text chunks together while another Agent waits', async () => {
    const firstChunk = createDeferred<unknown>();
    const events: string[] = [];
    mcpCallToolMock.mockImplementation(({ name }) => {
      if (name === 'type_text' || name === 'launch_app') events.push(name);
      if (name === 'type_text' && events.length === 1) return firstChunk.promise;
      return { structuredContent: { ok: true, effect: 'confirmed' } };
    });
    const typing = callComputerDriverTool('type_text', { pid: 123, window_id: 7, text: 'a'.repeat(850) }, { sessionId: 'typing' });
    await waitForCondition(() => events.length === 1);
    const launch = callComputerDriverTool('launch_app', { name: 'Calculator' }, { sessionId: 'launch' });
    await waitForCondition(() => transportCtorMock.mock.calls.length === 2);
    expect(events).toEqual(['type_text']);
    firstChunk.resolve({ structuredContent: { ok: true, effect: 'confirmed' } });
    await Promise.all([typing, launch]);
    expect(events).toEqual(['type_text', 'type_text', 'type_text', 'launch_app']);
  });

  it('stops remaining text chunks on session close and releases input only after the in-flight call settles', async () => {
    const first = createDeferred<unknown>();
    const events: string[] = [];
    mcpCallToolMock.mockImplementation(({ name }) => {
      events.push(name);
      if (name === 'type_text') return first.promise;
      return { structuredContent: { ok: true, effect: 'confirmed' } };
    });
    const typing = callComputerDriverTool('type_text', { pid: 123, window_id: 7, text: 'a'.repeat(850) }, { sessionId: 'closing-input' });
    const rejected = expect(typing).rejects.toBeDefined();
    await waitForCondition(() => events.includes('type_text'));
    await cleanupComputerDriverSession('closing-input');
    const next = callComputerDriverTool('launch_app', { name: 'Calculator' }, { sessionId: 'after-close' });
    await waitForCondition(() => transportCtorMock.mock.calls.length === 2);
    expect(events).not.toContain('launch_app');
    first.resolve({ structuredContent: { ok: true, effect: 'confirmed' } });
    await Promise.all([rejected, next]);
    expect(events.filter((name) => name === 'type_text')).toHaveLength(1);
    expect(events.filter((name) => name === 'launch_app')).toHaveLength(1);
  });

  it('holds ownership through failed-input teardown before admitting the next Agent', async () => {
    const input = createDeferred<unknown>();
    const teardown = createDeferred<unknown>();
    const events: string[] = [];
    mcpCallToolMock.mockImplementation(({ name }) => {
      events.push(name);
      if (name === 'type_text') return input.promise;
      if (name === 'end_session') return teardown.promise;
      return { structuredContent: { ok: true } };
    });
    const active = callComputerDriverTool('type_text', { pid: 123, window_id: 7, text: 'hello' }, { sessionId: 'failing' });
    const rejected = expect(active).rejects.toMatchObject({ code: 'ACTION_OUTCOME_UNKNOWN' });
    await waitForCondition(() => events.includes('type_text'));
    const next = callComputerDriverTool('launch_app', { name: 'Calculator' }, { sessionId: 'next' });
    input.reject(new Error('transport closed'));
    await waitForCondition(() => events.includes('end_session'));
    expect(events).not.toContain('launch_app');
    teardown.resolve({ structuredContent: { ok: true } });
    await Promise.all([rejected, next]);
    expect(events.filter((name) => ['type_text', 'end_session', 'launch_app'].includes(name)))
      .toEqual(['type_text', 'end_session', 'launch_app']);
  });

  it('preserves the completed prefix and uncertain chunk after a typing transport failure', async () => {
    let chunks = 0;
    mcpCallToolMock.mockImplementation(({ name }) => {
      if (name === 'type_text' && ++chunks === 2) throw new Error('transport closed');
      return { structuredContent: { ok: true, effect: 'confirmed' } };
    });
    await expect(callComputerDriverTool('type_text', { pid: 123, window_id: 7, text: 'a'.repeat(850) }, { sessionId: 'partial' }))
      .rejects.toMatchObject({ code: 'ACTION_OUTCOME_UNKNOWN', outcomeUnknown: true,
        inputProgress: { completed_chars: 400, attempted_chars: 400, remaining_chars: 50 } });
    expect(chunks).toBe(2);
  });

  it('refuses an action prepared before another task changed the desktop', async () => {
    const startup = createDeferred<void>();
    mcpCallToolMock.mockResolvedValue({ structuredContent: { ok: true } });
    const target = { pid: 123, window_id: 7 };
    mcpConnectMock.mockReturnValueOnce(startup.promise);
    const oldAction = callComputerDriverTool('click', { ...target, x: 1, y: 1 }, { sessionId: 'slow-start' });
    const rejected = expect(oldAction).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
    await callComputerDriverTool('launch_app', { name: 'Calculator' }, { sessionId: 'other' });
    startup.resolve();
    await rejected;
    expect(mcpCallToolMock.mock.calls.some(([call]) => call.name === 'click')).toBe(false);
  });

  it('cancels a queued same-session call without closing the active driver', async () => {
    const pending = createDeferred<unknown>();
    const controller = new AbortController();
    mcpCallToolMock.mockImplementation(({ name }) => name === 'type_text' ? pending.promise : { structuredContent: { ok: true } });
    const active = callComputerDriverTool('type_text', { pid: 123, window_id: 7, text: 'hello' }, { sessionId: 'shared' });
    await waitForCondition(() => mcpCallToolMock.mock.calls.some(([call]) => call.name === 'type_text'));
    const queued = callComputerDriverTool('launch_app', { name: 'Calculator' }, { sessionId: 'shared', signal: controller.signal });
    const rejected = expect(queued).rejects.toMatchObject({ code: 'REQUEST_CANCELLED', outcomeUnknown: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await rejected;
    expect(mcpCloseMock).not.toHaveBeenCalled();
    expect(mcpCallToolMock.mock.calls.some(([call]) => call.name === 'launch_app' || call.name === 'end_session')).toBe(false);
    pending.resolve({ structuredContent: { ok: true } });
    await active;
  });

  it('yields to remote input between text chunks and requires a fresh target before resuming', async () => {
    vi.useFakeTimers();
    const human = new HumanDesktopInput();
    let batch: ReturnType<HumanDesktopInput['begin']> | undefined;
    const context = { sessionId: 'remote-yield' };
    const target = { pid: 123, window_id: 7 };
    try {
      mcpCallToolMock.mockImplementation(({ name }) => {
        if (name === 'type_text' && !batch) batch = human.begin([{ kind: 'text', text: 'human' }]);
        return { structuredContent: { ok: true, effect: 'confirmed' } };
      });
      await expect(callComputerDriverTool('type_text', { ...target, text: 'a'.repeat(850) }, context))
        .rejects.toMatchObject({ code: 'DESKTOP_INPUT_YIELDED', outcomeUnknown: true,
          inputProgress: { completed_chars: 400, attempted_chars: 0, remaining_chars: 450 } });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'type_text')).toHaveLength(1);
      await batch!.ready;
      batch!.complete();
      vi.advanceTimersByTime(HUMAN_INPUT_QUIET_MS);
      await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1 }, context))
        .rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      await callComputerDriverTool('get_window_state', target, context);
      await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1 }, context)).resolves.toBeDefined();
    } finally {
      human.release();
      vi.useRealTimers();
    }
  });

  it.each(['pending', 'quiet', 'settled-before-return', 'input-during-read'] as const)(
    'does not count an observation overlapping remote input (%s) as a fresh target', async (phase) => {
    vi.useFakeTimers();
    const human = new HumanDesktopInput();
    const context = { sessionId: 'remote-observation' };
    const target = { pid: 123, window_id: 7 };
    try {
      mcpCallToolMock.mockResolvedValue({ structuredContent: { ok: true } });
      let batch: ReturnType<HumanDesktopInput['begin']> | undefined;
      if (phase !== 'input-during-read') batch = human.begin([{ kind: 'text', text: 'human' }]);
      if (phase === 'quiet') batch!.complete();
      mcpCallToolMock.mockImplementation(({ name }) => {
        if (name === 'get_window_state') {
          if (phase === 'input-during-read' && !batch) batch = human.begin([{ kind: 'text', text: 'human' }]);
          if (phase === 'settled-before-return' || phase === 'input-during-read' || phase === 'quiet') {
            batch!.complete();
            vi.advanceTimersByTime(HUMAN_INPUT_QUIET_MS);
          }
        }
        return { structuredContent: { ok: true } };
      });
      await callComputerDriverTool('get_window_state', target, context);
      batch!.complete();
      vi.advanceTimersByTime(HUMAN_INPUT_QUIET_MS);
      await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1 }, context))
        .rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      await callComputerDriverTool('get_window_state', { ...target, window_id: 8 }, context);
      await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1 }, context))
        .rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      await callComputerDriverTool('get_window_state', target, context);
      await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1 }, context)).resolves.toBeDefined();
    } finally { human.release(); vi.useRealTimers(); }
  });

  it.each([false, true])('requires successful re-observation after remote input, including session cleanup=%s', async (cleanup) => {
    vi.useFakeTimers();
    const human = new HumanDesktopInput();
    const context = { sessionId: 'fresh-observation' };
    const target = { pid: 123, window_id: 7 };
    try {
      mcpCallToolMock.mockResolvedValue({ structuredContent: { ok: true } });
      if (cleanup) await callComputerDriverTool('get_window_state', target, context);
      human.begin([{ kind: 'text', text: 'human' }]).complete();
      vi.advanceTimersByTime(HUMAN_INPUT_QUIET_MS);
      if (cleanup) await cleanupComputerDriverSession(context.sessionId);
      await expect(callComputerDriverTool('click', target, context))
        .rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      const failedObservations = [
        { args: {}, result: { ok: false, error: 'unavailable' } },
        { args: { capture_mode: 'vision' }, result: { screenshot_frame_valid: false, elements: [{}] } },
        { args: { capture_mode: 'som' }, result: { screenshot_error: 'capture failed', tree_markdown: 'AX' } },
        { args: { include_screenshot: true }, result: { screenshot_error: 'capture failed' } },
        { args: { screenshot_out_file: '/tmp/test.png' }, result: { screenshot_frame_valid: false } },
        { args: { capture_mode: 'ax' }, result: { degraded: true, elements: [], tree_markdown: '' } },
        { args: { include_screenshot: false }, result: { degraded: true } },
        { args: {}, result: { screenshot_error: 'capture failed', degraded: true } },
      ];
      for (const observation of failedObservations) {
        mcpCallToolMock.mockResolvedValue({ structuredContent: observation.result });
        await callComputerDriverTool('get_window_state', { ...target, ...observation.args }, context);
        await expect(callComputerDriverTool('click', target, context))
          .rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      }
      mcpCallToolMock.mockResolvedValue({ structuredContent: { ok: true } });
      await callComputerDriverTool('get_window_state', target, context);
      for (const name of ['type_text', 'press_key', 'hotkey', 'click'] as const) {
        await expect(callComputerDriverTool(name, { pid: 123, text: 'hello', key: 'a', keys: ['CTRL', 'a'] }, context))
          .resolves.toBeDefined();
      }
      await expect(callComputerDriverTool('click', { pid: 124 }, context))
        .rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      await expect(callComputerDriverTool('click', { ...target, window_id: 8 }, context))
        .rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      await expect(callComputerDriverTool('click', target, context)).resolves.toBeDefined();
    } finally { human.release(); vi.useRealTimers(); }
  });

  it('keeps remote-input gating after real recovery reads until an explicit window observation', async () => {
    vi.useFakeTimers();
    const human = new HumanDesktopInput();
    const context = { sessionId: 'joint-recovery' };
    const target = { pid: 123, window_id: 7, include_screenshot: false };
    try {
      mcpCallToolMock.mockResolvedValue({ structuredContent: { elements: [], tree_markdown: 'window' } });
      human.begin([{ kind: 'text', text: 'human' }]).complete();
      vi.advanceTimersByTime(HUMAN_INPUT_QUIET_MS);
      const recovery = await readForRecovery({ getStatus: vi.fn(), callTool: callComputerDriverTool }, 'get_window_state', target, context);
      expect(recovery.ok).toBe(true);
      await expect(callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      await expect(callComputerDriverTool('type_text', { pid: 123, text: 'agent' }, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => ['click', 'type_text'].includes(call.name))).toHaveLength(0);
      expect(mcpCallToolMock.mock.calls.every(([call]) => !('observationPurpose' in call.arguments))).toBe(true);
      await callComputerDriverTool('get_window_state', target, context);
      await expect(callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, context)).resolves.toBeDefined();
      await expect(callComputerDriverTool('type_text', { pid: 123, text: 'agent' }, context)).resolves.toBeDefined();
    } finally { human.release(); vi.useRealTimers(); }
  });

  it.each([
    { include_screenshot: false, result: { degraded: true, degraded_reason: 'ax_window_unresolved', elements: [] } },
    { include_screenshot: true, result: { screenshot_frame_valid: false, screenshot_error: 'capture unavailable', elements: [] } },
    { include_screenshot: false, result: { ok: false, code: 'window_id_not_found' } },
  ])('revokes previous input authorization when explicit observation fails: $result', async ({ include_screenshot, result }) => {
    vi.useFakeTimers();
    const human = new HumanDesktopInput();
    const context = { sessionId: 'joint-failed-observation' };
    const target = { pid: 123, window_id: 7, include_screenshot };
    try {
      human.begin([{ kind: 'text', text: 'human' }]).complete();
      vi.advanceTimersByTime(HUMAN_INPUT_QUIET_MS);
      mcpCallToolMock.mockResolvedValue({ structuredContent: { elements: [], screenshot_frame_valid: true } });
      await callComputerDriverTool('get_window_state', target, context);
      mcpCallToolMock.mockResolvedValue({ structuredContent: result });
      await callComputerDriverTool('get_window_state', target, context);
      await expect(callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      await expect(callComputerDriverTool('type_text', { pid: 123, text: 'agent' }, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
    } finally { human.release(); vi.useRealTimers(); }
  });

  it('does not authorize input from an observation interrupted by remote input', async () => {
    vi.useFakeTimers();
    const human = new HumanDesktopInput();
    const context = { sessionId: 'joint-interrupted-observation' };
    const target = { pid: 123, window_id: 7, include_screenshot: false };
    const pending = createDeferred<unknown>();
    try {
      mcpCallToolMock.mockImplementation(({ name }) => name === 'get_window_state' ? pending.promise : { structuredContent: { ok: true } });
      const read = callComputerDriverTool('get_window_state', target, context);
      await vi.waitFor(() => expect(mcpCallToolMock.mock.calls.some(([call]) => call.name === 'get_window_state')).toBe(true));
      human.begin([{ kind: 'text', text: 'human' }]).complete();
      vi.advanceTimersByTime(HUMAN_INPUT_QUIET_MS);
      pending.resolve({ structuredContent: { elements: [], tree_markdown: 'window' } });
      await read;
      await expect(callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      await callComputerDriverTool('get_window_state', target, context);
      await expect(callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, context)).resolves.toBeDefined();
    } finally { human.release(); vi.useRealTimers(); }
  });

  it.each([
    { newerWindow: 7, cancel: false },
    { newerWindow: 7, cancel: true },
    { newerWindow: 8, cancel: false },
    { newerWindow: 8, cancel: true },
  ])('does not let a late observation undo newer failure: $newerWindow, cancelled=$cancel', async ({ newerWindow, cancel }) => {
    vi.useFakeTimers();
    const human = new HumanDesktopInput();
    const context = { sessionId: 'joint-concurrent-observation' };
    const target = { pid: 123, window_id: 7, include_screenshot: false };
    const pending = createDeferred<unknown>();
    try {
      human.begin([{ kind: 'text', text: 'human' }]).complete();
      vi.advanceTimersByTime(HUMAN_INPUT_QUIET_MS);
      mcpCallToolMock.mockImplementation(({ name }) => name === 'get_window_state' ? pending.promise : { structuredContent: { ok: true } });
      const older = callComputerDriverTool('get_window_state', target, context);
      await vi.waitFor(() => expect(mcpCallToolMock.mock.calls.some(([call]) => call.name === 'get_window_state')).toBe(true));
      mcpCallToolMock.mockResolvedValue({ structuredContent: { ok: false, code: 'window_id_not_found' } });
      const controller = new AbortController();
      if (cancel) controller.abort();
      const newer = callComputerDriverTool('get_window_state', { ...target, window_id: newerWindow }, { ...context, signal: controller.signal });
      if (cancel) await expect(newer).rejects.toBeDefined();
      else await newer;
      pending.resolve({ structuredContent: { elements: [], tree_markdown: 'window' } });
      await older;
      await expect(callComputerDriverTool('type_text', { pid: 123, text: 'agent' }, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      await expect(callComputerDriverTool('click', { pid: 123, window_id: newerWindow, x: 1, y: 1 }, context)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      mcpCallToolMock.mockResolvedValue({ structuredContent: { elements: [], tree_markdown: 'window' } });
      if (newerWindow !== 7) {
        await expect(callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, context)).resolves.toBeDefined();
      }
      await callComputerDriverTool('get_window_state', { ...target, window_id: newerWindow }, context);
      await expect(callComputerDriverTool('type_text', { pid: 123, text: 'agent' }, context)).resolves.toBeDefined();
    } finally { human.release(); vi.useRealTimers(); }
  });

  it('bounds delayed typing chunks while a remote input connection is open', async () => {
    const human = new HumanDesktopInput();
    try {
      mcpCallToolMock.mockResolvedValue({ structuredContent: { ok: true, effect: 'confirmed' } });
      await callComputerDriverTool('type_text', { pid: 123, window_id: 7, text: 'abc', delay_ms: 200 }, { sessionId: 'remote-slow-text' });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'type_text')
        .map(([call]) => call.arguments.text)).toEqual(['a', 'b', 'c']);
    } finally { human.release(); }
  });

  it('lets remote input proceed during driver startup and refuses the now-stale Agent action', async () => {
    const human = new HumanDesktopInput();
    let finish!: () => void;
    mcpConnectMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const action = callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, { sessionId: 'remote-startup' });
    const rejected = expect(action).rejects.toThrow('Agent yielded');
    try {
      await vi.waitFor(() => expect(mcpConnectMock).toHaveBeenCalled());
      const batch = human.begin([{ kind: 'text', text: 'human' }]);
      await batch.ready;
      batch.complete();
      finish();
      await rejected;
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(0);
    } finally { finish?.(); human.release(); }
  });

  it('keeps remote input waiting through driver teardown after an interrupted primitive', async () => {
    const human = new HumanDesktopInput();
    let batch: ReturnType<HumanDesktopInput['begin']> | undefined;
    let finish!: () => void;
    let delivered = false;
    mcpCallToolMock.mockImplementation(({ name }) => {
      if (name === 'type_text') {
        batch = human.begin([{ kind: 'text', text: 'human' }]);
        void batch.ready.then(() => { delivered = true; });
        throw new Error('session ended; tool call ignored');
      }
      if (name === 'end_session') return new Promise((resolve) => {
        finish = () => resolve({ structuredContent: { ok: true } });
      });
      return { structuredContent: { ok: true } };
    });
    const action = callComputerDriverTool('type_text', { pid: 123, window_id: 7, text: 'hello' }, { sessionId: 'remote-teardown' });
    const rejected = expect(action).rejects.toMatchObject({ code: 'ACTION_OUTCOME_UNKNOWN' });
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      expect(delivered).toBe(false);
      finish(); await rejected; await batch!.ready;
      expect(delivered).toBe(true);
      batch!.complete();
    } finally { finish?.(); human.release(); }
  });

  describe('Windows MCP startup budget', () => {
    const sessionId = 'windows-slow-start';
    const startupSnapshot = { ok: true, degraded: true, source: 'xdmaker_win32_fallback', windows: [] };

    beforeEach(() => {
      setPlatform('win32');
      vi.useFakeTimers();
      mcpCallToolMock.mockResolvedValue({ structuredContent: { windows: [] } });
    });

    afterEach(() => {
      vi.useRealTimers();
      setPlatform(originalPlatform);
    });

    async function listWindowsAfterSlowProbe(probeMs: number, args: string[]) {
      const probe = createDeferred<string[]>();
      const handshake = createDeferred<void>();
      resolveCuaMcpArgsMock.mockReturnValueOnce(probe.promise);
      mcpConnectMock.mockReturnValueOnce(handshake.promise);
      const result = Promise.allSettled([callComputerDriverTool('list_windows', {}, { sessionId })]);
      await vi.advanceTimersByTimeAsync(probeMs);
      probe.resolve(args);
      await vi.advanceTimersByTimeAsync(7_780);
      handshake.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(await result).toMatchObject([{ status: 'fulfilled', value: { windows: [] } }]);
    }

    it('dispatches after a slow help fallback and a 7.78 second handshake', async () => {
      await listWindowsAfterSlowProbe(3_000, ['mcp']);
      expect(mcpCloseMock).not.toHaveBeenCalled();
      expect(transportCtorMock.mock.calls[0][0].args).toEqual(['mcp']);
      expect(mcpListToolsMock).toHaveBeenCalledTimes(1);
      expect(mcpCallToolMock.mock.calls.map(([tool]) => tool.name)).toContain('list_windows');
    });

    it('keeps the separate probe budget for runtimes without the Desktop adapter', async () => {
      const runtime = createComputerRuntime({
        downloadEdition: 'dev',
        getPath: () => os.tmpdir(),
        powerMonitor: { on: vi.fn(), getSystemIdleTime: () => 3600, getSystemIdleState: () => 'active' },
        outboundFetch: vi.fn(),
        resolveOutboundProxy: vi.fn(),
        isSecureTarget: vi.fn(),
      });
      const probe = createDeferred<string[]>();
      const handshake = createDeferred<void>();
      resolveCuaMcpArgsMock.mockReturnValueOnce(probe.promise);
      mcpConnectMock.mockReturnValueOnce(handshake.promise);
      mockWin32FallbackSpawn({ windows: [], processes: [] });
      try {
        const outcome = Promise.allSettled([runtime.callComputerDriverTool('list_windows', {}, { sessionId })]);
        await vi.advanceTimersByTimeAsync(3_000);
        probe.resolve(['mcp']);
        await vi.advanceTimersByTimeAsync(7_780);
        handshake.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(mcpCloseMock).not.toHaveBeenCalled();
        expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(0);
        expect(await outcome).toMatchObject([{ status: 'fulfilled', value: { windows: [] } }]);
        expect(mcpCallToolMock.mock.calls.map(([tool]) => tool.name)).toContain('list_windows');
      } finally {
        handshake.resolve();
        await runtime.dispose();
      }
    });

    it('closes a stalled probe and ignores its late result', async () => {
      const probe = createDeferred<string[]>();
      resolveCuaMcpArgsMock.mockReturnValueOnce(probe.promise);
      mockWin32FallbackSpawn({ windows: [], processes: [] });
      const call = callComputerDriverTool('list_windows', {}, { sessionId });
      const outcome = Promise.allSettled([call]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      probe.resolve(['mcp']);
      await vi.advanceTimersByTimeAsync(0);
      expect(await outcome).toMatchObject([{ status: 'fulfilled', value: startupSnapshot }]);
      expect(transportCtorMock).not.toHaveBeenCalled();
      expect(mcpCallToolMock).not.toHaveBeenCalled();
    });

    it.each(['connect', 'tools/list'])('bounds %s within one handshake budget and retries with a fresh probe', async (phase) => {
      const handshake = createDeferred<void>();
      mcpConnectMock.mockReturnValueOnce(handshake.promise);
      if (phase === 'tools/list') mcpListToolsMock.mockReturnValueOnce(createDeferred<unknown>().promise);
      mockWin32FallbackSpawn({ windows: [], processes: [] });
      const call = callComputerDriverTool('list_windows', {}, { sessionId });
      const snapshot = expect(call).resolves.toMatchObject(startupSnapshot);
      await vi.advanceTimersByTimeAsync(8_000);
      if (phase === 'tools/list') handshake.resolve();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(mcpCloseMock).not.toHaveBeenCalled();
      expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await snapshot;
      expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(1);
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      expect(mcpCallToolMock).not.toHaveBeenCalled();

      await listWindowsAfterSlowProbe(2_900, ['mcp', '--legacy-mcp']);
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([
        ['mcp'], ['mcp', '--legacy-mcp'],
      ]);
    });
  });

  describe('Windows packed MCP probe fallback', () => {
    const context = { sessionId: 'windows-packed-probe' };
    const packedTools = ['apps', 'computer'].map((name) => ({
      name, inputSchema: { type: 'object', additionalProperties: true },
    }));

    function respondToHelpProbe(error: Error | null, help = '') {
      vi.mocked(execFile).mockImplementationOnce(((_file: unknown, args: unknown, _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        expect(args).toEqual(['mcp', '--help']);
        queueMicrotask(() => callback(error, help, ''));
        return { kill: vi.fn() };
      }) as unknown as typeof execFile);
    }

    beforeEach(async () => {
      setPlatform('win32');
      spawnMock.mockImplementation(() => { throw new Error('Unexpected process spawn'); });
      const actual = await vi.importActual<typeof import('../computer-mcp-args.js')>('../computer-mcp-args.js');
      resolveCuaMcpArgsMock.mockReset().mockImplementation(actual.resolveCuaMcpArgs);
      vi.mocked(execFile).mockReset().mockImplementation(() => { throw new Error('Unexpected help probe'); });
      mcpCallToolMock.mockResolvedValue({ structuredContent: { windows: [] } });
    });

    afterEach(async () => {
      try {
        await cleanupComputerDriverSession(context.sessionId);
      } finally {
        resolveCuaMcpArgsMock.mockReset();
        vi.mocked(execFile).mockReset();
        setPlatform(originalPlatform);
      }
    });

    it.each(['timed out', 'failed'])('reprobes on the next call after help probing %s and a packed-only catalog', async (message) => {
      respondToHelpProbe(new Error(message));
      respondToHelpProbe(null, 'Options:\n  --legacy-mcp    Serve individual tools\n');
      mcpListToolsMock.mockResolvedValueOnce({ tools: packedTools });

      await expect(callComputerDriverTool('list_windows', {}, context))
        .rejects.toMatchObject({ code: 'COMPUTER_DRIVER_INCOMPATIBLE' });
      expect(mcpCallToolMock).not.toHaveBeenCalled();
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([['mcp']]);
      expect(execFile).toHaveBeenCalledTimes(1);

      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      expect(execFile).toHaveBeenCalledTimes(2);
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      expect(mcpListToolsMock).toHaveBeenCalledTimes(2);
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([
        ['mcp'], ['mcp', '--legacy-mcp'],
      ]);
      expect(mcpCallToolMock.mock.calls.map(([call]) => call.name)).toEqual(['list_windows', 'list_windows']);
    });

    it('keeps a working legacy connection when help probing fails', async () => {
      respondToHelpProbe(new Error('timed out'));

      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(mcpCloseMock).not.toHaveBeenCalled();
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([['mcp']]);
    });

    it('does not reject a mixed tool catalog with a traditional tool on a later page', async () => {
      respondToHelpProbe(new Error('timed out'));
      mcpListToolsMock.mockResolvedValueOnce({ tools: packedTools, nextCursor: 'legacy' });
      mcpListToolsMock.mockResolvedValueOnce({ tools: [{
        name: 'list_windows', inputSchema: { type: 'object', additionalProperties: true },
      }] });

      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      await expect(callComputerDriverTool('get_screen_size', {}, context))
        .rejects.toMatchObject({ code: 'COMPUTER_DRIVER_INCOMPATIBLE' });
      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(mcpListToolsMock).toHaveBeenCalledTimes(2);
      expect(mcpCloseMock).not.toHaveBeenCalled();
    });

    it.each([
      { help: 'Options:\n  --direct    Own the runtime\n', args: ['mcp'] },
      { help: 'Options:\n  --legacy-mcp    Serve individual tools\n', args: ['mcp', '--legacy-mcp'] },
    ])('reprobes on the next request when help probing succeeds without list_windows ($args)', async ({ help, args }) => {
      respondToHelpProbe(null, help);
      respondToHelpProbe(null, help);
      mcpListToolsMock.mockResolvedValue({ tools: packedTools });

      await expect(callComputerDriverTool('list_windows', {}, context))
        .rejects.toMatchObject({ code: 'COMPUTER_DRIVER_INCOMPATIBLE' });
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      await expect(callComputerDriverTool('list_windows', {}, context))
        .rejects.toMatchObject({ code: 'COMPUTER_DRIVER_INCOMPATIBLE' });
      expect(execFile).toHaveBeenCalledTimes(2);
      expect(mcpCloseMock).toHaveBeenCalledTimes(2);
      expect(mcpListToolsMock).toHaveBeenCalledTimes(2);
      expect(mcpCallToolMock).not.toHaveBeenCalled();
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([args, args]);
    });
  });

  describe('macOS packed MCP probe fallback', () => {
    const context = { sessionId: 'darwin-packed-probe' };
    const packedTools = ['apps', 'computer'].map((name) => ({
      name, inputSchema: { type: 'object', additionalProperties: true },
    }));

    function respondToHelpProbe(error: Error | null, help = '') {
      vi.mocked(execFile).mockImplementationOnce(((_file: unknown, args: unknown, _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        expect(args).toEqual(['mcp', '--help']);
        queueMicrotask(() => callback(error, help, ''));
        return { kill: vi.fn() };
      }) as unknown as typeof execFile);
    }

    beforeEach(async () => {
      setPlatform('darwin');
      spawnMock.mockImplementation(() => { throw new Error('Unexpected process spawn'); });
      const actual = await vi.importActual<typeof import('../computer-mcp-args.js')>('../computer-mcp-args.js');
      resolveCuaMcpArgsMock.mockReset().mockImplementation(actual.resolveCuaMcpArgs);
      vi.mocked(execFile).mockReset().mockImplementation(() => { throw new Error('Unexpected help probe'); });
      mcpCallToolMock.mockResolvedValue({ structuredContent: { windows: [] } });
    });

    afterEach(async () => {
      try {
        await cleanupComputerDriverSession(context.sessionId);
      } finally {
        resolveCuaMcpArgsMock.mockReset();
        vi.mocked(execFile).mockReset();
        setPlatform(originalPlatform);
      }
    });

    it.each(['timed out', 'failed'])('closes the cached connection and reprobes on the next call after help probing %s and a packed-only catalog', async (message) => {
      respondToHelpProbe(new Error(message));
      respondToHelpProbe(null, 'Options:\n  --legacy-mcp    Serve individual tools\n');
      mcpListToolsMock.mockResolvedValueOnce({ tools: packedTools });

      await expect(callComputerDriverTool('list_windows', {}, context)).rejects.toMatchObject({
        code: 'COMPUTER_DRIVER_INCOMPATIBLE',
        message: expect.stringMatching(/request the window list again to re-probe[\s\S]*update or reinstall a compatible driver/i),
      });
      expect(mcpCallToolMock).not.toHaveBeenCalled();
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([['mcp']]);
      expect(execFile).toHaveBeenCalledTimes(1);

      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      expect(execFile).toHaveBeenCalledTimes(2);
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      expect(mcpListToolsMock).toHaveBeenCalledTimes(2);
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([
        ['mcp'], ['mcp', '--legacy-mcp'],
      ]);
      expect(mcpCallToolMock.mock.calls.map(([call]) => call.name)).toEqual(['list_windows', 'list_windows']);
    });

    it('does not replay an action whose startup probe failure found a packed-only catalog', async () => {
      respondToHelpProbe(new Error('timed out'));
      respondToHelpProbe(null, 'Options:\n  --legacy-mcp    Serve individual tools\n');
      mcpListToolsMock.mockResolvedValueOnce({ tools: packedTools });

      await expect(callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, context))
        .rejects.toMatchObject({ code: 'COMPUTER_DRIVER_INCOMPATIBLE' });
      expect(mcpCallToolMock).not.toHaveBeenCalled();
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([['mcp']]);

      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      expect(mcpCallToolMock.mock.calls.map(([call]) => call.name)).toContain('list_windows');
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(0);
      expect(execFile).toHaveBeenCalledTimes(2);
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([
        ['mcp'], ['mcp', '--legacy-mcp'],
      ]);
    });

    it('keeps a working legacy connection when help probing fails', async () => {
      respondToHelpProbe(new Error('timed out'));

      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(mcpCloseMock).not.toHaveBeenCalled();
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([['mcp']]);
    });

    it('does not reject a mixed tool catalog with a traditional tool on a later page', async () => {
      respondToHelpProbe(new Error('timed out'));
      mcpListToolsMock.mockResolvedValueOnce({ tools: packedTools, nextCursor: 'legacy' });
      mcpListToolsMock.mockResolvedValueOnce({ tools: [{
        name: 'list_windows', inputSchema: { type: 'object', additionalProperties: true },
      }] });

      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      await expect(callComputerDriverTool('get_screen_size', {}, context))
        .rejects.toMatchObject({ code: 'COMPUTER_DRIVER_INCOMPATIBLE' });
      await expect(callComputerDriverTool('list_windows', {}, context)).resolves.toEqual({ windows: [] });
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(mcpListToolsMock).toHaveBeenCalledTimes(2);
      expect(mcpCloseMock).not.toHaveBeenCalled();
      expect(mcpCallToolMock.mock.calls.map(([call]) => call.name).filter((name) => name === 'list_windows'))
        .toHaveLength(2);
    });

    it.each([
      { help: 'Options:\n  --direct    Own the runtime\n', args: ['mcp'] },
      { help: 'Options:\n  --legacy-mcp    Serve individual tools\n', args: ['mcp', '--legacy-mcp'] },
    ])('reprobes on the next request when help probing succeeds without list_windows ($args)', async ({ help, args }) => {
      respondToHelpProbe(null, help);
      respondToHelpProbe(null, help);
      mcpListToolsMock.mockResolvedValue({ tools: packedTools });

      await expect(callComputerDriverTool('list_windows', {}, context)).rejects.toMatchObject({
        code: 'COMPUTER_DRIVER_INCOMPATIBLE',
        message: expect.stringMatching(/does not advertise list_windows[\s\S]*request the window list again to re-probe[\s\S]*update or reinstall a compatible driver/i),
      });
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      await expect(callComputerDriverTool('list_windows', {}, context))
        .rejects.toMatchObject({ code: 'COMPUTER_DRIVER_INCOMPATIBLE' });
      expect(execFile).toHaveBeenCalledTimes(2);
      expect(mcpCloseMock).toHaveBeenCalledTimes(2);
      expect(mcpListToolsMock).toHaveBeenCalledTimes(2);
      expect(mcpCallToolMock).not.toHaveBeenCalled();
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([args, args]);
    });
  });

  describe('Linux packed MCP probe fallback', () => {
    const context = { sessionId: 'linux-packed-probe' };
    const packedTools = ['apps', 'computer'].map((name) => ({
      name, inputSchema: { type: 'object', additionalProperties: true },
    }));

    function respondToHelpProbe(error: Error | null, help = '') {
      vi.mocked(execFile).mockImplementationOnce(((_file: unknown, args: unknown, _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        expect(args).toEqual(['mcp', '--help']);
        queueMicrotask(() => callback(error, help, ''));
        return { kill: vi.fn() };
      }) as unknown as typeof execFile);
    }

    beforeEach(async () => {
      setPlatform('linux');
      spawnMock.mockImplementation(() => { throw new Error('Unexpected process spawn'); });
      const actual = await vi.importActual<typeof import('../computer-mcp-args.js')>('../computer-mcp-args.js');
      resolveCuaMcpArgsMock.mockReset().mockImplementation(actual.resolveCuaMcpArgs);
      vi.mocked(execFile).mockReset().mockImplementation(() => { throw new Error('Unexpected help probe'); });
      mcpCallToolMock.mockResolvedValue({ structuredContent: { width: 1920, height: 1080 } });
    });

    afterEach(async () => {
      try {
        await cleanupComputerDriverSession(context.sessionId);
      } finally {
        resolveCuaMcpArgsMock.mockReset();
        vi.mocked(execFile).mockReset();
        setPlatform(originalPlatform);
      }
    });

    it('closes the cached connection and reprobes on the next call after help probing fails and a packed-only catalog', async () => {
      respondToHelpProbe(new Error('timed out'));
      respondToHelpProbe(null, 'Options:\n  --legacy-mcp    Serve individual tools\n');
      mcpListToolsMock.mockResolvedValueOnce({ tools: packedTools });

      await expect(callComputerDriverTool('get_screen_size', {}, context))
        .rejects.toMatchObject({ code: 'COMPUTER_DRIVER_INCOMPATIBLE' });
      expect(mcpCallToolMock).not.toHaveBeenCalled();
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([['mcp']]);
      expect(execFile).toHaveBeenCalledTimes(1);

      await expect(callComputerDriverTool('get_screen_size', {}, context))
        .resolves.toEqual({ width: 1920, height: 1080 });
      expect(execFile).toHaveBeenCalledTimes(2);
      expect(mcpListToolsMock).toHaveBeenCalledTimes(2);
      expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([
        ['mcp'], ['mcp', '--legacy-mcp'],
      ]);
    });
  });

  describe('shared runtime MCP startup budget', () => {
    const sessionId = 'shared-slow-start';

    function createRuntimeWithoutDesktopAdapter() {
      return createComputerRuntime({
        downloadEdition: 'dev',
        getPath: () => os.tmpdir(),
        powerMonitor: { on: vi.fn(), getSystemIdleTime: () => 3600, getSystemIdleState: () => 'active' },
        outboundFetch: vi.fn(),
        resolveOutboundProxy: vi.fn(),
        isSecureTarget: vi.fn(),
      });
    }

    beforeEach(() => {
      setPlatform('linux');
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      setPlatform(originalPlatform);
    });

    it('dispatches after a slow help probe and a 7.78 second handshake with paginated tools/list', async () => {
      const runtime = createRuntimeWithoutDesktopAdapter();
      const probe = createDeferred<string[]>();
      const handshake = createDeferred<void>();
      const firstPage = createDeferred<void>();
      const secondPage = createDeferred<void>();
      resolveCuaMcpArgsMock.mockReturnValueOnce(probe.promise);
      mcpConnectMock.mockReturnValueOnce(handshake.promise);
      mcpListToolsMock
        .mockImplementationOnce(async () => {
          await firstPage.promise;
          return { tools: [{ name: 'list_windows', inputSchema: { type: 'object' } }], nextCursor: 'page-2' };
        })
        .mockImplementationOnce(async () => {
          await secondPage.promise;
          return { tools: [{ name: 'get_screen_size', inputSchema: { type: 'object' } }] };
        });
      mcpCallToolMock.mockResolvedValue({ structuredContent: { windows: [{ window_id: 9 }] } });
      try {
        const outcome = Promise.allSettled([runtime.callComputerDriverTool('list_windows', {}, { sessionId })]);
        await vi.advanceTimersByTimeAsync(2_900);
        expect(mcpConnectMock).not.toHaveBeenCalled();
        probe.resolve(['mcp', '--legacy-mcp']);
        await vi.advanceTimersByTimeAsync(0);
        expect(mcpConnectMock).toHaveBeenCalledTimes(1);
        expect(transportCtorMock.mock.calls[0][0].args).toEqual(['mcp', '--legacy-mcp']);
        await vi.advanceTimersByTimeAsync(3_500);
        handshake.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(mcpListToolsMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(2_000);
        firstPage.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(mcpListToolsMock).toHaveBeenLastCalledWith({ cursor: 'page-2' });
        await vi.advanceTimersByTimeAsync(2_300);
        expect(mcpCloseMock).not.toHaveBeenCalled();
        secondPage.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(await outcome).toMatchObject([{ status: 'fulfilled', value: { windows: [{ window_id: 9 }] } }]);
        expect(mcpListToolsMock).toHaveBeenCalledTimes(2);
        expect(mcpCallToolMock.mock.calls.map(([tool]) => tool.name)).toContain('list_windows');
      } finally {
        handshake.resolve();
        firstPage.resolve();
        secondPage.resolve();
        await runtime.dispose();
      }
    });

    it('keeps a full 10 second connect and tools/list budget after the probe times out and falls back', async () => {
      const runtime = createRuntimeWithoutDesktopAdapter();
      const probe = createDeferred<string[]>();
      const handshake = createDeferred<void>();
      const tools = createDeferred<void>();
      resolveCuaMcpArgsMock.mockReturnValueOnce(probe.promise);
      mcpConnectMock.mockReturnValueOnce(handshake.promise);
      mcpListToolsMock.mockImplementationOnce(async () => {
        await tools.promise;
        return { tools: [{ name: 'list_windows', inputSchema: { type: 'object' } }] };
      });
      mcpCallToolMock.mockResolvedValue({ structuredContent: { windows: [] } });
      try {
        const outcome = Promise.allSettled([runtime.callComputerDriverTool('list_windows', {}, { sessionId })]);
        await vi.advanceTimersByTimeAsync(3_000);
        probe.resolve(['mcp']);
        await vi.advanceTimersByTimeAsync(0);
        expect(transportCtorMock.mock.calls[0][0].args).toEqual(['mcp']);
        await vi.advanceTimersByTimeAsync(8_000);
        handshake.resolve();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(1_999);
        expect(mcpCloseMock).not.toHaveBeenCalled();
        tools.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(await outcome).toMatchObject([{ status: 'fulfilled', value: { windows: [] } }]);
        expect(mcpListToolsMock).toHaveBeenCalledTimes(1);
        expect(mcpCallToolMock.mock.calls.map(([tool]) => tool.name)).toContain('list_windows');
      } finally {
        handshake.resolve();
        tools.resolve();
        await runtime.dispose();
      }
    });

    it('does not start the driver when the session closes during probing', async () => {
      const runtime = createRuntimeWithoutDesktopAdapter();
      const probe = createDeferred<string[]>();
      const started = createDeferred<void>();
      resolveCuaMcpArgsMock.mockImplementationOnce(() => {
        started.resolve();
        return probe.promise;
      });
      try {
        const call = runtime.callComputerDriverTool('list_windows', {}, { sessionId });
        await started.promise;
        const closing = runtime.cleanupComputerDriverSession(sessionId);
        probe.resolve(['mcp', '--legacy-mcp']);
        await expect(call).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
        await closing;
        expect(transportCtorMock).not.toHaveBeenCalled();
        expect(mcpConnectMock).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        probe.resolve(['mcp']);
        await runtime.dispose();
      }
    });
  });

  it('does not start the driver after a session closes during MCP argument probing', async () => {
    const probe = createDeferred<string[]>();
    const started = createDeferred<void>();
    resolveCuaMcpArgsMock.mockImplementationOnce(() => {
      started.resolve();
      return probe.promise;
    });
    const sessionId = 'closed-during-mcp-probe';
    const call = callComputerDriverTool('list_windows', {}, { sessionId });
    await started.promise;
    const closing = cleanupComputerDriverSession(sessionId);
    probe.resolve(['mcp', '--legacy-mcp']);
    await expect(call).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    await closing;
    expect(transportCtorMock).not.toHaveBeenCalled();
    expect(mcpCallToolMock).not.toHaveBeenCalled();
  });

  it.each(['connect', 'tools/list'] as const)('cancels the caller during %s without interrupting shared startup', async (phase) => {
    mcpCallToolMock.mockResolvedValue({ structuredContent: { width: 1920, height: 1080 } });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    if (phase === 'connect') mcpConnectMock.mockImplementationOnce(() => pending);
    else mcpListToolsMock.mockImplementationOnce(async () => {
      await pending;
      return { tools: [{ name: 'get_screen_size', inputSchema: { type: 'object' } }] };
    });
    const controller = new AbortController();
    const cancelled = callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, {
      sessionId: 'startup-cancel', signal: controller.signal,
    });
    const rejected = expect(cancelled).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    await vi.waitFor(() => expect(phase === 'connect' ? mcpConnectMock : mcpListToolsMock).toHaveBeenCalledTimes(1));
    const otherCaller = callComputerDriverTool('get_screen_size', {}, { sessionId: 'startup-cancel' });
    controller.abort();
    await rejected;
    expect(mcpCallToolMock).not.toHaveBeenCalled();
    expect(mcpCloseMock).not.toHaveBeenCalled();
    finish();
    await otherCaller;
    expect(mcpConnectMock).toHaveBeenCalledTimes(1);
    expect(mcpCallToolMock.mock.calls.map(([call]) => call.name)).toEqual(['get_screen_size']);
  });

  it('cancels a fresh-session retry while its connection is still pending', async () => {
    let finish!: () => void;
    mcpConnectMock.mockResolvedValueOnce(undefined).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    mcpCallToolMock.mockImplementation(({ name }) => {
      if (name === 'get_window_state') throw new Error('Not connected');
      return { structuredContent: { ok: true } };
    });
    const controller = new AbortController();
    const call = callComputerDriverTool('get_window_state', { pid: 123, window_id: 7 }, {
      sessionId: 'retry-startup-cancel', signal: controller.signal,
    });
    const rejected = expect(call).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    await vi.waitFor(() => expect(mcpConnectMock).toHaveBeenCalledTimes(2));
    controller.abort();
    await rejected;
    finish();
    await Promise.resolve();
    expect(mcpCallToolMock.mock.calls.filter(([tool]) => tool.name === 'get_window_state')).toHaveLength(1);
  });

  it('stops optional cursor setup as soon as cancellation arrives', async () => {
    const controller = new AbortController();
    mcpCallToolMock.mockImplementation(({ name }) => {
      if (name === 'set_agent_cursor_motion') controller.abort();
      return { structuredContent: { ok: true } };
    });
    await expect(callComputerDriverTool('click', { pid: 123, window_id: 7, x: 10, y: 20 }, {
      sessionId: 'setup-cancel', signal: controller.signal,
    })).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(mcpCallToolMock.mock.calls.map(([call]) => call.name)).toEqual(['set_agent_cursor_motion']);
    expect(mcpCloseMock).not.toHaveBeenCalled();
  });

  it('negotiates paginated tools once per connection and fails unsupported actions locally', async () => {
    mcpListToolsMock.mockReset();
    mcpListToolsMock.mockResolvedValueOnce({ tools: [], nextCursor: 'next' }).mockResolvedValueOnce({ tools: [
      { name: 'list_windows', inputSchema: { type: 'object', additionalProperties: true } },
    ] });
    mcpCallToolMock.mockResolvedValue({ structuredContent: { windows: [] } });
    await callComputerDriverTool('list_windows', {}, { sessionId: 'pagination' });
    await callComputerDriverTool('list_windows', {}, { sessionId: 'pagination' });
    await expect(callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, { sessionId: 'pagination' }))
      .rejects.toMatchObject({ code: 'COMPUTER_DRIVER_INCOMPATIBLE' });
    expect(mcpListToolsMock).toHaveBeenCalledTimes(2);
    expect(mcpListToolsMock).toHaveBeenLastCalledWith({ cursor: 'next' });
    expect(mcpCallToolMock.mock.calls.map(([call]) => call.name)).toEqual(['list_windows', 'list_windows']);
  });

  it('rotates the driver session and retries once when cua-driver reports session ended', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '"session ended; tool call ignored"' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"screenshot_file_path":"/tmp/recovered.png"}' }] });

    await expect(callComputerDriverTool('get_window_state', {
      pid: 123,
      window_id: 7,
      capture_mode: 'vision',
      session: 'caller-supplied',
    }, { sessionId: 'session-stale' })).resolves.toEqual({
      ok: true,
      screenshot_file_path: '/tmp/recovered.png',
    });

    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
    expect(mcpCloseMock).toHaveBeenCalledTimes(1);
    const stateCalls = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'get_window_state');
    expectDriverSessionGenerations(
      stateCalls.map((call) => (call?.arguments as { session: string }).session),
      'session-stale',
      [0, 1],
    );
  });

  it('rotates and retries when cua-driver rejects a call because the named session has ended', async () => {
    mcpCallToolMock.mockImplementation((call: { name: string; arguments: Record<string, unknown> }) => {
      if (call.name === 'end_session') {
        return { content: [{ type: 'text', text: '{"ok":true}' }] };
      }
      if (call.name === 'list_windows') {
        const generation = driverSessionGeneration(
          String(call.arguments.session),
          'session-ended-rejected',
        );
        if (generation === 0) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `session '${String(call.arguments.session)}' has ended; tool call '${call.name}' was rejected`,
            }],
          };
        }
        return {
          content: [{ type: 'text', text: '{"ok":true,"windows":[{"window_id":9}]}' }],
        };
      }
      throw new Error(`unexpected call ${call.name}`);
    });

    await expect(callComputerDriverTool('list_windows', {
      session: 'caller-supplied',
    }, { sessionId: 'session-ended-rejected' })).resolves.toEqual({
      ok: true,
      windows: [{ window_id: 9 }],
    });

    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
    expect(mcpCloseMock).toHaveBeenCalledTimes(1);
    const listCalls = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'list_windows');
    expectDriverSessionGenerations(
      listCalls.map((call) => (call?.arguments as { session: string }).session),
      'session-ended-rejected',
      [0, 1],
    );
  });

  it('rotates the driver session and retries once when cua-driver reports not connected', async () => {
    mcpCallToolMock
      .mockRejectedValueOnce(new Error('Not connected'))
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"windows":[{"window_id":9}]}' }] });

    await expect(callComputerDriverTool('list_windows', {
      session: 'caller-supplied',
    }, { sessionId: 'session-not-connected' })).resolves.toEqual({
      ok: true,
      windows: [{ window_id: 9 }],
    });

    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
    expect(mcpCloseMock).toHaveBeenCalledTimes(1);
    const listCalls = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'list_windows');
    expectDriverSessionGenerations(
      listCalls.map((call) => (call?.arguments as { session: string }).session),
      'session-not-connected',
      [0, 1],
    );
  });

  it('classifies a stale driver element_token as STALE_SNAPSHOT so the model re-reads the window', async () => {
    mcpCallToolMock.mockImplementation(({ name }) => name === 'click'
      ? { isError: true, content: [{ type: 'text', text: 'element_token is stale; call get_window_state again to refresh\nNext: That element_token comes from an older read. Read the window again for fresh tokens, then act with the new one.' }] }
      : { structuredContent: { ok: true } });
    await expect(callComputerDriverTool('click', { pid: 123, window_id: 7, element_token: 's1:4' }, {
      sessionId: 'stale-driver-token',
    })).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
  });

  it('replaces the driver advice that a valid menu path does not exist when the window was not key', async () => {
    mcpCallToolMock.mockImplementation(({ name }) => name === 'invoke_menu'
      ? { isError: true, content: [{ type: 'text', text: 'invoke_menu: target window 41 did not become stably key and frontmost\nNext: That menu path or option does not exist in the app right now. Read the window to see the exact menu titles, then retry with them.' }] }
      : { structuredContent: { ok: true } });
    const failure = await callComputerDriverTool('invoke_menu', { pid: 123, window_id: 41, path: ['Debug', 'Attach to Process'] }, {
      sessionId: 'menu-not-key',
    }).then(() => new Error('resolved'), (error: unknown) => error as Error);
    expect(failure.message).toContain('did not become stably key and frontmost');
    expect(failure.message).not.toContain('does not exist');
    expect(failure.message).toContain('menu path can still be right');
  });

  it('reports an action as not sent when the driver connection had already closed', async () => {
    mcpCallToolMock.mockImplementation(({ name }) => {
      if (name === 'click') throw new Error('Not connected');
      return { structuredContent: { ok: true } };
    });
    const failure = await callComputerDriverTool('click', { pid: 123, window_id: 7, x: 10, y: 20 }, {
      sessionId: 'closed-before-click',
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'STALE_SNAPSHOT', message: expect.stringContaining('not sent') });
    expect((failure as { outcomeUnknown?: boolean }).outcomeUnknown).toBeFalsy();
    expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(1);
  });

  it('keeps chunked text outcome unknown when the connection closes after earlier chunks were sent', async () => {
    let typed = 0;
    mcpCallToolMock.mockImplementation(({ name }) => {
      if (name === 'type_text' && ++typed === 2) throw new Error('Not connected');
      return { content: [{ type: 'text', text: '{"ok":true,"inserted":400}' }] };
    });
    await expect(callComputerDriverTool('type_text', {
      pid: 123, window_id: 7, text: 'a'.repeat(850),
    }, { sessionId: 'closed-mid-text' })).rejects.toMatchObject({
      code: 'ACTION_OUTCOME_UNKNOWN', outcomeUnknown: true,
    });
  });

  it('starts a fresh driver session for the next call once the driver process exits', async () => {
    resolveCuaMcpArgsMock.mockResolvedValueOnce(['mcp']).mockResolvedValueOnce(['mcp', '--legacy-mcp']);
    mcpCallToolMock.mockResolvedValue({ structuredContent: { ok: true } });
    await callComputerDriverTool('get_screen_size', {}, { sessionId: 'driver-exited' });
    const closedClient = vi.mocked(Client).mock.results.at(-1)?.value as { onclose?: () => void };
    closedClient.onclose?.();
    await vi.waitFor(() => expect(mcpCloseMock).toHaveBeenCalledTimes(1));
    expect(mcpCallToolMock.mock.calls.some(([call]) => call.name === 'end_session')).toBe(false);
    await callComputerDriverTool('click', { pid: 123, window_id: 7, x: 10, y: 20 }, { sessionId: 'driver-exited' });
    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
    expect(transportCtorMock.mock.calls.map(([params]) => params.args)).toEqual([
      ['mcp'], ['mcp', '--legacy-mcp'],
    ]);
  });

  it('rotates the driver session and retries once when cua-driver returns Not connected as an error result', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'text', text: 'Not connected' }],
      })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"windows":[{"window_id":9}]}' }] });

    await expect(callComputerDriverTool('list_windows', {
      session: 'caller-supplied',
    }, { sessionId: 'session-not-connected-error' })).resolves.toEqual({
      ok: true,
      windows: [{ window_id: 9 }],
    });

    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
    expect(mcpCloseMock).toHaveBeenCalledTimes(1);
    const listCalls = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'list_windows');
    expectDriverSessionGenerations(
      listCalls.map((call) => (call?.arguments as { session: string }).session),
      'session-not-connected-error',
      [0, 1],
    );
  });

  it('falls back to one-shot CLI when cua-driver returns Not connected as plain text on a basic state tool', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'Not connected' }] });
    mockDriverSpawn({ stdout: '{"ok":true,"width":1920,"height":1080}\n' });

    await expect(callComputerDriverTool('get_screen_size', {}, { sessionId: 'session-not-connected-plain' })).resolves.toEqual({
      ok: true,
      width: 1920,
      height: 1080,
    });

    expect(mcpConnectMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(expect.stringContaining('cua-driver'), ['call', 'get_screen_size'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    expect(driverStdinWrites).toEqual(['{}\n']);
    const screenCalls = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'get_screen_size');
    expect(screenCalls).toHaveLength(1);
    expect(screenCalls.every((call) => (call?.arguments as Record<string, unknown>).session === undefined)).toBe(true);
  });

  it('falls back to one-shot CLI for basic state tools after a cua-driver MCP timeout', async () => {
    vi.useFakeTimers();
    try {
      const timedOutCall = createDeferred<unknown>();
      mcpCallToolMock.mockReturnValueOnce(timedOutCall.promise);
      mockDriverSpawn({ stdout: '{"ok":true,"width":1920,"height":1080}\n' });

      const call = callComputerDriverTool('get_screen_size', {}, { sessionId: 'session-light-timeout' });
      const assertion = expect(call).resolves.toEqual({
        ok: true,
        width: 1920,
        height: 1080,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;

      expect(mcpConnectMock).toHaveBeenCalledTimes(1);
      expect(spawnMock).toHaveBeenCalledWith(expect.stringContaining('cua-driver'), ['call', 'get_screen_size'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      expect(driverStdinWrites).toEqual(['{}\n']);
      const screenCalls = mcpCallToolMock.mock.calls
        .map((mockCall) => mockCall[0])
        .filter((mockCall) => mockCall?.name === 'get_screen_size');
      expect(screenCalls).toHaveLength(1);
      expect(screenCalls.every((mockCall) => (mockCall?.arguments as Record<string, unknown>).session === undefined)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores stdin stream errors while the one-shot CLI fallback process resolves normally', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'Not connected' }] });
    mockDriverSpawn({
      stdout: '{"ok":true,"width":1280,"height":720}\n',
      stdinError: new Error('stdin closed'),
    });

    await expect(callComputerDriverTool('get_screen_size', {}, { sessionId: 'session-cli-stdin-error' })).resolves.toEqual({
      ok: true,
      width: 1280,
      height: 720,
    });

    expect(spawnMock).toHaveBeenCalledWith(expect.stringContaining('cua-driver'), ['call', 'get_screen_size'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    expect(driverStdinWrites).toEqual(['{}\n']);
  });

  it('falls back to one-shot CLI for get_cursor_position after a cua-driver MCP timeout', async () => {
    vi.useFakeTimers();
    try {
      const timedOutCall = createDeferred<unknown>();
      mcpCallToolMock.mockReturnValueOnce(timedOutCall.promise);
      mockDriverSpawn({ stdout: '{"ok":true,"x":120,"y":240}\n' });

      const call = callComputerDriverTool('get_cursor_position', {}, { sessionId: 'session-cursor-position-timeout' });
      const assertion = expect(call).resolves.toEqual({
        ok: true,
        x: 120,
        y: 240,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;

      expect(mcpConnectMock).toHaveBeenCalledTimes(1);
      expect(spawnMock).toHaveBeenCalledWith(expect.stringContaining('cua-driver'), ['call', 'get_cursor_position'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      expect(driverStdinWrites).toEqual(['{}\n']);
      const cursorCalls = mcpCallToolMock.mock.calls
        .map((mockCall) => mockCall[0])
        .filter((mockCall) => mockCall?.name === 'get_cursor_position');
      expect(cursorCalls).toHaveLength(1);
      expect(cursorCalls.every((mockCall) => (mockCall?.arguments as Record<string, unknown>).session === undefined)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to one-shot CLI when get_screen_size returns Not connected as an error result', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'text', text: 'Not connected' }],
      });
    mockDriverSpawn({ stdout: '{"ok":true,"width":2560,"height":1440}\n' });

    await expect(callComputerDriverTool('get_screen_size', {}, { sessionId: 'session-screen-error-result' })).resolves.toEqual({
      ok: true,
      width: 2560,
      height: 1440,
    });

    expect(mcpConnectMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(expect.stringContaining('cua-driver'), ['call', 'get_screen_size'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    expect(driverStdinWrites).toEqual(['{}\n']);
    const screenCalls = mcpCallToolMock.mock.calls
      .map((mockCall) => mockCall[0])
      .filter((mockCall) => mockCall?.name === 'get_screen_size');
    expect(screenCalls).toHaveLength(1);
  });

  describe('Win32 list_windows during driver startup', () => {
    const sessionId = 'win32-startup';

    beforeEach(() => {
      setPlatform('win32');
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('filters the snapshot on first startup and same-task retry, then returns to the recovered driver', async () => {
      mcpConnectMock.mockReturnValueOnce(createDeferred<void>().promise);
      mcpListToolsMock.mockReturnValueOnce(createDeferred<never>().promise);
      const deps = getComputerMcpDeps();
      for (const attempt of [1, 2]) {
        mockWin32FallbackSpawn({
          windows: [
            { windowId: 7, pid: 123, title: 'Notes', left: 0, top: 0, width: 800, height: 600 },
            { windowId: 8, pid: 456, title: 'Notes', left: 0, top: 0, width: 800, height: 600 },
            { windowId: 9, pid: 123, title: 'Other', left: 0, top: 0, width: 800, height: 600 },
          ],
          processes: [{ pid: 123, name: 'editor' }, { pid: 456, name: 'browser' }],
        });
        const call = deps.callTool('list_windows', { pid: 123, query: 'Notes' }, { sessionId });
        const result = expect(call).resolves.toMatchObject({
          ok: true, degraded: true, accessibility_unavailable: true, source: 'xdmaker_win32_fallback',
          windows: [{ window_id: 7, pid: 123, title: 'Notes' }],
        });
        await vi.advanceTimersByTimeAsync(9_999);
        expect(spawnMock).toHaveBeenCalledTimes(attempt - 1);
        await Promise.all([result, vi.advanceTimersByTimeAsync(1)]);
        expect(mcpConnectMock).toHaveBeenCalledTimes(attempt);
        expect(mcpCloseMock).toHaveBeenCalledTimes(attempt);
        expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(attempt);
        expect(mcpCallToolMock).not.toHaveBeenCalled();
      }
      mcpCallToolMock.mockResolvedValueOnce({ structuredContent: { windows: [] } });
      await expect(deps.callTool('list_windows', {}, { sessionId })).resolves.toEqual({ windows: [] });
      expect(mcpConnectMock).toHaveBeenCalledTimes(3);
      expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(2);
    });

    it('handles a startup timeout while reconnecting a stale session', async () => {
      mcpConnectMock.mockResolvedValueOnce(undefined).mockReturnValueOnce(createDeferred<void>().promise);
      mcpCallToolMock.mockRejectedValueOnce(new Error('Not connected'));
      mockWin32FallbackSpawn({ windows: [], processes: [] });
      const result = expect(callComputerDriverTool('list_windows', {}, { sessionId })).resolves.toMatchObject({
        degraded: true, windows: [],
      });
      await Promise.all([result, vi.advanceTimersByTimeAsync(10_000)]);
      expect(mcpConnectMock).toHaveBeenCalledTimes(2);
      expect(mcpCallToolMock.mock.calls.filter(([tool]) => tool.name === 'list_windows')).toHaveLength(1);
    });

    it.each(['permission denied', 'transport closed', 'upstream timed out after 10000ms'])(
      'preserves a startup rejection from the driver: %s', async message => {
        const error = new Error(message);
        mcpConnectMock.mockRejectedValueOnce(error);
        await expect(callComputerDriverTool('list_windows', {}, { sessionId })).rejects.toBe(error);
        expect(spawnMock).not.toHaveBeenCalled();
      },
    );

    it('only serves a live reader sharing startup with a cancelled reader and an input action', async () => {
      mcpConnectMock.mockReturnValueOnce(createDeferred<void>().promise);
      mockWin32FallbackSpawn({ windows: [], processes: [] });
      const controller = new AbortController();
      const cancelled = callComputerDriverTool('list_windows', {}, { sessionId, signal: controller.signal });
      const reader = callComputerDriverTool('list_windows', {}, { sessionId });
      const action = callComputerDriverTool('click', { pid: 123, window_id: 7, x: 1, y: 1 }, { sessionId });
      const results = Promise.all([
        expect(cancelled).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' }),
        expect(reader).resolves.toMatchObject({ degraded: true, windows: [] }),
        expect(action).rejects.toThrow('startup timed out after 10000ms'),
      ]);
      controller.abort();
      await Promise.all([results, vi.advanceTimersByTimeAsync(10_000)]);
      expect(mcpConnectMock).toHaveBeenCalledTimes(1);
      expect(mcpCallToolMock).not.toHaveBeenCalled();
      expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(1);
    });

    it('does not read windows after the session closes during startup', async () => {
      mcpConnectMock.mockReturnValueOnce(createDeferred<void>().promise);
      const call = callComputerDriverTool('list_windows', {}, { sessionId });
      const rejected = expect(call).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
      await vi.advanceTimersByTimeAsync(1);
      const closing = cleanupComputerDriverSession(sessionId);
      await Promise.all([closing, rejected, vi.advanceTimersByTimeAsync(10_000)]);
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it.each(['startup', 'snapshot'])('honors caller revocation during %s', async phase => {
      mcpConnectMock.mockReturnValueOnce(createDeferred<void>().promise);
      let revoked = false;
      const assertCurrent = () => { if (revoked) throw new Error('PERMISSION_DENIED'); };
      mockDriverSpawn({
        stdout: '{"Windows":[],"Processes":[]}',
        onSpawn: () => { revoked = true; },
      });
      const call = callComputerDriverTool('list_windows', {}, { sessionId, assertCurrent });
      const rejected = expect(call).rejects.toThrow('PERMISSION_DENIED');
      await vi.advanceTimersByTimeAsync(1);
      if (phase === 'startup') revoked = true;
      await Promise.all([rejected, vi.advanceTimersByTimeAsync(10_000)]);
      expect(spawnMock).toHaveBeenCalledTimes(phase === 'startup' ? 0 : 1);
    });

    it('does not extend startup fallback to X11 sessions', async () => {
      setPlatform('linux');
      vi.stubEnv('DISPLAY', ':0');
      vi.stubEnv('XDG_SESSION_TYPE', 'x11');
      vi.stubEnv('WAYLAND_DISPLAY', '');
      try {
        mcpConnectMock.mockReturnValueOnce(createDeferred<void>().promise);
        const call = callComputerDriverTool('list_windows', {}, { sessionId });
        await Promise.all([expect(call).rejects.toThrow('startup timed out after 10000ms'), vi.advanceTimersByTimeAsync(10_000)]);
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('preserves the startup error if the native snapshot also times out', async () => {
      mcpConnectMock.mockReturnValueOnce(createDeferred<void>().promise);
      mockNeverSettlingSpawn();
      const call = callComputerDriverTool('list_windows', {}, { sessionId });
      const rejected = expect(call).rejects.toThrow('startup timed out after 10000ms');
      await Promise.all([rejected, vi.advanceTimersByTimeAsync(14_000)]);
      expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(1);
    });
  });

  it('returns degraded Win32 list_windows data when Windows Cua list_windows times out', async () => {
    setPlatform('win32');
    vi.useFakeTimers();
    try {
      const timedOutCall = createDeferred<unknown>();
      mcpCallToolMock.mockReturnValueOnce(timedOutCall.promise);
      mockWin32FallbackSpawn({
        windows: [
          {
            windowId: 7,
            pid: 123,
            title: 'XDMaker',
            left: 10,
            top: 20,
            width: 800,
            height: 600,
          },
        ],
        processes: [
          {
            pid: 123,
            name: 'electron',
            executable: 'C:\\Tools\\electron.exe',
          },
        ],
      });

      const call = callComputerDriverTool('list_windows', {}, { sessionId: 'session-win32-list-timeout' });
      const assertion = expect(call).resolves.toMatchObject({
        ok: true,
        source: 'xdmaker_win32_fallback',
        degraded: true,
        accessibility_unavailable: true,
        windows: [
          {
            window_id: 7,
            hwnd: 7,
            pid: 123,
            app_name: 'electron',
            title: 'XDMaker',
            bounds: {
              x: 10,
              y: 20,
              width: 800,
              height: 600,
            },
            is_on_screen: true,
            source: 'xdmaker_win32_fallback',
            accessibility_unavailable: true,
            process: {
              pid: 123,
              name: 'electron',
              executable: 'C:\\Tools\\electron.exe',
            },
          },
        ],
      });
      await vi.advanceTimersByTimeAsync(45_000);
      await assertion;

      expect(mcpConnectMock).toHaveBeenCalledTimes(1);
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(1);
      const fallbackResult = await call as { windows: Array<Record<string, unknown>> };
      const fallbackWindow = fallbackResult.windows[0];
      expect(fallbackWindow).not.toHaveProperty('element_index');
      const listCalls = mcpCallToolMock.mock.calls
        .map((mockCall) => mockCall[0])
        .filter((mockCall) => mockCall?.name === 'list_windows');
      expect(listCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to Linux X11 EWMH snapshot when list_windows or list_apps times out on X11, but never on Wayland', async () => {
    setPlatform('linux');
    vi.stubEnv('DISPLAY', ':0');
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.useFakeTimers();
    try {
      const ewmhPayload = JSON.stringify({
        Truncated: true,
        TotalWindowCount: 300,
        Windows: [
          {
            WindowId: 0x01a00003,
            ProcessId: 5150,
            Title: 'Terminal — bash',
            WmClass: 'gnome-terminal-server.Gnome-terminal',
            Left: 20,
            Top: 40,
            Width: 900,
            Height: 600,
            ZIndex: 1,
            IsVisible: true,
            IsIconic: false,
            IsOnScreen: true,
          },
        ],
        Processes: [
          {
            ProcessId: 5150,
            ParentProcessId: 1001,
            Name: 'gnome-terminal-',
            CommandLine: '/usr/libexec/gnome-terminal-server',
            ExecutablePath: '/usr/libexec/gnome-terminal-server',
            Cwd: '/home/alice/work',
          },
        ],
      });

      const timedOutWindows = createDeferred<unknown>();
      mcpCallToolMock.mockReturnValueOnce(timedOutWindows.promise);
      mockDriverSpawn({ stdout: ewmhPayload });
      const winCall = callComputerDriverTool(
        'list_windows',
        { query: 'terminal' },
        { sessionId: 'session-linux-ewmh-windows' },
      );
      const winAssert = expect(winCall).resolves.toMatchObject({
        ok: true,
        source: 'xdmaker_linux_x11_ewmh_fallback',
        degraded: true,
        accessibility_unavailable: true,
        truncated: true,
        total_window_count: 300,
        windows: [
          {
            window_id: 0x01a00003,
            pid: 5150,
            title: 'Terminal — bash',
            z_index: 1,
            source: 'xdmaker_linux_x11_ewmh_fallback',
            accessibility_unavailable: true,
          },
        ],
      });
      await vi.advanceTimersByTimeAsync(45_000);
      await winAssert;
      expect(
        spawnMock.mock.calls.some(
          (call) =>
            call[0] === '/usr/bin/python3' &&
            Array.isArray(call[1]) &&
            call[1][0] === '-I' &&
            call[1][1] === '-B',
        ),
      ).toBe(true);

      const timedOutApps = createDeferred<unknown>();
      mcpCallToolMock.mockReturnValueOnce(timedOutApps.promise);
      mockDriverSpawn({ stdout: ewmhPayload });
      const appsCall = callComputerDriverTool(
        'list_apps',
        {},
        { sessionId: 'session-linux-ewmh-apps' },
      );
      const appsAssert = expect(appsCall).resolves.toMatchObject({
        ok: true,
        source: 'xdmaker_linux_x11_ewmh_fallback',
        degraded: true,
        running_apps_only: true,
        installed_app_metadata_unavailable: true,
        accessibility_unavailable: true,
        truncated: true,
        total_window_count: 300,
        apps: [
          {
            pid: 5150,
            window_count: 1,
            source: 'xdmaker_linux_x11_ewmh_fallback',
          },
        ],
      });
      await vi.advanceTimersByTimeAsync(45_000);
      await appsAssert;

      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      const pythonCallsBefore = spawnMock.mock.calls.filter((call) => call[0] === '/usr/bin/python3').length;
      const timedOutWayland = createDeferred<unknown>();
      mcpCallToolMock.mockReturnValueOnce(timedOutWayland.promise);
      const waylandCall = callComputerDriverTool(
        'list_windows',
        {},
        { sessionId: 'session-linux-wayland-no-ewmh' },
      );
      const waylandAssert = expect(waylandCall).rejects.toThrow(/timed out after/i);
      await vi.advanceTimersByTimeAsync(45_000);
      await waylandAssert;
      expect(spawnMock.mock.calls.filter((call) => call[0] === '/usr/bin/python3')).toHaveLength(
        pythonCallsBefore,
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('falls back to Linux X11 EWMH in listComputerWindowsForAtMention when cua-driver CLI fails on X11', async () => {
    setPlatform('linux');
    vi.stubEnv('DISPLAY', ':0');
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    try {
      mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });
      mockDriverSpawn({
        stdout: JSON.stringify({
          Windows: [
            {
              WindowId: 101,
              ProcessId: 6000,
              Title: 'Code - cindy',
              Left: 0,
              Top: 0,
              Width: 1400,
              Height: 900,
              ZIndex: 0,
              IsVisible: true,
              IsIconic: false,
              IsOnScreen: true,
            },
          ],
          Processes: [{ ProcessId: 6000, Name: 'code', ExecutablePath: '/usr/share/code/code' }],
        }),
      });
      await expect(listComputerWindowsForAtMention()).resolves.toMatchObject({
        ok: true,
        source: 'xdmaker_linux_x11_ewmh_fallback',
        degraded: true,
        windows: [{ window_id: 101, pid: 6000, title: 'Code - cindy' }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not invoke Win32 fallback for stale, transport, permission, or non-timeout list_windows failures on Windows', async () => {
    setPlatform('win32');
    const scenarios = [
      {
        sessionId: 'session-win32-no-fallback-stale',
        first: { content: [{ type: 'text', text: 'Not connected' }] },
        followups: [
          { content: [{ type: 'text', text: '{"ok":true}' }] },
          { content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }] },
        ],
        expected: 'resolve',
      },
      {
        sessionId: 'session-win32-no-fallback-transport',
        firstError: new Error('transport closed'),
        followups: [
          { content: [{ type: 'text', text: '{"ok":true}' }] },
          { content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }] },
        ],
        expected: 'reject',
        message: 'transport closed',
      },
      {
        sessionId: 'session-win32-no-fallback-permission',
        first: {
          isError: true,
          content: [{ type: 'text', text: 'permission denied' }],
        },
        expected: 'reject',
        message: 'permission denied',
      },
      {
        sessionId: 'session-win32-no-fallback-invalid-args',
        first: {
          isError: true,
          content: [{ type: 'text', text: 'invalid argument: pid is required' }],
        },
        expected: 'reject',
        message: 'invalid argument: pid is required',
      },
    ];

    for (const scenario of scenarios) {
      spawnMock.mockClear();
      mcpCallToolMock.mockReset();
      mcpCloseMock.mockClear();
      mcpConnectMock.mockClear();
      await cleanupComputerDriverSession(scenario.sessionId);

      if (scenario.firstError) {
        mcpCallToolMock.mockRejectedValueOnce(scenario.firstError);
      } else {
        mcpCallToolMock.mockResolvedValueOnce(scenario.first);
      }
      for (const followup of scenario.followups ?? []) {
        mcpCallToolMock.mockResolvedValueOnce(followup);
      }

      const call = callComputerDriverTool('list_windows', {}, { sessionId: scenario.sessionId });
      if (scenario.expected === 'resolve') {
        await expect(call).resolves.toMatchObject({ ok: true });
      } else {
        await expect(call).rejects.toThrow(scenario.message);
      }
      expect(spawnMock.mock.calls.some(isWin32FallbackSpawnCall)).toBe(false);
    }
  });

  it('does not invoke Win32 fallback when non-Windows Cua list_windows times out', async () => {
    setPlatform('linux');
    vi.useFakeTimers();
    try {
      const timedOutCall = createDeferred<unknown>();
      mcpCallToolMock.mockReturnValueOnce(timedOutCall.promise);

      const call = callComputerDriverTool('list_windows', {}, { sessionId: 'session-linux-list-timeout' });
      const assertion = expect(call).rejects.toThrow('cua-driver mcp tool list_windows timed out after 45000ms');
      await vi.advanceTimersByTimeAsync(45_000);
      await assertion;

      expect(mcpConnectMock).toHaveBeenCalledTimes(1);
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      expect(spawnMock.mock.calls.some(isWin32FallbackSpawnCall)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies process name, query, on-screen, and workspace filters to Win32 list_windows fallback', async () => {
    setPlatform('win32');
    const workspaceRoot = path.resolve(process.cwd(), '../..');
    const electronExecutable = path.join(workspaceRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
    mockWorkspaceRootExists(workspaceRoot);
    mcpCallToolMock.mockRejectedValueOnce(new Error('cua-driver mcp tool list_windows timed out after 45000ms'));
    mockWin32FallbackSpawn({
      windows: [
        {
          windowId: 7,
          pid: 123,
          title: 'XDMaker Console',
          left: 10,
          top: 20,
          width: 800,
          height: 600,
          isOnScreen: true,
        },
        {
          windowId: 8,
          pid: 456,
          title: 'Hidden XDMaker',
          left: 0,
          top: 0,
          width: 800,
          height: 600,
          isOnScreen: false,
        },
        {
          windowId: 9,
          pid: 789,
          title: 'Browser Docs',
          left: 30,
          top: 40,
          width: 800,
          height: 600,
          isOnScreen: true,
        },
      ],
      processes: [
        {
          pid: 123,
          name: 'electron',
          executable: electronExecutable,
        },
        {
          pid: 456,
          name: 'electron',
          executable: electronExecutable,
        },
        {
          pid: 789,
          name: 'chrome',
          executable: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        },
      ],
    });
    mockProcessSnapshotSpawn([
      {
        pid: 123,
        name: 'electron',
        command: `"${electronExecutable}" ${workspaceRoot}`,
        executable: electronExecutable,
      },
      {
        pid: 456,
        name: 'electron',
        command: `"${electronExecutable}" ${workspaceRoot}`,
        executable: electronExecutable,
      },
      {
        pid: 789,
        name: 'chrome',
        command: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        executable: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      },
    ]);

    await expect(callComputerDriverTool('list_windows', {
      process_name: 'electron',
      query: 'console',
      on_screen_only: true,
      workspace_root: workspaceRoot,
    }, { sessionId: 'session-win32-fallback-filter' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          window_id: 7,
          pid: 123,
          title: 'XDMaker Console',
          source: 'xdmaker_win32_fallback',
          accessibility_unavailable: true,
          identity: {
            workspace_root: path.win32.normalize(workspaceRoot),
          },
        },
      ],
    });
    expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(1);
    expect(spawnMock.mock.calls.filter((call) => call[0] === 'powershell.exe')).toHaveLength(2);
  });

  it('keeps Win32 list_windows fallback process metadata when the workspace process snapshot fails', async () => {
    setPlatform('win32');
    const workspaceRoot = path.resolve(process.cwd(), '../..');
    const electronExecutable = path.join(workspaceRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
    mockWorkspaceRootExists(workspaceRoot);
    mcpCallToolMock.mockRejectedValueOnce(new Error('cua-driver mcp tool list_windows timed out after 45000ms'));
    mockWin32FallbackSpawn({
      windows: [
        {
          windowId: 7,
          pid: 123,
          title: 'XDMaker Console',
          left: 10,
          top: 20,
          width: 800,
          height: 600,
          isOnScreen: true,
        },
      ],
      processes: [
        {
          pid: 123,
          name: 'electron',
          executable: electronExecutable,
        },
      ],
    });
    mockDriverSpawn({ stderr: 'Get-CimInstance failed', exitCode: 1 });

    await expect(callComputerDriverTool('list_windows', {
      process_name: 'electron',
      workspace_root: workspaceRoot,
    }, { sessionId: 'session-win32-fallback-cim-fails' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          window_id: 7,
          pid: 123,
          title: 'XDMaker Console',
          process: {
            pid: 123,
            name: 'electron',
            executable: electronExecutable,
          },
          identity: {
            workspace_root: path.win32.normalize(workspaceRoot),
          },
        },
      ],
    });
    expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(1);
    expect(spawnMock.mock.calls.filter((call) => call[0] === 'powershell.exe')).toHaveLength(2);
  });

  it('keeps Win32 list_windows fallback process fields when the workspace process snapshot is partial', async () => {
    setPlatform('win32');
    const workspaceRoot = path.resolve(process.cwd(), '../..');
    const electronExecutable = path.join(workspaceRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
    mockWorkspaceRootExists(workspaceRoot);
    mcpCallToolMock.mockRejectedValueOnce(new Error('cua-driver mcp tool list_windows timed out after 45000ms'));
    mockWin32FallbackSpawn({
      windows: [
        {
          windowId: 7,
          pid: 123,
          title: 'XDMaker Console',
          left: 10,
          top: 20,
          width: 800,
          height: 600,
          isOnScreen: true,
        },
      ],
      processes: [
        {
          pid: 123,
          name: 'electron',
          executable: electronExecutable,
        },
      ],
    });
    mockProcessSnapshotSpawn([
      {
        pid: 123,
        name: 'electron',
        command: 'electron.exe --inspect',
      },
    ]);

    await expect(callComputerDriverTool('list_windows', {
      process_name: 'electron',
      workspace_root: workspaceRoot,
    }, { sessionId: 'session-win32-fallback-cim-partial' })).resolves.toMatchObject({
      ok: true,
      windows: [
        {
          window_id: 7,
          pid: 123,
          title: 'XDMaker Console',
          process: {
            pid: 123,
            name: 'electron',
            command: 'electron.exe --inspect',
            executable: electronExecutable,
          },
          identity: {
            workspace_root: path.win32.normalize(workspaceRoot),
          },
        },
      ],
    });
    expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(1);
    expect(spawnMock.mock.calls.filter((call) => call[0] === 'powershell.exe')).toHaveLength(2);
  });

  it('returns the original list_windows failure when Win32 fallback fails', async () => {
    setPlatform('win32');
    mcpCallToolMock.mockRejectedValueOnce(new Error('cua-driver mcp tool list_windows timed out after 45000ms'));
    mockDriverSpawn({ stderr: 'Add-Type failed', exitCode: 1 });

    await expect(callComputerDriverTool('list_windows', {}, { sessionId: 'session-win32-fallback-fails' })).rejects.toThrow(
      'cua-driver mcp tool list_windows timed out after 45000ms',
    );
    expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(1);
  });

  it('does not hang when Win32 list_windows fallback times out', async () => {
    setPlatform('win32');
    vi.useFakeTimers();
    try {
      mcpCallToolMock.mockRejectedValueOnce(new Error('cua-driver mcp tool list_windows timed out after 45000ms'));
      mockNeverSettlingSpawn();

      const call = callComputerDriverTool('list_windows', {}, { sessionId: 'session-win32-fallback-timeout' });
      const assertion = expect(call).rejects.toThrow('cua-driver mcp tool list_windows timed out after 45000ms');
      await vi.advanceTimersByTimeAsync(4_000);
      await assertion;
      expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not invoke Win32 fallback when Cua list_apps succeeds on Windows', async () => {
    setPlatform('win32');
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"apps":[{"name":"XDMaker","pid":123}]}' }],
    });

    await expect(callComputerDriverTool('list_apps', {}, { sessionId: 'session-windows-apps-success' })).resolves.toEqual({
      ok: true,
      apps: [
        {
          name: 'XDMaker',
          pid: 123,
        },
      ],
    });
    expect(spawnMock.mock.calls.some(isWin32FallbackSpawnCall)).toBe(false);
  });

  it('returns degraded running-app data when Windows Cua list_apps times out', async () => {
    setPlatform('win32');
    vi.useFakeTimers();
    try {
      const timedOutCall = createDeferred<unknown>();
      mcpCallToolMock.mockReturnValueOnce(timedOutCall.promise);
      mockWin32FallbackSpawn({
        windows: [
          {
            windowId: 7,
            pid: 123,
            title: 'XDMaker',
            left: 10,
            top: 20,
            width: 800,
            height: 600,
          },
          {
            windowId: 8,
            pid: 123,
            title: 'XDMaker Settings',
            left: 40,
            top: 50,
            width: 500,
            height: 400,
          },
        ],
        processes: [
          {
            pid: 123,
            name: 'xdt-maker',
            executable: 'E:\\xdt-maker\\xdt-maker.exe',
          },
        ],
      });

      const call = callComputerDriverTool('list_apps', {}, { sessionId: 'session-win32-apps-timeout' });
      const assertion = expect(call).resolves.toMatchObject({
        ok: true,
        source: 'xdmaker_win32_fallback',
        degraded: true,
        running_apps_only: true,
        installed_app_metadata_unavailable: true,
        accessibility_unavailable: true,
        apps: [
          {
            pid: 123,
            name: 'xdt-maker',
            app_name: 'xdt-maker',
            executable: 'E:\\xdt-maker\\xdt-maker.exe',
            is_running: true,
            running_windows_only: true,
            installed_app_metadata_unavailable: true,
            source: 'xdmaker_win32_fallback',
            accessibility_unavailable: true,
            window_count: 2,
            windows: [
              {
                window_id: 7,
                title: 'XDMaker',
                source: 'xdmaker_win32_fallback',
                accessibility_unavailable: true,
              },
              {
                window_id: 8,
                title: 'XDMaker Settings',
                source: 'xdmaker_win32_fallback',
                accessibility_unavailable: true,
              },
            ],
          },
        ],
      });
      await vi.advanceTimersByTimeAsync(45_000);
      await assertion;
      expect(spawnMock.mock.calls.filter(isWin32FallbackSpawnCall)).toHaveLength(1);
      const appCalls = mcpCallToolMock.mock.calls
        .map((mockCall) => mockCall[0])
        .filter((mockCall) => mockCall?.name === 'list_apps');
      expect(appCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries lightweight non-CLI tools once after a cua-driver MCP timeout', async () => {
    vi.useFakeTimers();
    try {
      const timedOutCall = createDeferred<unknown>();
      mcpCallToolMock
        .mockReturnValueOnce(timedOutCall.promise)
        .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
        .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"enabled":true}' }] });

      const call = callComputerDriverTool('get_agent_cursor_state', {}, { sessionId: 'session-light-mcp-timeout' });
      const assertion = expect(call).resolves.toEqual({
        ok: true,
        enabled: true,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;

      expect(mcpConnectMock).toHaveBeenCalledTimes(2);
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      const cursorCalls = mcpCallToolMock.mock.calls
        .map((mockCall) => mockCall[0])
        .filter((mockCall) => mockCall?.name === 'get_agent_cursor_state');
      expect(cursorCalls).toHaveLength(2);
      expectDriverSessionGenerations(
        cursorCalls.map((mockCall) => (mockCall?.arguments as { cursor_id: string }).cursor_id),
        'session-light-mcp-timeout',
        [0, 1],
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not replay an overlay mutation after timeout', async () => {
    vi.useFakeTimers();
    try {
      mcpCallToolMock.mockImplementation(({ name }) => name === 'move_cursor'
        ? new Promise(() => {}) : { content: [{ type: 'text', text: '{"ok":true}' }] });
      const call = callComputerDriverTool('move_cursor', { x: 10, y: 20 }, { sessionId: 'move-timeout' });
      const assertion = expect(call).rejects.toMatchObject({ code: 'ACTION_OUTCOME_UNKNOWN' });
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'move_cursor')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry long window enumeration tools after a cua-driver MCP timeout', async () => {
    setPlatform('linux');
    vi.useFakeTimers();
    try {
      const timedOutCall = createDeferred<unknown>();
      mcpCallToolMock.mockReturnValueOnce(timedOutCall.promise);

      const call = callComputerDriverTool('list_windows', {
        session: 'caller-supplied',
      }, { sessionId: 'session-long-timeout' });
      const assertion = expect(call).rejects.toThrow('cua-driver mcp tool list_windows timed out after 45000ms');
      await vi.advanceTimersByTimeAsync(45_000);
      await assertion;
      expect(mcpConnectMock).toHaveBeenCalledTimes(1);
      expect(mcpCloseMock).toHaveBeenCalledTimes(1);
      const listCalls = mcpCallToolMock.mock.calls
        .map((mockCall) => mockCall[0])
        .filter((mockCall) => mockCall?.name === 'list_windows');
      expect(listCalls).toHaveLength(1);
      expectDriverSessionGenerations(
        listCalls.map((mockCall) => (mockCall?.arguments as { session: string }).session),
        'session-long-timeout',
        [0],
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans up the fresh CUA MCP client when stale-session retry fails', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '"session ended; tool call ignored"' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockRejectedValueOnce(new Error('transport closed'))
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"screenshot_file_path":"/tmp/recovered-again.png"}' }] });

    await expect(callComputerDriverTool('get_window_state', {
      pid: 123,
      window_id: 7,
      capture_mode: 'vision',
      session: 'caller-supplied',
    }, { sessionId: 'session-stale-retry-fails' })).rejects.toThrow('transport closed');

    await expect(callComputerDriverTool('get_window_state', {
      pid: 123,
      window_id: 7,
      capture_mode: 'vision',
      session: 'caller-supplied',
    }, { sessionId: 'session-stale-retry-fails' })).resolves.toEqual({
      ok: true,
      screenshot_file_path: '/tmp/recovered-again.png',
    });

    expect(mcpConnectMock).toHaveBeenCalledTimes(3);
    expect(mcpCloseMock).toHaveBeenCalledTimes(2);
    const stateCalls = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'get_window_state');
    expectDriverSessionGenerations(
      stateCalls.map((call) => (call?.arguments as { session: string }).session),
      'session-stale-retry-fails',
      [0, 1, 2],
    );
  });

  it('does not delete a fresh CUA MCP client from a concurrent stale failure', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }],
    });
    await callComputerDriverTool('list_windows', { session: 'session-concurrent-stale' }, { sessionId: 'session-concurrent-stale' });

    mcpCallToolMock.mockClear();
    const firstOldCall = createDeferred<unknown>();
    const secondOldCall = createDeferred<unknown>();
    const oldEndSession = createDeferred<unknown>();
    const firstFreshCall = createDeferred<unknown>();
    const secondFreshCall = createDeferred<unknown>();
    let oldCalls = 0;
    let freshCalls = 0;

    mcpCallToolMock.mockImplementation((call: { name: string; arguments: Record<string, unknown> }) => {
      if (
        call.name === 'list_windows' &&
        driverSessionGeneration(String(call.arguments.session), 'session-concurrent-stale') === 0
      ) {
        oldCalls += 1;
        return oldCalls === 1 ? firstOldCall.promise : secondOldCall.promise;
      }
      if (call.name === 'end_session') {
        return oldEndSession.promise;
      }
      if (
        call.name === 'list_windows' &&
        driverSessionGeneration(String(call.arguments.session), 'session-concurrent-stale') === 1
      ) {
        freshCalls += 1;
        return freshCalls === 1 ? firstFreshCall.promise : secondFreshCall.promise;
      }
      throw new Error(`unexpected call ${call.name} ${String(call.arguments.session)}`);
    });

    const first = callComputerDriverTool(
      'list_windows',
      { session: 'caller-supplied' },
      { sessionId: 'session-concurrent-stale' },
    );
    const second = callComputerDriverTool(
      'list_windows',
      { session: 'caller-supplied' },
      { sessionId: 'session-concurrent-stale' },
    );

    await waitForCondition(() => oldCalls === 2);
    firstOldCall.resolve({ content: [{ type: 'text', text: '"session ended; tool call ignored"' }] });
    await waitForCondition(() => mcpCallToolMock.mock.calls.some((call) => call[0]?.name === 'end_session'));
    oldEndSession.resolve({ content: [{ type: 'text', text: '{"ok":true}' }] });
    await waitForCondition(() => freshCalls === 1);

    secondOldCall.resolve({ content: [{ type: 'text', text: '"session ended; tool call ignored"' }] });
    await waitForCondition(() => freshCalls === 2);
    firstFreshCall.resolve({ content: [{ type: 'text', text: '{"ok":true,"windows":[{"window_id":7}]}' }] });
    secondFreshCall.resolve({ content: [{ type: 'text', text: '{"ok":true,"windows":[{"window_id":8}]}' }] });

    await expect(first).resolves.toEqual({ ok: true, windows: [{ window_id: 7 }] });
    await expect(second).resolves.toEqual({ ok: true, windows: [{ window_id: 8 }] });
    expect(mcpCloseMock).toHaveBeenCalledTimes(1);

    const sessionArgs = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'list_windows')
      .map((call) => (call?.arguments as { session: string }).session);
    expectDriverSessionGenerations(sessionArgs, 'session-concurrent-stale', [0, 0, 1, 1]);
  });

  it('does not retry stale tool calls after the session closes during cleanup', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }],
    });
    await callComputerDriverTool('list_windows', { session: 'session-close-during-stale' }, { sessionId: 'session-close-during-stale' });

    mcpCallToolMock.mockClear();
    const oldCall = createDeferred<unknown>();
    const oldEndSession = createDeferred<unknown>();

    mcpCallToolMock.mockImplementation((call: { name: string; arguments: Record<string, unknown> }) => {
      if (
        call.name === 'click' &&
        driverSessionGeneration(String(call.arguments.session), 'session-close-during-stale') === 0
      ) {
        return oldCall.promise;
      }
      if (call.name === 'end_session') {
        return oldEndSession.promise;
      }
      throw new Error(`unexpected call ${call.name} ${String(call.arguments.session)}`);
    });

    const click = callComputerDriverTool(
      'click',
      { pid: 123, window_id: 7, x: 10, y: 20, session: 'caller-supplied' },
      { sessionId: 'session-close-during-stale' },
    );

    await waitForCondition(() => mcpCallToolMock.mock.calls.some((call) => call[0]?.name === 'click'));
    oldCall.resolve({ content: [{ type: 'text', text: '"session ended; tool call ignored"' }] });
    await waitForCondition(() => mcpCallToolMock.mock.calls.some((call) => call[0]?.name === 'end_session'));

    const close = cleanupComputerDriverSession('session-close-during-stale');
    oldEndSession.resolve({ content: [{ type: 'text', text: '{"ok":true}' }] });

    await close;
    await expect(click).rejects.toMatchObject({ code: 'ACTION_OUTCOME_UNKNOWN' });
    expect(mcpConnectMock).toHaveBeenCalledTimes(1);
    expect(mcpCloseMock).toHaveBeenCalledTimes(1);
    const clickSessions = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'click')
      .map((call) => (call?.arguments as { session: string }).session);
    expectDriverSessionGenerations(clickSessions, 'session-close-during-stale', [0]);
  });

  it('cleans up the fresh client when the session closes before stale retry dispatch', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }],
    });
    await callComputerDriverTool('list_windows', { session: 'session-close-before-retry' }, { sessionId: 'session-close-before-retry' });

    mcpCallToolMock.mockClear();
    const staleClick = createDeferred<unknown>();
    const oldEndSession = createDeferred<unknown>();
    const freshStyle = createDeferred<unknown>();
    let freshStyleCalls = 0;

    mcpCallToolMock.mockImplementation((call: { name: string; arguments: Record<string, unknown> }) => {
      const session = String(call.arguments.session ?? call.arguments.cursor_id);
      const generation = driverSessionGeneration(session, 'session-close-before-retry');
      if (call.name === 'get_window_state' && generation === 0) {
        return staleClick.promise;
      }
      if (call.name === 'end_session') {
        return oldEndSession.promise;
      }
      if (call.name === 'set_agent_cursor_motion' && generation === 1) {
        freshStyleCalls += 1;
        return freshStyle.promise;
      }
      if (call.name === 'set_agent_cursor_style' && generation === 1) {
        return { content: [{ type: 'text', text: '{"ok":true}' }] };
      }
      throw new Error(`unexpected call ${call.name} ${session}`);
    });

    const click = callComputerDriverTool(
      'get_window_state',
      { pid: 123, window_id: 7, x: 10, y: 20, session: 'caller-supplied' },
      { sessionId: 'session-close-before-retry' },
    );

    await waitForCondition(() => mcpCallToolMock.mock.calls.some((call) => call[0]?.name === 'get_window_state'));
    staleClick.resolve({ content: [{ type: 'text', text: '"session ended; tool call ignored"' }] });
    await waitForCondition(() => mcpCallToolMock.mock.calls.some((call) => call[0]?.name === 'end_session'));
    oldEndSession.resolve({ content: [{ type: 'text', text: '{"ok":true}' }] });
    await waitForCondition(() => freshStyleCalls === 1);

    const close = cleanupComputerDriverSession('session-close-before-retry');
    freshStyle.resolve({ content: [{ type: 'text', text: '{"ok":true}' }] });

    await close;
    await expect(click).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
    expect(mcpCloseMock).toHaveBeenCalledTimes(2);
    const clickSessions = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'get_window_state')
      .map((call) => (call?.arguments as { session: string }).session);
    expectDriverSessionGenerations(clickSessions, 'session-close-before-retry', [0]);
  });

  it('cleans up the session-owned CUA MCP proxy on session close', async () => {
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }],
    });
    await callComputerDriverTool('list_windows', { session: 'session-cleanup' }, { sessionId: 'session-cleanup' });

    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true}' }],
    });
    await cleanupComputerDriverSession('session-cleanup');

    const endSessionPayload = mcpCallToolMock.mock.lastCall?.[0]?.arguments as { session: string };
    expectDriverSessionGenerations([endSessionPayload.session], 'session-cleanup', [0]);
    expect(mcpCloseMock).toHaveBeenCalledTimes(1);
  });

  it('binds zoom to its window screenshot session across concurrent tasks and reconnects', async () => {
    const window = { pid: 123, window_id: 7 };
    const bounds = { ...window, x1: 1, y1: 2, x2: 30, y2: 40 };
    const coords = Object.fromEntries(Object.keys(bounds).map(key => [key, { type: 'number' }]));
    const a = { sessionId: 'zoom-a' };
    const b = { sessionId: 'zoom-b' };
    mcpListToolsMock.mockResolvedValue({ tools: [
      { name: 'get_window_state', inputSchema: { type: 'object', properties: { session: {}, include_screenshot: {} } } },
      { name: 'zoom', inputSchema: { type: 'object', additionalProperties: false, properties: { ...coords, session: {} } } },
    ] });
    mcpCallToolMock.mockImplementation(async () => ({ structuredContent: { ok: true } }));
    const read = (context: typeof a) => callComputerDriverTool('get_window_state', { ...window, include_screenshot: true }, context);
    await read(a);
    await read(b);
    await callComputerDriverTool('zoom', bounds, a);
    await callComputerDriverTool('zoom', bounds, b);
    await cleanupComputerDriverSession(a.sessionId);
    await read(a);
    await callComputerDriverTool('zoom', bounds, a);
    const sessions = (name: string) => mcpCallToolMock.mock.calls
      .filter(([request]) => request.name === name)
      .map(([request]) => request.arguments.session);
    const reads = sessions('get_window_state');
    expectDriverSessionGenerations([reads[0], reads[2]], a.sessionId, [0, 1]);
    expectDriverSessionGenerations([reads[1]], b.sessionId, [0]);
    expect(sessions('zoom')).toEqual(reads);

    mcpListToolsMock.mockResolvedValue({ tools: [{
      name: 'zoom', inputSchema: { type: 'object', additionalProperties: false, properties: coords },
    }] });
    await callComputerDriverTool('zoom', bounds, { sessionId: 'legacy-zoom' });
    expect(mcpCallToolMock.mock.lastCall?.[0].arguments).toEqual(bounds);
  });

  it('returns the zoom image a driver sends next to its structured size', async () => {
    mcpListToolsMock.mockResolvedValue({ tools: [
      { name: 'zoom', inputSchema: { type: 'object', additionalProperties: true } },
    ] });
    mcpCallToolMock.mockResolvedValue({
      content: [{ type: 'image', mimeType: 'image/jpeg', data: '/9j/crop' }, { type: 'text', text: 'Zoom region' }],
      structuredContent: { width: 40, height: 20, format: 'jpeg', mime_type: 'image/jpeg' },
    });
    const onManagedScreenshot = vi.fn();
    await expect(callComputerDriverTool('zoom', { pid: 1, window_id: 7, x1: 0, y1: 0, x2: 4, y2: 2 }, {
      sessionId: 'zoom-image', onManagedScreenshot,
    })).resolves.toEqual({ width: 40, height: 20, format: 'jpeg', mime_type: 'image/jpeg' });
    expect(onManagedScreenshot).toHaveBeenCalledExactlyOnceWith('/9j/crop');
  });

  describe('with the 0.86 driver tool list', () => {
    const target = { pid: 123, window_id: 7 };
    const bounds = { x1: 10, y1: 10, x2: 20, y2: 20 };
    let displayCaptures: string[];

    beforeEach(() => {
      displayCaptures = [];
      mcpListToolsMock.mockResolvedValue({ tools: driver086.tools });
      mcpCallToolMock.mockImplementation(async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
        if (name === 'get_window_state') {
          if (args.display_only) {
            displayCaptures.push(String(args.screenshot_out_file));
            await sharp({ create: { width: 200, height: 100, channels: 3, background: '#ffffff' } }).png().toFile(String(args.screenshot_out_file));
          }
          return { structuredContent: { ...target, screenshot_width: 100, screenshot_height: 50, screenshot_file_path: args.screenshot_out_file } };
        }
        if (name === 'list_apps') return { structuredContent: { apps: [{ pid: 123, name: 'Notes', bundle_id: 'notes', running: true, active: true }] } };
        if (name === 'list_windows') return { structuredContent: { windows: [{ ...target, app_name: 'Notes', title: 'Ideas', bounds: {}, is_on_screen: true, z_index: 1 }] } };
        return { structuredContent: { ok: true } };
      });
    });
    const calls = (name: string) => mcpCallToolMock.mock.calls
      .map(([request]) => request).filter((request) => request.name === name).map((request) => request.arguments);

    it('sends retired actions through their replacements and sets the cursor motion once', async () => {
      const context = { sessionId: 'driver-086-actions' };
      await callComputerDriverTool('double_click', { ...target, x: 1, y: 2 }, context);
      await callComputerDriverTool('right_click', { ...target, x: 3, y: 4 }, context);
      await callComputerDriverTool('hotkey', { ...target, keys: ['cmd', 'c'] }, context);
      await callComputerDriverTool('move_cursor', { x: 5, y: 6 }, context);
      const session = expect.any(String);
      expect(calls('set_agent_cursor')).toEqual([{ session, motion: expect.objectContaining({ style: 'signature_arc' }) }]);
      expect(calls('click')).toEqual([
        { ...target, x: 1, y: 2, session, count: 2 },
        { ...target, x: 3, y: 4, session, button: 'right' },
        { x: 5, y: 6, session, button: 'none' },
      ]);
      expect(calls('press_key')).toEqual([{ ...target, key: 'c', modifiers: ['cmd'], session }]);
    });

    it('zooms from a display-only capture, maps from_zoom clicks and removes the capture', async () => {
      const onManagedScreenshot = vi.fn();
      const context = { sessionId: 'driver-086-zoom', onManagedScreenshot };
      await expect(callComputerDriverTool('zoom', { ...target, ...bounds }, context))
        .rejects.toMatchObject({ code: 'screenshot_context_missing' });
      await callComputerDriverTool('get_window_state', { ...target, include_screenshot: true }, context);
      await expect(callComputerDriverTool('zoom', { ...target, ...bounds }, context))
        .resolves.toEqual({ width: 28, height: 28, format: 'jpeg', mime_type: 'image/jpeg' });
      expect(onManagedScreenshot.mock.lastCall?.[0]).toMatch(/^\/9j\//);
      expect(calls('get_window_state').at(-1)).toMatchObject({
        ...target, display_only: true, include_accessibility_tree: false, max_image_dimension: 0,
      });
      await callComputerDriverTool('click', { ...target, x: 14, y: 14, from_zoom: true }, context);
      expect(calls('click')).toEqual([{ ...target, x: 15, y: 15, session: expect.any(String) }]);
      expect(displayCaptures).toHaveLength(1);
      expect(() => readFileSync(displayCaptures[0])).toThrow('ENOENT');

      await callComputerDriverTool('get_window_state', { ...target, include_screenshot: true }, context);
      await expect(callComputerDriverTool('click', { ...target, x: 14, y: 14, from_zoom: true }, context))
        .rejects.toMatchObject({ code: 'zoom_context_missing' });
      expect(calls('click')).toHaveLength(1);
    });

    it('rebuilds the desktop overview the driver no longer lists', async () => {
      await expect(callComputerDriverTool('get_accessibility_tree', {}, { sessionId: 'driver-086-overview' })).resolves.toEqual({
        apps: [{ pid: 123, name: 'Notes', bundle_id: 'notes' }],
        windows: [{ window_id: 7, pid: 123, app_name: 'Notes', title: 'Ideas' }],
      });
      expect(calls('list_windows')).toEqual([{ on_screen_only: true, session: expect.any(String) }]);
    });
  });

  it('does not reuse a driver session id after explicit session cleanup', async () => {
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"windows":[{"window_id":8}]}' }] });

    await callComputerDriverTool('list_windows', { session: 'session-cleanup-reuse' }, { sessionId: 'session-cleanup-reuse' });
    await cleanupComputerDriverSession('session-cleanup-reuse');
    await expect(callComputerDriverTool('list_windows', {
      session: 'caller-supplied',
    }, { sessionId: 'session-cleanup-reuse' })).resolves.toEqual({
      ok: true,
      windows: [{ window_id: 8 }],
    });

    const listCalls = mcpCallToolMock.mock.calls
      .map((call) => call[0])
      .filter((call) => call?.name === 'list_windows');
    expectDriverSessionGenerations(
      listCalls.map((call) => (call?.arguments as { session: string }).session),
      'session-cleanup-reuse',
      [0, 1],
    );
  });

  it('waits for stale cleanup before recreating a CUA MCP session with the same id', async () => {
    let resolveEndSession: (() => void) | undefined;
    mcpCallToolMock
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }] })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveEndSession = () => resolve({ content: [{ type: 'text', text: '{"ok":true}' }] });
      }))
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"windows":[{"window_id":7}]}' }] });

    await callComputerDriverTool('list_windows', { session: 'session-race' }, { sessionId: 'session-race' });

    const cleanup = cleanupComputerDriverSession('session-race');
    const retry = callComputerDriverTool('list_windows', { session: 'session-race' }, { sessionId: 'session-race' });

    await Promise.resolve();
    expect(mcpConnectMock).toHaveBeenCalledTimes(1);

    resolveEndSession?.();
    await cleanup;
    await expect(retry).resolves.toEqual({ ok: true, windows: [{ window_id: 7 }] });
    expect(mcpConnectMock).toHaveBeenCalledTimes(2);
  });

  it('checks current Computer Use opt-in before dispatching MCP tool calls', async () => {
    const isComputerUseEnabled = vi.fn(() => false);
    const prepareRuntimeBeforeUse = vi.fn(async () => undefined);
    const deps = getComputerMcpDeps({ isComputerUseEnabled, prepareRuntimeBeforeUse });

    await expect(deps.callTool('list_windows', {}, { agentKind: 'codex' }))
      .rejects.toThrow(/Computer automation is disabled.*page=computer-use/);
    expect(isComputerUseEnabled).toHaveBeenCalledWith({ agentKind: 'codex' });
    expect(prepareRuntimeBeforeUse).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    { failure: 'timeout', keepOutputOpen: true, detail: 'INPUT_HANDOFF_HELPER_TIMEOUT' },
    { failure: 'permission denied', stdout: '{"error":"permission"}', detail: 'INPUT_HANDOFF_SECURE_PROBE_FAILED: permission' },
    { failure: 'locked screen', stdout: '{"error":"locked"}', detail: 'INPUT_HANDOFF_SECURE_PROBE_FAILED: locked' },
    { failure: 'target gone', stdout: '{"error":"target_gone"}', detail: 'INPUT_HANDOFF_SECURE_PROBE_FAILED: target_gone' },
    { failure: 'unresolved AX target', stdout: '{"error":"unavailable"}', detail: 'INPUT_HANDOFF_SECURE_PROBE_FAILED: unavailable' },
    { failure: 'non-boolean verdict', stdout: '{"secure":"false"}', detail: 'INPUT_HANDOFF_SECURE_PROBE_INVALID_RESPONSE' },
  ])('refuses paste when the desktop secure-field probe returns $failure', async ({ detail, ...reply }) => {
    setPlatform('darwin');
    vi.useFakeTimers();
    const server = createComputerMcpServer(getComputerMcpDeps());
    try {
      const spawned = new Promise<void>((resolve) => mockDriverSpawn({ ...reply, onSpawn: resolve }));
      const paste = server.hostTools.call('hotkey', { pid: 7, window_id: 9, keys: ['cmd', 'v'] });
      await spawned;
      await vi.advanceTimersByTimeAsync(3000);
      const result = await paste;

      expect(spawnMock).toHaveBeenCalledWith('mock-desktop-input', ['--handoff'], { stdio: 'pipe' });
      expect(driverStdinWrites).toEqual([JSON.stringify({ op: 'secure', pid: 7 }) + '\n']);
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('SECURE_FIELD_CHECK_UNAVAILABLE') });
      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(detail) });
      expect(mcpCallToolMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await server.hostTools.close();
    }
  });

  it('closes active MCP sessions and blocks tool dispatch while permission onboarding is paused', async () => {
    setPlatform('darwin');
    mcpCallToolMock
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }],
      })
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"ok":true}' }],
      });

    await callComputerDriverTool(
      'list_windows',
      {},
      { sessionId: 'session-permission-guide-pause' },
    );
    await pauseComputerDriverPermissionProbe();

    expect(mcpCloseMock).toHaveBeenCalledOnce();
    await expect(callComputerDriverTool(
      'list_windows',
      {},
      { sessionId: 'session-permission-guide-pause' },
    )).rejects.toThrow('permission onboarding is active');
    expect(mcpConnectMock).toHaveBeenCalledOnce();
  });

  it('prepares the runtime before dispatching the first enabled tool call', async () => {
    const prepareRuntimeBeforeUse = vi.fn(async () => undefined);
    mcpCallToolMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }],
    });
    const deps = getComputerMcpDeps({
      isComputerUseEnabled: () => true,
      prepareRuntimeBeforeUse,
    });

    await expect(deps.callTool(
      'list_windows',
      {},
      { sessionId: 'session-runtime-gate' },
    )).resolves.toEqual({ ok: true, windows: [] });
    expect(prepareRuntimeBeforeUse).toHaveBeenCalledTimes(1);
    expect(prepareRuntimeBeforeUse.mock.invocationCallOrder[0]).toBeLessThan(
      mcpCallToolMock.mock.invocationCallOrder[0]!,
    );
  });

  it('prepares the runtime only once for subsequent tool calls', async () => {
    const prepareRuntimeBeforeUse = vi.fn(async () => undefined);
    mcpCallToolMock
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }],
      })
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }],
      });
    const deps = getComputerMcpDeps({
      isComputerUseEnabled: () => true,
      prepareRuntimeBeforeUse,
    });

    await deps.callTool('list_windows', {}, { sessionId: 'session-runtime-gate-once' });
    await deps.callTool('list_windows', {}, { sessionId: 'session-runtime-gate-once' });

    expect(prepareRuntimeBeforeUse).toHaveBeenCalledTimes(1);
  });

  it('runs the official installer and returns refreshed status', async () => {
    mockDriverSpawn({ stdout: 'installed\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    if (process.platform === 'darwin') {
      mockDriverSpawn({
        stdout:
          '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
      });
    }

    await expect(installComputerDriver()).resolves.toMatchObject({
      ok: true,
      stdout: 'installed\n',
      status: {
        installed: true,
        version: 'cua-driver 0.5.8',
      },
    });
    expect(spawnMock.mock.calls[0]?.[0]).toMatch(process.platform === 'win32' ? /powershell/i : '/bin/bash');
  });

  it('waits for a freshly installed driver to answer before reporting the install as failed', async () => {
    setPlatform('linux');
    vi.useFakeTimers();
    try {
      mockDriverSpawn({ stdout: 'installed\n' });
      mockDriverSpawn({ exitCode: 1, stderr: 'cua-driver timed out after 3000ms\n' });
      mockDriverSpawn({ stdout: 'cua-driver 0.73.7\n' });
      mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
      const install = installComputerDriver();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(install).resolves.toMatchObject({ ok: true, status: { installed: true, version: 'cua-driver 0.73.7' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes the resolved system HTTP proxy to the POSIX installer', async () => {
    setPlatform('linux');
    resolveDesktopOutboundProxyMock.mockResolvedValue('http://127.0.0.1:7897');
    mockDriverSpawn({ stdout: 'installed\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });

    await installComputerDriver();

    expect(resolveDesktopOutboundProxyMock).toHaveBeenCalledWith(
      'https://hotfix.cindy.com.cn/cindy/dependencies/cua-driver/install.sh',
    );
    expect(spawnMock.mock.calls[0]?.[2]?.env).toMatchObject({
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      HTTP_PROXY: 'http://127.0.0.1:7897',
      https_proxy: 'http://127.0.0.1:7897',
      http_proxy: 'http://127.0.0.1:7897',
    });
  });

  it('uses the upstream proxy after the direct regional bootstrap fails to download', async () => {
    setPlatform('linux');
    resolveDesktopOutboundProxyMock.mockResolvedValueOnce(null).mockResolvedValueOnce('http://127.0.0.1:7897');
    mockDriverSpawn({ exitCode: 75 });
    mockDriverSpawn({ stdout: 'installed\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });

    await expect(installComputerDriver()).resolves.toMatchObject({ ok: true });
    expect(spawnMock.mock.calls[0]?.[2]?.env).not.toHaveProperty('HTTPS_PROXY');
    expect(resolveDesktopOutboundProxyMock).toHaveBeenNthCalledWith(2,
      'https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh');
    expect(spawnMock.mock.calls[1]?.[2]?.env?.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
  });

  it('continues the POSIX install when system proxy resolution fails', async () => {
    setPlatform('linux');
    resolveDesktopOutboundProxyMock.mockRejectedValue(new Error('resolver unavailable'));
    mockDriverSpawn({ stdout: 'installed\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });

    await expect(installComputerDriver()).resolves.toMatchObject({ ok: true });

    expect(spawnMock.mock.calls[0]?.[2]?.env).not.toHaveProperty('HTTPS_PROXY');
    expect(spawnMock.mock.calls[0]?.[2]?.env).not.toHaveProperty('ALL_PROXY');
  });

  it('preserves explicit proxy env instead of replacing it with the system proxy', async () => {
    setPlatform('linux');
    process.env.HTTPS_PROXY = 'http://user:secret@127.0.0.1:6152';
    resolveDesktopOutboundProxyMock.mockResolvedValue('http://127.0.0.1:7897');
    mockDriverSpawn({ stdout: 'installed\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });

    await installComputerDriver();

    expect(resolveDesktopOutboundProxyMock).not.toHaveBeenCalled();
    expect(spawnMock.mock.calls[0]?.[2]?.env?.HTTPS_PROXY).toBe(
      'http://user:secret@127.0.0.1:6152',
    );
  });

  it('uses remote DNS for a resolved SOCKS5 installer proxy', () => {
    expect(buildCuaInstallerProxyEnv('socks5://127.0.0.1:7898')).toEqual({
      ALL_PROXY: 'socks5h://127.0.0.1:7898',
      all_proxy: 'socks5h://127.0.0.1:7898',
    });
    expect(buildCuaInstallerProxyEnv('https://unsupported.example')).toBeUndefined();
  });

  it('keeps macOS status checks side-effect-free when the daemon is stopped', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });

    await expect(getComputerDriverStatus()).resolves.toMatchObject({
      installed: true,
      daemonRunning: false,
      permissionState: {
        platform: 'macos',
        required: true,
        status: 'unknown',
      },
    });
    expect(spawnMock.mock.calls.some((call) => call[1]?.[0] === 'serve')).toBe(false);
    expect(spawnMock.mock.calls.some((call) => call[1]?.[0] === 'permissions')).toBe(false);
  });

  it('can inspect a running macOS daemon without triggering the permission probe', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });

    await expect(getComputerDriverStatus({ skipPermissionProbe: true })).resolves.toMatchObject({
      installed: true,
      daemonRunning: true,
      permissionState: {
        platform: 'macos',
        status: 'unknown',
      },
    });
    expect(spawnMock.mock.calls.some((call) => call[1]?.[0] === 'permissions')).toBe(false);
  });

  it('keeps page-entry status checks passive on CuaDriver versions before 0.12.2', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.12.1\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });

    await expect(getComputerDriverStatus({
      forcePermissionProbe: true,
      bypassPermissionProbeCache: true,
      passivePermissionProbeOnly: true,
    })).resolves.toMatchObject({
      installed: true,
      daemonRunning: true,
      permissionState: {
        platform: 'macos',
        status: 'unknown',
      },
    });
    expect(spawnMock.mock.calls.some((call) => call[1]?.[0] === 'permissions')).toBe(false);
  });

  it('refreshes page-entry permissions through the read-only 0.12.2 status command', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.12.2\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });

    await expect(getComputerDriverStatus({
      forcePermissionProbe: true,
      bypassPermissionProbeCache: true,
      passivePermissionProbeOnly: true,
    })).resolves.toMatchObject({
      installed: true,
      permissionState: {
        accessibility: 'granted',
        screenRecording: 'granted',
        status: 'granted',
      },
    });
    expect(spawnMock).toHaveBeenCalledWith(
      'cua-driver',
      ['permissions', 'status', '--json'],
      expect.objectContaining({ windowsHide: true }),
    );
  });

  it('bootstraps macOS @ windows from the passive permission status after restart', async () => {
    setPlatform('darwin');
    mockDriverSpawn({ stdout: 'cua-driver 0.12.2\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });
    mockDriverSpawn({ stdout: '{"ok":true,"windows":[{"window_id":7,"pid":70}]}\n' });

    await expect(listComputerWindowsForAtMention()).resolves.toEqual({
      ok: true,
      windows: [{ window_id: 7, pid: 70 }],
    });
    expect(spawnMock.mock.calls.map((call) => call[1])).toEqual([
      ['--version'],
      ['status'],
      ['permissions', 'status', '--json'],
      ['call', 'list_windows'],
    ]);
  });

  it('keeps macOS @ windows hidden without probing on older drivers', async () => {
    setPlatform('darwin');
    mockDriverSpawn({ stdout: 'cua-driver 0.12.1\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });

    await expect(listComputerWindowsForAtMention()).resolves.toEqual({
      ok: true,
      windows: [],
    });
    expect(spawnMock.mock.calls.map((call) => call[1])).toEqual([
      ['--version'],
      ['status'],
    ]);
  });

  it('does not autostart the macOS permission daemon from the @ palette', async () => {
    setPlatform('darwin');
    mockDriverSpawn({ stdout: 'cua-driver 0.12.2\n' });
    mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });

    await expect(listComputerWindowsForAtMention()).resolves.toEqual({
      ok: true,
      windows: [],
    });
    expect(spawnMock.mock.calls.map((call) => call[1])).toEqual([
      ['--version'],
      ['status'],
    ]);
  });

  it('can force a macOS permission probe even when the daemon status is stopped', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.6.8\n' });
    mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });
    mockDriverSpawn({ stderr: 'Unable to find application named CuaDriver\n', exitCode: 1 });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });

    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      installed: true,
      daemonRunning: false,
      permissionState: {
        platform: 'macos',
        status: 'granted',
        accessibility: 'granted',
        screenRecording: 'granted',
      },
    });
    expect(spawnMock).toHaveBeenCalledWith('cua-driver', ['permissions', 'status', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    expect(spawnMock.mock.calls.some((call) => call[1]?.[0] === 'doctor')).toBe(false);
  });

  it('treats failed macOS permission probes as unknown instead of missing', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.6.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    mockDriverSpawn({
      stderr: 'permission status unavailable\n',
      exitCode: 1,
    });

    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      installed: true,
      permissionState: {
        platform: 'macos',
        status: 'unknown',
        reason: 'permission status unavailable',
      },
    });
  });

  it('treats a capturable macOS screen as screen recording ready', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.6.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":false,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });

    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      installed: true,
      permissionState: {
        platform: 'macos',
        status: 'granted',
        screenRecording: 'missing',
        screenRecordingCapturable: 'granted',
      },
    });
  });

  it('treats a stale macOS screen recording grant (recorded but not capturable) as missing', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.6.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n',
    });

    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      installed: true,
      permissionState: {
        platform: 'macos',
        status: 'missing',
        screenRecording: 'granted',
        screenRecordingCapturable: 'missing',
        reason: expect.stringContaining('stale grant'),
      },
    });
  });

  it('reuses the broken permission probe result while the daemon pid is unchanged', async () => {
    if (process.platform !== 'darwin') return;

    const daemonStdout = 'Cua Driver daemon is running\n  socket: /tmp/cua-driver.sock\n  pid: 4242\n';
    const brokenPayload =
      '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n';
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: daemonStdout });
    mockDriverSpawn({ stdout: brokenPayload });
    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      permissionState: { status: 'missing', screenRecordingCapturable: 'missing' },
    });

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: daemonStdout });
    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      permissionState: { status: 'missing', screenRecordingCapturable: 'missing' },
    });
    const permissionProbeCalls = spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'permissions');
    expect(permissionProbeCalls).toHaveLength(1);
  });

  it('re-probes permissions after the daemon restarts with a new pid', async () => {
    if (process.platform !== 'darwin') return;

    const brokenPayload =
      '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n';
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
    mockDriverSpawn({ stdout: brokenPayload });
    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      permissionState: { status: 'missing' },
    });

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 9999\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });
    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      permissionState: { status: 'granted', screenRecordingCapturable: 'granted' },
    });
  });

  it('autostarts the daemon for a forced permission probe when it is down, then probes it', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stderr: 'daemon not running\n', exitCode: 1 });
    mockDriverSpawn({ stdout: '' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 7777\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });

    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      installed: true,
      daemonRunning: true,
      permissionState: { status: 'granted' },
    });
    const openCall = spawnMock.mock.calls.find((call) => call[0] === 'open');
    expect(openCall?.[1]).toEqual(['-n', '-g', '-a', 'CuaDriver', '--args', 'serve', '--no-permissions-gate']);
  }, 10_000);

  it('allows an immediate re-autostart after a successful one (throttle only cools down failures)', async () => {
    if (process.platform !== 'darwin') return;

    const healthyPayload =
      '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n';
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stderr: 'daemon not running\n', exitCode: 1 });
    mockDriverSpawn({ stdout: '' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
    mockDriverSpawn({ stdout: healthyPayload });
    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      daemonRunning: true,
    });

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stderr: 'daemon not running\n', exitCode: 1 });
    mockDriverSpawn({ stdout: '' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 5555\n' });
    mockDriverSpawn({ stdout: healthyPayload });
    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      daemonRunning: true,
      permissionState: { status: 'granted' },
    });
    expect(spawnMock.mock.calls.filter((call) => call[0] === 'open')).toHaveLength(2);
  }, 10_000);

  it('throttles daemon autostart attempts when the daemon stays down', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stderr: 'daemon not running\n', exitCode: 1 });
    mockDriverSpawn({ stdout: '' });
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('daemon not running\n'));
        child.emit('close', 1, null);
      });
      return child;
    });

    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      daemonRunning: false,
      permissionState: { status: 'unknown' },
    });
    expect(spawnMock.mock.calls.filter((call) => call[0] === 'open')).toHaveLength(1);

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stderr: 'daemon not running\n', exitCode: 1 });
    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      daemonRunning: false,
      permissionState: { status: 'unknown' },
    });
    expect(spawnMock.mock.calls.filter((call) => call[0] === 'open')).toHaveLength(1);
  }, 15_000);

  it('restarts the daemon for a fresh permission probe so accessibility revocation is detected', async () => {
    if (process.platform !== 'darwin') return;

    existsSyncMock.mockImplementation((candidate) => String(candidate).includes('CuaDriver.app'));
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
    mockDriverSpawn({ stdout: 'daemon stopped\n' });
    mockDriverSpawn({ stderr: 'daemon not running\n', exitCode: 1 });
    mockDriverSpawn({ stdout: '' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 9999\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":false,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });

    await expect(
      getComputerDriverStatus({ forcePermissionProbe: true, freshPermissionProbe: true }),
    ).resolves.toMatchObject({
      daemonRunning: true,
      permissionState: { status: 'missing', accessibility: 'missing', screenRecordingCapturable: 'granted' },
    });
    expect(spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'stop')).toHaveLength(1);
    expect(spawnMock.mock.calls.filter((call) => call[0] === 'open')).toHaveLength(1);
  }, 10_000);

  it('fresh probe restarts and live-probes even while screen recording is broken', async () => {
    if (process.platform !== 'darwin') return;

    existsSyncMock.mockImplementation((candidate) => String(candidate).includes('CuaDriver.app'));
    const daemonStdout = 'Cua Driver daemon is running\n  pid: 4242\n';
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: daemonStdout });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n',
    });
    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      permissionState: { screenRecordingCapturable: 'missing' },
    });

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: daemonStdout });
    mockDriverSpawn({ stdout: 'daemon stopped\n' });
    mockDriverSpawn({ stderr: 'daemon not running\n', exitCode: 1 });
    mockDriverSpawn({ stdout: '' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 9999\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":false,"screen_recording":true,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n',
    });
    await expect(
      getComputerDriverStatus({ forcePermissionProbe: true, freshPermissionProbe: true }),
    ).resolves.toMatchObject({
      permissionState: { status: 'missing', accessibility: 'missing' },
    });
    expect(spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'stop')).toHaveLength(1);
    expect(spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'permissions')).toHaveLength(2);
  }, 10_000);

  it('fresh probe never stops the daemon when the app bundle is missing (CLI-only install)', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });
    await expect(
      getComputerDriverStatus({ forcePermissionProbe: true, freshPermissionProbe: true }),
    ).resolves.toMatchObject({
      daemonRunning: true,
      permissionState: { status: 'granted' },
    });
    expect(spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'stop')).toHaveLength(0);
    expect(spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'permissions')).toHaveLength(1);
  });

  it('fresh probe skips the daemon restart while cua MCP sessions are active but still live-probes', async () => {
    if (process.platform !== 'darwin') return;

    existsSyncMock.mockImplementation((candidate) => String(candidate).includes('CuaDriver.app'));
    mcpCallToolMock.mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }] });
    await callComputerDriverTool('list_windows', {}, { sessionId: 'fresh-guard-session' });

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });
    await expect(
      getComputerDriverStatus({ forcePermissionProbe: true, freshPermissionProbe: true }),
    ).resolves.toMatchObject({
      permissionState: { status: 'granted' },
    });
    expect(spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'stop')).toHaveLength(0);
    expect(spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'permissions')).toHaveLength(1);
  });

  it('fresh/bypass probes start a new probe instead of joining a stale in-flight one', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
    let hangingProbe:
      | (EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> })
      | undefined;
    spawnMock.mockImplementationOnce(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      hangingProbe = child;
      return child;
    });
    const p1 = getComputerDriverStatus({ forcePermissionProbe: true });
    await new Promise((resolve) => setTimeout(resolve, 20));

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });
    await expect(
      getComputerDriverStatus({ forcePermissionProbe: true, bypassPermissionProbeCache: true }),
    ).resolves.toMatchObject({ permissionState: { status: 'granted' } });
    expect(spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'permissions')).toHaveLength(2);

    hangingProbe?.stderr.emit('data', Buffer.from('slow probe\n'));
    hangingProbe?.emit('close', 1, null);
    await p1;
  });

  it('bypasses the broken-probe cache when the grant flow asks for a fresh status', async () => {
    if (process.platform !== 'darwin') return;

    const daemonStdout = 'Cua Driver daemon is running\n  pid: 4242\n';
    const brokenPayload =
      '{"accessibility":false,"screen_recording":true,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n';
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: daemonStdout });
    mockDriverSpawn({ stdout: brokenPayload });
    await expect(getComputerDriverStatus({ forcePermissionProbe: true })).resolves.toMatchObject({
      permissionState: { status: 'missing', accessibility: 'missing' },
    });

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: daemonStdout });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n',
    });
    await expect(getComputerDriverStatus({ forcePermissionProbe: true, bypassPermissionProbeCache: true })).resolves.toMatchObject({
      permissionState: { status: 'missing', accessibility: 'granted' },
    });
    const permissionProbeCalls = spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'permissions');
    expect(permissionProbeCalls).toHaveLength(2);
  });

  it('runs the cua-driver macOS permission grant flow and returns refreshed status', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'permission granted\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });

    await expect(grantComputerDriverPermissions()).resolves.toMatchObject({
      ok: true,
      stdout: 'permission granted\n',
      status: {
        permissionState: {
          status: 'granted',
        },
      },
    });
    expect(spawnMock).toHaveBeenCalledWith('cua-driver', ['permissions', 'grant'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  });

  it('leaves row creation to the phase-one guide while its drag step is active', async () => {
    setPlatform('darwin');
    await pauseComputerDriverPermissionProbe();
    mockDriverSpawn({ stdout: 'cua-driver 0.12.2\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is not running\n' });

    await expect(grantComputerDriverPermissions()).resolves.toMatchObject({
      ok: false,
      status: {
        permissionState: {
          status: 'missing',
          accessibility: 'missing',
          reason: 'Waiting for CuaDriver to be added in System Settings.',
        },
      },
    });
    expect(
      spawnMock.mock.calls.some(
        (call) => call[1]?.[0] === 'permissions' && call[1]?.[1] === 'grant',
      ),
    ).toBe(false);
  });

  it('preserves the preflight permission snapshot while the phase-one guide is active', async () => {
    setPlatform('darwin');
    await pauseComputerDriverPermissionProbe();
    const preflightStatus: ComputerDriverStatus = {
      installed: true,
      executablePath: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      version: '0.12.2',
      daemonRunning: true,
      installCommand: 'test',
      docsUrl: 'https://cua.ai/docs/cua-driver',
      permissionState: {
        platform: 'macos',
        required: true,
        status: 'missing',
        accessibility: 'granted',
        screenRecording: 'missing',
        screenRecordingCapturable: 'missing',
        canGrant: true,
      },
    };

    await expect(grantComputerDriverPermissions(preflightStatus)).resolves.toMatchObject({
      ok: false,
      status: {
        permissionState: {
          accessibility: 'granted',
          screenRecording: 'missing',
        },
      },
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('kills the in-flight grant child when the user cancels the permission guide', async () => {
    if (process.platform !== 'darwin') return;

    let grantChild:
      | (EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> })
      | undefined;
    spawnMock.mockImplementationOnce(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      grantChild = child;
      return child;
    });
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":false,"screen_recording":false,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n',
    });
    await expect(grantComputerDriverPermissions()).resolves.toMatchObject({ ok: false });

    cancelComputerDriverPermissionGrant();
    expect(grantChild?.kill).toHaveBeenCalledTimes(1);

    mockDriverSpawn({ stdout: 'permission granted\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
    });
    await expect(grantComputerDriverPermissions()).resolves.toMatchObject({ ok: true });
    const grantSpawns = spawnMock.mock.calls.filter((call) => call[1]?.[0] === 'permissions' && call[1]?.[1] === 'grant');
    expect(grantSpawns).toHaveLength(2);
  });

  it('restarts a stale macOS permission grant flow so users do not need to restart the app', async () => {
    if (process.platform !== 'darwin') return;

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-03T02:00:00.000Z'));
    try {
      let staleChild:
        | (EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> })
        | undefined;
      spawnMock.mockImplementationOnce(() => {
        const child = new EventEmitter() as EventEmitter & {
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: ReturnType<typeof vi.fn>;
        };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = vi.fn();
        staleChild = child;
        return child;
      });
      mockDriverSpawn({ stdout: 'cua-driver 0.6.8\n' });
      mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
      mockDriverSpawn({
        stdout:
          '{"accessibility":true,"screen_recording":false,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n',
      });

      const firstGrant = grantComputerDriverPermissions();
      await vi.advanceTimersByTimeAsync(750);
      await expect(firstGrant).resolves.toMatchObject({
        ok: false,
        status: { permissionState: { status: 'missing' } },
      });
      expect(staleChild?.kill).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(16_000);
      mockDriverSpawn({ stdout: 'permission granted\n' });
      mockDriverSpawn({ stdout: 'cua-driver 0.6.8\n' });
      mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
      mockDriverSpawn({
        stdout:
          '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
      });

      await expect(grantComputerDriverPermissions()).resolves.toMatchObject({
        ok: true,
        status: { permissionState: { status: 'granted' } },
      });
      expect(staleChild?.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stale status probes do not kill a grant flow started after the probe began', async () => {
    if (process.platform !== 'darwin') return;

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-04T02:00:00.000Z'));
    try {
      const grantedPayload =
        '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n';
      const makeHangingChild = () => {
        const child = new EventEmitter() as EventEmitter & {
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: ReturnType<typeof vi.fn>;
        };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = vi.fn();
        return child;
      };

      mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
      mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
      let staleProbeChild: ReturnType<typeof makeHangingChild> | undefined;
      spawnMock.mockImplementationOnce(() => {
        staleProbeChild = makeHangingChild();
        return staleProbeChild;
      });
      const staleStatus = getComputerDriverStatus({ forcePermissionProbe: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(staleProbeChild).toBeDefined();

      let grantChild: ReturnType<typeof makeHangingChild> | undefined;
      spawnMock.mockImplementationOnce(() => {
        grantChild = makeHangingChild();
        return grantChild;
      });
      mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
      mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
      mockDriverSpawn({
        stdout:
          '{"accessibility":false,"screen_recording":false,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n',
      });
      const grantPromise = grantComputerDriverPermissions();
      await vi.advanceTimersByTimeAsync(750);
      await expect(grantPromise).resolves.toMatchObject({ ok: false });
      expect(grantChild?.kill).not.toHaveBeenCalled();

      staleProbeChild!.stdout.emit('data', Buffer.from(grantedPayload));
      staleProbeChild!.emit('close', 0, null);
      await expect(staleStatus).resolves.toMatchObject({
        permissionState: { status: 'granted' },
      });
      expect(grantChild?.kill).not.toHaveBeenCalled();

      mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
      mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
      mockDriverSpawn({ stdout: grantedPayload });
      await expect(
        getComputerDriverStatus({ forcePermissionProbe: true, bypassPermissionProbeCache: true }),
      ).resolves.toMatchObject({ permissionState: { status: 'granted' } });
      expect(grantChild?.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns partial macOS permission status while the grant flow is still incomplete', async () => {
    if (process.platform !== 'darwin') return;

    mockDriverSpawn({ stdout: 'permission prompt opened\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    mockDriverSpawn({
      stdout:
        '{"accessibility":true,"screen_recording":false,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n',
    });

    await expect(grantComputerDriverPermissions()).resolves.toMatchObject({
      ok: false,
      stdout: 'permission prompt opened\n',
      status: {
        permissionState: {
          status: 'missing',
          accessibility: 'granted',
          screenRecording: 'missing',
        },
      },
    });
  });
});

function publishedVersionResponse(version: string) {
  return { ok: true, status: 200, text: async () => `${version}\n` };
}

function assetHeadResponse(size = 21147689) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name === 'content-length' ? String(size) : null) },
  };
}

function mockPublishedThenAssetFetch() {
  return vi
    .fn()
    .mockResolvedValueOnce(publishedVersionResponse('0.7.0'))
    .mockResolvedValue(assetHeadResponse());
}

describe('foreground input while the person is using this computer', () => {
  const context = { sessionId: 'user-active' };
  const target = { pid: 123, window_id: 7 };
  beforeEach(async () => {
    await cleanupAllComputerDriverSessions();
    resetDesktopInputGuardStateForTests();
    mcpConnectMock.mockReset().mockResolvedValue(undefined);
    mcpListToolsMock.mockReset().mockResolvedValue({ tools: COMPUTER_TOOLS.map(({ name }) => ({
      name, inputSchema: { type: 'object', additionalProperties: true },
    })) });
    mcpCallToolMock.mockReset().mockResolvedValue({ structuredContent: { ok: true, effect: 'confirmed' } });
    powerMonitorState.idleSeconds = 3600;
    powerMonitorState.idleState = 'active';
  });

  it.each(['session', 'all'])('cancels a foreground click when cleanup (%s) runs during the initial idle probe', async (scope) => {
    const probe = createDeferred<void>();
    const runtime = createComputerRuntime({
      downloadEdition: 'dev',
      getPath: () => os.tmpdir(),
      powerMonitor: { on: vi.fn(), getSystemIdleTime: () => 3600, getSystemIdleState: () => 'active' },
      prepareIdleSample: () => probe.promise,
      outboundFetch: vi.fn(),
      resolveOutboundProxy: vi.fn(),
      isSecureTarget: vi.fn(),
    });
    try {
      await runtime.callComputerDriverTool('get_window_state', target, context);
      const click = runtime.callComputerDriverTool('click', {
        ...target, x: 10, y: 10, delivery_mode: 'foreground',
      }, context);
      if (scope === 'session') await runtime.cleanupComputerDriverSession(context.sessionId);
      else await runtime.cleanupAllComputerDriverSessions();
      probe.resolve();
      await expect(click).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
      expect(mcpConnectMock).toHaveBeenCalledTimes(1);
      expect(mcpCallToolMock.mock.calls.some(([call]) => call.name === 'click')).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it.skipIf(originalPlatform === 'win32')('uses compositor idle and revokes foreground input on resume, lock or loss', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kde-input-'));
    const peer = new Worker(new URL('../../../../native/wayland-idle/monitor.test.cjs', import.meta.url),
      { workerData: { socketPath: path.join(dir, 'wayland-test') } });
    const event = async (action: string) => {
      const done = once(peer, 'message');
      peer.postMessage(action);
      await done;
    };
    const lock = vi.mocked(execFile);
    const respondLock = (output: string, matchExecutable?: string) => {
      lock.mockImplementation(((executable: unknown, _args: unknown, _options: unknown, callback?: unknown) => {
        const done = (typeof _options === 'function' ? _options : callback) as (
          err: NodeJS.ErrnoException | null,
          stdout: string,
          stderr: string,
        ) => void;
        queueMicrotask(() => {
          if (matchExecutable && executable !== matchExecutable) {
            done(Object.assign(new Error('missing executable'), { code: 'ENOENT' }), '', '');
            return;
          }
          done(null, output, '');
        });
        return { kill: vi.fn() } as unknown as ReturnType<typeof execFile>;
      }) as typeof execFile);
    };
    try {
      await once(peer, 'message');
      setPlatform('linux');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      vi.mocked(linuxDesktopIdentity).mockReturnValue('KDE');
      vi.stubEnv('XDG_RUNTIME_DIR', dir);
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-test');
      vi.stubEnv('WAYLAND_SOCKET', '');
      respondLock('(false,)', '/run/current-system/sw/bin/gdbus');
      powerMonitorState.idleSeconds = 0;
      mcpListToolsMock.mockResolvedValue({ tools: COMPUTER_TOOLS.map(({ name }) => ({
        name, inputSchema: { type: 'object', properties: { target: {}, capture_id: {} }, additionalProperties: true },
      })) });
      const foreground = { ...target, delivery_mode: 'foreground', x: 10, y: 10 };
      await callComputerDriverTool('get_window_state', target, context);
      const click = () => callComputerDriverTool('click', foreground, context);
      await expect(click()).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
      await event('idle');
      await expect(click()).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
      // real-wait: the separate production worker measures continuous idle with its own monotonic clock.
      await delay(3050);
      await expect(click()).resolves.toBeDefined();
      await expect(callComputerDriverTool('hotkey', { ...target, delivery_mode: 'foreground', keys: ['CTRL', 'A'] }, context)).resolves.toBeDefined();
      await expect(callComputerDriverTool('press_key', { ...target, delivery_mode: 'foreground', key: 'ESC' }, context)).resolves.toBeDefined();
      await expect(callComputerDriverTool('bring_to_front', target, context)).resolves.toBeDefined();
      const capture = async (id: string) => {
        mcpCallToolMock.mockResolvedValueOnce({ structuredContent: { capture_id: id, screenshot_frame_valid: true } });
        await expect(callComputerDriverTool('get_desktop_state', {}, context)).resolves.toMatchObject({ capture_id: id });
      };
      const desktopClick = (id: string) => callComputerDriverTool('click', {
        target: { kind: 'desktop', display_id: 'primary' }, capture_id: id, delivery_mode: 'foreground', x: 10, y: 10,
      }, context);
      await capture('kde-before-input');
      await event('resume');
      await expect(click()).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
      await event('idle');
      // real-wait: the separate production worker measures continuous idle with its own monotonic clock.
      await delay(3050);
      await expect(desktopClick('kde-before-input')).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      await capture('kde-after-input');
      await expect(desktopClick('kde-after-input')).resolves.toBeDefined();
      respondLock('(true,)');
      await expect(click()).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
      respondLock('(false,)');
      await expect(click()).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
      await event('disconnect');
      await expect(click()).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(2);
    } finally {
      vi.mocked(linuxDesktopIdentity).mockReturnValue('');
      setPlatform(originalPlatform);
      vi.unstubAllEnvs();
      lock.mockReset();
      await peer.terminate();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 12_000);

  it('refreshes expired KDE Wayland lock cache across multi-chunk type_text and cursor setup, denying on lock, timeout, or cancel', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kde-idle-cache-expiry-'));
    const monitorDir = path.join(dir, 'native', 'wayland-idle');
    mkdirSync(monitorDir, { recursive: true });
    writeFileSync(
      path.join(monitorDir, 'monitor.cjs'),
      [
        'module.exports = {',
        '  createMonitor() {',
        '    return { start() {}, sample() { return 10; }, close() {} };',
        '  },',
        '};',
      ].join('\n'),
    );
    const appPathSpy = vi.spyOn(app, 'getAppPath').mockReturnValue(dir);
    const lock = vi.mocked(execFile);
    const pendingProbes: Array<(err: NodeJS.ErrnoException | null, stdout?: string) => void> = [];
    const autoRespondProbes = (responder: () => { err: NodeJS.ErrnoException | null; stdout?: string }) => {
      lock.mockImplementation(((_executable: unknown, _args: unknown, _options: unknown, callback?: unknown) => {
        const done = (typeof _options === 'function' ? _options : callback) as (
          err: NodeJS.ErrnoException | null,
          stdout: string,
          stderr: string,
        ) => void;
        queueMicrotask(() => {
          const reply = responder();
          done(reply.err, reply.stdout ?? '', '');
        });
        return { kill: vi.fn() } as unknown as ReturnType<typeof execFile>;
      }) as typeof execFile);
    };
    let onProbeQueued: (() => void) | undefined;
    const deferProbes = () => {
      pendingProbes.length = 0;
      lock.mockImplementation(((_executable: unknown, _args: unknown, _options: unknown, callback?: unknown) => {
        const done = (typeof _options === 'function' ? _options : callback) as (
          err: NodeJS.ErrnoException | null,
          stdout: string,
          stderr: string,
        ) => void;
        pendingProbes.push((err, stdout = '') => done(err, stdout, ''));
        onProbeQueued?.();
        return { kill: vi.fn() } as unknown as ReturnType<typeof execFile>;
      }) as typeof execFile);
    };
    vi.useFakeTimers();
    try {
      setPlatform('linux');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      vi.mocked(linuxDesktopIdentity).mockReturnValue('KDE');
      vi.stubEnv('XDG_RUNTIME_DIR', dir);
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-test');
      vi.stubEnv('WAYLAND_SOCKET', '');
      powerMonitorState.idleSeconds = 0;

      mcpListToolsMock.mockResolvedValue({
        tools: [
          ...COMPUTER_TOOLS.map(({ name }) => ({
            name,
            inputSchema: { type: 'object', additionalProperties: true },
          })),
          {
            name: 'set_agent_cursor_motion',
            inputSchema: { type: 'object', properties: { session: {}, style: {}, timing: {}, effects: {} }, additionalProperties: true },
          },
        ],
      });

      await callComputerDriverTool('get_window_state', target, context);

      autoRespondProbes(() => ({ err: null, stdout: '(false,)' }));
      mcpCallToolMock.mockImplementation(async (call) => {
        if (call.name === 'type_text') {
          vi.advanceTimersByTime(1_001);
        }
        return { structuredContent: { ok: true, effect: 'confirmed' } };
      });
      await expect(callComputerDriverTool('type_text', {
        ...target, text: 'a'.repeat(801), delivery_mode: 'foreground',
      }, context)).resolves.toMatchObject({ ok: true, inserted: 801, chunks: 3 });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'type_text')).toHaveLength(3);

      mcpCallToolMock.mockClear();
      let typeChunksSent = 0;
      let nextLockReply: { err: NodeJS.ErrnoException | null; stdout?: string } = { err: null, stdout: '(false,)' };
      autoRespondProbes(() => nextLockReply);
      mcpCallToolMock.mockImplementation(async (call) => {
        if (call.name === 'type_text') {
          typeChunksSent += 1;
          vi.advanceTimersByTime(1_001);
          if (typeChunksSent === 1) nextLockReply = { err: null, stdout: '(true,)' };
        }
        return { structuredContent: { ok: true, effect: 'confirmed' } };
      });
      await expect(callComputerDriverTool('type_text', {
        ...target, text: 'b'.repeat(801), delivery_mode: 'foreground',
      }, context)).rejects.toMatchObject({
        code: 'USER_INPUT_ACTIVE',
        inputProgress: { completed_chars: 400, attempted_chars: 0, remaining_chars: 401 },
      });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'type_text')).toHaveLength(1);

      mcpCallToolMock.mockClear();
      typeChunksSent = 0;
      nextLockReply = { err: null, stdout: '(false,)' };
      mcpCallToolMock.mockImplementation(async (call) => {
        if (call.name === 'type_text') {
          typeChunksSent += 1;
          vi.advanceTimersByTime(1_001);
          if (typeChunksSent === 1) {
            nextLockReply = { err: Object.assign(new Error('timed out'), { killed: true, signal: 'SIGKILL' }) };
          }
        }
        return { structuredContent: { ok: true, effect: 'confirmed' } };
      });
      await expect(callComputerDriverTool('type_text', {
        ...target, text: 'c'.repeat(801), delivery_mode: 'foreground',
      }, context)).rejects.toMatchObject({
        code: 'USER_INPUT_ACTIVE',
        inputProgress: { completed_chars: 400, attempted_chars: 0, remaining_chars: 401 },
      });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'type_text')).toHaveLength(1);

      await cleanupAllComputerDriverSessions();
      mcpCallToolMock.mockClear();
      nextLockReply = { err: null, stdout: '(false,)' };
      mcpCallToolMock.mockImplementation(async (call) => {
        if (call.name === 'set_agent_cursor_motion') {
          vi.advanceTimersByTime(1_001);
        }
        return { structuredContent: { ok: true, effect: 'confirmed' } };
      });
      await callComputerDriverTool('get_window_state', target, context);
      await expect(callComputerDriverTool('click', {
        ...target, x: 10, y: 10, delivery_mode: 'foreground',
      }, context)).resolves.toBeDefined();
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(1);

      await cleanupAllComputerDriverSessions();
      mcpCallToolMock.mockClear();
      nextLockReply = { err: null, stdout: '(false,)' };
      mcpCallToolMock.mockImplementation(async (call) => {
        if (call.name === 'set_agent_cursor_motion') {
          vi.advanceTimersByTime(1_001);
          nextLockReply = { err: null, stdout: '(true,)' };
        }
        return { structuredContent: { ok: true, effect: 'confirmed' } };
      });
      await callComputerDriverTool('get_window_state', target, context);
      await expect(callComputerDriverTool('click', {
        ...target, x: 10, y: 10, delivery_mode: 'foreground',
      }, context)).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(0);

      mcpCallToolMock.mockClear();
      deferProbes();
      const abortController = new AbortController();
      mcpCallToolMock.mockImplementation(async (call) => {
        if (call.name === 'type_text') {
          vi.advanceTimersByTime(1_001);
        }
        return { structuredContent: { ok: true, effect: 'confirmed' } };
      });
      const cancelledTyping = callComputerDriverTool('type_text', {
        ...target, text: 'd'.repeat(801), delivery_mode: 'foreground',
      }, { ...context, signal: abortController.signal });
      expect(pendingProbes).toHaveLength(1);
      const secondProbeReady = new Promise<void>((resolve) => {
        onProbeQueued = () => {
          onProbeQueued = undefined;
          resolve();
        };
      });
      pendingProbes.shift()!(null, '(false,)');
      await secondProbeReady;
      expect(pendingProbes).toHaveLength(1);
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'type_text')).toHaveLength(1);
      abortController.abort();
      pendingProbes.shift()!(null, '(false,)');
      await expect(cancelledTyping).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
      expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'type_text')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      appPathSpy.mockRestore();
      vi.mocked(linuxDesktopIdentity).mockReturnValue('');
      setPlatform(originalPlatform);
      vi.unstubAllEnvs();
      lock.mockReset();
      resetDesktopInputGuardStateForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delegates Windows drags to the driver and keeps the idle guard after a fresh screenshot', async () => {
    const drag = { ...target, from_x: 1, from_y: 2, to_x: 3, to_y: 4, delivery_mode: 'foreground' };
    const send = () => callComputerDriverTool('drag', drag, context);
    const calls = () => mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'drag');
    try {
      setPlatform('win32');
      await callComputerDriverTool('get_window_state', target, context);
      await send();
      expect(calls()).toHaveLength(1);
      expect(calls()[0]?.[0].arguments).toMatchObject(drag);
      powerMonitorState.idleSeconds = 2;
      mcpCallToolMock.mockResolvedValueOnce({ structuredContent: { screenshot_file_path: 'fresh.png' } });
      await callComputerDriverTool('get_window_state', { ...target, include_accessibility_tree: false }, context);
      await expect(send()).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
      expect(calls()).toHaveLength(1);
      powerMonitorState.idleSeconds = 3;
      await send();
      expect(calls()).toHaveLength(2);
    } finally {
      setPlatform(originalPlatform);
    }
  });

  it('refuses foreground delivery after recent system input and keeps background delivery', async () => {
    await callComputerDriverTool('get_window_state', target, context);
    powerMonitorState.idleSeconds = 0;
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
      .rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
    expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(0);
    await expect(callComputerDriverTool('click', {
      target: { kind: 'desktop', display_id: 'primary' }, capture_id: 'capture-1', x: 1, y: 1, delivery_mode: 'foreground',
    }, context)).rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'background' }, context))
      .resolves.toBeDefined();
    await expect(callComputerDriverTool('get_window_state', target, context)).resolves.toBeDefined();
  });

  it('does not let an Agent dispatch mask recent input before the next foreground click', async () => {
    await callComputerDriverTool('get_window_state', target, context);
    await callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'background' }, context);
    mcpCallToolMock.mockClear();
    powerMonitorState.idleSeconds = 0;
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
      .rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
    expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(0);
    powerMonitorState.idleSeconds = 3;
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
      .resolves.toBeDefined();
  });

  it('stops foreground text at the next chunk when input arrives during dispatch without replaying the prefix', async () => {
    await callComputerDriverTool('get_window_state', target, context);
    mcpCallToolMock.mockImplementation(async (call) => {
      if (call.name === 'type_text') powerMonitorState.idleSeconds = 0;
      return { structuredContent: { ok: true, effect: 'confirmed' } };
    });
    await expect(callComputerDriverTool('type_text', {
      ...target, text: 'a'.repeat(401), delivery_mode: 'foreground',
    }, context)).rejects.toMatchObject({
      code: 'USER_INPUT_ACTIVE',
      inputProgress: { completed_chars: 400, attempted_chars: 0, remaining_chars: 1 },
    });
    expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'type_text')).toHaveLength(1);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 'throws'])(
    'refuses foreground input when the idle probe is unavailable (%s), retaining background input', async (idle) => {
      await callComputerDriverTool('get_window_state', target, context);
      const probe = vi.spyOn(powerMonitor, 'getSystemIdleTime').mockImplementation(() => {
        if (idle === 'throws') throw new Error('probe unavailable');
        return idle as number;
      });
      try {
        await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
          .rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
        expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(0);
        await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'background' }, context))
          .resolves.toBeDefined();
      } finally {
        probe.mockRestore();
      }
    },
  );

  it('retains foreground operation under the existing physical input shield', async () => {
    await callComputerDriverTool('get_window_state', target, context);
    powerMonitorState.idleSeconds = 0;
    setPhysicalInputShielded(() => true);
    try {
      await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
        .resolves.toBeDefined();
    } finally {
      setPhysicalInputShielded(() => false);
    }
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
      .rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
    expect(mcpCallToolMock.mock.calls.filter(([call]) => call.name === 'click')).toHaveLength(1);
  });

  it.each([
    ['set_value', { element_token: 'x:1', value: 'hi' }],
    ['launch_app', { name: 'Notes' }],
  ] as const)('does not attribute later input to a %s that synthesized none', async (tool, extra) => {
    vi.useFakeTimers();
    try {
      await callComputerDriverTool('get_window_state', target, context);
      await callComputerDriverTool(tool, tool === 'launch_app' ? { ...extra } : { ...target, ...extra }, context).catch(() => undefined);
      powerMonitorState.idleSeconds = 1;
      await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
        .rejects.toMatchObject({ code: expect.stringMatching(/USER_INPUT_ACTIVE|STALE_SNAPSHOT/) });
      await callComputerDriverTool('get_window_state', target, context);
      await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
        .rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats input after the delivery tail of an Agent action as the person\'s', async () => {
    vi.useFakeTimers();
    try {
      await callComputerDriverTool('get_window_state', target, context);
      await callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'background' }, context);
      vi.advanceTimersByTime(2_600);
      powerMonitorState.idleSeconds = 0;
      await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
        .rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not attribute later input to a click the driver refused', async () => {
    await callComputerDriverTool('get_window_state', target, context);
    mcpCallToolMock.mockResolvedValue({ structuredContent: { ok: true, effect: 'refused', errorCode: 'background_unavailable' } });
    await callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'background' }, context);
    mcpCallToolMock.mockResolvedValue({ structuredContent: { ok: true, effect: 'confirmed' } });
    await callComputerDriverTool('get_window_state', target, context);
    powerMonitorState.idleSeconds = 0;
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
      .rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
  });

  it('does not attribute input to a foreground action the guard refused', async () => {
    await callComputerDriverTool('get_window_state', target, context);
    powerMonitorState.idleSeconds = 0;
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
      .rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
    await expect(callComputerDriverTool('click', { ...target, x: 1, y: 1, delivery_mode: 'foreground' }, context))
      .rejects.toMatchObject({ code: 'USER_INPUT_ACTIVE' });
  });

  it('reports the lock state from power events, else from the idle-state probe', async () => {
    const deps = getComputerMcpDeps();
    powerMonitorState.idleState = 'idle';
    seedDesktopScreenLocked(true);
    await expect(deps.describeDesktop?.()).resolves.toEqual({ screen_locked: true });
    resetDesktopInputGuardStateForTests();
    powerMonitorState.idleState = 'locked';
    await expect(deps.describeDesktop?.()).resolves.toEqual({ screen_locked: true });
    powerMonitorState.listeners.get('unlock-screen')?.();
    await expect(deps.describeDesktop?.()).resolves.toEqual({ screen_locked: false });
    seedDesktopScreenLocked(true);
    await expect(deps.describeDesktop?.()).resolves.toEqual({ screen_locked: false });
    powerMonitorState.listeners.get('lock-screen')?.();
    await expect(deps.describeDesktop?.()).resolves.toEqual({ screen_locked: true });
    powerMonitorState.listeners.get('unlock-screen')?.();
  });
});

describe('computer driver update check', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    resetComputerDriverUpdateStateForTests();
  });

  it('extractDriverSemver pulls x.y.z out of raw --version output shapes', () => {
    expect(extractDriverSemver('0.5.8')).toBe('0.5.8');
    expect(extractDriverSemver('cua-driver 0.5.8\n')).toBe('0.5.8');
    expect(extractDriverSemver('CuaDriver v0.10.2 (release)')).toBe('0.10.2');
    expect(extractDriverSemver('')).toBeNull();
    expect(extractDriverSemver(null)).toBeNull();
    expect(extractDriverSemver('no version here')).toBeNull();
  });

  it('compareSemver compares numerically per segment, not lexically', () => {
    expect(compareSemver('0.5.8', '0.5.8')).toBe(0);
    expect(compareSemver('0.5.8', '0.6.0')).toBeLessThan(0);
    expect(compareSemver('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0', '0.99.99')).toBeGreaterThan(0);
  });

  it('discovers the latest version without touching api.github.com', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const fetchImpl = mockPublishedThenAssetFetch();

    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      currentVersion: '0.5.8',
      latestVersion: '0.7.0',
      updateAvailable: true,
      updating: false,
      checkStatus: 'success',
      checkedAt: expect.any(Number),
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[0][0])).toBe(
      'https://hotfix.cindy.com.cn/cindy/dependencies/cua-driver/published-version',
    );
    const [assetUrl, assetInit] = fetchImpl.mock.calls[1];
    expect(String(assetUrl)).toContain('releases/download/cua-driver-rs-v0.7.0/');
    expect(assetInit).toMatchObject({ method: 'HEAD' });
    expect(
      fetchImpl.mock.calls.filter(([url]) => String(url).includes('api.github.com')),
    ).toEqual([]);
  });

  it('probes the official release after a regional pointer miss', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce(publishedVersionResponse('0.7.0'))
      .mockResolvedValueOnce(assetHeadResponse());
    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch))
      .resolves.toMatchObject({ updateAvailable: true, latestVersion: '0.7.0' });
    expect(fetchImpl.mock.calls.map(([url]) => new URL(url).hostname)).toEqual([
      'hotfix.cindy.com.cn', 'raw.githubusercontent.com', 'github.com',
    ]);
  });

  it('reports no update when the installed version already matches the published one (single request)', async () => {
    mockDriverSpawn({ stdout: '0.7.0\n' });
    const fetchImpl = vi.fn().mockResolvedValue(publishedVersionResponse('0.7.0'));

    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      currentVersion: '0.7.0',
      latestVersion: '0.7.0',
      updateAvailable: false,
      updating: false,
      checkStatus: 'success',
      checkedAt: expect.any(Number),
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('silently reports no update when the driver is not installed locally', async () => {
    mockDriverSpawn({ error: Object.assign(new Error('spawn cua-driver ENOENT'), { code: 'ENOENT' }) });
    const fetchImpl = vi.fn();

    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      currentVersion: null,
      latestVersion: null,
      updateAvailable: false,
      updating: false,
      checkStatus: 'error',
      checkedAt: expect.any(Number),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('offers no update while the published version has no downloadable platform asset yet', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.7.0'))
      .mockResolvedValue({ ok: false, status: 404 });

    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      currentVersion: '0.5.8',
      latestVersion: null,
      updateAvailable: false,
      updating: false,
      checkStatus: 'error',
      checkedAt: expect.any(Number),
    });
  });

  it.each([0, 204])('offers no update when the platform asset is explicitly empty (%s)', async (contentLength) => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const emptyAsset =
      contentLength === 0
        ? { ok: true, status: 200, headers: { get: (n: string) => (n === 'content-length' ? '0' : null) } }
        : { ok: true, status: 204, headers: { get: () => null } };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.7.0'))
      .mockResolvedValue(emptyAsset);

    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch)).resolves.toMatchObject({
      currentVersion: '0.5.8',
      latestVersion: null,
      updateAvailable: false,
    });
  });

  it('clears a cached offer once the same release no longer has a downloadable asset', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const offered = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.7.0'))
      .mockResolvedValue({ ok: true, status: 200, headers: { get: (n: string) => (n === 'content-length' ? '1024' : null) } });
    await expect(checkComputerDriverUpdate(offered as unknown as typeof fetch)).resolves.toMatchObject({
      latestVersion: '0.7.0',
      updateAvailable: true,
    });

    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const withdrawn = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.7.0'))
      .mockResolvedValue({ ok: false, status: 404 });
    await expect(
      checkComputerDriverUpdate(withdrawn as unknown as typeof fetch, { force: true }),
    ).resolves.toMatchObject({
      currentVersion: '0.5.8',
      latestVersion: null,
      updateAvailable: false,
    });
  });

  it('keeps the cached offer when only the newer release is missing its asset', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const offered = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.7.0'))
      .mockResolvedValue({ ok: true, status: 200, headers: { get: (n: string) => (n === 'content-length' ? '1024' : null) } });
    await expect(checkComputerDriverUpdate(offered as unknown as typeof fetch)).resolves.toMatchObject({
      latestVersion: '0.7.0',
      updateAvailable: true,
    });

    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const newerWithoutAsset = vi.fn(async (input: string) =>
      input.includes('releases/download')
        ? { ok: !input.includes('v0.8.0'), status: input.includes('v0.8.0') ? 404 : 200,
            headers: { get: (n: string) => (n === 'content-length' ? '1024' : null) } }
        : publishedVersionResponse('0.8.0'),
    );
    await expect(
      checkComputerDriverUpdate(newerWithoutAsset as unknown as typeof fetch, { force: true }),
    ).resolves.toMatchObject({
      latestVersion: '0.7.0',
      updateAvailable: true,
    });
  });

  it('drops the cached offer once that same version is withdrawn while a newer one has no asset', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const offered = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.7.0'))
      .mockResolvedValue({ ok: true, status: 200, headers: { get: (n: string) => (n === 'content-length' ? '1024' : null) } });
    await expect(checkComputerDriverUpdate(offered as unknown as typeof fetch)).resolves.toMatchObject({
      latestVersion: '0.7.0',
      updateAvailable: true,
    });

    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const withdrawn = vi.fn(async (input: string) =>
      input.includes('releases/download')
        ? { ok: false, status: 404, headers: { get: () => null } }
        : publishedVersionResponse('0.8.0'),
    );
    await expect(
      checkComputerDriverUpdate(withdrawn as unknown as typeof fetch, { force: true }),
    ).resolves.toMatchObject({
      currentVersion: '0.5.8',
      latestVersion: null,
      updateAvailable: false,
    });
  });

  it('keeps installable releases when the proxy strips the length header', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.7.0'))
      .mockResolvedValue({ ok: true, status: 200, headers: { get: () => null } });

    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch)).resolves.toMatchObject({
      latestVersion: '0.7.0',
      updateAvailable: true,
    });
  });

  it('silently reports no update when the published-version endpoint fails', async () => {
    mockDriverSpawn({ stdout: '0.5.8\n' });
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 500 });

    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      currentVersion: '0.5.8',
      latestVersion: null,
      updateAvailable: false,
      updating: false,
      checkStatus: 'error',
      checkError: { kind: 'network' },
      checkedAt: expect.any(Number),
    });
  });

  it('silently reports no update when the published-version payload is not a stable semver', async () => {
    mockDriverSpawn({ stdout: '0.5.8\n' });
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => 'cua-driver-rs-v0.7.0\n',
    });

    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      currentVersion: '0.5.8',
      latestVersion: null,
      updateAvailable: false,
      updating: false,
      checkStatus: 'error',
      checkError: { kind: 'network' },
      checkedAt: expect.any(Number),
    });
  });

  it('serves the cached result instantly on subsequent checks (no network wait)', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const firstFetch = mockPublishedThenAssetFetch();
    const first = await checkComputerDriverUpdate(firstFetch as unknown as typeof fetch);

    const hangingFetch = vi.fn().mockReturnValue(new Promise(() => {}));
    await expect(
      checkComputerDriverUpdate(hangingFetch as unknown as typeof fetch),
    ).resolves.toEqual({
      currentVersion: '0.5.8',
      latestVersion: '0.7.0',
      updateAvailable: true,
      updating: false,
      checkStatus: 'success',
      checkedAt: first.checkedAt,
    });
    expect(hangingFetch).not.toHaveBeenCalled();
  });

  it('bypasses fresh cached results on manual checks and shares an in-flight request', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    await checkComputerDriverUpdate(mockPublishedThenAssetFetch() as unknown as typeof fetch);
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    let finish!: (response: unknown) => void;
    const fetchImpl = vi.fn().mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const first = checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch, { force: true });
    const second = checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch, { force: true });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    finish(publishedVersionResponse('0.7.0'));
    const result = await first;
    expect(result).toMatchObject({ currentVersion: '0.7.0', updateAvailable: false, checkStatus: 'success' });
    expect(await second).toEqual(result);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('awaits an expired cache refresh and returns the new result to the same caller', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const previous = await checkComputerDriverUpdate(mockPublishedThenAssetFetch() as unknown as typeof fetch);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
      const result = await checkComputerDriverUpdate(mockPublishedThenAssetFetch() as unknown as typeof fetch);
      expect(result).toMatchObject({ currentVersion: '0.7.0', updateAvailable: false, checkStatus: 'success' });
      expect(result.checkedAt).toBeGreaterThan(previous.checkedAt!);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a failed refresh while keeping the previously verified update offer', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const okFetch = mockPublishedThenAssetFetch();
    await checkComputerDriverUpdate(okFetch as unknown as typeof fetch);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
      const failingFetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
      await expect(checkComputerDriverUpdate(failingFetch as unknown as typeof fetch)).resolves.toMatchObject({
        latestVersion: '0.7.0', updateAvailable: true, checkStatus: 'error', checkedAt: Date.now(),
      });
      expect(failingFetch).toHaveBeenCalledTimes(2);

      mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
      const hangingFetch = vi.fn().mockReturnValue(new Promise(() => {}));
      await expect(
        checkComputerDriverUpdate(hangingFetch as unknown as typeof fetch),
      ).resolves.toMatchObject({ latestVersion: '0.7.0', updateAvailable: true, checkStatus: 'error' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the verified offer when the asset probe fails transiently', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    await checkComputerDriverUpdate(mockPublishedThenAssetFetch() as unknown as typeof fetch);

    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const transientFetch = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.7.0'))
      .mockResolvedValue({ ok: false, status: 503 });
    await expect(
      checkComputerDriverUpdate(transientFetch as unknown as typeof fetch, { force: true }),
    ).resolves.toMatchObject({
      latestVersion: '0.7.0',
      updateAvailable: true,
      checkStatus: 'error',
      checkError: { kind: 'network' },
    });
  });

  it('marks a GitHub rate-limited refresh as retryable instead of a broken check', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    await checkComputerDriverUpdate(mockPublishedThenAssetFetch() as unknown as typeof fetch);

    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const rateLimitedFetch = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    await expect(
      checkComputerDriverUpdate(rateLimitedFetch as unknown as typeof fetch, { force: true }),
    ).resolves.toMatchObject({
      latestVersion: '0.7.0',
      updateAvailable: true,
      checkStatus: 'error',
      checkError: { kind: 'rate_limited' },
    });
  });

  it('does not turn an unverified cached version into an update after a local downgrade and network failure', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    await expect(checkComputerDriverUpdate(mockPublishedThenAssetFetch() as unknown as typeof fetch))
      .resolves.toMatchObject({ latestVersion: '0.7.0', updateAvailable: false });
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const failedFetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    await expect(checkComputerDriverUpdate(failedFetch as unknown as typeof fetch, { force: true }))
      .resolves.toMatchObject({ currentVersion: '0.5.8', updateAvailable: false, checkStatus: 'error' });
  });

  it('updateComputerDriver joins one in-flight install and clears the cached check on success', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const fetchImpl = mockPublishedThenAssetFetch();
    await checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch);

    mockDriverSpawn({ stdout: 'installed\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    if (process.platform === 'darwin') {
      mockDriverSpawn({
        stdout:
          '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
      });
    }

    const installerCallsBefore = spawnMock.mock.calls.length;
    const [first, second] = await Promise.all([
      updateComputerDriver(undefined, { fetchImpl: fetchImpl as unknown as typeof fetch }),
      updateComputerDriver(undefined, { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ]);
    expect(first).toBe(second);
    expect(first.ok).toBe(true);
    const installerRuns = spawnMock.mock.calls
      .slice(installerCallsBefore)
      .filter((call) => String(call[0]).match(/bash|powershell/i)).length;
    expect(installerRuns).toBe(1);
    const installerCall = spawnMock.mock.calls
      .slice(installerCallsBefore)
      .find((call) => String(call[0]).match(/bash|powershell/i));
    expect(installerCall?.[2]?.env?.CUA_DRIVER_RS_VERSION).toBe('0.7.0');
    expect(installerCall?.[2]?.env?.CUA_DRIVER_NO_CONNECT).toBe('1');
    expect(installerCall?.[2]?.env?.CUA_DRIVER_NO_TEST).toBe('1');

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    const refreshedFetch = vi.fn().mockResolvedValue(publishedVersionResponse('0.7.0'));
    await expect(
      checkComputerDriverUpdate(refreshedFetch as unknown as typeof fetch),
    ).resolves.toEqual({
      currentVersion: '0.7.0',
      latestVersion: '0.7.0',
      updateAvailable: false,
      updating: false,
      checkStatus: 'success',
      checkedAt: expect.any(Number),
    });
    expect(refreshedFetch).toHaveBeenCalledTimes(1);
  });

  it.each(['0.5.8', '0.7.0'])('rechecks the installed version %s after a nonzero installer exit', async (version) => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const fetchImpl = mockPublishedThenAssetFetch();
    await checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch);

    mockDriverSpawn({ exitCode: 1, stderr: 'installer cleanup failed' });
    mockDriverSpawn({ stdout: `cua-driver ${version}\n` });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is stopped\n' });
    await expect(updateComputerDriver(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).rejects.toThrow('installer cleanup failed');

    mockDriverSpawn({ stdout: `cua-driver ${version}\n` });
    const refreshedFetch = mockPublishedThenAssetFetch();
    await expect(checkComputerDriverUpdate(refreshedFetch as unknown as typeof fetch))
      .resolves.toMatchObject({
        currentVersion: version,
        updateAvailable: version === '0.5.8',
        updating: false,
      });
    expect(refreshedFetch).toHaveBeenCalled();
  });

  it('invalidates the cached offer when the installer cannot start', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const fetchImpl = mockPublishedThenAssetFetch();
    await checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch);
    mockDriverSpawn({ error: new Error('spawn failed') });
    await expect(updateComputerDriver(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).rejects.toThrow('spawn failed');

    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const refreshedFetch = mockPublishedThenAssetFetch();
    await expect(checkComputerDriverUpdate(refreshedFetch as unknown as typeof fetch))
      .resolves.toMatchObject({ currentVersion: '0.5.8', updateAvailable: true, updating: false });
    expect(refreshedFetch).toHaveBeenCalled();
  });

  it.each(['cached', 'pending', 'absent'])('returns post-install state to late check callers (new check: %s)', async (freshState) => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const fetchImpl = mockPublishedThenAssetFetch();
    await checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
      let finishOldCheck!: (response: unknown) => void;
      const lateFetch = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { finishOldCheck = resolve; }))
        .mockResolvedValue(assetHeadResponse());
      const oldCheck = checkComputerDriverUpdate(lateFetch as unknown as typeof fetch);
      await vi.waitFor(() => expect(lateFetch).toHaveBeenCalledOnce());

      mockDriverSpawn({ stdout: 'installed\n' });
      mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
      mockDriverSpawn({ stdout: 'Cua Driver daemon is stopped\n' });
      await updateComputerDriver(undefined, { fetchImpl: fetchImpl as unknown as typeof fetch });

      mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
      let finishFreshCheck!: (response: unknown) => void;
      const freshFetch = vi.fn().mockImplementation(() => new Promise((resolve) => { finishFreshCheck = resolve; }));
      const freshCheck = freshState === 'absent' ? null : checkComputerDriverUpdate(
        (freshState === 'cached' ? mockPublishedThenAssetFetch() : freshFetch) as unknown as typeof fetch,
      );
      if (freshState === 'cached') await freshCheck;
      if (freshState === 'pending') await vi.waitFor(() => expect(freshFetch).toHaveBeenCalledOnce());
      finishOldCheck(publishedVersionResponse('0.7.0'));
      if (freshState === 'pending') {
        await vi.waitFor(() => expect(lateFetch).toHaveBeenCalledTimes(2));
        finishFreshCheck(publishedVersionResponse('0.7.0'));
      }
      await expect(oldCheck).resolves.toMatchObject({ currentVersion: '0.7.0', updateAvailable: false });
      if (freshCheck) await expect(freshCheck).resolves.toMatchObject({ currentVersion: '0.7.0', updateAvailable: false });
      expect(lateFetch).toHaveBeenCalledTimes(freshState === 'absent' ? 3 : 2);
      const unusedFetch = vi.fn();
      await expect(checkComputerDriverUpdate(unusedFetch as unknown as typeof fetch))
        .resolves.toMatchObject({ currentVersion: '0.7.0', updateAvailable: false });
      expect(unusedFetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports updating=true while a driver update install is in flight', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    const fetchImpl = mockPublishedThenAssetFetch();
    await checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch);

    mockNeverSettlingSpawn();
    const updatePromise = updateComputerDriver(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    const hangingFetch = vi.fn().mockReturnValue(new Promise(() => {}));
    await expect(
      checkComputerDriverUpdate(hangingFetch as unknown as typeof fetch),
    ).resolves.toMatchObject({ updateAvailable: true, updating: true });
    expect(hangingFetch).not.toHaveBeenCalled();

    resetComputerDriverUpdateStateForTests();
    void updatePromise.catch(() => {});
  });
});

describe('background computer driver update', () => {
  const MIRROR = 'https://hotfix.cindy.com.cn/cindy/dependencies/cua-driver';
  const grantedPermissions =
    '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n';
  const missingPermissions =
    '{"accessibility":false,"screen_recording":false,"screen_recording_capturable":false,"source":{"attribution":"driver-daemon"}}\n';

  function releasedVersionFetch(version: string) {
    return vi.fn()
      .mockResolvedValueOnce(publishedVersionResponse(version))
      .mockResolvedValue(assetHeadResponse());
  }

  function mockControlledSpawn() {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      kill: ReturnType<typeof vi.fn>;
      unref: ReturnType<typeof vi.fn>;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn();
    child.unref = vi.fn();
    spawnMock.mockImplementationOnce(() => child);
    return {
      finish(stdout: string) {
        child.stdout.emit('data', Buffer.from(stdout));
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      },
    };
  }

  beforeEach(async () => {
    setPlatform('linux');
    await cleanupAllComputerDriverSessions();
    spawnMock.mockReset();
    existsSyncMock.mockReset().mockReturnValue(false);
    resolveDesktopOutboundProxyMock.mockReset().mockResolvedValue(null);
    transportCtorMock.mockReset();
    mcpConnectMock.mockReset().mockResolvedValue(undefined);
    mcpCloseMock.mockReset().mockResolvedValue(undefined);
    transportCloseMock.mockReset().mockResolvedValue(undefined);
    mcpListToolsMock.mockReset().mockResolvedValue({
      tools: COMPUTER_TOOLS.map((tool) => ({
        name: tool.name, inputSchema: { type: 'object', additionalProperties: true },
      })),
    });
    resetComputerDriverUpdateStateForTests();
    resetComputerDriverPermissionProbeCacheForTests();
    for (const key of driverResolutionEnvKeys) delete process.env[key];
  });

  afterEach(async () => {
    await cleanupAllComputerDriverSessions();
    setPlatform(originalPlatform);
    for (const key of driverResolutionEnvKeys) {
      const value = originalDriverResolutionEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('installs the released mirror version when idle and reports it to the settings page', async () => {
    const daemonOnly = [{ pid: 10, name: 'cua-driver', command: '/home/u/.local/bin/cua-driver serve' }];
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockProcessSnapshotSpawn(daemonOnly);
    mockProcessSnapshotSpawn(daemonOnly);
    mockDriverSpawn({ stdout: 'installed\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });
    const fetchImpl = releasedVersionFetch('0.7.0');
    const onProgress = vi.fn();

    await expect(autoUpdateComputerDriver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onProgress,
    })).resolves.toEqual({
      kind: 'updated',
      record: { fromVersion: '0.5.8', version: '0.7.0', at: expect.any(Number), permissionsNeedAttention: false },
    });
    expect(onProgress.mock.calls[0][0]).toMatchObject({ phase: 'downloading', downloadedBytes: null });
    expect(onProgress.mock.calls.at(-1)?.[0]).toMatchObject({ phase: 'done' });
    expect(String(fetchImpl.mock.calls[0][0])).toBe(`${MIRROR}/auto-update-version`);
    expect(String(fetchImpl.mock.calls[1][0])).toBe(
      `${MIRROR}/releases/download/cua-driver-rs-v0.7.0/${getCuaDriverReleaseAssetName('0.7.0')}`,
    );
    const installer = spawnMock.mock.calls.find((call) => String(call[0]).includes('bash'));
    expect(installer?.[2]?.env?.CUA_DRIVER_RS_VERSION).toBe('0.7.0');

    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    await expect(checkComputerDriverUpdate(
      vi.fn().mockResolvedValue(publishedVersionResponse('0.7.0')) as unknown as typeof fetch,
    )).resolves.toMatchObject({
      currentVersion: '0.7.0',
      updateAvailable: false,
      autoUpdated: { fromVersion: '0.5.8', version: '0.7.0' },
    });
  });

  it.each([
    {
      scenario: 'already on the released version',
      installed: '0.7.0', entry: publishedVersionResponse('0.7.0'), skip: false, clients: [],
      expected: { kind: 'current', version: '0.7.0' },
    },
    {
      scenario: 'a version given up on in this run',
      installed: '0.5.8', entry: publishedVersionResponse('0.7.0'), skip: true, clients: [],
      expected: { kind: 'skipped', version: '0.7.0' },
    },
    {
      scenario: 'a driver series this Cindy version was not verified with',
      installed: '0.85.0', entry: publishedVersionResponse('0.87.0'), skip: false, clients: [],
      expected: { kind: 'skipped', version: '0.87.0' },
    },
    {
      scenario: 'a missing mirror entry (no GitHub fallback)',
      installed: '0.5.8', entry: { ok: false, status: 404 }, skip: false, clients: [],
      expected: { kind: 'check-failed', message: expect.stringContaining('404') },
    },
    {
      scenario: 'another app holding a driver MCP connection',
      installed: '0.5.8', entry: publishedVersionResponse('0.7.0'), skip: false,
      clients: [{ pid: 20, name: 'cua-driver', command: '/home/u/.local/bin/cua-driver mcp' }],
      expected: { kind: 'busy' },
    },
    {
      scenario: 'a driver MCP connection launched from the macOS app bundle',
      installed: '0.5.8', entry: publishedVersionResponse('0.7.0'), skip: false,
      clients: [{ pid: 21, name: 'cua-driver', command: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver mcp' }],
      expected: { kind: 'busy' },
    },
  ])('does not install for $scenario', async ({ installed, entry, skip, clients, expected }) => {
    mockDriverSpawn({ stdout: `cua-driver ${installed}\n` });
    mockProcessSnapshotSpawn(clients);
    const fetchImpl = vi.fn().mockResolvedValueOnce(entry).mockResolvedValue(assetHeadResponse());

    await expect(autoUpdateComputerDriver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      shouldSkip: () => skip,
    })).resolves.toEqual(expected);
    expect(spawnMock.mock.calls.some((call) => String(call[0]).includes('bash'))).toBe(false);
    expect(fetchImpl.mock.calls.every(([url]) => String(url).startsWith(MIRROR))).toBe(true);
    if (expected.kind === 'busy') expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('leaves a custom driver path to its owner', async () => {
    process.env.XDT_CUA_DRIVER_PATH = '/opt/custom/cua-driver';
    const fetchImpl = vi.fn();
    await expect(autoUpdateComputerDriver({ fetchImpl: fetchImpl as unknown as typeof fetch }))
      .resolves.toEqual({ kind: 'unavailable' });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  async function startHeldInstall(onProgress?: NonNullable<Parameters<typeof autoUpdateComputerDriver>[0]>['onProgress']) {
    mockDriverSpawn({ stdout: 'cua-driver 0.5.8\n' });
    mockProcessSnapshotSpawn([]);
    mockProcessSnapshotSpawn([]);
    const installer = mockControlledSpawn();
    const update = autoUpdateComputerDriver({
      fetchImpl: releasedVersionFetch('0.7.0') as unknown as typeof fetch,
      onProgress,
    });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(4));
    return {
      update,
      async finish() {
        mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
        mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });
        installer.finish('installed\n');
        await expect(update).resolves.toMatchObject({ kind: 'updated' });
      },
    };
  }

  it('makes a new driver session wait until the install finishes', async () => {
    const install = await startHeldInstall();

    mcpCallToolMock.mockResolvedValue({ structuredContent: { windows: [] } });
    const call = callComputerDriverTool('list_windows', {}, { sessionId: 'starts-during-install' });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(transportCtorMock).not.toHaveBeenCalled();

    await install.finish();
    await call;
    expect(transportCtorMock).toHaveBeenCalledOnce();
  });

  it('does not start a waiting MCP session if permission onboarding paused dispatch', async () => {
    const install = await startHeldInstall();
    const call = callComputerDriverTool('list_windows', {}, { sessionId: 'paused-during-install' });
    const rejected = expect(call).rejects.toThrow('paused while permission onboarding is active');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await pauseComputerDriverPermissionProbe();
    try {
      await install.finish();
      await rejected;
      expect(transportCtorMock).not.toHaveBeenCalled();
    } finally {
      resumeComputerDriverPermissionProbe();
    }
  });

  it('keeps a completed background install successful if delivery of its progress throws', async () => {
    const onProgress = vi.fn((progress: { phase: string }) => {
      throw new Error(`window closed: ${progress.phase}`);
    });
    const install = await startHeldInstall(onProgress);
    const joined = updateComputerDriver(undefined, { joinOnly: true });
    await install.finish();
    await expect(joined).resolves.toMatchObject({ ok: true, updateSource: 'background', status: { installed: true } });
    expect(onProgress.mock.calls.map(([progress]) => progress.phase)).toEqual(['downloading', 'done']);
  });

  it('gives a waiting task a retryable error when the install takes too long', async () => {
    const install = await startHeldInstall();
    vi.useFakeTimers();
    try {
      const call = callComputerDriverTool('list_windows', {}, { sessionId: 'waits-too-long' });
      const rejected = expect(call).rejects.toMatchObject({ code: 'COMPUTER_DRIVER_UPDATING' });
      await vi.advanceTimersByTimeAsync(120_000);
      await rejected;
      expect(transportCtorMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
    await install.finish();
  });

  it.each([
    {
      scenario: 'cleared by the update',
      after: { daemon: 'Cua Driver daemon is running\n  pid: 5151\n', permissions: missingPermissions },
      attention: true,
    },
    {
      scenario: 'kept across the update',
      after: { daemon: 'Cua Driver daemon is running\n  pid: 5151\n', permissions: grantedPermissions },
      attention: false,
    },
    {
      scenario: 'unreadable because the daemon did not come back',
      after: { daemon: null, permissions: missingPermissions },
      attention: false,
    },
  ])('compares macOS permissions with the state before the update ($scenario)', async ({ after, attention }) => {
    setPlatform('darwin');
    mockDriverSpawn({ stdout: 'cua-driver 0.12.5\n' });
    mockProcessSnapshotSpawn([]);
    mockDriverSpawn({ stdout: 'cua-driver 0.12.5\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n  pid: 4242\n' });
    mockDriverSpawn({ stdout: grantedPermissions });
    mockProcessSnapshotSpawn([]);
    mockDriverSpawn({ stdout: 'installed\n' });
    mockDriverSpawn({ stdout: 'cua-driver 0.13.0\n' });
    mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });
    mockDriverSpawn({ stdout: 'cua-driver 0.13.0\n' });
    if (after.daemon) {
      mockDriverSpawn({ stdout: after.daemon });
    } else {
      mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });
      mockDriverSpawn({ stderr: 'Unable to find application named CuaDriver\n', exitCode: 1 });
    }
    mockDriverSpawn({ stdout: after.permissions });

    await expect(autoUpdateComputerDriver({
      fetchImpl: releasedVersionFetch('0.13.0') as unknown as typeof fetch,
    })).resolves.toMatchObject({
      kind: 'updated',
      record: { fromVersion: '0.12.5', version: '0.13.0', permissionsNeedAttention: attention },
    });
  });
});

describe('install activity timeout and stale lock preflight', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  function mockLongRunningInstallSpawn() {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
      unref: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    child.unref = vi.fn();
    spawnMock.mockImplementationOnce(() => child);
    return child;
  }

  it('fails after idleTimeoutMs of total silence and kills the child', async () => {
    vi.useFakeTimers();
    try {
      const child = mockLongRunningInstallSpawn();
      const run = runProcessWithActivityTimeout('/bin/bash', ['-c', 'install'], {
        idleTimeoutMs: 180_000,
        hardTimeoutMs: 1_800_000,
        pollIntervalMs: 15_000,
        sampleTree: async () => null,
      });
      const assertion = expect(run).rejects.toThrow(/no install progress for 18\d+s/);
      await vi.advanceTimersByTimeAsync(181_000);
      await assertion;
      expect(child.kill).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats stdout/stderr output as progress and resets the idle window', async () => {
    vi.useFakeTimers();
    try {
      const child = mockLongRunningInstallSpawn();
      const run = runProcessWithActivityTimeout('/bin/bash', ['-c', 'install'], {
        idleTimeoutMs: 180_000,
        hardTimeoutMs: 1_800_000,
        pollIntervalMs: 15_000,
        sampleTree: async () => null,
      });
      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(170_000);
        child.stderr.emit('data', Buffer.from('==> downloading...\n'));
      }
      child.stdout.emit('data', Buffer.from('done\n'));
      child.emit('close', 0, null);
      await expect(run).resolves.toMatchObject({ exitCode: 0 });
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats process-tree snapshot changes (silent download) as progress', async () => {
    vi.useFakeTimers();
    try {
      const child = mockLongRunningInstallSpawn();
      let tick = 0;
      let frozen = false;
      const run = runProcessWithActivityTimeout('/bin/bash', ['-c', 'install'], {
        idleTimeoutMs: 180_000,
        hardTimeoutMs: 1_800_000,
        pollIntervalMs: 15_000,
        sampleTree: async () => (frozen ? 'tree-frozen' : `tree-${(tick += 1)}`),
      });
      const assertion = expect(run).rejects.toThrow(/no install progress/);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(child.kill).not.toHaveBeenCalled();
      frozen = true;
      await vi.advanceTimersByTimeAsync(200_000);
      await assertion;
      expect(child.kill).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces the hard cap even with continuous activity', async () => {
    vi.useFakeTimers();
    try {
      const child = mockLongRunningInstallSpawn();
      let tick = 0;
      const run = runProcessWithActivityTimeout('/bin/bash', ['-c', 'install'], {
        idleTimeoutMs: 180_000,
        hardTimeoutMs: 1_800_000,
        pollIntervalMs: 15_000,
        sampleTree: async () => `tree-${(tick += 1)}`,
      });
      const assertion = expect(run).rejects.toThrow(/hard cap/);
      await vi.advanceTimersByTimeAsync(1_801_000);
      await assertion;
      expect(child.kill).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the install lock only when the holder pid is dead', async () => {
    const os = await import('node:os');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const pathMod = await import('node:path');
    existsSyncMock.mockImplementation((candidate) => fs.existsSync(String(candidate)));
    const base = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'cua-lock-test-'));
    const lockDir = pathMod.join(base, '.install.lock.d');
    const writeLock = (pid: number) => {
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(pathMod.join(lockDir, 'info'), `pid=${pid}\nstarted=now\nargv=test\n`);
    };

    expect(clearStaleCuaInstallLock(lockDir, () => false)).toBe(false);

    writeLock(4242);
    expect(clearStaleCuaInstallLock(lockDir, () => true)).toBe(false);
    expect(fs.existsSync(lockDir)).toBe(true);

    expect(clearStaleCuaInstallLock(lockDir, () => false)).toBe(true);
    expect(fs.existsSync(lockDir)).toBe(false);

    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(pathMod.join(lockDir, 'info'), 'started=now\n');
    expect(clearStaleCuaInstallLock(lockDir, () => false)).toBe(false);
    expect(fs.existsSync(lockDir)).toBe(true);

    fs.rmSync(base, { recursive: true, force: true });
  });
});

describe('driver update download progress helpers', () => {
  it('extractCurlOutputPath parses -o targets from curl command lines', () => {
    expect(
      extractCurlOutputPath(
        'curl -fsSL -o /tmp/tmp.x1/cua-driver-rs-0.7.0-darwin-universal.tar.gz https://github.com/trycua/cua/releases/download/x.tar.gz',
      ),
    ).toBe('/tmp/tmp.x1/cua-driver-rs-0.7.0-darwin-universal.tar.gz');
    expect(extractCurlOutputPath('curl -fsSL -o "/tmp/with space/a.tar.gz" https://x')).toBe(
      '/tmp/with space/a.tar.gz',
    );
    expect(extractCurlOutputPath('curl -fsSL https://x')).toBeNull();
  });

  it('matchAssetSizeByFilename matches by basename', () => {
    const assets = [
      { name: 'cua-driver-rs-0.7.0-darwin-universal.tar.gz', size: 21147689 },
      { name: 'checksums.txt', size: 1437 },
    ];
    expect(
      matchAssetSizeByFilename(assets, '/tmp/tmp.abc/cua-driver-rs-0.7.0-darwin-universal.tar.gz'),
    ).toBe(21147689);
    expect(matchAssetSizeByFilename(assets, '/tmp/unknown.tar.gz')).toBeNull();
  });

  it('maps the assets used by the official installer on every supported platform', () => {
    expect(getCuaDriverReleaseAssetName('0.7.0', 'darwin', 'arm64')).toBe(
      'cua-driver-rs-0.7.0-darwin-universal.tar.gz',
    );
    expect(getCuaDriverReleaseAssetName('0.7.0', 'linux', 'x64')).toBe(
      'cua-driver-rs-0.7.0-linux-x86_64-binary.tar.gz',
    );
    expect(getCuaDriverReleaseAssetName('0.7.0', 'linux', 'arm64')).toBe(
      'cua-driver-rs-0.7.0-linux-arm64-binary.tar.gz',
    );
    expect(getCuaDriverReleaseAssetName('0.7.0', 'linux', 'aarch64')).toBe(
      'cua-driver-rs-0.7.0-linux-arm64-binary.tar.gz',
    );
    expect(getCuaDriverReleaseAssetName('0.7.0', 'win32', 'x64')).toBe(
      'cua-driver-rs-0.7.0-windows-x86_64.zip',
    );
    expect(getCuaDriverReleaseAssetName('0.7.0', 'win32', 'x86_64')).toBe(
      'cua-driver-rs-0.7.0-windows-x86_64.zip',
    );
    expect(getCuaDriverReleaseAssetName('0.7.0', 'win32', 'arm64')).toBe(
      'cua-driver-rs-0.7.0-windows-arm64.zip',
    );
    expect(getCuaDriverReleaseAssetName('0.7.0', 'linux', 'riscv64')).toBeNull();
  });

  it('falls back when Windows os.machine() reports unknown', () => {
    expect(
      resolveCuaDriverHostArch('win32', 'unknown', {
        processArch: 'x64',
        env: { PROCESSOR_ARCHITECTURE: 'ARM64' },
      }),
    ).toBe('arm64');
    expect(
      resolveCuaDriverHostArch('win32', 'unknown', {
        processArch: 'x64',
        env: {
          PROCESSOR_ARCHITECTURE: 'AMD64',
          PROCESSOR_ARCHITEW6432: 'ARM64',
        },
      }),
    ).toBe('arm64');
    expect(
      resolveCuaDriverHostArch('win32', 'unknown', {
        processArch: 'ia32',
        env: {
          PROCESSOR_ARCHITECTURE: 'x86',
          PROCESSOR_ARCHITEW6432: 'AMD64',
        },
      }),
    ).toBe('x64');
    expect(
      resolveCuaDriverHostArch('win32', '', {
        processArch: 'x64',
        env: {
          PROCESSOR_ARCHITECTURE: 'AMD64',
          PROCESSOR_ARCHITEW6432: ' arm64 ',
        },
      }),
    ).toBe('arm64');
    expect(
      resolveCuaDriverHostArch('win32', 'unknown', {
        processArch: 'x64',
        env: {
          PROCESSOR_ARCHITECTURE: 'ARM64',
          PROCESSOR_ARCHITEW6432: '',
        },
      }),
    ).toBe('arm64');
    expect(
      resolveCuaDriverHostArch('win32', 'unknown', {
        processArch: 'ia32',
        env: {
          PROCESSOR_ARCHITECTURE: 'AMD64',
          PROCESSOR_ARCHITEW6432: 'x86',
        },
      }),
    ).toBe('x64');
    expect(
      getCuaDriverReleaseAssetName('0.7.0', 'win32', 'unknown', {
        processArch: 'x64',
        env: {
          PROCESSOR_ARCHITECTURE: 'AMD64',
          PROCESSOR_ARCHITEW6432: 'ARM64',
        },
      }),
    ).toBe('cua-driver-rs-0.7.0-windows-arm64.zip');
    expect(
      getCuaDriverReleaseAssetName('0.7.0', 'win32', 'unknown', {
        processArch: 'x64',
        env: { PROCESSOR_ARCHITECTURE: 'ARM64' },
      }),
    ).toBe('cua-driver-rs-0.7.0-windows-arm64.zip');
    expect(
      getCuaDriverReleaseAssetName('0.7.0', 'win32', 'unknown', {
        processArch: 'arm64',
        env: {},
      }),
    ).toBe('cua-driver-rs-0.7.0-windows-arm64.zip');
  });
});

describe('review follow-ups: published-version discovery and Windows idle timeout', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    resetComputerDriverUpdateStateForTests();
  });

  it('hides the updater when the published version has no downloadable asset', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.10.0\n' });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.12.0'))
      .mockResolvedValue({ ok: false, status: 404 });

    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      currentVersion: '0.10.0',
      latestVersion: null,
      updateAvailable: false,
      updating: false,
      checkStatus: 'error',
      checkedAt: expect.any(Number),
    });
    const installerCallsBefore = spawnMock.mock.calls.length;
    await expect(updateComputerDriver()).rejects.toThrow(
      'no verified installable cua-driver update is available',
    );
    expect(spawnMock.mock.calls).toHaveLength(installerCallsBefore);
  });

  it('revalidates on click and refuses a target that is no longer downloadable', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.10.0\n' });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.12.0'))
      .mockResolvedValueOnce(assetHeadResponse())
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce(publishedVersionResponse('0.12.0'))
      .mockResolvedValueOnce({ ok: false, status: 404 });

    await checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch);
    mockDriverSpawn({ stdout: 'cua-driver 0.10.0\n' });
    const installerCallsBefore = spawnMock.mock.calls.length;
    await expect(
      updateComputerDriver(undefined, { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow('no verified installable cua-driver update is available');
    expect(
      spawnMock.mock.calls.slice(installerCallsBefore).filter((call) => String(call[0]).match(/bash|powershell/i)),
    ).toEqual([]);
    expect(String(fetchImpl.mock.calls[2][0])).toContain('releases/download/cua-driver-rs-v0.12.0/');
    expect(fetchImpl.mock.calls[2][1]).toMatchObject({ method: 'HEAD' });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('throttles panel refreshes after an update preflight performs a fallback check', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.10.0\n' });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.12.0'))
      .mockResolvedValueOnce(assetHeadResponse())
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce(publishedVersionResponse('0.12.0'))
      .mockResolvedValueOnce({ ok: false, status: 404 });

    await checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      mockDriverSpawn({ stdout: 'cua-driver 0.10.0\n' });
      await expect(
        updateComputerDriver(undefined, { fetchImpl: fetchImpl as unknown as typeof fetch }),
      ).rejects.toThrow('no verified installable cua-driver update is available');

      await expect(
        checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch),
      ).resolves.toMatchObject({ updateAvailable: false, updating: false });

      const reopenedFetch = vi.fn().mockReturnValue(new Promise(() => {}));
      await expect(
        checkComputerDriverUpdate(reopenedFetch as unknown as typeof fetch),
      ).resolves.toMatchObject({ updateAvailable: false, updating: false });
      expect(reopenedFetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed when the asset probe fails with a server error', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.10.0\n' });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(publishedVersionResponse('0.12.0'))
      .mockResolvedValueOnce({ ok: false, status: 503 });

    await expect(checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      currentVersion: '0.10.0',
      latestVersion: null,
      updateAvailable: false,
      updating: false,
      checkStatus: 'error',
      checkError: { kind: 'network' },
      checkedAt: expect.any(Number),
    });
  });
  it('join-only update never starts a fresh install when none is in flight', async () => {
    mockDriverSpawn({ stdout: 'cua-driver 0.7.0\n' });
    mockDriverSpawn({ stdout: 'Cua Driver daemon is running\n' });
    if (process.platform === 'darwin') {
      mockDriverSpawn({
        stdout:
          '{"accessibility":true,"screen_recording":true,"screen_recording_capturable":true,"source":{"attribution":"driver-daemon"}}\n',
      });
    }

    const result = await updateComputerDriver(undefined, { joinOnly: true });
    expect(result.ok).toBe(true);
    expect(result.updateSource).toBe('status-only');
    expect(result.status.installed).toBe(true);
    const installerRuns = spawnMock.mock.calls.filter((call) =>
      String(call[0]).match(/bash|powershell/i),
    ).length;
    expect(installerRuns).toBe(0);
  });

  it('includes download-file byte growth in the POSIX activity snapshot', async () => {
    if (process.platform === 'win32') return;
    const os = await import('node:os');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const pathMod = await import('node:path');
    existsSyncMock.mockImplementation((candidate) => fs.existsSync(String(candidate)));
    const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'cua-dl-test-'));
    const file = pathMod.join(dir, 'cua-driver-rs-0.7.0-darwin-universal.tar.gz');
    fs.writeFileSync(file, Buffer.alloc(1024));

    const psLine = `4242  4300 0:00.01 curl -fsSL -o ${file} https://github.com/x.tar.gz\n`;
    mockDriverSpawn({ stdout: psLine });
    const first = await sampleInstallProcessTree(4242);

    fs.writeFileSync(file, Buffer.alloc(4096));
    mockDriverSpawn({ stdout: psLine });
    const second = await sampleInstallProcessTree(4242);

    expect(first).toContain('bytes:1024');
    expect(second).toContain('bytes:4096');
    expect(second).not.toBe(first);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('relaxes the install idle timeout to the hard cap on Windows only', () => {
    expect(installIdleTimeoutForPlatform('win32')).toBe(1_800_000);
    expect(installIdleTimeoutForPlatform('darwin')).toBe(180_000);
    expect(installIdleTimeoutForPlatform('linux')).toBe(180_000);
  });

  it('caps background update installs on Windows at ten minutes while manual installs keep the hard cap', () => {
    expect(installHardTimeoutForPlatform('win32', true)).toBe(600_000);
    expect(installHardTimeoutForPlatform('win32', false)).toBe(1_800_000);
    expect(installHardTimeoutForPlatform('darwin', true)).toBe(1_800_000);
  });

  it('keeps autostart out of Windows background update install commands via explicit install roots and -NoAutoStart', () => {
    setPlatform('win32');
    try {
      const manual = getInstallCommand(false, false);
      const background = getInstallCommand(false, true);
      expect(manual).not.toContain('CUA_DRIVER_RS_INSTALL_DIR');
      expect(manual).not.toContain('CUA_DRIVER_RS_HOME');
      expect(manual).not.toContain('-NoAutoStart');
      expect(background).toContain("Join-Path $env:LOCALAPPDATA 'Programs\\Cua\\cua-driver\\bin'");
      expect(background).toContain("Join-Path $env:USERPROFILE '.cua-driver'");
      expect(background.indexOf('CUA_DRIVER_RS_INSTALL_DIR')).toBeLessThan(background.indexOf('$cuaScript'));
      expect(background).toMatch(/& \(\[ScriptBlock\]::Create\(\$cuaScript\)\) -NoAutoStart$/);
      setPlatform('darwin');
      expect(getInstallCommand(false, true)).not.toContain('CUA_DRIVER_RS_INSTALL_DIR');
      expect(getInstallCommand(false, true)).not.toContain('-NoAutoStart');
    } finally {
      setPlatform(originalPlatform);
    }
  });

  it('skips Windows autostart registration and re-registration during background auto-update without changing status installCommand', async () => {
    setPlatform('win32');
    process.env.LOCALAPPDATA = 'C:\\Users\\tester\\AppData\\Local';
    process.env.CUA_DRIVER_RS_HOME = 'D:\\custom-cua-home';
    delete process.env.CUA_DRIVER_RS_INSTALL_DIR;
    resetComputerDriverUpdateStateForTests();
    resetComputerDriverPermissionProbeCacheForTests();
    try {
      mockDriverSpawn({ stdout: 'cua-driver 0.73.7\n' });
      mockProcessSnapshotSpawn([]);
      mockProcessSnapshotSpawn([]);
      mockDriverSpawn({ stdout: 'installed\n' });
      mockDriverSpawn({ stdout: 'cua-driver 0.84.1\n' });
      mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });
      const fetchImpl = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '0.84.1\n' })
        .mockResolvedValueOnce({ ok: true, status: 200, headers: new Headers({ 'content-length': '1234' }) });

      await expect(autoUpdateComputerDriver({
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })).resolves.toMatchObject({
        kind: 'updated',
        record: { fromVersion: '0.73.7', version: '0.84.1' },
      });

      const installerCall = spawnMock.mock.calls.find(
        (call) => String(call[0]).toLowerCase() === 'powershell.exe' && Array.isArray(call[1]) && call[1].includes('-ExecutionPolicy'),
      );
      expect(installerCall).toBeDefined();
      const commandArg = String(installerCall?.[1]?.at(-1) ?? '');
      expect(commandArg).toContain("if (-not $env:CUA_DRIVER_RS_INSTALL_DIR)");
      expect(commandArg).toContain("if (-not $env:CUA_DRIVER_RS_HOME)");
      expect(commandArg).toMatch(/& \(\[ScriptBlock\]::Create\(\$cuaScript\)\) -NoAutoStart$/);
      expect(installerCall?.[2]?.env?.CUA_DRIVER_RS_HOME).toBe('D:\\custom-cua-home');

      mockDriverSpawn({ stdout: 'cua-driver 0.84.1\n' });
      mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });
      const status = await getComputerDriverStatus();
      expect(status.installCommand).not.toContain('-NoAutoStart');
      expect(status.installCommand).not.toContain('CUA_DRIVER_RS_INSTALL_DIR');
    } finally {
      setPlatform(originalPlatform);
      for (const key of driverResolutionEnvKeys) {
        const value = originalDriverResolutionEnv.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('keeps default autostart behavior for interactive Windows install and manual update', async () => {
    setPlatform('win32');
    process.env.LOCALAPPDATA = 'C:\\Users\\tester\\AppData\\Local';
    delete process.env.CUA_DRIVER_RS_HOME;
    delete process.env.CUA_DRIVER_RS_INSTALL_DIR;
    resetComputerDriverUpdateStateForTests();
    resetComputerDriverPermissionProbeCacheForTests();
    try {
      mockDriverSpawn({ stdout: 'installed\n' });
      mockDriverSpawn({ stdout: 'cua-driver 0.84.1\n' });
      mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });
      await expect(installComputerDriver()).resolves.toMatchObject({ ok: true });

      const installCall = spawnMock.mock.calls.find(
        (call) => String(call[0]).toLowerCase() === 'powershell.exe' && Array.isArray(call[1]) && call[1].includes('-ExecutionPolicy'),
      );
      expect(String(installCall?.[1]?.at(-1) ?? '')).not.toContain('-NoAutoStart');
      expect(String(installCall?.[1]?.at(-1) ?? '')).not.toContain('CUA_DRIVER_RS_INSTALL_DIR');

      spawnMock.mockReset();
      resetComputerDriverUpdateStateForTests();
      const fetchImpl = vi.fn(async (url: string | URL) => (
        String(url).includes('published-version')
          ? publishedVersionResponse('0.84.1')
          : assetHeadResponse()
      ));
      mockDriverSpawn({ stdout: 'cua-driver 0.73.7\n' });
      await checkComputerDriverUpdate(fetchImpl as unknown as typeof fetch);
      mockDriverSpawn({ stdout: 'installed\n' });
      mockDriverSpawn({ stdout: 'cua-driver 0.84.1\n' });
      mockDriverSpawn({ stderr: 'Cua Driver daemon is not running\n', exitCode: 1 });
      await expect(updateComputerDriver(undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })).resolves.toMatchObject({ ok: true });

      const updateCall = spawnMock.mock.calls.find(
        (call) => String(call[0]).toLowerCase() === 'powershell.exe' && Array.isArray(call[1]) && call[1].includes('-ExecutionPolicy'),
      );
      expect(String(updateCall?.[1]?.at(-1) ?? '')).not.toContain('-NoAutoStart');
      expect(String(updateCall?.[1]?.at(-1) ?? '')).not.toContain('CUA_DRIVER_RS_INSTALL_DIR');
    } finally {
      setPlatform(originalPlatform);
      for (const key of driverResolutionEnvKeys) {
        const value = originalDriverResolutionEnv.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  function mockHeldInstallChild(pid: number) {
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
      unref: ReturnType<typeof vi.fn>;
    };
    child.pid = pid;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    child.unref = vi.fn();
    spawnMock.mockImplementationOnce(() => child);
    return child;
  }

  it('aborts runaway Windows installer recursion and terminates descendants leaf-first', async () => {
    setPlatform('win32');
    vi.useFakeTimers();
    try {
      const child = mockHeldInstallChild(9000);
      const runawayTree = Array.from({ length: 17 }, (_, index) => ({
        pid: 9001 + index,
        parentPid: index === 0 ? 9000 : 9000 + index,
        name: index % 2 === 0 ? 'cua-driver.exe' : 'powershell.exe',
        command: index % 2 === 0 ? 'cua-driver.exe autostart enable' : 'powershell.exe -Verb RunAs',
      }));
      runawayTree.push(
        { pid: 9000, parentPid: 9017, name: 'powershell.exe', command: 'install.ps1' },
        { pid: 7777, parentPid: 100, name: 'CindyDev.exe', command: 'CindyDev.exe' },
      );
      mockProcessSnapshotSpawn(runawayTree);
      mockDriverSpawn({ stdout: '' });

      const install = installComputerDriver();
      const assertion = expect(install).rejects.toThrow(/spawned 17 descendant processes \(limit 16\)/);
      await vi.advanceTimersByTimeAsync(15_000);
      await assertion;

      const taskkillCall = spawnMock.mock.calls.find((call) => call[0] === 'taskkill');
      expect(taskkillCall).toBeDefined();
      const taskkillArgs = taskkillCall?.[1] as string[];
      expect(taskkillArgs.slice(0, 2)).toEqual(['/F', '/T']);
      expect(taskkillCall?.[2]).toMatchObject({ stdio: 'ignore', windowsHide: true });
      const killedPids: number[] = [];
      for (let i = 2; i < taskkillArgs.length; i += 2) {
        expect(taskkillArgs[i]).toBe('/PID');
        killedPids.push(Number(taskkillArgs[i + 1]));
      }
      expect(killedPids[0]).toBe(9017);
      expect(killedPids.at(-1)).toBe(9000);
      expect(killedPids).toHaveLength(18);
      expect(killedPids).not.toContain(7777);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      setPlatform(originalPlatform);
    }
  });

  it('does not abort when descendant count stays within limit or child exits before poll resolves', async () => {
    vi.useFakeTimers();
    try {
      const healthyChild = mockHeldInstallChild(5000);
      const runHealthy = runProcessWithActivityTimeout('powershell.exe', ['-Command', 'install'], {
        idleTimeoutMs: 180_000,
        hardTimeoutMs: 1_800_000,
        pollIntervalMs: 15_000,
        sampleTree: async () => null,
        sampleDescendantPids: async () => [5001, 5002, 5003, 5004],
        maxDescendantProcesses: 16,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      healthyChild.stdout.emit('data', Buffer.from('done\n'));
      healthyChild.emit('close', 0, null);
      await expect(runHealthy).resolves.toMatchObject({ exitCode: 0 });
      expect(healthyChild.kill).not.toHaveBeenCalled();

      const lateChild = mockHeldInstallChild(6000);
      let resolveSample!: (pids: number[] | null) => void;
      const samplePromise = new Promise<number[] | null>((resolve) => {
        resolveSample = resolve;
      });
      const runLate = runProcessWithActivityTimeout('powershell.exe', ['-Command', 'install'], {
        idleTimeoutMs: 180_000,
        hardTimeoutMs: 1_800_000,
        pollIntervalMs: 15_000,
        sampleTree: async () => null,
        sampleDescendantPids: () => samplePromise,
        maxDescendantProcesses: 2,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      lateChild.stdout.emit('data', Buffer.from('done\n'));
      lateChild.emit('close', 0, null);
      resolveSample([6001, 6002, 6003, 6004]);
      await expect(runLate).resolves.toMatchObject({ exitCode: 0 });
      expect(lateChild.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
