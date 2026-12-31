import { resolvePluginChildCwd } from '../nodeRuntimeBroker';
import { PluginRetirement } from '../pluginRetirement.js';
import { GhostIdleReaper } from '../ghostIdleReaper.js';
import { GhostRuntime } from '../runtime/GhostRuntime.js';
import { session, utilityProcess } from 'electron';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { closeCliProxyBridge } from '../../maker-host/cli-proxy-bridge.js';
import { resetOutboundProxyResolverStateForTest } from '../../maker-host/outbound-proxy-resolver.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACP_BYOK_MODEL_RELAY_REVOKED_MESSAGE, ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE } from '@cindy/maker-shared/error-redaction';
import { AcpConnectionClosedError, AgentStartupCleanupPendingError, AgentStartupStoppedError, createConsoleLogger } from '@cindy/maker-core';

import {
  adaptPluginNodeProcess,
  cleanupPluginProcessCwd,
  mergeMissingEnv,
  pluginNodeEnvironment,
  resolvePluginProcessCwd,
} from '../nodeRuntimeProcessAdapter';
import type { InstalledGhost } from '../../../shared/ghost';
import { withGhostResolvedLocale } from '../../../shared/ghost';
import { handlePluginHostToolRequest, type PluginHostToolPorts } from '../hostToolSlot.js';
import { authorizePluginHostToolCall } from '../../mcp-integrations/hostToolCaller.js';
import { bindTaskActionInput } from '../../maker-ipc/taskActionAuthorization.js';
import { createAcpProcessTransport } from '../../maker-host/acp-transport.js';
import { computeToolchainThreadCapEnv } from '../../maker-host/toolchain-thread-cap.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../../maker-ipc/agent-input-coordinator.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import {
  createUtilityNodeWorkerProcess,
  GhostNodeRuntimeBroker,
  type GhostNodeRuntimeBrokerDeps,
  type NodeWorkerStartupObservation,
  type NodeWorkerStartupState,
  type NodeWorkerProcess,
} from '../nodeRuntimeBroker.desktop';

const TEST_APP_RUN_ID = 'a'.repeat(16);
const TEST_ATTEMPT_ID = 'b'.repeat(16);

class FakeNodeProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number | undefined = 1234;
  killed = false;
  received: Array<Record<string, unknown>> = [];
  startupObservationListeners = new Set<(observation: NodeWorkerStartupObservation) => void>();
  private inputBuffer = '';

  constructor(
    private readonly onMessage?: (message: Record<string, unknown>) => void,
    emitSpawn = true,
  ) {
    super();
    this.stdin.on('data', (chunk) => {
      this.inputBuffer += String(chunk);
      for (;;) {
        const newline = this.inputBuffer.indexOf('\n');
        if (newline < 0) break;
        const line = this.inputBuffer.slice(0, newline);
        this.inputBuffer = this.inputBuffer.slice(newline + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as Record<string, unknown>;
        this.received.push(message);
        this.onMessage?.(message);
      }
    });
    if (emitSpawn) queueMicrotask(() => this.emit('spawn'));
  }

  send(message: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  onStartupObservation(listener: (observation: NodeWorkerStartupObservation) => void): void {
    this.startupObservationListeners.add(listener);
  }

  emitStartupObservation(observation: NodeWorkerStartupObservation): void {
    this.startupObservationListeners.forEach((listener) => listener(observation));
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit('exit', null, signal ?? 'SIGTERM'));
    return true;
  }
}

class DiagnosticFakeNodeProcess extends FakeNodeProcess {
  startupState: {
    messageCount: number;
    readySeen: boolean;
    adapterReady: boolean;
  } = { messageCount: 0, readySeen: false, adapterReady: false };

  readStartupState() {
    return this.startupState;
  }
}

class ThrowingDiagnosticKilledProcess extends DiagnosticFakeNodeProcess {
  constructor(
    onMessage?: (message: Record<string, unknown>) => void,
    emitSpawn = true,
  ) {
    super(onMessage, emitSpawn);
    Object.defineProperty(this, 'killed', {
      configurable: true,
      get: () => {
        throw new Error('adapter killed state unavailable');
      },
      set: () => undefined,
    });
  }
}

class ThrowingDiagnosticStateProcess extends FakeNodeProcess {
  readStartupState(): never {
    throw new Error('diagnostic state unavailable');
  }
}

class ThrowingDiagnosticPropertyProcess extends FakeNodeProcess {
  readStartupState(): NodeWorkerStartupState {
    return {
      get messageCount() {
        throw new Error('message count unavailable');
      },
      readySeen: true,
      get adapterReady() {
        throw new Error('adapter ready unavailable');
      },
    } as unknown as NodeWorkerStartupState;
  }
}

class InvalidDiagnosticStateProcess extends FakeNodeProcess {
  readStartupState(): NodeWorkerStartupState {
    return {
      messageCount: -1,
      readySeen: 'yes',
      adapterReady: 1,
    } as unknown as NodeWorkerStartupState;
  }
}

class FakeUtilityProcess extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number | undefined = 4321;
  postMessage = vi.fn();
  kill = vi.fn(() => true);
}

function fakeGhost(
  options: { protocol?: 'json-rpc-stdio' | 'mcp-stdio'; lifecycle?: 'on-demand' | 'resident' } = {},
): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 2,
      id: 'node-ghost',
      name: 'Node Ghost',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      node: {
        entry: 'node/worker.cjs',
        protocol: options.protocol ?? 'json-rpc-stdio',
        ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
      },
    },
    dir: '/fake/node-ghost',
    enabled: true,
  } as InstalledGhost;
}

function rpcRequest(method = 'echo', params: unknown = { value: 1 }) {
  return { type: 'node-request', method, params };
}

describe('nodeRuntimeBroker owner boundary races', () => {
  it('does not spawn a worker for an instance the host holds stopped until restart', async () => {
    const ghost = fakeGhost();
    const spawnProcess = vi.fn(() => new FakeNodeProcess() as unknown as NodeWorkerProcess);
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess,
      startBlockedReason: (id) => (id === 'node-ghost' ? 'restart Cindy' : null),
    });
    try {
      await expect(broker.handleRequest('node-ghost', rpcRequest('blocked'))).resolves.toMatchObject({ ok: false });
      await expect(broker.startForRecovery(ghost)).rejects.toThrow('restart Cindy');
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      broker.destroyAll();
    }
  });

  it('owner boundary change during startup kills the worker and fails closed', async () => {
    let generation = 1;
    const invalidated = vi.fn();
    const ghost = fakeGhost();
    const child = new FakeNodeProcess(undefined, false);
    const spawnProcess = vi.fn(() => child as unknown as NodeWorkerProcess);
    const debug = vi.fn();
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      log: { debug, info: vi.fn(), warn },
      ownerScope: {
        capture: () => generation,
        isCurrent: (scope) => scope === generation,
        isStable: (scope) => scope === generation,
        onInvalidated: invalidated,
      },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('startup'));
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledTimes(1));
    generation = 2;
    child.emit('spawn');

    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(child.killed).toBe(true);
    expect(invalidated).toHaveBeenCalledWith('node-ghost');
    expect(debug).toHaveBeenCalledWith(
      'ghost node startup settlement',
      expect.objectContaining({
        appRunId: TEST_APP_RUN_ID,
        attemptId: TEST_ATTEMPT_ID,
        outcome: 'cancelled',
        observedStagesAtSettle: ['parent-port-ready'],
      }),
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('owner boundary change before a response discards the response and stops the worker', async () => {
    let generation = 1;
    const invalidated = vi.fn();
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      ownerScope: {
        capture: () => generation,
        isCurrent: (scope) => scope === generation,
        isStable: (scope) => scope === generation,
        onInvalidated: invalidated,
      },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('response'));
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    generation = 2;
    child.send({ jsonrpc: '2.0', id: child.received[0].id, result: { stale: true } });

    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'PROCESS_EXITED' });
    expect(child.killed).toBe(true);
    expect(invalidated).toHaveBeenCalledWith('node-ghost');
  });

  it('a stale owner callback does not stop a fresh worker for the same ghost', async () => {
    let generation = 1;
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const staleChild = new FakeNodeProcess(undefined, false);
    const freshChild = new FakeNodeProcess(undefined, false);
    const invalidated = vi.fn();
    const spawnProcess = vi.fn(
      () => (spawnProcess.mock.calls.length === 1 ? staleChild : freshChild) as unknown as NodeWorkerProcess,
    );
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess,
      ownerScope: {
        capture: () => generation,
        isCurrent: (scope) => scope === generation,
        isStable: (scope) => scope === generation,
        onInvalidated: invalidated,
      },
    });

    const firstStart = broker.startResident(ghost);
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledTimes(1));
    staleChild.emit('spawn');
    await firstStart;
    generation = 2;
    broker.stop('node-ghost');
    const secondStart = broker.startResident(ghost);
    await vi.waitFor(() => expect(spawnProcess.mock.calls.length).toBeGreaterThanOrEqual(2));
    freshChild.emit('spawn');
    await secondStart;

    staleChild.stderr.write('stale owner callback\n');
    await vi.waitFor(() => expect(staleChild.killed).toBe(true));

    expect(freshChild.killed).toBe(false);
    expect(broker.stateOf('node-ghost')).toBe('running');
    expect(invalidated).not.toHaveBeenCalled();
  });
});

function makeAutoReplyProcess(methods?: string[], emitSpawn = true) {
  const process = new FakeNodeProcess((message) => {
    if (typeof message.method === 'string') methods?.push(message.method);
    if (message.id !== undefined && typeof message.method === 'string') {
      queueMicrotask(() =>
        process.send({
          jsonrpc: '2.0',
          id: message.id,
          result: { method: message.method, params: message.params },
        }),
      );
    }
  }, emitSpawn);
  return process;
}

describe('nodeRuntimeBroker protected manual input', () => {
  function manualHarness() {
    const ghost = fakeGhost();
    ghost.manifest.node!.entries = ['node/account.cjs'];
    ghost.manifest.node!.secretBindings = [{ key: 'manual_token', label: 'Manual Token',
      entry: 'node/account.cjs', methods: ['account/import'] }];
    const abort = new AbortController();
    let saved: string | null = null;
    let sessionId: string | null = 'task';
    let child: FakeNodeProcess;
    const spawnProcess = vi.fn(() => { child = makeAutoReplyProcess(); return child; });
    const readSecret = vi.fn(() => saved);
    const openSecretInput = vi.fn(async (input: import('../nodeSecretSetup').NodeSecretSetupInput) => {
      input.assertCurrent(); saved = 'synthetic-manual-secret'; return true;
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const secretSaved = vi.fn(() => saved !== null);
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost, spawnProcess,
      getCallSignal: (_, id) => id === 'live-call' ? abort.signal : null,
      getCallSessionId: () => sessionId, readSecret, secretSaved,
      openSecretInput, log });
    const request = { type: 'node-request', entry: 'node/account.cjs', method: 'account/import',
      params: {}, callId: 'live-call', cancelWithCall: true, promptSecrets: true };
    return { ghost, broker, get child() { return child; }, request, abort, readSecret, secretSaved, openSecretInput, spawnProcess, log,
      changeSession: () => { sessionId = 'another-task'; } };
  }

  it.each([false, true])('leaves legacy manual credentials unchanged (saved: %s)', async saved => {
    const h = manualHarness();
    h.secretSaved.mockImplementation(() => { throw new Error('New card state must not be probed'); });
    h.readSecret.mockReturnValue(saved ? 'synthetic-existing' : null);
    try {
      const result = await h.broker.handleRequest('node-ghost', {
        ...h.request, callId: 'old-metadata', cancelWithCall: undefined, promptSecrets: undefined,
      });
      expect(result).toMatchObject(saved ? { ok: true } : { ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(h.secretSaved).not.toHaveBeenCalled();
      expect(h.openSecretInput).not.toHaveBeenCalled();
      if (saved) expect(h.child.received[0]).toMatchObject({ cindy: { secrets: { manual_token: 'synthetic-existing' } } });
    } finally { h.broker.destroyAll(); }
  });

  it('waits for the card before spawning and privately injects its saved value', async () => {
    const h = manualHarness();
    h.openSecretInput.mockImplementationOnce(async input => {
      expect(h.spawnProcess).not.toHaveBeenCalled();
      expect(h.readSecret).not.toHaveBeenCalled();
      expect(input).toMatchObject({ entry: 'node/account.cjs', method: 'account/import', force: true });
      h.readSecret.mockReturnValue('synthetic-manual-secret');
      return true;
    });
    try {
      const result = await h.broker.handleRequest('node-ghost', h.request);
      expect(result).toMatchObject({ ok: true });
      expect(h.child.received[0]).toMatchObject({ params: {},
        cindy: { secretInputCompleted: true, secrets: { manual_token: 'synthetic-manual-secret' } } });
      expect(JSON.stringify(result)).not.toContain('synthetic-manual-secret');
      expect(JSON.stringify(h.log)).not.toContain('synthetic-manual-secret');
    } finally { h.broker.destroyAll(); }
  });

  it('can collect a missing optional binding without changing global plugin setup', async () => {
    const h = manualHarness(); h.ghost.manifest.setup = { requires: [] };
    try {
      expect(await h.broker.handleRequest('node-ghost', { ...h.request, promptSecrets: false }))
        .toMatchObject({ ok: true });
      expect(h.openSecretInput).toHaveBeenCalledWith(expect.objectContaining({ force: false }));
      expect(h.ghost.manifest.setup).toEqual({ requires: [] });
    } finally { h.broker.destroyAll(); }
  });

  it('allows only one pending password card per call and releases it after cancellation', async () => {
    const h = manualHarness();
    let release!: (value: boolean) => void;
    h.openSecretInput.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    try {
      const pending = h.broker.handleRequest('node-ghost', h.request);
      await vi.waitFor(() => expect(h.openSecretInput).toHaveBeenCalledTimes(1));
      expect(await h.broker.handleRequest('node-ghost', h.request)).toMatchObject({ ok: false, errorCode: 'RATE_LIMITED' });
      release(false);
      expect(await pending).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
      expect(await h.broker.handleRequest('node-ghost', h.request)).toMatchObject({ ok: true });
    } finally { h.broker.destroyAll(); }
  });

  it.each(['cancel', 'owner', 'package', 'missing-method', 'background'])('refuses %s before Node dispatch', async failure => {
    const h = manualHarness();
    h.openSecretInput.mockImplementationOnce(async input => {
      if (failure === 'cancel') return false;
      if (failure === 'owner') h.changeSession();
      if (failure === 'package') h.ghost.manifest.version = '2.0.0';
      input.assertCurrent(); return true;
    });
    const request = { ...h.request,
      ...(failure === 'missing-method' ? { method: 'account/status' } : {}),
      ...(failure === 'background' ? { callId: undefined } : {}) };
    try {
      expect(await h.broker.handleRequest('node-ghost', request)).toMatchObject({ ok: false });
      expect(h.spawnProcess).not.toHaveBeenCalled();
      expect(h.readSecret).not.toHaveBeenCalled();
    } finally { h.broker.destroyAll(); }
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('nodeRuntimeBroker · Electron utilityProcess 适配', () => {
  it('inherits the full environment only when explicitly enabled and keeps plugin identity', () => {
    const inherited = { PATH: '/probe/bin', NODE_OPTIONS: '--require probe.cjs',
      HTTPS_PROXY: 'http://probe:synthetic-pass@127.0.0.1:8080', NODE_USE_ENV_PROXY: '1',
      NODE_EXTRA_CA_CERTS: '/probe/ca.pem', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/probe/bus',
      PATHEXT: '.EXE;.CMD', SystemDrive: 'D:', ProgramData: 'D:\\ProgramData',
      ComSpec: 'D:\\Windows\\System32\\cmd.exe',
      CUSTOM_API_KEY: 'synthetic-env-key',
      DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-1', XDG_RUNTIME_DIR: '/run/user/1000',
      CINDY_GHOST_ID: 'parent', PLUGIN_ARBITRARY_VALUE: 'unchanged' };
    const filtered = { PATH: inherited.PATH, DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-1',
      PATHEXT: inherited.PATHEXT, SystemDrive: inherited.SystemDrive, ProgramData: inherited.ProgramData,
      ComSpec: inherited.ComSpec,
      XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/probe/bus',
      CINDY_GHOST_ID: 'demo' };
    expect(pluginNodeEnvironment('demo', inherited)).toEqual(filtered);
    expect(pluginNodeEnvironment('demo', inherited, false)).toEqual(filtered);
    expect(pluginNodeEnvironment('demo', inherited, true)).toEqual({ ...inherited, CINDY_GHOST_ID: 'demo' });
    expect(inherited.CINDY_GHOST_ID).toBe('parent');
  });

  it('keeps Windows environment entries whose inherited key casing differs', () => {
    const inherited = { Path: 'C:\\Windows\\System32;C:\\Windows', SystemRoot: 'C:\\Windows',
      Windir: 'C:\\Windows', userprofile: 'C:\\Users\\probe' };
    expect(pluginNodeEnvironment('demo', inherited, false, 'win32')).toEqual({
      PATH: inherited.Path, SystemRoot: inherited.SystemRoot, WINDIR: inherited.Windir,
      USERPROFILE: inherited.userprofile, CINDY_GHOST_ID: 'demo' });
    expect(pluginNodeEnvironment('demo', inherited, false, 'linux')).toEqual({
      SystemRoot: inherited.SystemRoot, CINDY_GHOST_ID: 'demo' });
  });

  it.each([{ childArgs: undefined }, { childArgs: ['probe-child'] }])('passes the complete environment to the utility process: %j', ({ childArgs }) => {
    vi.stubEnv('NODE_OPTIONS', '--require synthetic-preload.cjs');
    vi.stubEnv('HTTPS_PROXY', 'http://probe:synthetic-pass@127.0.0.1:8080');
    vi.stubEnv('NO_PROXY', 'original-bypass.test');
    vi.stubEnv('CUSTOM_PLUGIN_ENV', 'synthetic-custom-value');
    const child = new FakeUtilityProcess();
    const fork = vi.fn((_module: unknown, _args: unknown, _options: unknown) => child);
    const worker = createUtilityNodeWorkerProcess('/plugins/demo/worker.cjs', '/plugins/demo', 'demo', fork as never, childArgs, true);
    try {
      const env = (fork.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env;
      expect(env).toMatchObject({ NODE_OPTIONS: '--require synthetic-preload.cjs',
        HTTPS_PROXY: 'http://probe:synthetic-pass@127.0.0.1:8080', NO_PROXY: 'original-bypass.test',
        CUSTOM_PLUGIN_ENV: 'synthetic-custom-value', CINDY_GHOST_ID: 'demo' });
    } finally {
      child.pid = undefined;
      worker.kill();
    }
  });

  it('removes a cancelled exit listener while still reporting the process exit', () => {
    const native = new FakeUtilityProcess();
    const proc = adaptPluginNodeProcess(native, true);
    const cancelled = vi.fn();
    const remaining = vi.fn();
    proc.once('exit', cancelled);
    proc.once('exit', remaining);

    proc.off?.('exit', cancelled);
    native.emit('exit', 0);

    expect(cancelled).not.toHaveBeenCalled();
    expect(remaining).toHaveBeenCalledExactlyOnceWith(0, null);
  });

  it.each(['EPERM', 'EACCES', 'unknown', 'alive'])('retains quota on %s until a real exit', code => {
    const native = new FakeUtilityProcess();
    const probe = vi.fn(() => { if (code !== 'alive') throw Object.assign(new Error('probe'), { code }); });
    const signal = vi.fn();
    const proc = adaptPluginNodeProcess(native, true, probe, signal);
    const exit = vi.fn();
    proc.on('exit', exit);
    proc.kill();
    expect(proc.reconcileExit!()).toBe(false);
    expect(exit).not.toHaveBeenCalled();
    native.emit('exit', 0);
    expect(proc.reconcileExit!()).toBe(true);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0, null);
  });

  it.each([
    { platform: 'darwin' as const, signal: undefined, expectedSignal: 'SIGTERM' as const, useChildKill: false },
    { platform: 'darwin' as const, signal: 'SIGTERM' as const, expectedSignal: 'SIGTERM' as const, useChildKill: false },
    { platform: 'linux' as const, signal: 'SIGTERM' as const, expectedSignal: 'SIGTERM' as const, useChildKill: false },
    { platform: 'darwin' as const, signal: 'SIGKILL' as const, expectedSignal: 'SIGKILL' as const, useChildKill: false },
    { platform: 'win32' as const, signal: undefined, expectedSignal: null, useChildKill: true },
    { platform: 'win32' as const, signal: 'SIGTERM' as const, expectedSignal: null, useChildKill: true },
    { platform: 'win32' as const, signal: 'SIGKILL' as const, expectedSignal: 'SIGKILL' as const, useChildKill: false },
  ])('kill($signal) on $platform uses direct non-blocking signal when appropriate', ({ platform, signal, expectedSignal, useChildKill }) => {
    const native = new FakeUtilityProcess();
    const signalSpy = vi.fn();
    const proc = adaptPluginNodeProcess(native, true, vi.fn(), signalSpy, platform);

    expect(proc.kill(signal)).toBe(true);
    if (expectedSignal) {
      expect(signalSpy).toHaveBeenCalledExactlyOnceWith(4321, expectedSignal);
      expect(native.kill).not.toHaveBeenCalled();
    } else {
      expect(signalSpy).not.toHaveBeenCalled();
      expect(native.kill).toHaveBeenCalledTimes(useChildKill ? 1 : 0);
    }
  });

  it.each([undefined, 0, -1, Number.NaN])('falls back to child.kill() without signaling OS when pid is %s', (badPid) => {
    const native = new FakeUtilityProcess();
    native.pid = badPid;
    const signalSpy = vi.fn();
    const proc = adaptPluginNodeProcess(native, true, vi.fn(), signalSpy, 'darwin');

    expect(proc.kill('SIGTERM')).toBe(true);
    expect(signalSpy).not.toHaveBeenCalled();
    expect(native.kill).toHaveBeenCalledTimes(1);
  });

  it('returns false without calling child.kill() on ESRCH and falls back on non-ESRCH signal errors', () => {
    const gone = new FakeUtilityProcess();
    const esrch = vi.fn(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    const goneProc = adaptPluginNodeProcess(gone, true, vi.fn(), esrch, 'darwin');
    expect(goneProc.kill('SIGTERM')).toBe(false);
    expect(gone.kill).not.toHaveBeenCalled();

    const denied = new FakeUtilityProcess();
    const eperm = vi.fn(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    const deniedProc = adaptPluginNodeProcess(denied, true, vi.fn(), eperm, 'darwin');
    expect(deniedProc.kill('SIGTERM')).toBe(true);
    expect(denied.kill).toHaveBeenCalledTimes(1);
  });

  it('reconciles an observed PID once despite missing PID and late events', () => {
    const native = new FakeUtilityProcess();
    const probe = vi.fn(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    const proc = adaptPluginNodeProcess(native, true, probe);
    const exit = vi.fn();
    proc.on('exit', exit);
    native.pid = undefined;
    expect(proc.reconcileExit!()).toBe(true);
    expect(probe).toHaveBeenCalledExactlyOnceWith(4321, 0);
    native.emit('exit', 1);
    native.emit('error', 'late', 'channel');
    native.emit('message', { type: 'ready' });
    expect(proc.kill('SIGKILL')).toBe(false);
    expect(proc.reconcileExit!()).toBe(true);
    expect(exit).toHaveBeenCalledExactlyOnceWith(null, null);
    expect(native.kill).not.toHaveBeenCalled();
    expect(proc.readStartupState!().readySeen).toBe(false);
  });

  it('does not probe without a PID, then captures the native spawn identity', () => {
    const native = new FakeUtilityProcess();
    native.pid = undefined;
    const probe = vi.fn(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    const proc = adaptPluginNodeProcess(native, true, probe);
    expect(proc.reconcileExit!()).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    native.pid = 4322;
    native.emit('spawn');
    native.pid = undefined;
    expect(proc.reconcileExit!()).toBe(true);
    expect(probe).toHaveBeenCalledExactlyOnceWith(4322, 0);
  });

  describe.each(['darwin', 'win32', 'linux'] as const)('%s 系统权限责任归属', (platform) => {
    it.each([
      { mode: '普通工作进程', childArgs: undefined },
      { mode: '宿主代启子进程', childArgs: ['--probe'] },
    ])('$mode 保留平台对应的启动策略', ({ childArgs }) => {
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const child = new FakeUtilityProcess();
      const fork = vi.fn((modulePath: unknown, entryArgs: unknown, options: unknown) => {
        void modulePath;
        void entryArgs;
        void options;
        return child;
      });
      const pluginDir = path.join(os.tmpdir(), 'demo');
      let worker: NodeWorkerProcess | undefined;

      try {
        Object.defineProperty(process, 'platform', { ...platformDescriptor, value: platform });
        worker = createUtilityNodeWorkerProcess(
          path.join(pluginDir, 'worker.cjs'),
          pluginDir,
          'demo',
          fork as never,
          childArgs,
        );

        expect(fork).toHaveBeenCalledOnce();
        const options = fork.mock.calls[0][2];
        expect(options).toHaveProperty(
          'serviceName',
          `cindy-ghost-node:demo${childArgs === undefined ? '' : ':child'}`,
        );
        if (platform === 'darwin') {
          expect(options).toHaveProperty('disclaim', false);
        } else {
          expect(options).not.toHaveProperty('disclaim');
        }
      } finally {
        Object.defineProperty(process, 'platform', platformDescriptor);
        child.pid = undefined;
        worker?.kill();
      }
    });
  });

  it.each([
    ['http://127.0.0.1:18080', undefined, undefined, true],
    ['http://127.0.0.1:18080', 'corp.test,localhost', undefined, true],
    ['http://127.0.0.1:18080', undefined, 'upper.test', true],
    ['http://127.0.0.1:18080', 'corp.test', 'upper.test', true],
    ['http://localhost:99999', undefined, undefined, false],
    [undefined, undefined, undefined, false],
  ] as const)('passes safe CLI proxy routes through the Desktop fork (%s, %s, %s)', (endpoint, lower, upper, allowed) => {
    const environment = process.env;
    process.env = {
      ...environment, HTTP_PROXY: undefined, NO_PROXY: upper,
      http_proxy: endpoint, no_proxy: lower,
      https_proxy: 'http://demo:synthetic@localhost:8080',
      HTTPS_PROXY: 'http://localhost:18081',
    };
    const fakeChild = new FakeUtilityProcess();
    const fork = vi.fn((_entry: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) => fakeChild);
    const worker = createUtilityNodeWorkerProcess('demo.cjs', os.tmpdir(), 'demo', fork as never);
    try {
      const env = fork.mock.calls[0][2].env;
      expect(env.http_proxy ?? env.HTTP_PROXY).toBe(allowed ? endpoint : undefined);
      for (const [value, inherited] of [[env.no_proxy, lower ?? upper], [env.NO_PROXY, upper ?? lower]]) {
        if (allowed) {
          const entries = value?.split(',');
          expect(entries).toEqual(expect.arrayContaining(['localhost', '127.0.0.1', '::1']));
          for (const item of inherited?.split(',') ?? []) expect(entries).toContain(item);
          expect(entries?.length).toBe(new Set(entries).size);
        } else {
          expect(value).toBeUndefined();
        }
      }
      expect(env.https_proxy).toBeUndefined();
      expect(env.HTTPS_PROXY).toBeUndefined();
    } finally {
      fakeChild.pid = undefined;
      worker.kill();
      process.env = environment;
    }
  });

  it.each(['win32', 'linux'] as const)('passes allowlisted path aliases to the fork on %s', platform => {
    const original = process.env;
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: platform });
      process.env = { Path: 'system-bin', pATH: 'duplicate', windir: 'windows', Node_Options: 'private' };
      const fork = vi.fn((_entry: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) => new FakeUtilityProcess());
      createUtilityNodeWorkerProcess('demo.cjs', os.tmpdir(), 'demo', fork as never);
      expect(fork.mock.calls[0][2].env).toEqual(platform === 'win32'
        ? { CINDY_GHOST_ID: 'demo', PATH: 'system-bin', WINDIR: 'windows' }
        : { CINDY_GHOST_ID: 'demo' });
    } finally {
      process.env = original;
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  it('不依赖 RunAsNode，过滤宿主秘密，并只用 parentPort 推送 stdin', () => {
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('NODE_OPTIONS', '--inspect=0.0.0.0:9229');
    vi.stubEnv('ANTHROPIC_API_KEY', 'secret');
    vi.stubEnv('USERPROFILE', 'C:\\Users\\demo');
    vi.stubEnv('APPDATA', 'C:\\Users\\demo\\AppData\\Roaming');
    vi.stubEnv('GH_CONFIG_DIR', 'D:\\gh-config');
    vi.stubEnv('XDG_CONFIG_HOME', 'D:\\xdg-config');
    const child = new FakeUtilityProcess();
    const fork = vi.fn((modulePath: unknown, entryArgs: unknown, options: unknown) => {
      void modulePath;
      void entryArgs;
      void options;
      return child;
    });
    const worker = createUtilityNodeWorkerProcess(
      '/plugins/demo/node/worker.cjs',
      '/plugins/demo',
      'demo',
      fork as never,
    );

    const expectedCwd = resolvePluginProcessCwd();
    expect(expectedCwd).not.toBe(os.tmpdir());
    expect(expectedCwd).not.toBe('/plugins/demo');
    expect(path.dirname(expectedCwd)).toBe(os.tmpdir());
    expect(fork).toHaveBeenCalledWith(
      expect.stringMatching(/nodeRuntimeWorkerProcess\.desktop\.js$/),
      ['/plugins/demo/node/worker.cjs'],
      expect.objectContaining({
        cwd: expectedCwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        serviceName: 'cindy-ghost-node:demo',
        env: expect.objectContaining({
          CINDY_GHOST_ID: 'demo',
        }),
      }),
    );
    cleanupPluginProcessCwd();
    const forkOptions = fork.mock.calls[0][2] as { env: Record<string, string> };
    expect(forkOptions.env).not.toHaveProperty('CINDY_GHOST_DIR');
    expect(forkOptions.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
    expect(forkOptions.env).not.toHaveProperty('NODE_OPTIONS');
    expect(forkOptions.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(forkOptions.env.USERPROFILE).toBe('C:\\Users\\demo');
    expect(forkOptions.env.APPDATA).toBe('C:\\Users\\demo\\AppData\\Roaming');
    expect(forkOptions.env.GH_CONFIG_DIR).toBe('D:\\gh-config');
    expect(forkOptions.env.XDG_CONFIG_HOME).toBe('D:\\xdg-config');

    expect(worker.stderr).toBe(child.stderr);
    expect(child.stderr.listenerCount('error')).toBe(0);
    const stages: NodeWorkerStartupObservation[] = [];
    worker.onStartupObservation?.(() => {
      throw new Error('diagnostic listener failed');
    });
    worker.onStartupObservation?.((stage) => stages.push(stage));

    const spawned = vi.fn();
    worker.once('spawn', spawned);
    child.emit('message', { type: 'ready' });
    expect(spawned).toHaveBeenCalledTimes(1);
    expect(stages.map(({ stage }) => stage)).toEqual(['utility-process-spawned']);
    expect(worker.readStartupState?.()).toEqual({
      messageCount: 1,
      readySeen: true,
      adapterReady: true,
    });
    expect(child.listenerCount('message')).toBe(1);

    expect(worker.stdin.write('{"jsonrpc":"2.0"}\n')).toBe(true);
    expect(child.postMessage).toHaveBeenCalledWith({
      type: 'stdin',
      chunk: '{"jsonrpc":"2.0"}\n',
    });
    const processError = vi.fn();
    worker.on('error', processError);
    child.emit('error', 'crashed', 'service');
    expect(processError).toHaveBeenCalledOnce();
    expect(processError.mock.calls[0][0]).toEqual(
      new Error('Node utilityProcess crashed at service'),
    );
    const processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      expect(worker.kill('SIGTERM')).toBe(true);
      if (process.platform === 'win32') {
        expect(child.kill).toHaveBeenCalledTimes(1);
        expect(processKillSpy).not.toHaveBeenCalled();
      } else {
        expect(processKillSpy).toHaveBeenCalledExactlyOnceWith(4321, 'SIGTERM');
        expect(child.kill).not.toHaveBeenCalled();
      }
    } finally {
      processKillSpy.mockRestore();
    }
  });

  it('native observation 只在正整数 PID 回放或真实 spawn 时发布一次', () => {
    const child = new FakeUtilityProcess();
    child.pid = undefined;
    const worker = createUtilityNodeWorkerProcess(
      '/plugins/demo/node/worker.cjs',
      '/plugins/demo',
      'demo',
      vi.fn(() => child) as never,
    );
    const stages: NodeWorkerStartupObservation[] = [];
    worker.onStartupObservation?.((stage) => stages.push(stage));

    expect(stages).toEqual([]);
    child.emit('spawn');
    child.pid = 4321;
    child.emit('spawn');
    child.emit('message', { type: 'ready' });
    expect(stages).toEqual([{ stage: 'utility-process-spawned' }]);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    '非法初始 PID %s 不会伪造 native spawn observation',
    (pid) => {
      const child = new FakeUtilityProcess();
      child.pid = pid;
      const worker = createUtilityNodeWorkerProcess(
        '/plugins/demo/node/worker.cjs',
        '/plugins/demo',
        'demo',
        vi.fn(() => child) as never,
      );
      const stages: NodeWorkerStartupObservation[] = [];
      worker.onStartupObservation?.((stage) => stages.push(stage));
      expect(stages).toEqual([]);
    },
  );
});

describe('nodeRuntimeBroker · 进程生命周期', () => {
  it.each([undefined, false, true])('uses the installed inheritance declaration for every worker entry: %s', async inheritEnv => {
    const ghost = fakeGhost();
    ghost.manifest.node = { ...ghost.manifest.node!, entries: ['node/extra.cjs'], inheritEnv };
    const spawnProcess = vi.fn((_entry: string, _cwd: string, _id: string, _inheritEnv?: boolean) => {
      const child = new FakeNodeProcess(message => child.send({ jsonrpc: '2.0', id: message.id, result: 'unchanged' }));
      return child as unknown as NodeWorkerProcess;
    });
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost, spawnProcess });
    try {
      expect(await broker.handleRequest('node-ghost', rpcRequest())).toMatchObject({ ok: true, result: 'unchanged' });
      expect(await broker.handleRequest('node-ghost', { ...rpcRequest(), entry: 'node/extra.cjs' })).toMatchObject({ ok: true });
      expect(spawnProcess.mock.calls.map(call => call[3])).toEqual([inheritEnv === true, inheritEnv === true]);
    } finally { broker.destroyAll(); }
  });

  it('第一次请求才启动，同一插件后续请求复用同一个进程', async () => {
    const ghost = fakeGhost();
    const children: FakeNodeProcess[] = [];
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => {
        const child = makeAutoReplyProcess();
        children.push(child);
        return child as unknown as NodeWorkerProcess;
      },
    });

    expect(broker.stateOf('node-ghost')).toBe('off');
    expect(await broker.handleRequest('node-ghost', rpcRequest('first'))).toMatchObject({
      ok: true,
      result: { method: 'first' },
    });
    expect(await broker.handleRequest('node-ghost', rpcRequest('second'))).toMatchObject({
      ok: true,
      result: { method: 'second' },
    });
    expect(children).toHaveLength(1);
    expect(broker.stateOf('node-ghost')).toBe('running');
    broker.destroyAll();
  });


  it('同 ghostId 的 root 与企业实例可同时跑 Node 进程', async () => {
    const rootGhost = fakeGhost();
    const orgGhost: InstalledGhost = { ...fakeGhost(), namespace: 'acme', dir: '/fake/_ns/acme/node-ghost' };
    const children: FakeNodeProcess[] = [];
    const broker = new GhostNodeRuntimeBroker({
      getGhost: (id) => {
        if (id === '_ns__acme__node-ghost') return orgGhost;
        if (id === 'node-ghost') return rootGhost;
        return null;
      },
      spawnProcess: () => {
        const child = makeAutoReplyProcess();
        children.push(child);
        return child as unknown as NodeWorkerProcess;
      },
    });

    expect(await broker.handleRequest('node-ghost', rpcRequest('root'))).toMatchObject({ ok: true });
    expect(await broker.handleRequest('_ns__acme__node-ghost', rpcRequest('org'))).toMatchObject({
      ok: true,
    });
    expect(children).toHaveLength(2);
    expect(broker.stateOf('node-ghost')).toBe('running');
    expect(broker.stateOf('_ns__acme__node-ghost')).toBe('running');
    broker.stop('node-ghost');
    expect(broker.stateOf('node-ghost')).toBe('off');
    expect(broker.stateOf('_ns__acme__node-ghost')).toBe('running');
    broker.destroyAll();
  });
  it('delivers one quota preview to its pending request and ignores other or late IDs', async () => {
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost, spawnProcess: () => child as unknown as NodeWorkerProcess });
    const preview = vi.fn();
    const request = broker.handleRequest('node-ghost', rpcRequest('usage'), { usageFeedback: { onPreview: preview, retryTimedOutUsage: true } });
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    const sent = child.received[0]!;
    expect(sent.cindy).toMatchObject({ usagePreview: true, retryTimedOutUsage: true });
    const notify = (requestId: unknown, usage: unknown) => child.send({ jsonrpc: '2.0', method: 'cindy/harness-usage-preview', params: { requestId, usage } });
    notify('unknown', 'other');
    notify(sent.id, 'first');
    notify(sent.id, 'duplicate');
    child.send({ jsonrpc: '2.0', id: sent.id, result: 'complete' });
    await expect(request).resolves.toMatchObject({ ok: true, result: 'complete' });
    notify(sent.id, 'late');
    expect(preview).toHaveBeenCalledExactlyOnceWith('first');
    broker.destroyAll();
  });

  it('停用式 stop 立即拒绝在途请求并关闭进程', async () => {
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('slow'));
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    broker.stop('node-ghost');
    expect(await pending).toMatchObject({ ok: false, errorCode: 'PROCESS_EXITED' });
    expect(child.killed).toBe(true);
    expect(broker.stateOf('node-ghost')).toBe('off');
  });

  it.each(['darwin', 'win32'] as const)('停用时先结束输入，%s 上自行退出的 worker 不收到终止信号', async platform => {
    vi.useFakeTimers();
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const native = new FakeUtilityProcess();
    const signal = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => {
        const worker = adaptPluginNodeProcess(native, false, vi.fn(), signal, platform);
        queueMicrotask(() => native.emit('message', { type: 'ready' }));
        return worker;
      },
    });
    await broker.startResident(ghost);
    const pending = broker.handleRequest('node-ghost', rpcRequest('slow'));
    await vi.advanceTimersByTimeAsync(0);
    expect(native.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'stdin' }));
    const settled = vi.fn();
    const stopping = broker.stopAndWait('node-ghost').then(settled);
    broker.stop('node-ghost');
    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'PROCESS_EXITED' });
    expect(native.postMessage.mock.calls.filter(([m]) => m.type === 'stdin-end')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).not.toHaveBeenCalled();
    native.emit('exit', 0);
    await stopping;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signal).not.toHaveBeenCalled();
    expect(native.kill).not.toHaveBeenCalled();
  });

  it('结束输入后仍运行的 worker 在原来的两秒内依次收到 SIGTERM 和 SIGKILL', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const worker = Object.assign(new FakeNodeProcess(), { sendControl: vi.fn(() => true) });
    const kill = vi.spyOn(worker, 'kill').mockReturnValue(true);
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => worker as unknown as NodeWorkerProcess,
    });
    await broker.startResident(ghost);
    const stopping = broker.stopAndWait('node-ghost', 'plugin-update');
    expect(worker.sendControl).toHaveBeenCalledExactlyOnceWith({ type: 'stdin-end' });
    await vi.advanceTimersByTimeAsync(999);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(999);
    expect(kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
    worker.emit('exit', null, 'SIGKILL');
    await stopping;
  });

  it.each(['throw', 'refuse'])('关闭输入失败时立即回退到原来的终止方式 (%s)', async failure => {
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const worker = Object.assign(new FakeNodeProcess(), { sendControl: vi.fn(() => {
      if (failure === 'throw') throw new Error('closed');
      return false;
    }) });
    const kill = vi.spyOn(worker, 'kill');
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => worker as unknown as NodeWorkerProcess,
    });
    await broker.startResident(ghost);
    const stopping = broker.stopAndWait('node-ghost');
    expect(worker.sendControl).toHaveBeenCalledExactlyOnceWith({ type: 'stdin-end' });
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    await stopping;
  });

  it('宿主退出时即使停用状态通知失败也立即终止 worker', async () => {
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const worker = Object.assign(new FakeNodeProcess(), { sendControl: vi.fn(() => true) });
    const kill = vi.spyOn(worker, 'kill');
    const sendToGhost = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => worker as unknown as NodeWorkerProcess,
      sendToGhost,
    });
    await broker.startResident(ghost);
    sendToGhost.mockImplementationOnce(() => { throw new Error('disconnected'); });
    expect(() => broker.destroyAll()).toThrow('disconnected');
    expect(worker.sendControl).not.toHaveBeenCalled();
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
  });

  it('stopAndWait 在工作进程实际退出前不返回', async () => {
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const child = new FakeNodeProcess();
    const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
      child.killed = true;
      return true;
    });
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });
    await broker.startResident(ghost);

    let settled = false;
    const stopping = broker.stopAndWait('node-ghost').then(() => {
      settled = true;
    });
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(settled).toBe(false);

    child.emit('exit', null, 'SIGTERM');
    await stopping;
    expect(settled).toBe(true);
  });

  it('stopAndWait 在进程不退出时有界失败，不让更新永久卡住', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const child = new FakeNodeProcess();
    vi.spyOn(child, 'kill').mockImplementation(() => {
      child.killed = true;
      return true;
    });
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });
    await broker.startResident(ghost);

    let settled = false;
    const stopPromise = broker.stopAndWait('node-ghost').finally(() => { settled = true; });
    const stopping = expect(stopPromise).rejects.toThrow(
      '插件 Node 进程停止超时',
    );
    await vi.advanceTimersByTimeAsync(2_500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    await stopping;

    const retry = expect(broker.stopAndWait('node-ghost')).rejects.toThrow(
      '插件 Node 进程停止超时',
    );
    await vi.advanceTimersByTimeAsync(3_000);
    await retry;
  });

  it.each([false, true])('stopAndWait 超时后旧进程退出时请宿主恢复(期间再次 stop: %s)', async (stoppedAgain) => {
    vi.useFakeTimers();
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const child = new FakeNodeProcess();
    vi.spyOn(child, 'kill').mockImplementation(() => {
      child.killed = true;
      return true;
    });
    const onStopSettledLate = vi.fn();
    const onUninstallCanResume = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      onStopSettledLate,
    });
    await broker.startResident(ghost);

    const stopping = expect(broker.stopAndWait('node-ghost', undefined, undefined, onUninstallCanResume)).rejects.toThrow('插件 Node 进程停止超时');
    await vi.advanceTimersByTimeAsync(3_000);
    await stopping;
    expect(onUninstallCanResume).not.toHaveBeenCalled();
    if (stoppedAgain) broker.stop('node-ghost');

    child.emit('exit', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(onStopSettledLate).toHaveBeenCalledTimes(stoppedAgain ? 0 : 1);
    expect(onUninstallCanResume).toHaveBeenCalledTimes(stoppedAgain ? 0 : 1);
    if (!stoppedAgain) expect(onStopSettledLate).toHaveBeenCalledWith('node-ghost');
  });

  it('工作进程先报 error 时仍终止并等待真实 exit', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const child = new FakeNodeProcess();
    const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
      child.killed = true;
      return true;
    });
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });
    await broker.startResident(ghost);

    child.emit('error', new Error('utility process channel broke'));
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    let settled = false;
    const stopPromise = broker.stopAndWait('node-ghost').finally(() => { settled = true; });
    const stopping = expect(stopPromise).rejects.toThrow(
      '插件 Node 进程停止超时',
    );
    await vi.advanceTimersByTimeAsync(2_500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    await stopping;
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('stopAndWait 在进程 error 后保留强杀并等待有界失败', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const child = new FakeNodeProcess();
    const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
      child.killed = true;
      return true;
    });
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });
    await broker.startResident(ghost);

    const stopping = expect(broker.stopAndWait('node-ghost')).rejects.toThrow(
      '插件 Node 进程停止失败',
    );
    child.emit('error', new Error('spawn transport broke'));
    await vi.advanceTimersByTimeAsync(3_000);
    await stopping;
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('按需进程空闲两分钟后自动关闭', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = makeAutoReplyProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.runAllTicks();
    await expect(pending).resolves.toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(child.killed).toBe(true);
    expect(broker.stateOf('node-ghost')).toBe('off');
  });

  it('resident 档可提前启动且不会设置空闲关闭', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const child = makeAutoReplyProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });

    await broker.startResident(ghost);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(child.killed).toBe(false);
    expect(broker.stateOf('node-ghost')).toBe('running');
    broker.destroyAll();
  });

  it('两级启动观测按 main 接收顺序记录，elapsedMs 是 main observation latency', async () => {
    const ghost = fakeGhost();
    const child = makeAutoReplyProcess(undefined, false);
    let readyTimerCleared = false;
    const debug = vi.fn((message: string, meta?: Record<string, unknown>) => {
      if (message === 'ghost node startup stage' && meta?.stage === 'parent-port-ready') {
        expect(readyTimerCleared).toBe(true);
        for (let index = 0; index < 10_000; index += 1) Math.sqrt(index);
      }
    });
    const info = vi.fn();
    let observedAt = 1_000;
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      getStartAttemptContext: () => ({
        observedMainWindowState: 'focused',
        observedScreenState: 'active',
      }),
      log: { debug, info, warn: vi.fn() },
      diagnosticNow: () => observedAt,
      clearTimer: (timer) => {
        readyTimerCleared = true;
        clearTimeout(timer);
      },
    });

    const pending = broker.handleRequest(
      'node-ghost',
      rpcRequest('stage-order', { forbiddenUserContent: 'sentinel-request-params' }),
    );
    await Promise.resolve();
    observedAt = 1_007;
    child.emitStartupObservation({
      stage: 'utility-process-spawned',
      pid: 1234,
    });
    observedAt = 1_013;
    child.emit('spawn');
    await expect(pending).resolves.toMatchObject({
      ok: true,
      result: { method: 'stage-order' },
    });

    const stages = debug.mock.calls
      .filter(([message]) => message === 'ghost node startup stage')
      .map(([, meta]) => meta as Record<string, unknown>);
    expect(stages.map(({ stage }) => stage)).toEqual([
      'utility-process-spawned',
      'parent-port-ready',
    ]);
    expect(stages.map(({ elapsedMs }) => elapsedMs)).toEqual([7, 13]);
    for (const meta of stages) {
      expect(Object.keys(meta).sort()).toEqual(
        ['appRunId', 'attemptId', 'elapsedMs', 'entry', 'ghostId', 'pid', 'stage'].sort(),
      );
      expect(meta).toMatchObject({
        ghostId: 'node-ghost',
        entry: 'node/worker.cjs',
        appRunId: TEST_APP_RUN_ID,
        attemptId: TEST_ATTEMPT_ID,
        pid: 1234,
      });
    }
    expect(JSON.stringify(stages)).not.toContain('/fake/node-ghost');
    expect(JSON.stringify(stages)).not.toContain('stage-order');
    expect(JSON.stringify(debug.mock.calls)).not.toContain('sentinel-request-params');
    expect(debug).toHaveBeenCalledWith('ghost node startup settlement', {
      ghostId: 'node-ghost',
      entry: 'node/worker.cjs',
      attempt: 1,
      appRunId: TEST_APP_RUN_ID,
      attemptId: TEST_ATTEMPT_ID,
      outcome: 'ready',
      observedStagesAtSettle: ['utility-process-spawned', 'parent-port-ready'],
      pid: 1234,
    });
    expect(info).not.toHaveBeenCalled();
    broker.destroyAll();
  });

  it('乱序或迟到的纯观测不会改写既有 ready settlement', async () => {
    const ghost = fakeGhost();
    const child = makeAutoReplyProcess(undefined, false);
    const debug = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      log: { debug, info: vi.fn(), warn: vi.fn() },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('out-of-order'));
    await Promise.resolve();
    child.emitStartupObservation({ stage: 'parent-port-ready', pid: 1234 });
    child.emit('spawn');
    await expect(pending).resolves.toMatchObject({ ok: true });
    child.emitStartupObservation({ stage: 'utility-process-spawned', pid: 1234 });

    const settlements = debug.mock.calls.filter(
      ([message]) => message === 'ghost node startup settlement',
    );
    expect(settlements).toHaveLength(1);
    expect(settlements[0][1]).toMatchObject({
      outcome: 'ready',
      observedStagesAtSettle: ['parent-port-ready'],
    });
    broker.destroyAll();
  });

  it('native spawn 已观测但 ready 未观测时只记录两级 observed metadata', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new DiagnosticFakeNodeProcess(undefined, false);
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await Promise.resolve();
    child.emitStartupObservation({
      stage: 'utility-process-spawned',
      pid: 1234,
    });
    child.startupState = { messageCount: 2, readySeen: false, adapterReady: false };
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({
      ok: false,
      errorCode: 'PROCESS_START_FAILED',
      message: 'Node 工作进程启动超时',
    });
    child.startupState = { messageCount: 99, readySeen: true, adapterReady: true };
    child.emit('message', { type: 'ready' });
    expect(warn).toHaveBeenCalledWith('ghost node start attempt failed', {
      ghostId: 'node-ghost',
      entry: 'node/worker.cjs',
      attempt: 1,
      appRunId: TEST_APP_RUN_ID,
      attemptId: TEST_ATTEMPT_ID,
      outcome: 'failed',
      observedStagesAtDeadline: ['utility-process-spawned'],
      pid: 1234,
      error: 'startup-timeout',
      observedTimeoutClass: 'native-observed-ready-not-observed',
      messageCount: 2,
      readySeen: false,
      adapterReady: false,
      adapterKilledAtDeadline: false,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('/fake/node-ghost');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('echo');
    expect(child.killed).toBe(true);
    expect(broker.stateOf('node-ghost')).toBe('off');
  });

  it('空闲回收只在 debug 记录既有 signal/exit 顺序和固定字段', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = makeAutoReplyProcess();
    const originalKill = child.kill.bind(child);
    vi.spyOn(child, 'kill').mockImplementation((signal) => {
      child.pid = undefined;
      return originalKill(signal);
    });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const statuses: Array<Record<string, unknown>> = [];
    const debug = vi.fn((message: string, meta?: Record<string, unknown>) => {
      if (message !== 'ghost node process lifecycle') return;
      if (meta?.stage === 'sigterm-requested') {
        expect(child.kill).toHaveBeenCalledWith('SIGTERM');
        expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 2_000)).toBe(true);
        expect(statuses.some(({ state }) => state === 'stopped')).toBe(true);
        for (let index = 0; index < 10_000; index += 1) Math.sqrt(index);
      }
      if (meta?.stage === 'idle-stop') {
        expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      }
    });
    const info = vi.fn();
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      sendToGhost: (_ghostId, payload) => statuses.push(payload as Record<string, unknown>),
      log: { debug, info, warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.runAllTicks();
    await expect(pending).resolves.toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.runAllTicks();

    const lifecycle = debug.mock.calls
      .filter(([message]) => message === 'ghost node process lifecycle')
      .map(([, meta]) => meta as Record<string, unknown>);
    expect(lifecycle.map(({ stage }) => stage)).toEqual(['sigterm-requested', 'idle-stop', 'exit']);
    expect(lifecycle[0]).toEqual({
      ghostId: 'node-ghost',
      entry: 'node/worker.cjs',
      appRunId: TEST_APP_RUN_ID,
      attemptId: TEST_ATTEMPT_ID,
      pid: 1234,
      stage: 'sigterm-requested',
      killReturned: true,
    });
    expect(lifecycle[1]).toEqual({
      ghostId: 'node-ghost',
      entry: 'node/worker.cjs',
      appRunId: TEST_APP_RUN_ID,
      attemptId: TEST_ATTEMPT_ID,
      pid: 1234,
      stage: 'idle-stop',
    });
    expect(lifecycle[2]).toEqual({
      ghostId: 'node-ghost',
      entry: 'node/worker.cjs',
      appRunId: TEST_APP_RUN_ID,
      attemptId: TEST_ATTEMPT_ID,
      pid: 1234,
      stage: 'exit',
      code: null,
      signal: 'SIGTERM',
      stoppingElapsedMs: 0,
    });
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('既有强杀定时器触发时只追加 SIGKILL 返回值诊断', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = makeAutoReplyProcess();
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    const debug = vi.fn((message: string, meta?: Record<string, unknown>) => {
      if (message === 'ghost node process lifecycle' && meta?.stage === 'sigkill-requested') {
        expect(kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
      }
    });
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      log: { debug, info: vi.fn(), warn: vi.fn() },
    });
    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.runAllTicks();
    await expect(pending).resolves.toMatchObject({ ok: true });

    broker.stop('node-ghost');
    await vi.advanceTimersByTimeAsync(2_500);

    expect(kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
    expect(kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
    expect(debug).toHaveBeenCalledWith('ghost node process lifecycle', {
      ghostId: 'node-ghost',
      entry: 'node/worker.cjs',
      appRunId: TEST_APP_RUN_ID,
      attemptId: TEST_ATTEMPT_ID,
      pid: 1234,
      stage: 'sigkill-requested',
      killReturned: true,
    });
  });

  it('真实 exit debug 只在 worker 状态与 pending 退出收口之后运行', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const statuses: Array<Record<string, unknown>> = [];
    let broker!: GhostNodeRuntimeBroker;
    const debug = vi.fn((message: string, meta?: Record<string, unknown>) => {
      if (message === 'ghost node process lifecycle' && meta?.stage === 'exit') {
        expect(broker.stateOf('node-ghost')).toBe('off');
        expect(statuses.some(({ state }) => state === 'crashed')).toBe(true);
      }
    });
    broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      sendToGhost: (_ghostId, payload) => statuses.push(payload as Record<string, unknown>),
      log: { debug, info: vi.fn(), warn: vi.fn() },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('will-exit'));
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    child.emit('exit', 1, null);
    child.stderr.end();
    await vi.runAllTicks();

    await expect(pending).resolves.toMatchObject({
      ok: false,
      errorCode: 'PROCESS_EXITED',
    });
    expect(debug).toHaveBeenCalledWith(
      'ghost node process lifecycle',
      expect.objectContaining({ stage: 'exit', code: 1, signal: null }),
    );
  });

  it('进程 error 后只在真实 exit 到达并完成既有清理后记录 exit', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const child = new FakeNodeProcess();
    const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
      child.killed = true;
      return true;
    });
    const statuses: Array<Record<string, unknown>> = [];
    let requestSettled = false;
    let broker!: GhostNodeRuntimeBroker;
    const debug = vi.fn((message: string, meta?: Record<string, unknown>) => {
      if (message === 'ghost node process lifecycle' && meta?.stage === 'exit') {
        expect(requestSettled).toBe(true);
        expect(broker.stateOf('node-ghost')).toBe('off');
        expect(statuses.some(({ state }) => state === 'crashed')).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      }
    });
    broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      sendToGhost: (_ghostId, payload) => statuses.push(payload as Record<string, unknown>),
      log: { debug, info: vi.fn(), warn: vi.fn() },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('error-then-exit'));
    await vi.waitFor(() => expect(child.received).toHaveLength(1));

    child.emit('error', new Error('utility process channel broke'));
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(
      debug.mock.calls.filter(
        ([message, meta]) => message === 'ghost node process lifecycle' && meta?.stage === 'exit',
      ),
    ).toHaveLength(0);

    child.stderr.end();
    await expect(pending).resolves.toMatchObject({
      ok: false,
      errorCode: 'PROCESS_EXITED',
    });
    requestSettled = true;
    expect(broker.stateOf('node-ghost')).toBe('off');
    expect(statuses.some(({ state }) => state === 'crashed')).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    child.emit('exit', 7, 'SIGTERM');

    const exitLogs = debug.mock.calls.filter(
      ([message, meta]) => message === 'ghost node process lifecycle' && meta?.stage === 'exit',
    );
    expect(exitLogs).toEqual([
      [
        'ghost node process lifecycle',
        {
          ghostId: 'node-ghost',
          entry: 'node/worker.cjs',
          appRunId: TEST_APP_RUN_ID,
          attemptId: TEST_ATTEMPT_ID,
          pid: 1234,
          stage: 'exit',
          code: 7,
          signal: 'SIGTERM',
        },
      ],
    ]);
    expect(exitLogs[0]?.[1]).not.toHaveProperty('stoppingElapsedMs');
  });

  it('native spawn 未观测时不给出 UtilityProcess 未创建的因果结论', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new DiagnosticFakeNodeProcess(undefined, false);
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest(
      'node-ghost',
      rpcRequest('timeout', { forbiddenUserContent: 'timeout-request-sentinel' }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({
      ok: false,
      errorCode: 'PROCESS_START_FAILED',
      message: 'Node 工作进程启动超时',
    });
    expect(warn).toHaveBeenCalledWith(
      'ghost node start attempt failed',
      expect.objectContaining({
        error: 'startup-timeout',
        observedTimeoutClass: 'native-not-observed',
        observedStagesAtDeadline: [],
        messageCount: 0,
        readySeen: false,
        adapterReady: false,
        adapterKilledAtDeadline: false,
      }),
    );
    const warningMeta = warn.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(Object.keys(warningMeta).sort()).toEqual(
      [
        'adapterReady',
        'appRunId',
        'attempt',
        'attemptId',
        'entry',
        'error',
        'ghostId',
        'messageCount',
        'observedStagesAtDeadline',
        'observedTimeoutClass',
        'outcome',
        'pid',
        'adapterKilledAtDeadline',
        'readySeen',
      ].sort(),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('timeout-request-sentinel');
    const attemptWarnings = warn.mock.calls.filter(
      ([message]) => message === 'ghost node start attempt failed',
    );
    expect(JSON.stringify(attemptWarnings)).not.toMatch(/EPERM|nodeRuntimeWorkerProcess|C:\\app/);
    expect(child.killed).toBe(true);
  });

  it('启动失败 settlement warn 抛错仍返回 HEAD 固定错误并走原 kill 路径', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new FakeNodeProcess(undefined, false);
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      log: {
        info: vi.fn(),
        warn: () => {
          throw new Error('diagnostic warn failed');
        },
      },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({
      ok: false,
      errorCode: 'PROCESS_START_FAILED',
      message: 'Node 工作进程启动超时',
    });
    expect(child.killed).toBe(true);
  });

  it('启动事实 getter 抛错时只降级未知，不影响超时收口', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new ThrowingDiagnosticStateProcess(undefined, false);
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({
      ok: false,
      errorCode: 'PROCESS_START_FAILED',
      message: 'Node 工作进程启动超时',
    });
    expect(warn).toHaveBeenCalledWith(
      'ghost node start attempt failed',
      expect.objectContaining({
        messageCount: 'unknown',
        readySeen: 'unknown',
        adapterReady: 'unknown',
        adapterKilledAtDeadline: false,
      }),
    );
    expect(child.killed).toBe(true);
  });

  it('启动事实属性 getter 抛错时各字段独立降级 unknown，仍精确超时收口', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new ThrowingDiagnosticPropertyProcess(undefined, false);
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({
      ok: false,
      errorCode: 'PROCESS_START_FAILED',
      message: 'Node 工作进程启动超时',
    });
    expect(warn).toHaveBeenCalledWith(
      'ghost node start attempt failed',
      expect.objectContaining({
        messageCount: 'unknown',
        readySeen: true,
        adapterReady: 'unknown',
      }),
    );
  });

  it('非法启动事实字段只记录 unknown，不影响原有超时收口', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new InvalidDiagnosticStateProcess(undefined, false);
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({
      ok: false,
      errorCode: 'PROCESS_START_FAILED',
      message: 'Node 工作进程启动超时',
    });
    expect(warn).toHaveBeenCalledWith(
      'ghost node start attempt failed',
      expect.objectContaining({
        messageCount: 'unknown',
        readySeen: 'unknown',
        adapterReady: 'unknown',
      }),
    );
  });

  it('adapter killed getter 抛错时只记录 unknown，不影响超时收口', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new ThrowingDiagnosticKilledProcess(undefined, false);
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({
      ok: false,
      errorCode: 'PROCESS_START_FAILED',
      message: 'Node 工作进程启动超时',
    });
    expect(warn).toHaveBeenCalledWith(
      'ghost node start attempt failed',
      expect.objectContaining({
        messageCount: 0,
        readySeen: false,
        adapterReady: false,
        adapterKilledAtDeadline: 'unknown',
      }),
    );
  });

  it('每次 attempt 只读一次粗粒度上下文，getter 异常安全降级', async () => {
    const ghost = fakeGhost();
    const child = makeAutoReplyProcess();
    const debug = vi.fn();
    const getStartAttemptContext = vi.fn(() => ({
      observedMainWindowState: 'focused' as const,
      observedScreenState: 'locked' as const,
    }));
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      getStartAttemptContext,
      log: { debug, info: vi.fn(), warn: vi.fn() },
    });

    await expect(broker.handleRequest('node-ghost', rpcRequest())).resolves.toMatchObject({
      ok: true,
    });
    const attemptContext = debug.mock.calls.find(
      ([message]) => message === 'ghost node startup attempt',
    )?.[1] as Record<string, unknown>;
    expect(getStartAttemptContext).toHaveBeenCalledOnce();
    expect(attemptContext).toEqual({
      ghostId: 'node-ghost',
      entry: 'node/worker.cjs',
      attempt: 1,
      appRunId: TEST_APP_RUN_ID,
      attemptId: TEST_ATTEMPT_ID,
      stage: 'begin',
      observedMainWindowState: 'focused',
      observedScreenState: 'locked',
    });
    broker.destroyAll();

    const fallbackChild = makeAutoReplyProcess();
    const fallbackDebug = vi.fn();
    const fallbackBroker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => fallbackChild as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      getStartAttemptContext: () => {
        throw new Error('diagnostic getter failed');
      },
      log: { debug: fallbackDebug, info: vi.fn(), warn: vi.fn() },
    });
    await expect(fallbackBroker.handleRequest('node-ghost', rpcRequest())).resolves.toMatchObject({
      ok: true,
    });
    expect(fallbackDebug).toHaveBeenCalledWith(
      'ghost node startup attempt',
      expect.objectContaining({
        observedMainWindowState: 'unknown',
        observedScreenState: 'unknown',
      }),
    );
    fallbackBroker.destroyAll();
  });

  it('新增 diagnostic logger 抛错时不影响 ready 与请求成功', async () => {
    const ghost = fakeGhost();
    const child = makeAutoReplyProcess();
    child.onStartupObservation = () => {
      throw new Error('diagnostic subscription failed');
    };
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => TEST_ATTEMPT_ID,
      log: {
        debug: () => {
          throw new Error('diagnostic logger failed');
        },
        info: vi.fn(),
        warn: vi.fn(),
      },
    });

    await expect(
      broker.handleRequest('node-ghost', rpcRequest('logger-fail-open')),
    ).resolves.toMatchObject({ ok: true });
    broker.destroyAll();
  });

  it('main 注入的 appRunId 跨 broker 稳定且 attemptId 每次唯一', async () => {
    const ghost = fakeGhost();
    const starts: Array<Record<string, unknown>> = [];
    for (let index = 0; index < 2; index += 1) {
      const debug = vi.fn((message: string, meta?: Record<string, unknown>) => {
        if (message === 'ghost node startup attempt' && meta) starts.push(meta);
      });
      const broker = new GhostNodeRuntimeBroker({
        getGhost: () => ghost,
        spawnProcess: () => makeAutoReplyProcess() as unknown as NodeWorkerProcess,
        appRunId: TEST_APP_RUN_ID,
        log: { debug, info: vi.fn(), warn: vi.fn() },
      });
      await expect(broker.handleRequest('node-ghost', rpcRequest())).resolves.toMatchObject({
        ok: true,
      });
      broker.destroyAll();
    }

    expect(starts).toHaveLength(2);
    expect(starts[0].appRunId).toBe(starts[1].appRunId);
    expect(starts[0].appRunId).toBe(TEST_APP_RUN_ID);
    expect(starts[0].attemptId).toMatch(/^[0-9a-f]{16,64}$/);
    expect(starts[1].attemptId).toMatch(/^[0-9a-f]{16,64}$/);
    expect(starts[0].attemptId).not.toBe(starts[1].attemptId);
  });
});

describe('nodeRuntimeBroker · 启动瞬时失败重试(2026-07-24)', () => {
  function epermFailingProcess(): FakeNodeProcess {
    const failing = new FakeNodeProcess(undefined, false);
    queueMicrotask(() => {
      failing.stderr.write(
        "node:fs:560\nError: EPERM: operation not permitted, open 'C:\\app\\.vite\\build\\nodeRuntimeWorkerProcess.js'\n",
      );
      failing.emit('exit', 1, null);
    });
    return failing;
  }

  it('就绪前退出自动重试,第二次成功;并发请求共享同一次启动,不发假 crashed', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const pushes: Array<Record<string, unknown>> = [];
    let spawnCount = 0;
    const attemptIds = ['1'.repeat(16), '2'.repeat(16)];
    const getStartAttemptContext = vi.fn(() => ({
      observedMainWindowState: 'hidden' as const,
      observedScreenState: 'idle' as const,
    }));
    const debug = vi.fn();
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      sendToGhost: (_id, payload) => pushes.push(payload as unknown as Record<string, unknown>),
      appRunId: TEST_APP_RUN_ID,
      createAttemptId: () => attemptIds.shift()!,
      getStartAttemptContext,
      log: { debug, info: vi.fn(), warn },
      spawnProcess: () => {
        spawnCount += 1;
        const child = spawnCount === 1 ? epermFailingProcess() : makeAutoReplyProcess();
        return child as unknown as NodeWorkerProcess;
      },
    });

    const first = broker.handleRequest('node-ghost', rpcRequest('first'));
    const second = broker.handleRequest('node-ghost', rpcRequest('second'));
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(first).resolves.toMatchObject({ ok: true, result: { method: 'first' } });
    await expect(second).resolves.toMatchObject({ ok: true, result: { method: 'second' } });
    expect(spawnCount).toBe(2);
    expect(getStartAttemptContext).toHaveBeenCalledTimes(2);
    const states = pushes.filter((p) => p.name === 'node-status').map((p) => p.state);
    expect(states).toEqual(['starting', 'running']);
    expect(
      debug.mock.calls
        .filter(([message]) => message === 'ghost node startup attempt')
        .map(([, meta]) => (meta as { attemptId: string }).attemptId),
    ).toEqual(['1'.repeat(16), '2'.repeat(16)]);
    expect(warn).toHaveBeenCalledWith(
      'ghost node start attempt failed',
      expect.objectContaining({
        appRunId: TEST_APP_RUN_ID,
        attemptId: '1'.repeat(16),
        outcome: 'failed',
      }),
    );
    const failedMeta = warn.mock.calls.find(
      ([message]) => message === 'ghost node start attempt failed',
    )?.[1] as Record<string, unknown> | undefined;
    expect(failedMeta).not.toHaveProperty('messageCount');
    expect(failedMeta).not.toHaveProperty('readySeen');
    expect(failedMeta).not.toHaveProperty('adapterReady');
    expect(failedMeta).not.toHaveProperty('adapterKilledAtDeadline');
    const failedAttemptWarnings = warn.mock.calls.filter(
      ([message]) => message === 'ghost node start attempt failed',
    );
    expect(JSON.stringify(failedAttemptWarnings)).not.toMatch(
      /EPERM|nodeRuntimeWorkerProcess|C:\\app/,
    );
    expect(debug).toHaveBeenCalledWith(
      'ghost node startup settlement',
      expect.objectContaining({
        appRunId: TEST_APP_RUN_ID,
        attemptId: '2'.repeat(16),
        outcome: 'ready',
      }),
    );
    broker.destroyAll();
  });

  it('连续失败耗尽重试:失败消息与 crashed 状态都带 stderr 诊断行,crashed 只发一次', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const pushes: Array<Record<string, unknown>> = [];
    let spawnCount = 0;
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      sendToGhost: (_id, payload) => pushes.push(payload as unknown as Record<string, unknown>),
      spawnProcess: () => {
        spawnCount += 1;
        return epermFailingProcess() as unknown as NodeWorkerProcess;
      },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorCode: 'PROCESS_START_FAILED' });
    expect((result as { message?: string }).message).toContain('启动前退出');
    expect((result as { message?: string }).message).toContain('EPERM');
    expect(spawnCount).toBe(3);
    const states = pushes.filter((p) => p.name === 'node-status').map((p) => p.state);
    expect(states).toEqual(['starting', 'crashed']);
    const crashed = pushes.find((p) => p.state === 'crashed') as { message?: string };
    expect(crashed.message).toContain('EPERM');
    expect(broker.stateOf('node-ghost')).toBe('off');
  });

  it('重试退避期间插件被停用:不再拉新进程', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    let enabled = true;
    let spawnCount = 0;
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => (enabled ? ghost : null),
      spawnProcess: () => {
        spawnCount += 1;
        return epermFailingProcess() as unknown as NodeWorkerProcess;
      },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.advanceTimersByTimeAsync(50);
    enabled = false;
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'PROCESS_START_FAILED' });
    expect(spawnCount).toBe(1);
  });

  it('destroyAll 后到达的请求不拉新进程(首次尝试即短路)', async () => {
    const ghost = fakeGhost();
    const spawnProcess = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess,
    });

    broker.destroyAll();
    const result = await broker.handleRequest('node-ghost', rpcRequest());
    expect(result).toMatchObject({ ok: false, errorCode: 'PROCESS_START_FAILED' });
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it.each(['stop', 'destroy'] as const)('settles a resident startup during backoff on %s without advancing the clock', async action => {
    vi.useFakeTimers();
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const child = new FakeNodeProcess(undefined, false);
    const spawnProcess = vi.fn(() => child as unknown as NodeWorkerProcess);
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost, spawnProcess });
    const rejected = vi.fn();
    void broker.startResident(ghost).catch(rejected);
    await vi.advanceTimersByTimeAsync(0);
    child.emit('error', new Error('fixture start failure'));
    await vi.advanceTimersByTimeAsync(0);
    if (action === 'stop') await broker.stopAndWait('node-ghost');
    else broker.destroyAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/取消/) }));
    const diag = broker.getDiagnosticsSnapshot().byGhost['node-ghost'];
    expect(diag?.startingWorkerEntries ?? []).toEqual([]);
    expect(diag?.liveProcessCount ?? 0).toBe(0);
    expect(child.killed).toBe(true);
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it.each(['starting', 'failed'] as const)('cancels a %s child before the next retry is registered', async stage => {
    vi.useFakeTimers();
    const child = new FakeNodeProcess(undefined, false);
    const ghost = fakeGhost({ lifecycle: 'resident' });
    const spawnProcess = vi.fn(() => child as unknown as NodeWorkerProcess);
    const delays: number[] = [];
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost, spawnProcess,
      setTimer: (callback, delay) => { delays.push(delay); return setTimeout(callback, delay); } });
    const rejected = vi.fn();
    void broker.startResident(ghost).catch(rejected);
    await vi.advanceTimersByTimeAsync(0);
    if (stage === 'failed') child.emit('error', new Error('fixture start failure'));
    broker.destroyAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/取消/) }));
    expect(delays).not.toContain(250);
    const diag = broker.getDiagnosticsSnapshot().byGhost['node-ghost'];
    expect(diag?.startingWorkerEntries ?? []).toEqual([]);
    expect(diag?.liveProcessCount ?? 0).toBe(0);
    expect(child.killed).toBe(true);
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('stop(ghostId) 取消在途重试:退避中不再拉新进程', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    let spawnCount = 0;
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => {
        spawnCount += 1;
        return epermFailingProcess() as unknown as NodeWorkerProcess;
      },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.advanceTimersByTimeAsync(50);
    broker.stop('node-ghost');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'PROCESS_START_FAILED' });
    expect(spawnCount).toBe(1);
  });

  it('stop 期间上层禁用阻拦请求;重新启用后 resident 由 startResident 恢复', async () => {
    const ghost = fakeGhost({ lifecycle: 'resident' });
    let enabled = true;
    let spawnCount = 0;
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => (enabled ? ghost : null),
      spawnProcess: () => {
        spawnCount += 1;
        return makeAutoReplyProcess() as unknown as NodeWorkerProcess;
      },
    });

    broker.stop('node-ghost');
    enabled = false;
    const blocked = await broker.handleRequest('node-ghost', rpcRequest());
    expect(blocked).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(spawnCount).toBe(0);

    enabled = true;
    await broker.startResident(ghost);
    expect(spawnCount).toBe(1);
    const ok = await broker.handleRequest('node-ghost', rpcRequest());
    expect(ok).toMatchObject({ ok: true });
    broker.destroyAll();
  });

  it('按需插件 stop 后:上层重新启用时 handleRequest 自动恢复', async () => {
    const ghost = fakeGhost();
    let enabled = true;
    let spawnCount = 0;
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => (enabled ? ghost : null),
      spawnProcess: () => {
        spawnCount += 1;
        return makeAutoReplyProcess() as unknown as NodeWorkerProcess;
      },
    });

    broker.stop('node-ghost');
    enabled = false;
    const blocked = await broker.handleRequest('node-ghost', rpcRequest());
    expect(blocked).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(spawnCount).toBe(0);

    enabled = true;
    const ok = await broker.handleRequest('node-ghost', rpcRequest());
    expect(ok).toMatchObject({ ok: true });
    expect(spawnCount).toBe(1);
    broker.destroyAll();
  });

  it('诊断行不泄露绝对路径', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const pushes: Array<Record<string, unknown>> = [];
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      sendToGhost: (_id, payload) => pushes.push(payload as unknown as Record<string, unknown>),
      spawnProcess: () => {
        const failing = new FakeNodeProcess(undefined, false);
        queueMicrotask(() => {
          failing.stderr.write(
            "Error: EPERM: operation not permitted, open 'C:\\Users\\dev\\AppData\\Local\\cindy\\.vite\\build\\nodeRuntimeWorkerProcess.js'\n",
          );
          failing.emit('exit', 1, null);
        });
        return failing as unknown as NodeWorkerProcess;
      },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect((result as { message?: string }).message).toContain('EPERM');
    expect((result as { message?: string }).message).not.toContain('C:\\Users');
    expect((result as { message?: string }).message).not.toContain('AppData');
    const crashed = pushes.find((p) => p.state === 'crashed') as { message?: string };
    expect(crashed.message).toContain('EPERM');
    expect(crashed.message).not.toContain('C:\\Users');
    broker.destroyAll();
  });
});

describe('nodeRuntimeBroker · 意外死亡诊断(2026-07-26)', () => {
  it('redacts inherited environment output without changing business responses', async () => {
    const ghost = fakeGhost();
    ghost.manifest.node!.inheritEnv = true;
    const child = new FakeNodeProcess(message => child.send({ jsonrpc: '2.0', id: message.id, result: 'business-result' }));
    const warn = vi.fn();
    const pushes: unknown[] = [];
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      sendToGhost: (_id, push) => pushes.push(push), log: { info: vi.fn(), warn } });
    try {
      expect(await broker.handleRequest('node-ghost', rpcRequest())).toMatchObject({ ok: true, result: 'business-result' });
      child.stderr.write('http://probe:synthetic-');
      child.stderr.write('password@proxy.invalid\n');
      child.emit('exit', 1, null);
      child.stderr.end();
      await vi.waitFor(() => expect(pushes).toEqual(expect.arrayContaining([expect.objectContaining({ state: 'crashed' })])));
      const output = JSON.stringify([warn.mock.calls, pushes]);
      expect(output).toContain('[REDACTED]');
      expect(output).not.toContain('synthetic-');
      expect(output).not.toContain('password@');
    } finally { broker.destroyAll(); }
  });

  it('就绪后崩溃:在途请求与 crashed 状态都带临死前的 stderr 诊断行,且不泄露绝对路径', async () => {
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const pushes: Array<Record<string, unknown>> = [];
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      sendToGhost: (_id, payload) => pushes.push(payload as unknown as Record<string, unknown>),
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('slow'));
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    child.stderr.write(
      "C:\\Users\\dev\\AppData\\Roaming\\cindy\\plugins\\demo\\node\\worker.cjs:74\n" +
        "Object.defineProperty(process, 'stdin', {\n       ^\n\n" +
        'TypeError: Cannot redefine property: stdin\n    at Object.<anonymous>\n',
    );
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('ghost node stderr', expect.anything()),
    );
    child.emit('exit', 1, null);
    child.stderr.end();

    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorCode: 'PROCESS_EXITED' });
    const message = (result as { message?: string }).message ?? '';
    expect(message).toContain('code=1');
    expect(message).toContain('Cannot redefine property: stdin');
    expect(message).not.toContain('C:\\Users');
    expect(message).not.toContain('AppData');
    const crashed = pushes.find((p) => p.state === 'crashed') as { message?: string };
    expect(crashed.message).toContain('Cannot redefine property: stdin');
    expect(crashed.message).not.toContain('C:\\Users');
  });

  it('陈旧 stderr 不当死因:超过回看窗口只报退出码', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('slow'));
    await vi.advanceTimersByTimeAsync(10);
    child.stderr.write('compiling scene 1...\n');
    await vi.advanceTimersByTimeAsync(6_000);
    child.emit('exit', 1, null);
    child.stderr.end();
    await vi.advanceTimersByTimeAsync(10);

    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorCode: 'PROCESS_EXITED' });
    const message = (result as { message?: string }).message ?? '';
    expect(message).toContain('code=1');
    expect(message).not.toContain('compiling scene 1');
  });

  it('exit 前的 drain 窗口:stderr 在 exit 后到达仍可截获', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('slow'));
    await vi.advanceTimersByTimeAsync(10);
    child.emit('exit', 1, null);
    child.stderr.write('Error: EACCES permission denied\n');
    child.stderr.end();
    await vi.advanceTimersByTimeAsync(10);

    const result = await pending;
    const message = (result as { message?: string }).message ?? '';
    expect(message).toContain('EACCES permission denied');
  });

  it('含空格的 Windows 路径被完整收敛为文件名', async () => {
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('slow'));
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    child.stderr.write(
      'Error: Cannot find module\n' +
        '    at C:\\Users\\Jane Doe\\AppData\\Roaming\\cindy\\plugins\\demo\\worker.cjs:12\n',
    );
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    child.emit('exit', 1, null);
    child.stderr.end();

    const result = await pending;
    const message = (result as { message?: string }).message ?? '';
    expect(message).toContain('Cannot find module');
    expect(message).not.toContain('Jane Doe');
    expect(message).not.toContain('AppData');
  });

  it('含空格的 POSIX 路径被完整收敛为文件名', async () => {
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('slow'));
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    child.stderr.write(
      'Error: ENOENT /Users/jane/Library/Application Support/Cindy/plugins/demo/worker.cjs\n',
    );
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    child.emit('exit', 1, null);
    child.stderr.end();

    const result = await pending;
    const message = (result as { message?: string }).message ?? '';
    expect(message).toContain('ENOENT');
    expect(message).not.toContain('Application Support');
    expect(message).not.toContain('/Users/jane');
  });

  it('含撇号的 unquoted 路径被完整收敛为文件名', async () => {
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('slow'));
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    child.stderr.write(
      "Error: ENOENT\n    at C:\\Users\\O'Brien\\AppData\\Roaming\\cindy\\worker.js:12\n",
    );
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    child.emit('exit', 1, null);
    child.stderr.end();

    const result = await pending;
    const message = (result as { message?: string }).message ?? '';
    expect(message).toContain('ENOENT');
    expect(message).not.toContain("O'Brien");
    expect(message).not.toContain('AppData');
  });

  it('陈旧段不被后续良性 chunk 携带进回看窗口', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('slow'));
    await vi.advanceTimersByTimeAsync(10);
    child.stderr.write('Error: old failure from initialization\n');
    await vi.advanceTimersByTimeAsync(10_000);
    child.stderr.write('heartbeat ok\n');
    await vi.advanceTimersByTimeAsync(100);
    child.emit('exit', 1, null);
    child.stderr.end();
    await vi.advanceTimersByTimeAsync(10);

    const result = await pending;
    const message = (result as { message?: string }).message ?? '';
    expect(message).not.toContain('old failure from initialization');
  });

  it('keeps a reused saved credential out of Node bindings and requires Host injection', async () => {
    const ghost = fakeGhost();
    ghost.manifest.node!.secretBindings = [{ key: 'api_key', label: 'PAT', methods: ['slow'] }];
    const spawnProcess = vi.fn();
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost,
      readSecret: () => 'cindy:host-injected-saved-credential:v1', spawnProcess });
    expect(await broker.handleRequest('node-ghost', rpcRequest('slow'))).toMatchObject({
      ok: false, errorCode: 'HOST_INJECTION_REQUIRED',
    });
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('凭证值出现在 stderr 诊断行中时被脱敏', async () => {
    const ghost = fakeGhost();
    ghost.manifest.node!.secretBindings = [
      { key: 'api_key', label: 'API Key', methods: ['slow'] },
    ];
    const child = new FakeNodeProcess();
    const readSecret = vi.fn(() => 'sk-secret-token-12345');
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      readSecret,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      log: { info: vi.fn(), warn },
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest('slow'));
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    child.stderr.write('Error: auth failed with token sk-secret-token-12345\n');
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    child.emit('exit', 1, null);
    child.stderr.end();

    const result = await pending;
    const message = (result as { message?: string }).message ?? '';
    expect(message).toContain('[REDACTED]');
    expect(message).not.toContain('sk-secret-token-12345');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sk-secret-token-12345');
  });

  it.each([
    'whole', 'split', 'truncated-log', 'partial-at-exit', 'after-stop', 'after-drain',
    'partial-newline', 'partial-space', 'partial-single-chunk', 'ordinary-after-injection',
  ] as const)(
    'OAuth stderr %s 在主日志及退出诊断中都不泄露令牌', async (scenario) => {
      const ghost = fakeGhost();
      ghost.manifest.network = { hosts: ['example.test'], secrets: [{
        key: 'mail_account', label: 'Mail', source: 'oauth',
        inject: { header: 'Authorization', format: 'Bearer {value}' },
        oauth: { authorizeUrl: 'https://example.test/auth', tokenUrl: 'https://example.test/token', scopes: ['mail'] },
      }] };
      ghost.manifest.node!.secretBindings = [{ key: 'token', label: 'Mail', methods: ['slow'], oauthSecret: 'mail_account' }];
      const tokens = ['ya29.fake-access-token-account-A-abcdefgh', 'ya29.fake-access-token-account-B-ijklmnop'];
      let child!: FakeNodeProcess;
      const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
      const sendToGhost = vi.fn();
      const broker = new GhostNodeRuntimeBroker({
        getGhost: () => ghost, log, sendToGhost,
        resolveOauthSecret: async (_ghost, _key, account) => ({ ok: true, accessToken: tokens[account === 'b' ? 1 : 0] }),
        spawnProcess: () => (child = new FakeNodeProcess()),
      });
      try {
        const first = broker.handleRequest('node-ghost', { ...rpcRequest('slow'), authAccount: 'a' });
        const second = broker.handleRequest('node-ghost', { ...rpcRequest('slow'), authAccount: 'b' });
        await vi.waitFor(() => expect(child?.received).toHaveLength(2));
        const token = tokens[0];
        if (scenario === 'whole' || scenario === 'truncated-log') {
          child.stderr.write(`${scenario === 'truncated-log' ? 'x'.repeat(4050) : ''}Error: ${token} ${tokens[1]}\n`);
        } else if (scenario === 'partial-single-chunk') {
          child.stderr.write(`Error: ${token.slice(0, 18)}\n`);
        } else if (scenario === 'ordinary-after-injection') {
          child.stderr.write('ordinary diagnostic after receiving credentials\n');
        } else if (scenario === 'after-drain') {
          child.emit('exit', 1, null);
          await Promise.all([first, second]);
          child.stderr.write(`Error: ${token}\n`);
        } else {
          child.stderr.write(`Error: ${token.slice(0, 18)}`);
          if (scenario === 'after-stop') broker.stop('node-ghost');
          if (scenario === 'partial-newline' || scenario === 'partial-space') {
            child.stderr.write(scenario === 'partial-newline' ? '\n' : ' ');
          } else if (scenario !== 'partial-at-exit') {
            child.stderr.write(`${token.slice(18)} ${tokens[1]}\n`);
          }
        }
        if (scenario !== 'after-drain') child.emit('exit', 1, null);
        child.stderr.end();
        const results = await Promise.all([first, second]);
        const allOutput = JSON.stringify([log.warn.mock.calls, log.info.mock.calls, log.debug.mock.calls, sendToGhost.mock.calls, results]);
        const stderrText = log.warn.mock.calls
          .filter(([message]) => message === 'ghost node stderr')
          .map(([, meta]) => meta.text).join('');
        for (const secret of tokens) {
          expect(allOutput).not.toContain(secret);
          expect(stderrText).not.toContain(secret);
        }
        expect(allOutput).not.toContain(token.slice(0, 18));
        expect(allOutput).not.toContain('ordinary diagnostic after receiving credentials');
        if (scenario !== 'after-stop' && scenario !== 'after-drain') expect(allOutput).toContain('[REDACTED]');
      } finally {
        broker.destroyAll();
      }
    },
  );
});

describe('nodeRuntimeBroker · 权限与协议', () => {
  it('没声明 node 槽时拒绝且不启动进程', async () => {
    const ghost = fakeGhost();
    delete ghost.manifest.node;
    const spawnProcess = vi.fn();
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost, spawnProcess });

    expect(await broker.handleRequest('node-ghost', rpcRequest())).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('OAuth 注入按插件与显式账号解析，且不读取静态 Secret', async () => {
    const ghost = fakeGhost();
    ghost.manifest.network = { hosts: ['example.test'], secrets: [{
      key: 'mail_account', label: 'Mail', source: 'oauth',
      inject: { header: 'Authorization', format: 'Bearer {value}' },
      oauth: { authorizeUrl: 'https://example.test/auth', tokenUrl: 'https://example.test/token', scopes: ['mail'] },
    }] };
    ghost.manifest.node!.secretBindings = [{
      key: 'access_token', label: 'Mail', methods: ['mail/run'], oauthSecret: 'mail_account',
    }];
    let child!: ReturnType<typeof makeAutoReplyProcess>;
    const readSecret = vi.fn();
    const resolveOauthSecret = vi.fn(async (_id: string, _key: string, account?: string) => ({
      ok: true as const, accessToken: `fake-token-${account ?? 'default'}`,
    }));
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost, readSecret, resolveOauthSecret,
      spawnProcess: () => (child = makeAutoReplyProcess()),
    });
    try {
      await broker.handleRequest('node-ghost', { ...rpcRequest('mail/run'), authAccount: 'account-a' });
      await broker.handleRequest('node-ghost', { ...rpcRequest('mail/run'), authAccount: 'account-b' });
      await broker.handleRequest('node-ghost', rpcRequest('mail/run'));
      await broker.handleRequest('node-ghost', rpcRequest('mail/schema'));
      expect(resolveOauthSecret.mock.calls).toEqual([
        ['node-ghost', 'mail_account', 'account-a'],
        ['node-ghost', 'mail_account', 'account-b'],
        ['node-ghost', 'mail_account', undefined],
      ]);
      expect(readSecret).not.toHaveBeenCalled();
      expect(child.received[0]).toMatchObject({ cindy: { secrets: { access_token: 'fake-token-account-a' } } });
      expect(child.received[1]).toMatchObject({ cindy: { secrets: { access_token: 'fake-token-account-b' } } });
      expect(child.received[3]).not.toHaveProperty('cindy');
    } finally { broker.destroyAll(); }
  });

  it.each([
    ['NETWORK', 'INTERNAL', 'OAuth 令牌刷新网络连接失败或超时，请检查网络或代理后重试', {}],
    ['REFRESH_FAILED', 'INTERNAL', 'OAuth 令牌暂时刷新失败，请稍后重试', {}],
    ['REFRESH_FAILED', 'INTERNAL', '此账号可能需要重新连接，请到主界面侧边栏「插件」的本插件详情页重新连接，也可稍后重试', { reauthorizationSuggested: true }],
    ['REFRESH_FAILED', 'INTERNAL', '此账号可能需要重新连接，请在提供该账号的插件中操作，也可稍后重试', { reauthorizationSuggested: true, reused: true }],
    ['NO_ACCOUNT', 'PERMISSION_DENIED', '账号不可用，请在插件详情页检查授权', {}],
    ['AUTH_EXPIRED', 'PERMISSION_DENIED', '账号不可用，请在插件详情页检查授权', {}],
    ['HOST_INJECTION_REQUIRED', 'HOST_INJECTION_REQUIRED', 'Use cindy.fetch for reused accounts', {}],
  ] as const)('OAuth %s 保留安全错误语义、不启动 Worker 或回退静态凭据', async (error, errorCode, message, suggestion) => {
    const ghost = fakeGhost();
    ghost.manifest.network = { hosts: ['example.test'], secrets: [{
      key: 'mail_account', label: 'Mail', source: 'oauth',
      inject: { header: 'Authorization', format: 'Bearer {value}' },
      oauth: { authorizeUrl: 'https://example.test/auth', tokenUrl: 'https://example.test/token', scopes: ['mail'] },
    }] };
    ghost.manifest.node!.secretBindings = [{
      key: 'access_token', label: 'Mail', methods: ['mail/run'], oauthSecret: 'mail_account',
    }];
    const spawnProcess = vi.fn();
    const readSecret = vi.fn();
    const resolveOauthSecret = vi.fn(async () => ({
      ok: false as const, error, ...suggestion,
      detail: 'https://example.test/token?private=diagnostic-placeholder',
      accessToken: 'test-redaction-placeholder-token',
    }));
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost, readSecret, spawnProcess,
      resolveOauthSecret,
    });
    try {
      const result = await broker.handleRequest('node-ghost', rpcRequest('mail/run'));
      expect(result).toEqual({ ok: false, errorCode, message });
      expect(resolveOauthSecret).toHaveBeenCalledExactlyOnceWith('node-ghost', 'mail_account', undefined);
      expect(readSecret).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally { broker.destroyAll(); }
  });

  it('已接收的悬空 OAuth 声明在运行时拒绝，不读取静态凭证或启动 Worker', async () => {
    const ghost = fakeGhost();
    ghost.manifest.node!.secretBindings = [{
      key: 'access_token', label: 'Account', methods: ['run'], oauthSecret: 'future_account',
    }];
    const readSecret = vi.fn();
    const resolveOauthSecret = vi.fn();
    const spawnProcess = vi.fn();
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost, readSecret, resolveOauthSecret, spawnProcess });
    try {
      expect(await broker.handleRequest('node-ghost', rpcRequest('run')))
        .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(readSecret).not.toHaveBeenCalled();
      expect(resolveOauthSecret).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally { broker.destroyAll(); }
  });

  it.each([
    ['success', 'stop'], ['network', 'stop'], ['network', 'owner'],
  ] as const)('OAuth %s 跨越 %s 边界时拒绝旧结果', async (outcome, boundary) => {
    const ghost = fakeGhost();
    ghost.manifest.network = { hosts: ['example.test'], secrets: [{
      key: 'mail_account', label: 'Mail', source: 'oauth',
      inject: { header: 'Authorization', format: 'Bearer {value}' },
      oauth: { authorizeUrl: 'https://example.test/auth', tokenUrl: 'https://example.test/token', scopes: ['mail'] },
    }] };
    ghost.manifest.node!.secretBindings = [{ key: 'access_token', label: 'Mail', methods: ['run'], oauthSecret: 'mail_account' }];
    type Resolution = { ok: true; accessToken: string } | { ok: false; error: string };
    let finish!: (value: Resolution) => void;
    const token = new Promise<Resolution>((resolve) => { finish = resolve; });
    const spawnProcess = vi.fn();
    let ownerGeneration = 1;
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost, spawnProcess, resolveOauthSecret: () => token,
      ownerScope: { capture: () => ownerGeneration, isCurrent: snapshot => snapshot === ownerGeneration, isStable: () => true },
    });
    const request = broker.handleRequest('node-ghost', rpcRequest('run'));
    if (boundary === 'stop') broker.stop('node-ghost');
    else ownerGeneration++;
    finish(outcome === 'success' ? { ok: true, accessToken: 'fake-token' } : { ok: false, error: 'NETWORK' });
    expect(await request).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(spawnProcess).not.toHaveBeenCalled();
    broker.destroyAll();
  });

  it('只在清单绑定的方法中把 safeStorage 凭证注入 Worker 保留字段', async () => {
    const ghost = fakeGhost();
    ghost.manifest.node!.secretBindings = [
      {
        key: 'mail_code',
        label: '邮箱授权码',
        methods: ['mail/action'],
      },
    ];
    const child = makeAutoReplyProcess();
    const readSecret = vi.fn(() => 'fake-secret-value');
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      readSecret,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });

    const result = await broker.handleRequest('node-ghost', {
      type: 'node-request',
      method: 'mail/action',
      params: { action: 'search' },
      cindy: { secretInputCompleted: true, secrets: { mail_code: 'attacker-value' } },
    });
    expect(result).toMatchObject({ ok: true });
    expect(readSecret).toHaveBeenCalledWith('node-ghost', 'mail_code');
    expect(child.received[0]).toMatchObject({
      method: 'mail/action',
      params: { action: 'search' },
      cindy: { secrets: { mail_code: 'fake-secret-value' } },
    });
    expect(child.received[0].cindy).not.toHaveProperty('secretInputCompleted');

    await broker.handleRequest('node-ghost', rpcRequest('account/status', {}));
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(child.received[1]).not.toHaveProperty('cindy');
    broker.destroyAll();
  });

  it('绑定凭证未保存时不向 Worker 发送业务请求，也不在日志中泄露值', async () => {
    const ghost = fakeGhost();
    ghost.manifest.node!.secretBindings = [
      {
        key: 'mail_code',
        label: '邮箱授权码',
        methods: ['mail/action'],
      },
    ];
    const child = makeAutoReplyProcess();
    const log = { info: vi.fn(), warn: vi.fn() };
    const spawnProcess = vi.fn(() => child as unknown as NodeWorkerProcess);
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      readSecret: () => null,
      spawnProcess,
      log,
    });

    expect(await broker.handleRequest('node-ghost', rpcRequest('mail/action', {}))).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: expect.stringContaining('邮箱授权码'),
    });
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(child.received).toHaveLength(0);
    expect(JSON.stringify(log)).not.toContain('fake-secret-value');
    broker.destroyAll();
  });

  it('保险库读取异常时返回固定错误，不发送请求或泄露异常细节', async () => {
    const ghost = fakeGhost();
    ghost.manifest.node!.secretBindings = [
      {
        key: 'mail_code',
        label: '邮箱授权码',
        methods: ['mail/action'],
      },
    ];
    const child = makeAutoReplyProcess();
    const spawnProcess = vi.fn(() => child as unknown as NodeWorkerProcess);
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      readSecret: () => {
        throw new Error('vault failed with sensitive context');
      },
      spawnProcess,
    });

    const result = await broker.handleRequest('node-ghost', rpcRequest('mail/action', {}));
    expect(result).toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
      message: '读取 Node 请求所需凭证失败',
    });
    expect(JSON.stringify(result)).not.toContain('sensitive context');
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(child.received).toHaveLength(0);
    broker.destroyAll();
  });

  it('mcp-stdio 保留初始化方法在启动 Worker 前拒绝', async () => {
    const ghost = fakeGhost({ protocol: 'mcp-stdio' });
    const spawnProcess = vi.fn();
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost, spawnProcess });

    for (const method of ['initialize', 'notifications/initialized']) {
      expect(await broker.handleRequest('node-ghost', rpcRequest(method, {}))).toMatchObject({
        ok: false,
        errorCode: 'INVALID_REQUEST',
        message: expect.stringContaining('MCP 初始化'),
      });
    }
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('mcp-stdio 由主机先 initialize，再发送 initialized 通知和业务方法', async () => {
    const methods: string[] = [];
    const ghost = fakeGhost({ protocol: 'mcp-stdio' });
    const child = makeAutoReplyProcess(methods);
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });

    const result = await broker.handleRequest('node-ghost', rpcRequest('tools/list', {}));
    expect(result.ok).toBe(true);
    expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
    const init = child.received[0];
    expect(init).toMatchObject({
      method: 'initialize',
      params: { clientInfo: { name: 'Cindy' } },
    });
    broker.destroyAll();
  });

  it('Node notification 只转交给 main.js；反向 RPC 请求 Cindy 恒回 -32601', async () => {
    const events: unknown[] = [];
    const ghost = fakeGhost();
    const child = makeAutoReplyProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
      sendToGhost: (_id, event) => events.push(event),
      now: () => 99,
    });
    await broker.handleRequest('node-ghost', rpcRequest());

    child.send({ jsonrpc: '2.0', method: 'progress', params: { pct: 50 } });
    child.send({ jsonrpc: '2.0', id: 'server-1', method: 'sampling/createMessage', params: {} });
    await vi.waitFor(() =>
      expect(child.received).toContainEqual(
        expect.objectContaining({
          id: 'server-1',
          error: { code: -32601, message: expect.any(String) },
        }),
      ),
    );
    expect(events).toContainEqual({
      type: 'event',
      name: 'node-notification',
      method: 'progress',
      params: { pct: 50 },
      ts: 99,
    });
    broker.destroyAll();
  });

  it('非法 stdout 会终止进程并返回协议错误，不会拖垮主机', async () => {
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    child.stdout.write('not-json\n');
    expect(await pending).toMatchObject({ ok: false, errorCode: 'PROTOCOL_ERROR' });
    expect(child.killed).toBe(true);
  });

  it('UTF-8 汉字被拆在两个 stdout chunk 时仍能完整解析', async () => {
    const ghost = fakeGhost();
    const child = new FakeNodeProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });

    const pending = broker.handleRequest('node-ghost', rpcRequest());
    await vi.waitFor(() => expect(child.received).toHaveLength(1));
    const line = Buffer.from(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: child.received[0].id,
        result: { text: '中文结果' },
      })}\n`,
      'utf8',
    );
    const firstChineseByte = line.indexOf(Buffer.from('中'));
    child.stdout.write(line.subarray(0, firstChineseByte + 1));
    child.stdout.write(line.subarray(firstChineseByte + 1));

    await expect(pending).resolves.toMatchObject({
      ok: true,
      result: { text: '中文结果' },
    });
    broker.destroyAll();
  });
});

describe('nodeRuntimeBroker · 多入口(node.entries 窄版,2026-07-23)', () => {
  function multiEntryGhost(): InstalledGhost {
    const ghost = fakeGhost();
    ghost.manifest.node = {
      entry: 'node/worker.cjs',
      protocol: 'json-rpc-stdio',
      entries: ['node/build.cjs'],
    };
    return ghost;
  }

  it('entry 未命中申报清单整单拒;命中/缺省各起独立进程;stop 收掉全部', async () => {
    const ghost = multiEntryGhost();
    const spawned: Array<{ entryPath: string; process: FakeNodeProcess }> = [];
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: (entryPath) => {
        const process = makeAutoReplyProcess();
        spawned.push({ entryPath, process });
        return process as unknown as NodeWorkerProcess;
      },
    });

    const rejected = await broker.handleRequest('node-ghost', {
      ...rpcRequest(),
      entry: 'node/hack.cjs',
    });
    expect(rejected).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
    expect(spawned).toHaveLength(0);

    const primary = await broker.handleRequest('node-ghost', rpcRequest());
    expect(primary.ok).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0].entryPath.replaceAll('\\', '/')).toContain('node/worker.cjs');

    const extra = await broker.handleRequest('node-ghost', {
      ...rpcRequest('build/run'),
      entry: 'node/build.cjs',
    });
    expect(extra.ok).toBe(true);
    expect(spawned).toHaveLength(2);
    expect(spawned[1].entryPath.replaceAll('\\', '/')).toContain('node/build.cjs');

    await broker.handleRequest('node-ghost', { ...rpcRequest(), entry: 'node/build.cjs' });
    expect(spawned).toHaveLength(2);
    expect(broker.stateOf('node-ghost')).toBe('running');

    broker.stop('node-ghost');
    expect(spawned[0].process.killed).toBe(true);
    expect(spawned[1].process.killed).toBe(true);
    expect(broker.stateOf('node-ghost')).toBe('off');
  });

  it('额外入口的 node-status 事件带 entry 字段,主入口不带(老包协议零变化)', async () => {
    const ghost = multiEntryGhost();
    const pushes: Array<Record<string, unknown>> = [];
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => makeAutoReplyProcess() as unknown as NodeWorkerProcess,
      sendToGhost: (_id, payload) => {
        pushes.push(payload as unknown as Record<string, unknown>);
      },
    });
    await broker.handleRequest('node-ghost', rpcRequest());
    await broker.handleRequest('node-ghost', { ...rpcRequest(), entry: 'node/build.cjs' });
    const statuses = pushes.filter((p) => p.name === 'node-status');
    const primaryStatuses = statuses.filter((p) => !('entry' in p));
    const extraStatuses = statuses.filter((p) => p.entry === 'node/build.cjs');
    expect(primaryStatuses.length).toBeGreaterThan(0);
    expect(extraStatuses.length).toBeGreaterThan(0);
    expect(statuses.every((p) => !('entry' in p) || p.entry === 'node/build.cjs')).toBe(true);
  });
});

describe('nodeRuntimeBroker · 长任务续命(maxTotalMs,2026-07-23)', () => {
  function silentProcess(): FakeNodeProcess {
    return new FakeNodeProcess();
  }

  it('maxTotalMs 校验:非整数 / 小于生效 timeoutMs / 超 15 分钟 一律拒', async () => {
    const ghost = fakeGhost();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => silentProcess() as unknown as NodeWorkerProcess,
    });
    for (const bad of [
      { ...rpcRequest(), maxTotalMs: 1.5 },
      { ...rpcRequest(), timeoutMs: 60_000, maxTotalMs: 30_000 },
      { ...rpcRequest(), maxTotalMs: 15 * 60_000 + 1 },
      { ...rpcRequest(), maxTotalMs: '900000' },
    ]) {
      expect(await broker.handleRequest('node-ghost', bad)).toMatchObject({
        ok: false,
        errorCode: 'INVALID_REQUEST',
      });
    }
    broker.destroyAll();
  });

  it('不声明 maxTotalMs = 旧语义:进度通知不给请求续命', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = silentProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });
    const pending = broker.handleRequest('node-ghost', { ...rpcRequest(), timeoutMs: 1_000 });
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(800);
    child.send({ jsonrpc: '2.0', method: 'progress', params: { percent: 50 } });
    await vi.advanceTimersByTimeAsync(300);
    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
    broker.destroyAll();
  });

  it('声明 maxTotalMs:stdout 进度与 stderr 日志都能续命,最终正常交卷', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = silentProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });
    const pending = broker.handleRequest('node-ghost', {
      ...rpcRequest('build/run'),
      timeoutMs: 1_000,
      maxTotalMs: 10_000,
    });
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(800);
    child.send({ jsonrpc: '2.0', method: 'progress', params: { percent: 30 } });
    await vi.advanceTimersByTimeAsync(800);
    child.stderr.write('compiling scene 2...\n');
    await vi.advanceTimersByTimeAsync(800);
    child.send({ jsonrpc: '2.0', method: 'progress', params: { percent: 90 } });
    const requestId = child.received.at(-1)?.id ?? child.received[0]?.id;
    child.send({ jsonrpc: '2.0', id: requestId, result: { built: true } });
    await vi.runAllTicks();
    await expect(pending).resolves.toMatchObject({ ok: true, result: { built: true } });
    broker.destroyAll();
  });

  it('raw stderr 的“_”在 t=800ms 同 tick 到达 broker 并保持 HEAD 续命', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const utilityChild = new FakeUtilityProcess();
    const worker = createUtilityNodeWorkerProcess(
      '/fake/node-ghost/node/worker.cjs',
      '/fake/node-ghost',
      'node-ghost',
      vi.fn(() => utilityChild) as never,
    );
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => worker,
    });
    const pending = broker.handleRequest('node-ghost', {
      ...rpcRequest('build/run'),
      timeoutMs: 1_000,
      maxTotalMs: 10_000,
    });
    utilityChild.emit('message', { type: 'ready' });
    await vi.runAllTicks();
    expect(worker.stderr).toBe(utilityChild.stderr);
    expect(utilityChild.stderr.listenerCount('error')).toBe(0);

    await vi.advanceTimersByTimeAsync(800);
    utilityChild.stderr.write('_');
    await vi.advanceTimersByTimeAsync(800);
    const stdinFrame = utilityChild.postMessage.mock.calls
      .map(([message]) => message as { type?: string; chunk?: string })
      .find(({ type }) => type === 'stdin');
    const request = JSON.parse(String(stdinFrame?.chunk).trim()) as { id: string };
    utilityChild.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { built: true } })}\n`,
    );
    await vi.runAllTicks();

    await expect(pending).resolves.toMatchObject({ ok: true, result: { built: true } });
    utilityChild.pid = undefined;
    broker.destroyAll();
  });

  it('续命后彻底沉默超过 timeoutMs 仍判死;一直有动静也过不了 maxTotalMs 天花板', async () => {
    vi.useFakeTimers();
    const ghost = fakeGhost();
    const child = silentProcess();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => child as unknown as NodeWorkerProcess,
    });
    const silentDeath = broker.handleRequest('node-ghost', {
      ...rpcRequest(),
      timeoutMs: 1_000,
      maxTotalMs: 10_000,
    });
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(800);
    child.send({ jsonrpc: '2.0', method: 'progress' });
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(silentDeath).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });

    const capped = broker.handleRequest('node-ghost', {
      ...rpcRequest('build/forever'),
      timeoutMs: 1_000,
      maxTotalMs: 3_000,
    });
    await vi.runAllTicks();
    for (let i = 0; i < 8; i += 1) {
      await vi.advanceTimersByTimeAsync(500);
      child.send({ jsonrpc: '2.0', method: 'progress', params: { tick: i } });
    }
    await expect(capped).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
    broker.destroyAll();
  });
});

describe('nodeRuntimeBroker · 宿主代启子进程(childSpawn,2026-07-23)', () => {
  class FakeControlProcess extends FakeNodeProcess {
    controlListeners = new Set<(message: unknown) => void>();
    sentControl: Array<Record<string, unknown>> = [];
    onControl(listener: (message: unknown) => void): void {
      this.controlListeners.add(listener);
    }
    sendControl(message: unknown): boolean {
      this.sentControl.push(message as Record<string, unknown>);
      return true;
    }
    emitControl(message: unknown): void {
      this.controlListeners.forEach((listener) => listener(message));
    }
    lastOf(type: string): Record<string, unknown> | undefined {
      return [...this.sentControl].reverse().find((m) => m.type === type);
    }
  }

  class FakeRawChild extends EventEmitter {
    stdinChunks: string[] = [];
    stdin = {
      destroyed: false,
      write: (chunk: string): boolean => {
        this.stdinChunks.push(chunk);
        return true;
      },
    };
    stdout = new PassThrough();
    stderr = new PassThrough();
    pid = 777;
    killed = false;
    controlSent: unknown[] = [];
    sendControl(message: unknown): boolean {
      this.controlSent.push(message);
      return true;
    }
    kill(signal?: NodeJS.Signals): boolean {
      this.killed = true;
      queueMicrotask(() => this.emit('exit', null, signal ?? 'SIGTERM'));
      return true;
    }
  }

  function childSpawnGhost(childSpawn = true): InstalledGhost {
    const ghost = fakeGhost();
    ghost.manifest.node = {
      entry: 'node/worker.cjs',
      protocol: 'json-rpc-stdio',
      entries: ['node/maker.cjs'],
      ...(childSpawn ? { childSpawn: true } : {}),
    };
    return ghost;
  }

  async function bootWorker(
    ghost: InstalledGhost,
    spawnChild?: () => FakeRawChild,
    autoSpawnChild = true,
    hostToolRequest?: GhostNodeRuntimeBrokerDeps['hostToolRequest'],
    networkRequest?: GhostNodeRuntimeBrokerDeps['networkRequest'],
    onActivity?: GhostNodeRuntimeBrokerDeps['onActivity'],
    prepareLocalHarnessProxy?: GhostNodeRuntimeBrokerDeps['prepareLocalHarnessProxy'],
  ) {
    const worker = new FakeControlProcess((message) => {
      if (message.id !== undefined && typeof message.method === 'string') {
        queueMicrotask(() => worker.send({ jsonrpc: '2.0', id: message.id, result: null }));
      }
    });
    const spawned: Array<{ entryPath: string; cwd: string; args: string[]; child: FakeRawChild; inheritEnv?: boolean; harnessProxy?: string }> = [];
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      hostToolRequest,
      networkRequest,
      onActivity,
      prepareLocalHarnessProxy,
      spawnProcess: () => worker as unknown as NodeWorkerProcess,
      spawnChildProcess: (entryPath, cwd, _ghostId, args, inheritEnv, harnessProxy) => {
        const child = spawnChild?.() ?? new FakeRawChild();
        spawned.push({ entryPath, cwd, args, child, inheritEnv, harnessProxy });
        if (autoSpawnChild) queueMicrotask(() => child.emit('spawn'));
        return child as unknown as NodeWorkerProcess;
      },
    });
    await broker.handleRequest('node-ghost', rpcRequest());
    return { broker, worker, spawned };
  }

  it.each([false, true])('uses the same inheritance declaration for a managed child: %s', async inheritEnv => {
    const ghost = childSpawnGhost();
    ghost.manifest.node!.inheritEnv = inheritEnv;
    const { broker, worker, spawned } = await bootWorker(ghost);
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'env-child', entry: 'node/maker.cjs' });
      await vi.waitFor(() => expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'env-child', ok: true }));
      expect(spawned[0].inheritEnv).toBe(inheritEnv);
      expect(spawned[0].cwd).toBe(resolvePluginProcessCwd());
    } finally { broker.destroyAll(); cleanupPluginProcessCwd(); }
  });

  it.each([
    ['harness-declared', 'node/engine.cjs', true],
    ['non-harness', 'node/utility.cjs', false],
  ] as const)('injects the ACP harness proxy bridge only for harness-declared worker children: %s', async (_label, entry, expectProxy) => {
    const ghost = childSpawnGhost();
    ghost.manifest.schemaVersion = 3;
    ghost.manifest.node!.entries = ['node/engine.cjs', 'node/utility.cjs'];
    ghost.manifest.harnesses = [{ id: 'dsh', name: 'DSH', protocol: 'acp', entry: 'node/engine.cjs' }];
    ghost.approval = { state: 'approved', revision: 'r1' };
    ghost.approvedHarnesses = ['dsh'];
    const prepareLocalHarnessProxy = vi.fn(async () => 'http://127.0.0.1:8080');
    const { broker, worker, spawned } = await bootWorker(
      ghost, undefined, true, undefined, undefined, undefined, prepareLocalHarnessProxy,
    );
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'proxy-child', entry });
      await vi.waitFor(() => expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'proxy-child', ok: true }));
      expect(spawned).toHaveLength(1);
      expect(spawned[0].harnessProxy).toBe(expectProxy ? 'http://127.0.0.1:8080' : undefined);
      expect(prepareLocalHarnessProxy).toHaveBeenCalledTimes(expectProxy ? 1 : 0);
    } finally { broker.destroyAll(); }
  });

  it('does not fork a harness child when the plugin stops while the proxy is pending', async () => {
    const ghost = childSpawnGhost();
    ghost.manifest.schemaVersion = 3;
    ghost.manifest.node!.entries = ['node/engine.cjs'];
    ghost.manifest.harnesses = [{ id: 'dsh', name: 'DSH', protocol: 'acp', entry: 'node/engine.cjs' }];
    ghost.approval = { state: 'approved', revision: 'r1' };
    ghost.approvedHarnesses = ['dsh'];
    let ready!: (url: string) => void;
    const prepareLocalHarnessProxy = vi.fn(() => new Promise<string>(resolve => { ready = resolve; }));
    const { broker, worker, spawned } = await bootWorker(
      ghost, undefined, true, undefined, undefined, undefined, prepareLocalHarnessProxy,
    );
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'proxy-child', entry: 'node/engine.cjs' });
      await vi.waitFor(() => expect(prepareLocalHarnessProxy).toHaveBeenCalledOnce());
      await broker.stopAndWait('node-ghost');
      ready('http://127.0.0.1:8080');
      await vi.waitFor(() => expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'proxy-child', ok: false }));
      expect(spawned).toHaveLength(0);
    } finally { broker.destroyAll(); }
  });

  it('keeps child launches valid when node secret binding labels are localized', async () => {
    const ghost = childSpawnGhost();
    ghost.manifest.schemaVersion = 3;
    ghost.manifest.node!.entries = ['node/engine.cjs'];
    ghost.manifest.node!.secretBindings = [{ key: 'token', label: 'Token', methods: ['read'] }];
    ghost.manifest.harnesses = [{ id: 'dsh', name: 'DSH', protocol: 'acp', entry: 'node/engine.cjs' }];
    ghost.approval = { state: 'approved', revision: 'r1' };
    ghost.approvedHarnesses = ['dsh'];
    const prepareLocalHarnessProxy = vi.fn(async () => 'http://127.0.0.1:8080');
    const { broker, worker, spawned } = await bootWorker(
      ghost, undefined, true, undefined, undefined, undefined, prepareLocalHarnessProxy,
    );
    try {
      ghost.manifest.node!.secretBindings![0].label = 'Token (localized)';
      ghost.manifest.node!.secretBindings![0].hint = 'localized hint';
      worker.emitControl({ type: 'spawn-child', reqId: 'localized-child', entry: 'node/engine.cjs' });
      await vi.waitFor(() => expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'localized-child', ok: true }));
      expect(spawned).toHaveLength(1);
      expect(spawned[0].harnessProxy).toBe('http://127.0.0.1:8080');
    } finally { broker.destroyAll(); }
  });

  it('bounds child proxy preparation and forks without the bridge on timeout', async () => {
    vi.useFakeTimers();
    const ghost = childSpawnGhost();
    ghost.manifest.schemaVersion = 3;
    ghost.manifest.node!.entries = ['node/engine.cjs'];
    ghost.manifest.harnesses = [{ id: 'dsh', name: 'DSH', protocol: 'acp', entry: 'node/engine.cjs' }];
    ghost.approval = { state: 'approved', revision: 'r1' };
    ghost.approvedHarnesses = ['dsh'];
    const prepareLocalHarnessProxy = vi.fn(() => new Promise<string>(() => {}));
    const { broker, worker, spawned } = await bootWorker(
      ghost, undefined, true, undefined, undefined, undefined, prepareLocalHarnessProxy,
    );
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'slow-proxy', entry: 'node/engine.cjs' });
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'slow-proxy', ok: true });
      expect(spawned).toHaveLength(1);
      expect(spawned[0].harnessProxy).toBeUndefined();
    } finally {
      broker.destroyAll();
      vi.useRealTimers();
    }
  });

  it('keeps the parent worker alive while the child proxy is pending', async () => {
    vi.useFakeTimers();
    const ghost = childSpawnGhost();
    ghost.manifest.schemaVersion = 3;
    ghost.manifest.node!.idleTimeoutSeconds = 30;
    ghost.manifest.node!.entries = ['node/engine.cjs'];
    ghost.manifest.harnesses = [{ id: 'dsh', name: 'DSH', protocol: 'acp', entry: 'node/engine.cjs' }];
    ghost.approval = { state: 'approved', revision: 'r1' };
    ghost.approvedHarnesses = ['dsh'];
    let ready!: (url: string) => void;
    const prepareLocalHarnessProxy = vi.fn(() => new Promise<string>(resolve => { ready = resolve; }));
    const { broker, worker, spawned } = await bootWorker(
      ghost, undefined, true, undefined, undefined, undefined, prepareLocalHarnessProxy,
    );
    try {
      await vi.advanceTimersByTimeAsync(29_500);
      worker.emitControl({ type: 'spawn-child', reqId: 'late-spawn', entry: 'node/engine.cjs' });
      await vi.advanceTimersByTimeAsync(600);
      expect(worker.killed).toBe(false);
      ready('http://127.0.0.1:8080');
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'late-spawn', ok: true });
      expect(spawned).toHaveLength(1);
    } finally {
      broker.destroyAll();
      vi.useRealTimers();
    }
  });

  it('does not count stopped workers pending reservations against the replacement worker quota', async () => {
    vi.useFakeTimers();
    const ghost = childSpawnGhost();
    ghost.manifest.schemaVersion = 3;
    ghost.manifest.node!.entries = ['node/engine.cjs'];
    ghost.manifest.harnesses = [{ id: 'dsh', name: 'DSH', protocol: 'acp', entry: 'node/engine.cjs' }];
    ghost.approval = { state: 'approved', revision: 'r1' };
    ghost.approvedHarnesses = ['dsh'];
    let usePendingProxy = true;
    const prepareLocalHarnessProxy = vi.fn(() => usePendingProxy
      ? new Promise<string>(() => {})
      : Promise.resolve('http://127.0.0.1:8080'));
    const workers: FakeControlProcess[] = [];
    const spawned: FakeRawChild[] = [];
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      prepareLocalHarnessProxy,
      spawnProcess: () => {
        const worker = new FakeControlProcess((message) => {
          if (message.id !== undefined && typeof message.method === 'string') {
            queueMicrotask(() => worker.send({ jsonrpc: '2.0', id: message.id, result: null }));
          }
        });
        workers.push(worker);
        return worker as unknown as NodeWorkerProcess;
      },
      spawnChildProcess: () => {
        const child = new FakeRawChild();
        spawned.push(child);
        queueMicrotask(() => child.emit('spawn'));
        return child as unknown as NodeWorkerProcess;
      },
    });
    try {
      await broker.handleRequest('node-ghost', rpcRequest());
      const firstWorker = workers[0];
      for (const reqId of ['a', 'b', 'c', 'd']) {
        firstWorker.emitControl({ type: 'spawn-child', reqId, entry: 'node/engine.cjs' });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(prepareLocalHarnessProxy).toHaveBeenCalledTimes(4);
      const stopping = broker.stopAndWait('node-ghost');
      expect(firstWorker.lastOf('stdin-end')).toBeDefined();
      firstWorker.emit('exit', 0);
      await stopping;
      usePendingProxy = false;
      await broker.handleRequest('node-ghost', rpcRequest());
      const secondWorker = workers[1];
      secondWorker.emitControl({ type: 'spawn-child', reqId: 'fresh', entry: 'node/engine.cjs' });
      await vi.advanceTimersByTimeAsync(0);
      expect(secondWorker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'fresh', ok: true });
      expect(spawned).toHaveLength(1);
    } finally {
      broker.destroyAll();
      vi.useRealTimers();
    }
  });
  it.each([false, true])('routes autonomous Host tools through the shared gateway and fences install changes: %s', async stale => {
    const ghost = childSpawnGhost();
    ghost.approval = { state: 'approved', revision: 'r1' };
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const result = { content: [{ type: 'text', text: '{"ok":true,"tasks":[]}' }] };
    const hostToolRequest = vi.fn(async (id: string, payload: unknown, current: () => boolean) => {
      expect(id).toBe('node-ghost');
      expect(payload).toMatchObject({ server: 'cindy_helper', tool: 'list_sessions', args: {} });
      expect(current()).toBe(true);
      await gate;
      return result;
    });
    const { broker, worker } = await bootWorker(ghost, undefined, true, hostToolRequest);
    try {
      worker.emitControl({ type: 'host-tool-request', reqId: 'host1', server: 'cindy_helper', tool: 'list_sessions', args: {} });
      await vi.waitFor(() => expect(hostToolRequest).toHaveBeenCalledOnce());
      if (stale) ghost.approval = { state: 'approved', revision: 'r2' };
      finish();
      await vi.waitFor(() => expect(worker.lastOf('node-host-result')).toMatchObject({ reqId: 'host1', ok: true }));
      const reply = worker.lastOf('node-host-result')!;
      if (stale) expect(reply.result).toMatchObject({ isError: true, content: [{ text: '{"ok":false,"errorCode":"PERMISSION_DENIED"}' }] });
      else expect(reply.result).toEqual(result);
    } finally { broker.destroyAll(); }
  });

  it.each(['before', 'during'] as const)('keeps autonomous Host tools usable after a locale change %s dispatch', async phase => {
    const ghost = childSpawnGhost();
    ghost.approval = { state: 'approved', revision: 'r1' };
    ghost.manifest = withGhostResolvedLocale(ghost.manifest, 'en');
    const localize = () => {
      ghost.manifest = { ...withGhostResolvedLocale(ghost.manifest, 'zh-CN'), name: '本地化插件名称' };
    };
    const result = { content: [{ type: 'text', text: '{"ok":true,"tasks":[]}' }] };
    const hostToolRequest = vi.fn(async (_id: string, _payload: unknown, current: () => boolean) => {
      expect(current()).toBe(true);
      if (phase === 'during') localize();
      expect(current()).toBe(true);
      return result;
    });
    const { broker, worker } = await bootWorker(ghost, undefined, true, hostToolRequest);
    try {
      if (phase === 'before') localize();
      worker.emitControl({ type: 'host-tool-request', reqId: 'localized', server: 'cindy_helper', tool: 'list_sessions', args: {} });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(hostToolRequest).toHaveBeenCalledOnce();
      expect(worker.lastOf('node-host-result')).toMatchObject({ reqId: 'localized', result });
      expect(worker.killed).toBe(false);
    } finally { broker.destroyAll(); }
  });

  it.each(['tool', 'network'] as const)('keeps concurrent %s calls alive and resumes idle collection after success and failure', async kind => {
    vi.useFakeTimers();
    const ghost = childSpawnGhost();
    ghost.manifest.node!.idleTimeoutSeconds = 30;
    ghost.approval = { state: 'approved', revision: 'r1' };
    let finish!: () => void, reject!: (error: Error) => void;
    const first = new Promise<void>(resolve => { finish = resolve; });
    const second = new Promise<void>((_resolve, fail) => { reject = fail; });
    const result = { content: [{ type: 'text', text: 'saved' }] };
    const hostToolRequest = vi.fn().mockImplementationOnce(async () => { await first; return result; })
      .mockImplementationOnce(async () => { await second; });
    const { broker, worker } = await bootWorker(ghost, undefined, true,
      kind === 'tool' ? hostToolRequest : undefined, kind === 'network' ? hostToolRequest : undefined);
    try {
      for (const reqId of ['first', 'second'])
        worker.emitControl(kind === 'tool'
          ? { type: 'host-tool-request', reqId, server: 'cindy_helper', tool: 'list_sessions', args: {} }
          : { type: 'network-request', reqId, request: { op: 'fetch', url: 'https://example.com' } });
      expect(hostToolRequest).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(worker.killed).toBe(false);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.lastOf('node-host-result')).toMatchObject({ reqId: 'first', result });
      await vi.advanceTimersByTimeAsync(31_000);
      expect(worker.killed).toBe(false);
      reject(new Error('consent unavailable'));
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.lastOf('node-host-result')).toMatchObject(kind === 'tool'
        ? { reqId: 'second', result: { isError: true } } : { reqId: 'second', ok: false });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(worker.killed).toBe(false);
      expect(worker.lastOf('stdin-end')).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(worker.lastOf('stdin-end')).toBeDefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(worker.killed).toBe(true);
    } finally { broker.destroyAll(); }
  });

  it.each(['tool', 'network'] as const)('reports onActivity at start and settle for autonomous %s requests', async kind => {
    const ghost = childSpawnGhost();
    ghost.approval = { state: 'approved', revision: 'r1' };
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const onActivity = vi.fn();
    const handler = vi.fn(async () => {
      await gate;
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const { broker, worker } = await bootWorker(
      ghost,
      undefined,
      true,
      kind === 'tool' ? handler : undefined,
      kind === 'network' ? handler : undefined,
      onActivity,
    );
    try {
      onActivity.mockClear();
      worker.emitControl(kind === 'tool'
        ? { type: 'host-tool-request', reqId: 'act1', server: 'cindy_helper', tool: 'list_sessions', args: {} }
        : { type: 'network-request', reqId: 'act1', request: { op: 'fetch', url: 'https://example.com' } });
      await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
      expect(broker.hasPendingRequestsFor('node-ghost')).toBe(true);
      expect(onActivity).toHaveBeenCalledTimes(1);
      expect(onActivity).toHaveBeenCalledWith('node-ghost');

      finish();
      await vi.waitFor(() => expect(worker.lastOf('node-host-result')).toMatchObject({ reqId: 'act1', ok: true }));
      expect(broker.hasPendingRequestsFor('node-ghost')).toBe(false);
      expect(onActivity).toHaveBeenCalledTimes(2);
      expect(onActivity).toHaveBeenLastCalledWith('node-ghost');
    } finally { broker.destroyAll(); }
  });

  it('reports a dispatch once after writing the RPC and ignores a rejected request', async () => {
    const ghost = childSpawnGhost();
    const { broker } = await bootWorker(ghost);
    const onDispatched = vi.fn(() => { throw new Error('observer failed'); });
    try {
      await expect(broker.handleRequest('node-ghost', null, { onDispatched }))
        .resolves.toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
      expect(onDispatched).not.toHaveBeenCalled();
      await expect(broker.handleRequest('node-ghost', rpcRequest('liveScreen.input'), { onDispatched }))
        .resolves.toMatchObject({ ok: true });
      expect(onDispatched).toHaveBeenCalledTimes(1);
      expect(onDispatched).toHaveBeenCalledWith(ghost);
    } finally { broker.destroyAll(); }
  });

  it('skips onActivity when handleRequest is called with recordActivity: false', async () => {
    const ghost = childSpawnGhost();
    const onActivity = vi.fn();
    const { broker } = await bootWorker(ghost, undefined, true, undefined, undefined, onActivity);
    try {
      onActivity.mockClear();
      await expect(
        broker.handleRequest('node-ghost', rpcRequest('liveScreen.list'), { recordActivity: false }),
      ).resolves.toMatchObject({ ok: true });
      expect(onActivity).not.toHaveBeenCalled();

      await expect(
        broker.handleRequest('node-ghost', rpcRequest('liveScreen.open')),
      ).resolves.toMatchObject({ ok: true });
      expect(onActivity).toHaveBeenCalledTimes(2);
      expect(onActivity).toHaveBeenCalledWith('node-ghost');
    } finally { broker.destroyAll(); }
  });

  it.each(['plain', 'escaped'] as const)('delivers a legal maximum %s network body through the private channel', async encoding => {
    const ghost = childSpawnGhost();
    ghost.approval = { state: 'approved', revision: 'r1' };
    const body = (encoding === 'escaped' ? '\u0000' : 'x').repeat(256 * 1024);
    const request = vi.fn(async (_id: string, payload: Record<string, unknown>) => ({ ok: true, length: String(payload.body).length }));
    const { broker, worker } = await bootWorker(ghost, undefined, true, undefined, request);
    try {
      worker.emitControl({ type: 'network-request', reqId: 'body', request: { op: 'fetch', url: 'https://example.com', method: 'POST', body } });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(request).toHaveBeenCalledOnce();
      expect(worker.lastOf('node-host-result')).toMatchObject({ reqId: 'body', ok: true, result: { length: body.length } });
    } finally { broker.destroyAll(); }
  });

  it.each([false, true])('binds private network requests to the worker installation: %s', async stale => {
    const ghost = childSpawnGhost();
    ghost.approval = { state: 'approved', revision: 'r1' };
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const request = vi.fn(async (_id: string, payload: Record<string, unknown>) => {
      expect(payload.callId).toBeUndefined();
      await gate;
      return { ok: true, connectionId: 'opaque' };
    });
    const { broker, worker } = await bootWorker(ghost, undefined, true, undefined, request);
    try {
      worker.emitControl({ type: 'network-request', reqId: 'host1', request: { op: 'fetch', url: 'https://example.com', callId: 'forged' } });
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(request).toHaveBeenCalledOnce();
      if (stale) ghost.approval = { state: 'approved', revision: 'r2' };
      finish();
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(worker.lastOf('node-host-result')).toMatchObject({ reqId: 'host1', ok: !stale });
    } finally { broker.destroyAll(); }
  });

  it('delivers an accepted message once after its source worker is normally collected', async () => {
    vi.useFakeTimers();
    const ghost = childSpawnGhost();
    ghost.manifest.node!.idleTimeoutSeconds = 30;
    ghost.manifest.agent = { hostTools: ['control'] };
    ghost.approval = { state: 'approved', revision: 'r1' };
    let running = true;
    const send = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async () => ({ kind: 'session-dispatch', source: 'test', dispatched: true }));
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: send, steerToAgent: async () => {}, abortSession: async () => {},
      isTurnRunning: () => running, isLiveTurnRunning: () => running,
      hasPendingInteraction: () => false, getAgentKind: () => 'codex', getSdkSessionId: async () => 'sdk',
      createUserMessage: vi.fn<AgentInputCoordinatorDeps['createUserMessage']>(),
      touchUserSend: vi.fn<AgentInputCoordinatorDeps['touchUserSend']>(async () => {}), emitProjection: () => {},
    });
    const item: AgentInputQueuedMessage = {
      clientId: 'accepted-host-message', text: 'approved body', persistedContent: 'approved body',
      model: 'model', effort: '', permissionMode: 'auto', workingDir: '/fixture',
      chatMessage: { clientId: 'accepted-host-message', role: 'user', content: 'approved body' },
      createOpts: { agentKind: 'codex', model: 'model', workingDir: '/fixture' },
    };
    const result = { content: [{ type: 'text' as const, text: '{"ok":true,"queued":true}' }] };
    const runtimeResult = { content: [{ type: 'text' as const, text: '{"ok":true,"generation":7,"permission_mode":"ask"}' }] };
    const changeRuntime = vi.fn<(args: unknown) => Promise<typeof runtimeResult>>(async () => runtimeResult);
    const ports: PluginHostToolPorts = {
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), getGhost: () => ghost,
      createRuntime: (server, caller) => ({ describe: name => ({ name, category: 'control' }), close: async () => {},
        call: async (tool, args) => {
          const admission = await authorizePluginHostToolCall({ caller, sessionId: undefined, server: server as 'cindy_helper', tool, args });
          if (!admission.ok || !admission.run) throw Error('missing Host admission');
          return await admission.run(async () => {
            if (tool === 'set_session_runtime') return changeRuntime(args);
            bindTaskActionInput('target', item);
            coordinator.enqueue('target', item);
            return result;
          });
        },
      }),
    };
    const { broker, worker } = await bootWorker(ghost, undefined, true, (id, payload, current) =>
      handlePluginHostToolRequest(id, payload, current, ports));
    try {
      const runtimeArgs = { session_id: 'target', expected_generation: 6, model: 'next', permission_mode: 'ask' };
      worker.emitControl({ type: 'host-tool-request', reqId: 'runtime', server: 'cindy_helper', tool: 'set_session_runtime', args: runtimeArgs });
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.lastOf('node-host-result')).toMatchObject({ reqId: 'runtime', result: runtimeResult });
      expect(changeRuntime).toHaveBeenCalledExactlyOnceWith(runtimeArgs);
      worker.emitControl({ type: 'host-tool-request', reqId: 'queued', server: 'cindy_helper', tool: 'send_to_session', args: { target_session_id: 'target', message: item.text } });
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.lastOf('node-host-result')).toMatchObject({ reqId: 'queued', result });
      expect(send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(worker.lastOf('stdin-end')).toBeDefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(worker.killed).toBe(true);
      running = false;
      coordinator.wakeSession('target', 'source-worker-collected');
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledOnce();
      coordinator.wakeSession('target', 'duplicate-wake');
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledOnce();
    } finally { coordinator.clearSession('target'); broker.destroyAll(); }
  });

  it('未声明 childSpawn:代生请求收到结构化拒绝,不 fork', async () => {
    const { worker, spawned } = await bootWorker(childSpawnGhost(false));
    worker.emitControl({ type: 'spawn-child', reqId: 'r1', entry: 'node/maker.cjs' });
    await vi.waitFor(() => {
      expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'r1', ok: false });
    });
    expect(spawned).toHaveLength(0);
  });

  it('入口未申报 / 帧形状畸形:拒绝或静默丢,不 fork', async () => {
    const { worker, spawned } = await bootWorker(childSpawnGhost());
    worker.emitControl({ type: 'spawn-child', reqId: 'r1', entry: 'node/hack.cjs' });
    await vi.waitFor(() => {
      expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'r1', ok: false });
    });
    worker.emitControl({ type: 'spawn-child', reqId: 'bad id!', entry: 'node/maker.cjs' });
    worker.emitControl('not-an-object');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(spawned).toHaveLength(0);
  });

  it('正道:代生成功回执 childId,双向字节中继 + stdin-end + kill 全通', async () => {
    const { worker, spawned } = await bootWorker(childSpawnGhost());
    worker.emitControl({
      type: 'spawn-child',
      reqId: 'r1',
      entry: 'node/maker.cjs',
      args: ['__maker-proxy'],
    });
    await vi.waitFor(() => {
      expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'r1', ok: true });
    });
    expect(spawned).toHaveLength(1);
    expect(spawned[0].entryPath.replaceAll('\\', '/')).toContain('node/maker.cjs');
    expect(spawned[0].args).toEqual(['__maker-proxy']);
    const childId = worker.lastOf('spawn-child-result')?.childId as string;

    spawned[0].child.stdout.write('hello');
    spawned[0].child.stderr.write('log');
    await vi.waitFor(() => {
      expect(worker.lastOf('child-stdout')).toMatchObject({
        childId,
        b64: Buffer.from('hello').toString('base64'),
      });
      expect(worker.lastOf('child-stderr')).toMatchObject({
        childId,
        b64: Buffer.from('log').toString('base64'),
      });
    });

    const b64 = Buffer.from('{"jsonrpc":"2.0"}\n').toString('base64');
    worker.emitControl({ type: 'child-stdin', childId, b64 });
    expect(spawned[0].child.stdinChunks).toEqual([b64]);
    worker.emitControl({ type: 'child-stdin-end', childId });
    expect(spawned[0].child.controlSent).toEqual([{ type: 'stdin-end' }]);

    worker.emitControl({ type: 'child-kill', childId });
    await vi.waitFor(() => {
      expect(spawned[0].child.killed).toBe(true);
      expect(worker.lastOf('child-exit')).toMatchObject({ childId });
    });
  });

  it.each(['stdout', 'stderr'] as const)('delivers the final %s bytes before reporting child exit once', async last => {
    vi.useFakeTimers();
    const { broker, worker, spawned } = await bootWorker(childSpawnGhost());
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'tail', entry: 'node/maker.cjs' });
      await vi.advanceTimersByTimeAsync(0);
      const child = spawned[0].child;
      const first = last === 'stdout' ? 'stderr' : 'stdout';
      child[first].end('first');
      await vi.advanceTimersByTimeAsync(0);
      child.emit('exit', 17, null);
      await vi.advanceTimersByTimeAsync(100);
      child[last].end(Buffer.from([0, 255, 10]));
      await vi.advanceTimersByTimeAsync(0);
      const childId = worker.lastOf('spawn-child-result')?.childId;
      expect(worker.sentControl.slice(-3)).toEqual([
        { type: 'child-' + first, childId, b64: Buffer.from('first').toString('base64') },
        { type: 'child-' + last, childId, b64: 'AP8K' },
        { type: 'child-exit', childId, code: 17 },
      ]);
      child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(500);
      expect(worker.sentControl.filter(m => m.type === 'child-exit')).toHaveLength(1);
    } finally { broker.destroyAll(); }
  });

  it.each(['stdout', 'stderr'] as const)('forwards the child %s tail after the plugin stops during the worker stop grace', async stream => {
    vi.useFakeTimers();
    const { broker, worker, spawned } = await bootWorker(childSpawnGhost());
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'stop-tail', entry: 'node/maker.cjs' });
      await vi.advanceTimersByTimeAsync(0);
      const child = spawned[0].child;
      const childId = worker.lastOf('spawn-child-result')?.childId;
      broker.stop('node-ghost');
      await vi.advanceTimersByTimeAsync(50);
      child[stream].end('tail');
      child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.lastOf('child-' + stream)).toMatchObject({
        childId,
        b64: Buffer.from('tail').toString('base64'),
      });
      expect(worker.sentControl.filter(m => m.type === 'child-exit')).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(worker.sentControl.filter(m => m.type === 'child-exit')).toEqual([]);
    } finally { broker.destroyAll(); }
  });

  it('flushes both pending child output streams after the plugin stops and reports the exit once', async () => {
    vi.useFakeTimers();
    const { broker, worker, spawned } = await bootWorker(childSpawnGhost());
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'drain-stop', entry: 'node/maker.cjs' });
      await vi.advanceTimersByTimeAsync(0);
      const child = spawned[0].child;
      const childId = worker.lastOf('spawn-child-result')?.childId;
      child.emit('exit', 7, null);
      broker.stop('node-ghost');
      const exitMessages = () => worker.sentControl.filter(m => m.type === 'child-exit');
      expect(exitMessages()).toEqual([{ type: 'child-exit', childId, code: 7 }]);
      const stdinEndIndex = worker.sentControl.findIndex(m => m.type === 'stdin-end');
      expect(stdinEndIndex).toBeGreaterThan(worker.sentControl.indexOf(exitMessages()[0]));
      child.stdout.end('out-tail');
      child.stderr.end('err-tail');
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.lastOf('child-stdout')).toMatchObject({
        childId,
        b64: Buffer.from('out-tail').toString('base64'),
      });
      expect(worker.lastOf('child-stderr')).toMatchObject({
        childId,
        b64: Buffer.from('err-tail').toString('base64'),
      });
      expect(exitMessages()).toEqual([{ type: 'child-exit', childId, code: 7 }]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(exitMessages()).toEqual([{ type: 'child-exit', childId, code: 7 }]);
      expect(worker.lastOf('child-stdout')).toMatchObject({
        childId,
        b64: Buffer.from('out-tail').toString('base64'),
      });
      expect(worker.lastOf('child-stderr')).toMatchObject({
        childId,
        b64: Buffer.from('err-tail').toString('base64'),
      });
    } finally { broker.destroyAll(); }
  });

  it('bounds the wait for inherited pipes and ignores data after the deadline', async () => {
    vi.useFakeTimers();
    const { broker, worker, spawned } = await bootWorker(childSpawnGhost());
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'pipe', entry: 'node/maker.cjs' });
      await vi.advanceTimersByTimeAsync(0);
      const child = spawned[0].child;
      child.emit('exit', 0, null);
      child.stdout.end('done');
      await vi.advanceTimersByTimeAsync(499);
      expect(worker.lastOf('child-exit')).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(worker.lastOf('child-exit')).toMatchObject({ code: 0 });
      child.stderr.end('late');
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.lastOf('child-stderr')).toBeUndefined();
      expect(worker.sentControl.filter(m => m.type === 'child-exit')).toHaveLength(1);
    } finally { broker.destroyAll(); }
  });

  it.each(['timeout', 'ended', 'disable', 'destroy'] as const)('cleans up both child output waits on %s', async mode => {
    vi.useFakeTimers();
    const ghost = childSpawnGhost();
    ghost.manifest.node!.lifecycle = 'resident';
    const { broker, worker, spawned } = await bootWorker(ghost);
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'drain', entry: 'node/maker.cjs' });
      await vi.advanceTimersByTimeAsync(0);
      const child = spawned[0].child;
      const childId = worker.lastOf('spawn-child-result')?.childId;
      const streams = [child.stdout, child.stderr];
      const otherListener = vi.fn();
      for (const stream of streams) stream.on('end', otherListener);
      const ends = () => streams.map(stream => stream.listeners('end'));
      const before = ends();
      const timers = vi.getTimerCount();
      child.emit('exit', 7, null);
      expect(ends().map(list => list.length)).toEqual(before.map(list => list.length + 1));
      expect(vi.getTimerCount()).toBe(timers + 1);
      await vi.advanceTimersByTimeAsync(mode === 'timeout' ? 499 : 100);
      expect(worker.lastOf('child-exit')).toBeUndefined();
      if (mode === 'ended') for (const stream of streams) stream.end();
      if (mode === 'disable') broker.stop('node-ghost');
      if (mode === 'destroy') broker.destroyAll();
      await vi.advanceTimersByTimeAsync(mode === 'timeout' ? 1 : 0);
      expect(ends()).toEqual(before);
      expect(vi.getTimerCount()).toBe(timers + (mode === 'disable' ? 2 : mode === 'destroy' ? 1 : 0));
      if (mode !== 'ended') {
        for (const stream of streams) {
          expect(stream.destroyed).toBe(false);
          expect(stream.readableFlowing).toBe(true);
          stream.end('late');
        }
      }
      await vi.advanceTimersByTimeAsync(501);
      expect(otherListener).toHaveBeenCalledTimes(2);
      if (mode === 'disable' || mode === 'destroy') {
        expect(worker.lastOf('child-stdout')).toMatchObject({
          childId,
          b64: Buffer.from('late').toString('base64'),
        });
        expect(worker.lastOf('child-stderr')).toMatchObject({
          childId,
          b64: Buffer.from('late').toString('base64'),
        });
      } else {
        expect(worker.lastOf('child-stdout')).toBeUndefined();
        expect(worker.lastOf('child-stderr')).toBeUndefined();
      }
      const exits = worker.sentControl.filter(message => message.type === 'child-exit');
      expect(exits.map(message => message.code)).toEqual([7]);
    } finally { broker.destroyAll(); }
  });

  it.each(['kill', 'disable', 'destroy', 'spawn error'] as const)('preserves child shutdown on %s', async mode => {
    vi.useFakeTimers();
    const { broker, worker, spawned } = await bootWorker(childSpawnGhost(), undefined, mode !== 'spawn error');
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'stop', entry: 'node/maker.cjs' });
      await vi.advanceTimersByTimeAsync(0);
      const child = spawned[0].child;
      const childId = worker.lastOf('spawn-child-result')?.childId;
      if (mode === 'spawn error') child.emit('error', new Error('spawn failed'));
      if (mode === 'kill') worker.emitControl({ type: 'child-kill', childId });
      if (mode === 'disable') broker.stop('node-ghost');
      if (mode === 'destroy') broker.destroyAll();
      await vi.advanceTimersByTimeAsync(0);
      child.stdout.end();
      child.stderr.end();
      await vi.advanceTimersByTimeAsync(501);
      expect(child.killed).toBe(true);
      expect(worker.lastOf('spawn-child-result')).toMatchObject({ ok: mode !== 'spawn error' });
      expect(worker.sentControl.filter(m => m.type === 'child-exit')).toEqual(
        mode === 'kill' ? [{ type: 'child-exit', childId, code: null }] : [],
      );
    } finally { broker.destroyAll(); }
  });

  it('10189 reclaims a missing exit on the next spawn and before stop snapshot', async () => {
    const natives: FakeUtilityProcess[] = [];
    const signalSpies: Array<ReturnType<typeof vi.fn>> = [];
    const dead = new Set<number>();
    const { broker, worker, spawned } = await bootWorker(childSpawnGhost(), () => {
      const native = new FakeUtilityProcess();
      native.pid = 8000 + natives.length;
      natives.push(native);
      native.kill.mockImplementation(() => { queueMicrotask(() => native.emit('exit', 0)); return true; });
      const signalSpy = vi.fn((pid: number) => {
        if (dead.has(pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        queueMicrotask(() => native.emit('exit', 0));
      });
      signalSpies.push(signalSpy);
      const proc = adaptPluginNodeProcess(native, true, pid => {
        if (dead.has(pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      }, signalSpy);
      queueMicrotask(() => native.emit('message', { type: 'ready' }));
      return proc as unknown as FakeRawChild;
    }, false);
    try {
      for (let i = 0; i < 4; i++) worker.emitControl({ type: 'spawn-child', reqId: `r${i}`, entry: 'node/maker.cjs' });
      await vi.waitFor(() => expect(worker.sentControl.filter(m => m.type === 'spawn-child-result' && m.ok)).toHaveLength(4));
      worker.emitControl({ type: 'spawn-child', reqId: 'full', entry: 'node/maker.cjs' });
      expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'full', ok: false });
      dead.add(8000);
      worker.emitControl({ type: 'spawn-child', reqId: 'recovered', entry: 'node/maker.cjs' });
      await vi.waitFor(() => expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'recovered', ok: true }));
      expect(spawned).toHaveLength(5);
      await Promise.all([natives[0].stdout, natives[0].stderr].map(stream => new Promise<void>(resolve => {
        stream.once('end', resolve);
        stream.end();
      })));
      natives[0].emit('exit', 1);
      natives[0].emit('error', 'late', 'channel');
      expect(worker.sentControl.filter(m => m.type === 'child-exit')).toHaveLength(1);
      dead.add(8001);
      await broker.stopAndWait('node-ghost');
      expect(natives[0].kill).not.toHaveBeenCalled();
      expect(natives[1].kill).not.toHaveBeenCalled();
      expect(signalSpies[0]).not.toHaveBeenCalled();
      expect(signalSpies[1]).not.toHaveBeenCalled();
    } finally { broker.destroyAll(); }
  });

  it('10189 rejects a child that exits in the ready turn without retaining quota', async () => {
    let attempt = 0;
    const { broker, worker, spawned } = await bootWorker(childSpawnGhost(), () => {
      const child = new FakeRawChild();
      const exits = attempt++ === 0;
      queueMicrotask(() => { child.emit('spawn'); if (exits) child.emit('exit', 0); });
      return child;
    }, false);
    try {
      worker.emitControl({ type: 'spawn-child', reqId: 'race', entry: 'node/maker.cjs' });
      await vi.waitFor(() => expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'race', ok: false }));
      for (let i = 0; i < 4; i++) worker.emitControl({ type: 'spawn-child', reqId: `next${i}`, entry: 'node/maker.cjs' });
      await vi.waitFor(() => expect(worker.sentControl.filter(m => m.type === 'spawn-child-result' && m.ok)).toHaveLength(4));
      expect(spawned).toHaveLength(5);
      expect(spawned[0].child.killed).toBe(false);
      await broker.stopAndWait('node-ghost');
    } finally { broker.destroyAll(); }
  });

  it('数量顶:同插件同时在世子进程超 4 个即拒', async () => {
    const { worker, spawned } = await bootWorker(childSpawnGhost());
    for (let i = 1; i <= 5; i += 1) {
      worker.emitControl({ type: 'spawn-child', reqId: `r${i}`, entry: 'node/maker.cjs' });
    }
    await vi.waitFor(() => {
      expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'r5', ok: false });
    });
    expect(spawned).toHaveLength(4);
  });

  it('级联生死:stop 插件时子进程一并收掉;有子进程在世时不空闲回收', async () => {
    vi.useFakeTimers();
    const { broker, worker, spawned } = await bootWorker(childSpawnGhost());
    worker.emitControl({ type: 'spawn-child', reqId: 'r1', entry: 'node/maker.cjs' });
    await vi.runAllTicks();
    expect(spawned).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(worker.killed).toBe(false);
    broker.stop('node-ghost');
    expect(spawned[0].child.killed).toBe(true);
    expect(worker.lastOf('stdin-end')).toBeDefined();
    expect(worker.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(worker.killed).toBe(true);
  });

  it('stopAndWait 等待尚未触发 spawn 的已 fork 子进程退出', async () => {
    const startingChild = new FakeRawChild();
    const { broker, worker, spawned } = await bootWorker(
      childSpawnGhost(),
      () => startingChild,
      false,
    );
    worker.emitControl({ type: 'spawn-child', reqId: 'r1', entry: 'node/maker.cjs' });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));

    let settled = false;
    const stopping = broker.stopAndWait('node-ghost').then(() => {
      settled = true;
    });
    expect(startingChild.killed).toBe(true);
    expect(settled).toBe(false);

    await stopping;
    expect(settled).toBe(true);
  });

  it('正式子进程 error 后仍保留记账，直到真实 exit 或有界失败', async () => {
    vi.useFakeTimers();
    const { broker, worker, spawned } = await bootWorker(childSpawnGhost());
    worker.emitControl({ type: 'spawn-child', reqId: 'r1', entry: 'node/maker.cjs' });
    await vi.waitFor(() => {
      expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'r1', ok: true });
    });
    const child = spawned[0].child;
    const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
      child.killed = true;
      return true;
    });

    child.emit('error', new Error('child transport broke'));
    expect(kill).toHaveBeenCalledWith('SIGTERM');

    let settled = false;
    const stopPromise = broker.stopAndWait('node-ghost').finally(() => { settled = true; });
    const stopping = expect(stopPromise).rejects.toThrow(
      '插件 Node 进程停止超时',
    );
    await vi.advanceTimersByTimeAsync(2_500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    await stopping;
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('父 worker 退出后仍等待尚未真实退出的子进程', async () => {
    vi.useFakeTimers();
    const { broker, worker, spawned } = await bootWorker(childSpawnGhost());
    worker.emitControl({ type: 'spawn-child', reqId: 'r1', entry: 'node/maker.cjs' });
    await vi.waitFor(() => {
      expect(worker.lastOf('spawn-child-result')).toMatchObject({ reqId: 'r1', ok: true });
    });
    const child = spawned[0].child;
    const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
      child.killed = true;
      return true;
    });

    worker.emit('exit', 1, null);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    let settled = false;
    const stopPromise = broker.stopAndWait('node-ghost').finally(() => { settled = true; });
    const stopping = expect(stopPromise).rejects.toThrow(
      '插件 Node 进程停止超时',
    );
    await vi.advanceTimersByTimeAsync(2_500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    await stopping;
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('启动中子进程报错时仍保留停止后的 SIGKILL 兜底', async () => {
    vi.useFakeTimers();
    const startingChild = new FakeRawChild();
    const kill = vi.spyOn(startingChild, 'kill').mockImplementation(() => {
      startingChild.killed = true;
      return true;
    });
    const { broker, worker, spawned } = await bootWorker(
      childSpawnGhost(),
      () => startingChild,
      false,
    );
    worker.emitControl({ type: 'spawn-child', reqId: 'r1', entry: 'node/maker.cjs' });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));

    const stopping = expect(broker.stopAndWait('node-ghost')).rejects.toThrow(
      '插件 Node 进程停止失败',
    );
    startingChild.emit('error', new Error('child transport broke'));
    await vi.advanceTimersByTimeAsync(3_000);
    await stopping;

    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('非停止状态的启动错误也会强杀并保留记账直到 exit', async () => {
    vi.useFakeTimers();
    const startingChild = new FakeRawChild();
    const kill = vi.spyOn(startingChild, 'kill').mockImplementation(() => {
      startingChild.killed = true;
      return true;
    });
    const { broker, worker, spawned } = await bootWorker(
      childSpawnGhost(),
      () => startingChild,
      false,
    );
    worker.emitControl({ type: 'spawn-child', reqId: 'r1', entry: 'node/maker.cjs' });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));

    startingChild.emit('error', new Error('child transport broke'));
    await vi.waitFor(() => expect(kill).toHaveBeenCalledWith('SIGKILL'));

    let settled = false;
    const stopPromise = broker.stopAndWait('node-ghost').finally(() => { settled = true; });
    const stopping = expect(stopPromise).rejects.toThrow(
      '插件 Node 进程停止超时',
    );
    await vi.advanceTimersByTimeAsync(2_500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    await stopping;
  });
});

describe('nodeRuntimeBroker · 任务执行引擎进程(harnesses)', () => {
  class FakeHarnessProcess extends EventEmitter {
    stdin = { destroyed: false, write: vi.fn((_chunk: string) => true) };
    stdout = new PassThrough();
    stderr = new PassThrough();
    pid = 4321;
    killed = false;
    kill(signal?: NodeJS.Signals): boolean {
      this.killed = true;
      queueMicrotask(() => this.emit('exit', null, signal ?? 'SIGTERM'));
      return true;
    }
  }

  function harnessGhost(patch: (ghost: InstalledGhost) => void = () => {}): InstalledGhost {
    const ghost = fakeGhost();
    ghost.manifest.schemaVersion = 3;
    ghost.manifest.node = { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', entries: ['node/engine.cjs'] };
    ghost.manifest.harnesses = [{ id: 'dsh', name: 'DSH', protocol: 'acp', entry: 'node/engine.cjs' }];
    ghost.approval = { state: 'approved', revision: 'r1' };
    ghost.approvedHarnesses = ['dsh'];
    patch(ghost);
    return ghost;
  }

  function setupHarness(ghost: InstalledGhost, autoSpawn = true, startBlockedReason?: GhostNodeRuntimeBrokerDeps['startBlockedReason']) {
    const spawned: Array<{ entryPath: string; cwd: string; args: string[]; proc: FakeHarnessProcess; inheritEnv?: boolean; overrideEnv?: Readonly<Record<string, string>> }> = [];
    const warn = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      startBlockedReason,
      spawnProcess: () => { throw new Error('worker must not start'); },
      spawnChildProcess: (entryPath, cwd, _ghostId, args, inheritEnv, _harnessProxy, _resolveExtraEnv, overrideEnv) => {
        const proc = new FakeHarnessProcess();
        spawned.push({ entryPath, cwd, args, proc, inheritEnv, overrideEnv });
        if (autoSpawn) queueMicrotask(() => proc.emit('spawn'));
        return proc as unknown as NodeWorkerProcess;
      },
      log: { info: vi.fn(), warn },
    });
    return { broker, spawned, warn };
  }

  it('counts a task engine for maintenance while it starts or stops, but not while its started session waits between turns', async () => {
    const { broker, spawned } = setupHarness(harnessGhost(), false);
    try {
      expect(broker.maintenanceActiveCount()).toBe(0);
      const starting = broker.spawnHarness('node-ghost', 'dsh');
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      expect(broker.maintenanceActiveCount()).toBe(1);
      spawned[0]!.proc.emit('spawn');
      await starting;
      expect(broker.maintenanceActiveCount()).toBe(0);
      spawned[0]!.proc.kill = () => true;
      broker.stop('node-ghost');
      expect(broker.maintenanceActiveCount()).toBe(1);
      spawned[0]!.proc.emit('exit', 0, null);
      expect(broker.maintenanceActiveCount()).toBe(0);
    } finally { broker.destroyAll(); }
  });

  it.each(['retiring', 'unknown'] as const)('reports %s admission as stopped before allocating harness resources', async state => {
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'anonymous', revision: 'r1' }),
      invalidate() {}, revoke: async () => { if (state === 'unknown') throw new Error('revocation failed'); } });
    gate.admit('node-ghost');
    const operation = gate.begin('node-ghost');
    const retirement = gate.retire('node-ghost').catch(() => {});
    if (state === 'unknown') await retirement;
    const spawnChildProcess = vi.fn();
    const prepareLocalHarnessProxy = vi.fn();
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => harnessGhost(),
      startBlockedReason: id => gate.admit(id), spawnChildProcess, prepareLocalHarnessProxy });
    try {
      await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toMatchObject({
        name: 'AgentStartupStoppedError', cause: { message: 'PLUGIN_LIFECYCLE_INVALIDATED' },
      });
      await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toBeInstanceOf(AgentStartupStoppedError);
      expect(prepareLocalHarnessProxy).not.toHaveBeenCalled();
      expect(spawnChildProcess).not.toHaveBeenCalled();
      expect(broker.listHarnessProcessPids()).toEqual([]);
    } finally { operation.release(); await retirement; broker.destroyAll(); }
  });

  it.each([
    'admission-held',
    'identity-missing',
    'retirement-in-progress',
    'retirement-failed',
    'identity-mismatch',
  ] as const)('logs a fixed stage and reason code when harness admission is blocked: %s', async scenario => {
    const warn = vi.fn();
    const spawnChildProcess = vi.fn();
    let identity: { owner: string; revision: string } | null = { owner: 'anonymous', revision: 'r1' };
    let releaseHold: (() => void) | undefined;
    let finishRevoke: (() => void) | undefined;
    let retirement: Promise<void> | undefined;
    const gate = new PluginRetirement({
      identity: () => identity,
      invalidate() {},
      revoke: async () => {
        if (scenario === 'retirement-in-progress') {
          await new Promise<void>(resolve => { finishRevoke = resolve; });
        }
        if (scenario === 'retirement-failed') throw new Error('revocation failed');
      },
      log: { warn },
    });
    if (scenario === 'admission-held') releaseHold = gate.holdAdmission('node-ghost');
    if (scenario === 'identity-missing') identity = null;
    if (scenario === 'retirement-in-progress' || scenario === 'retirement-failed') {
      gate.admit('node-ghost');
      retirement = gate.retire('node-ghost').catch(() => {});
      if (scenario === 'retirement-failed') await retirement;
    }
    if (scenario === 'identity-mismatch') {
      gate.admit('node-ghost');
      identity = { owner: 'anonymous', revision: 'r2' };
    }
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => harnessGhost(),
      startBlockedReason: id => gate.admit(id),
      spawnChildProcess,
      log: { info: vi.fn(), warn },
    });
    try {
      const failure = await broker.spawnHarness('node-ghost', 'dsh').catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AgentStartupStoppedError);
      expect(failure).toMatchObject({
        name: 'AgentStartupStoppedError',
        cause: { message: 'PLUGIN_LIFECYCLE_INVALIDATED' },
      });
      expect(spawnChildProcess).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('plugin lifecycle admission rejected', {
        stage: 'plugin-admission',
        reason: scenario,
      });
      const fields = warn.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(Object.keys(fields).sort()).toEqual(['reason', 'stage']);
      expect(Object.values(fields).every(value => typeof value === 'string')).toBe(true);
    } finally {
      releaseHold?.();
      finishRevoke?.();
      await retirement;
      broker.destroyAll();
    }
  });

  it('classifies a retirement timeout as retirement-failed when admission is blocked later', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const spawnChildProcess = vi.fn();
    const gate = new PluginRetirement({
      identity: () => ({ owner: 'anonymous', revision: 'r1' }),
      invalidate() {},
      revoke: () => new Promise<void>(() => {}),
      timeoutMs: 100,
      log: { warn },
    });
    gate.admit('node-ghost');
    const retirement = gate.retire('node-ghost');
    const timedOut = expect(retirement).rejects.toThrow('PLUGIN_RETIREMENT_TIMEOUT');
    await vi.advanceTimersByTimeAsync(100);
    await timedOut;
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => harnessGhost(),
      startBlockedReason: id => gate.admit(id),
      spawnChildProcess,
      log: { info: vi.fn(), warn },
    });
    try {
      const failure = await broker.spawnHarness('node-ghost', 'dsh').catch((error: unknown) => error);
      expect(failure).toMatchObject({
        name: 'AgentStartupStoppedError',
        cause: { message: 'PLUGIN_LIFECYCLE_INVALIDATED' },
      });
      expect(spawnChildProcess).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('plugin lifecycle admission rejected', {
        stage: 'plugin-admission',
        reason: 'retirement-failed',
      });
    } finally {
      broker.destroyAll();
      vi.useRealTimers();
    }
  });

  it.each(['before-start', 'starting', 'running', 'exited'] as const)(
    'preserves harness admission across browser idle sweeps while %s but still retires explicit stops',
    async stage => {
      const ghost = harnessGhost();
      const { broker, spawned } = setupHarness(ghost, stage !== 'starting');
      let now = 1_000_000;
      const gate = new PluginRetirement({
        log: { warn() {} },
        identity: () => ({ owner: 'anonymous', revision: 'r1' }),
        invalidate() {},
        revoke: async id => { runtime.stop(id); await broker.stopAndWait(id); },
      });
      const runtime = new GhostRuntime({
        adapter: { create: () => ({ load: async () => {}, destroy() {}, crashForTest() {}, onGone() {} }) },
        startBlockedReason: id => gate.admit(id),
        onStateChanged: (id, state) => {
          reaper.onRuntimeStateChanged(id, state);
        },
      });
      const reaper = new GhostIdleReaper({
        listRuntimeStates: () => runtime.listStates(), getGhost: () => ghost,
        stopRuntime: id => runtime.stop(id), isEventSubscribed: () => false,
        hasActivePanel: () => false, isBusy: id => broker.hasPendingRequestsFor(id),
        getLastActivityAt: () => null, now: () => now,
      });
      let starting: Promise<NodeWorkerProcess> | undefined;
      try {
        await expect(runtime.spawn(ghost)).resolves.toMatchObject({ ok: true });
        if (stage !== 'before-start') {
          starting = broker.spawnHarness('node-ghost', 'dsh');
          void starting.catch(() => {});
          if (stage !== 'starting') await starting;
          if (stage === 'exited') spawned[0]!.proc.emit('exit', 0, null);
        }
        expect(broker.hasPendingRequestsFor('node-ghost')).toBe(false);
        for (let sweep = 0; sweep < 2; sweep++) {
          now += 6 * 60_000;
          expect(reaper.sweep()).toEqual(sweep === 0 ? ['node-ghost'] : []);
          expect(runtime.stateOf('node-ghost')).toBe('off');
          expect(gate.admit('node-ghost')).toBeNull();
          expect(spawned.every(({ proc }) => !proc.killed)).toBe(true);
        }
        if (stage === 'starting') {
          spawned[0]!.proc.emit('spawn');
          await starting;
        }
        const next = broker.spawnHarness('node-ghost', 'dsh');
        if (stage === 'starting') spawned.at(-1)!.proc.emit('spawn');
        await next;
        expect(broker.harnessProcessCount('node-ghost')).toBeGreaterThan(0);
        await gate.retire('node-ghost');
        expect(runtime.stateOf('node-ghost')).toBe('off');
        expect(broker.harnessProcessCount('node-ghost')).toBe(0);
        await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toBeInstanceOf(AgentStartupStoppedError);
      } finally { reaper.dispose(); broker.destroyAll(); }
    },
  );

  it('seals a harness whose proxy preparation completed just before retirement queued process revocation', async () => {
    let release!: () => void;
    const prepared = new Promise<undefined>(resolve => { release = () => resolve(undefined); });
    const spawn = vi.fn(() => { throw Error('old generation must not spawn'); });
    const ghost = harnessGhost();
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost,
      startBlockedReason: id => gate.admit(id), prepareLocalHarnessProxy: () => prepared,
      spawnChildProcess: spawn });
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'anonymous', revision: 'r1' }),
      invalidate() {}, revoke: id => broker.stopAndWait(id) });
    try {
      const starting = broker.spawnHarness('node-ghost', 'dsh');
      const rejected = expect(starting).rejects.toThrow('The plugin changed while the task engine was starting');
      release();
      const stopped = gate.retire('node-ghost');
      await rejected; await stopped;
      expect(spawn).not.toHaveBeenCalled();
    } finally { broker.destroyAll(); }
  });

  it('retirement waits for the real broker stop path and an accepted host operation together', async () => {
    const { broker, spawned } = setupHarness(harnessGhost());
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'anonymous', revision: 'r1' }),
      invalidate() {}, revoke: id => broker.stopAndWait(id, 'plugin-update') });
    gate.admit('node-ghost');
    try {
      await broker.spawnHarness('node-ghost', 'dsh');
      const proc = spawned[0]!.proc;
      vi.spyOn(proc, 'kill').mockImplementation(() => true);
      const write = gate.begin('node-ghost');
      const stopped = gate.retire('node-ghost');
      await Promise.resolve(); await Promise.resolve();
      expect(gate.admit('node-ghost')).not.toBeNull();
      expect(broker.getDiagnosticsSnapshot().byGhost['node-ghost']?.stopped).toBe(true);
      proc.emit('exit', 0, null);
      write.release(); await stopped;
    } finally { broker.destroyAll(); }
  });

  it.each(['exit-first', 'operation-first', 'release-last', 'superseded', 'process-error', 'deadline',
    'owner', 'approval', 'disabled', 'second-retirement', 'account-teardown'] as const)(
    'settles a local update timeout against the original process and operation: %s', async scenario => {
      vi.useFakeTimers();
      const id = 'node-ghost';
      let identity = { owner: 'account', revision: 'approved' };
      let enabled = true;
      const gate: PluginRetirement = new PluginRetirement({ log: { warn() {} }, identity: () => identity, invalidate() {},
        revoke: (key, reason, wait) => broker.stopAndWait(key, reason, wait) });
      const { broker, spawned } = setupHarness(harnessGhost(), true, key => gate.admit(key));
      await broker.spawnHarness(id, 'dsh');
      const old = gate.begin(id);
      const release = gate.holdAdmission(id);
      const mutation = Promise.withResolvers<void>();
      const resume = vi.fn(() => broker.resumeHarnesses(id));
      try {
        const proc = spawned[0]!.proc;
        vi.spyOn(proc, 'kill').mockReturnValue(true);
        const update = gate.retireForLocalUpdate(id, () => enabled, mutation.promise, resume)!;
        const failure = expect(update).rejects.toThrow('停止超时');
        await vi.advanceTimersByTimeAsync(3000);
        await failure;
        expect(old.generationCurrent()).toBe(false);
        if (scenario !== 'release-last') { release(); mutation.resolve(); }
        if (scenario === 'superseded') broker.stop(id);
        if (scenario === 'second-retirement') void gate.retire(id).catch(() => {});
        const accountClosed = scenario === 'account-teardown'
          ? expect(gate.retireAllForAccountBoundary()).rejects.toThrow('PLUGIN_ACCOUNT_RETIREMENT_FAILED') : undefined;
        if (scenario === 'owner') identity = { ...identity, owner: 'other' };
        if (scenario === 'approval') identity = { ...identity, revision: 'replaced' };
        if (scenario === 'disabled') enabled = false;
        if (scenario === 'process-error') proc.emit('error', new Error('exit unknown'));
        if (scenario === 'deadline') await vi.advanceTimersByTimeAsync(12_000);
        if (scenario === 'operation-first') old.release();
        else proc.emit('exit', 0, null);
        await vi.advanceTimersByTimeAsync(0);
        expect(gate.admit(id)).not.toBeNull();
        expect(resume).not.toHaveBeenCalled();
        if (scenario === 'operation-first') proc.emit('exit', 0, null);
        else old.release();
        if (scenario === 'release-last') {
          await vi.advanceTimersByTimeAsync(0);
          expect(gate.admit(id)).not.toBeNull();
          expect(resume).not.toHaveBeenCalled();
          release();
          mutation.resolve();
        }
        await vi.advanceTimersByTimeAsync(0);
        if (['exit-first', 'operation-first', 'release-last'].includes(scenario)) {
          expect(resume).toHaveBeenCalledOnce();
          await expect(broker.spawnHarness(id, 'dsh')).resolves.toBeDefined();
          const fresh = gate.begin(id);
          expect(fresh.current()).toBe(true);
          fresh.release();
          await gate.retire(id);
        } else {
          expect(resume).not.toHaveBeenCalled();
          expect(gate.admit(id)).not.toBeNull();
        }
        expect(old.generationCurrent()).toBe(false);
        await accountClosed;
      } finally { old.release(); release(); mutation.resolve(); broker.destroyAll(); vi.useRealTimers(); }
    });

  it.each(['absent-at-timeout', 'absent-after-timeout', 'unknown'] as const)(
    'reconciles a missing utility exit only on confirmed OS absence: %s', async scenario => {
      vi.useFakeTimers();
      let gone = false;
      const child = new FakeUtilityProcess();
      const probe = vi.fn(() => {
        if (gone) throw Object.assign(new Error('absent'), { code: 'ESRCH' });
        if (scenario === 'unknown') throw Object.assign(new Error('unknown'), { code: 'EPERM' });
      });
      const broker = new GhostNodeRuntimeBroker({ getGhost: () => harnessGhost(),
        spawnChildProcess: () => {
          const proc = adaptPluginNodeProcess(child, true, probe, () => true);
          queueMicrotask(() => child.emit('message', { type: 'ready' }));
          return proc;
        } });
      const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'test', revision: 'r1' }), invalidate() {},
        revoke: (id, reason, wait) => broker.stopAndWait(id, reason, wait) });
      const id = 'node-ghost';
      const resume = vi.fn();
      try {
        await broker.spawnHarness(id, 'dsh');
        const old = gate.begin(id);
        const failure = expect(gate.retireForLocalUpdate(id, () => true, Promise.resolve(), resume)).rejects.toThrow('停止超时');
        await vi.advanceTimersByTimeAsync(2_999);
        gone = scenario === 'absent-at-timeout';
        await vi.advanceTimersByTimeAsync(1);
        await failure;
        expect(resume).not.toHaveBeenCalled();
        old.release();
        gone = scenario !== 'unknown';
        await vi.advanceTimersByTimeAsync(12_001);
        expect(gate.admit(id) === null).toBe(gone);
        expect(resume).toHaveBeenCalledTimes(gone ? 1 : 0);
        expect(old.generationCurrent()).toBe(false);
        const probes = probe.mock.calls.length;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(probe).toHaveBeenCalledTimes(probes);
      } finally { child.emit('exit', 0); broker.destroyAll(); vi.useRealTimers(); }
    });

  async function verifySystemRoutes(proxyUrl: string): Promise<void> {
    const upstream = http.createServer();
    const direct = http.createServer();
    const directConnection = vi.fn();
    direct.on('connection', socket => {
      directConnection();
      socket.on('error', () => socket.destroy());
    });
    const targets: string[] = [];
    upstream.on('connect', (req, socket) => {
      targets.push(req.url!);
      socket.end('HTTP/1.1 200 OK\r\n\r\n');
    });
    const connect = (authority: string) => new Promise<number | undefined>((resolve, reject) => {
      const req = http.request(proxyUrl, { method: 'CONNECT', path: authority });
      req.once('connect', (response, socket) => {
        socket.destroy();
        resolve(response.statusCode);
      }).once('error', reject).end();
    });
    const saved = Object.getOwnPropertyDescriptor(session.defaultSession, 'resolveProxy');
    try {
      for (const server of [upstream, direct]) {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      }
      const upstreamPort = (upstream.address() as AddressInfo).port;
      const directPort = (direct.address() as AddressInfo).port;
      const resolveProxy = vi.fn(async (url: string) =>
        url === 'https://acp-fixture.invalid/' ? `PROXY 127.0.0.1:${upstreamPort}` : 'DIRECT');
      Object.defineProperty(session.defaultSession, 'resolveProxy', { configurable: true, value: resolveProxy });
      expect(await connect(`127.0.0.1:${directPort}`)).toBe(200);
      expect(await connect('acp-fixture.invalid:443')).toBe(200);
      expect(directConnection).toHaveBeenCalledTimes(1);
      expect(targets).toEqual(['acp-fixture.invalid:443']);
      expect(resolveProxy.mock.calls.flat()).toEqual([`https://127.0.0.1:${directPort}/`, 'https://acp-fixture.invalid/']);
    } finally {
      if (saved) Object.defineProperty(session.defaultSession, 'resolveProxy', saved);
      else Reflect.deleteProperty(session.defaultSession, 'resolveProxy');
      resetOutboundProxyResolverStateForTest();
      await closeCliProxyBridge();
      for (const server of [upstream, direct]) {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  }

  it.each(['system', 'stale-bridge', 'explicit', 'remote'] as const)('selects the ACP child HTTPS proxy for %s', async mode => {
    const original = process.env;
    process.env = { ...original };
    for (const key of ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'CINDY_CLI_PROXY_BRIDGE_URL']) {
      delete process.env[key];
    }
    process.env.no_proxy = 'intranet.test';
    if (mode === 'explicit') process.env.https_proxy = 'http://explicit.test:8080';
    if (mode === 'stale-bridge') {
      process.env.HTTPS_PROXY = 'http://127.0.0.1:54620';
      process.env.https_proxy = 'http://127.0.0.1:54620';
      process.env.CINDY_CLI_PROXY_BRIDGE_URL = 'http://127.0.0.1:54620';
    }
    const child = new FakeUtilityProcess();
    child.pid = undefined;
    const fork = vi.spyOn(utilityProcess, 'fork').mockImplementation(() => {
      queueMicrotask(() => child.emit('message', { type: 'ready' }));
      return child as never;
    });
    const ghost = harnessGhost();
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost });
    try {
      await broker.spawnHarness('node-ghost', 'dsh', { remoteWorkspace: mode === 'remote' });
      const env = fork.mock.calls[0][2]!.env as NodeJS.ProcessEnv;
      if (mode === 'system' || mode === 'stale-bridge') {
        expect(env.HTTPS_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(env.https_proxy).toBe(env.HTTPS_PROXY);
        expect(env.CINDY_CLI_PROXY_BRIDGE_URL).toBe(env.HTTPS_PROXY);
        if (mode === 'stale-bridge') expect(env.HTTPS_PROXY).not.toBe('http://127.0.0.1:54620');
        await verifySystemRoutes(env.HTTPS_PROXY!);
        expect(env.NO_PROXY?.split(',')).toEqual(expect.arrayContaining(['intranet.test', '127.0.0.1', '::1']));
      } else {
        expect(env.https_proxy).toBe(mode === 'explicit' ? 'http://explicit.test:8080' : undefined);
        expect(env.HTTPS_PROXY).toBeUndefined();
        expect(env.CINDY_CLI_PROXY_BRIDGE_URL).toBeUndefined();
      }
      expect(env.HTTP_PROXY ?? env.http_proxy).toBeUndefined();
    } finally {
      child.emit('exit', 0);
      broker.destroyAll();
      fork.mockRestore();
      process.env = original;
      await closeCliProxyBridge();
    }
  });

  it.each([['local', true], ['local', false], ['remote', true], ['guest', true]] as const)(
    'applies the harness cap for %s workspace (inheritEnv=%s) and tracks live harness PIDs',
    async (mode, inheritEnv) => {
      const original = process.env;
      process.env = { ...original, CARGO_BUILD_JOBS: '12' };
      delete process.env.VITEST_MAX_FORKS;
      delete process.env.MAKEFLAGS;
      const child = new FakeUtilityProcess();
      child.pid = 7766;
      const fork = vi.spyOn(utilityProcess, 'fork').mockImplementation(() => {
        queueMicrotask(() => child.emit('message', { type: 'ready' }));
        return child as never;
      });
      const resolveLocalHarnessExtraEnv = vi.fn((baseEnv: NodeJS.ProcessEnv = process.env) =>
        computeToolchainThreadCapEnv({ capToolchainThreads: true, processPriority: 'low' }, baseEnv, 8));
      const ghost = harnessGhost((g) => {
        g.manifest.node!.inheritEnv = inheritEnv;
      });
      const broker = new GhostNodeRuntimeBroker({
        getGhost: () => ghost,
        prepareLocalHarnessProxy: () => undefined,
        resolveLocalHarnessExtraEnv,
      });
      try {
        await broker.spawnHarness(
          'node-ghost',
          'dsh',
          mode === 'remote'
            ? { remoteWorkspace: true }
            : mode === 'guest'
              ? { remoteWorkspace: true, guestWorkspace: true }
              : undefined,
        );
        const env = fork.mock.calls[0][2]!.env as NodeJS.ProcessEnv;
        expect(broker.listHarnessProcessPids()).toEqual([7766]);
        if (mode === 'local') {
          expect(resolveLocalHarnessExtraEnv).toHaveBeenCalledTimes(1);
          expect(env.VITEST_MAX_FORKS).toBe('4');
          expect(env.MAKEFLAGS).toBe(process.platform === 'win32' ? undefined : '-j4');
          expect(env.CARGO_BUILD_JOBS).toBe(inheritEnv ? '12' : '4');
          expect(
            mergeMissingEnv(
              { vitest_max_forks: '9' },
              { VITEST_MAX_FORKS: '4', CARGO_BUILD_JOBS: '4' },
              'win32',
            ),
          ).toEqual({ vitest_max_forks: '9', CARGO_BUILD_JOBS: '4' });
        } else {
          expect(resolveLocalHarnessExtraEnv).not.toHaveBeenCalled();
          expect(env.VITEST_MAX_FORKS).toBeUndefined();
          expect(env.MAKEFLAGS).toBeUndefined();
          expect(env.CARGO_BUILD_JOBS).toBe('12');
        }
        child.emit('exit', 0);
        expect(broker.listHarnessProcessPids()).toEqual([]);
      } finally {
        broker.destroyAll();
        fork.mockRestore();
        process.env = original;
      }
    },
  );

  it('rechecks ACP approval after preparing the local bridge and before fork', async () => {
    const ghost = harnessGhost();
    const spawnChildProcess = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnChildProcess,
      prepareLocalHarnessProxy: async () => {
        ghost.enabled = false;
        return 'http://127.0.0.1:8080';
      },
    });
    try {
      await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toBeInstanceOf(AgentStartupStoppedError);
      expect(spawnChildProcess).not.toHaveBeenCalled();
    } finally { broker.destroyAll(); }
  });

  it.each([undefined, 'plugin-update'] as const)('preserves first stop cause while the proxy is pending (%s)', async reason => {
    let ready!: (url: string) => void;
    const prepareLocalHarnessProxy = vi.fn()
      .mockReturnValueOnce(new Promise<string>(resolve => { ready = resolve; }))
      .mockRejectedValueOnce(new Error('fixture proxy preparation failed'));
    const spawnChildProcess = vi.fn();
    const ghost = harnessGhost();
    const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost, prepareLocalHarnessProxy, spawnChildProcess });
    const updateMessage = 'The engine plugin was stopped for an update. Continue in this task after the plugin restarts.';
    try {
      const starting = broker.spawnHarness('node-ghost', 'dsh').catch((error: unknown) => error);
      await broker.stopAndWait('node-ghost', reason);
      broker.stop('node-ghost', reason ? undefined : 'plugin-update');
      if (reason) await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.not.toThrow(updateMessage);
      else await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toThrow(updateMessage);
      broker.resumeHarnesses('node-ghost');
      ready('http://127.0.0.1:8080');
      const failure = await starting;
      expect(failure).toBeInstanceOf(AgentStartupStoppedError);
      if (reason) expect((failure as Error).message).toBe(updateMessage);
      else expect((failure as Error).message).toContain('changed');
      await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toThrow('fixture proxy preparation failed');
      expect(spawnChildProcess).not.toHaveBeenCalled();
    } finally { broker.destroyAll(); }
  });

  it.each(['update', 'ordinary-first', 'failed-update'] as const)('preserves pre-transport handshake stop attribution (%s)', async mode => {
    const { broker, spawned } = setupHarness(harnessGhost(), false);
    try {
      const starting = broker.spawnHarness('node-ghost', 'dsh').catch((error: unknown) => error);
      if (mode === 'failed-update') vi.spyOn(spawned[0]!.proc, 'kill').mockReturnValue(false);
      if (mode === 'ordinary-first') broker.stop('node-ghost');
      const stopping = broker.stopAndWait('node-ghost', 'plugin-update');
      if (mode === 'failed-update') spawned[0]!.proc.emit('exit', 0, null);
      await stopping;
      const failure = await starting;
      expect(failure).toBeInstanceOf(AgentStartupStoppedError);
      const updateMessage = 'The engine plugin was stopped for an update. Continue in this task after the plugin restarts.';
      if (mode === 'update') expect((failure as Error).message).toBe(updateMessage);
      else expect((failure as Error).message).not.toBe(updateMessage);
    } finally { broker.destroyAll(); }
  });

  it.each([false, true])('applies inherited environment log protection through the ACP exit path: %s', async inheritEnv => {
    const ghost = harnessGhost(ghost => { ghost.manifest.node!.inheritEnv = inheritEnv; });
    const { broker, spawned, warn } = setupHarness(ghost);
    const acpWarn = vi.fn();
    try {
      const proc = await broker.spawnHarness('node-ghost', 'dsh');
      const transport = createAcpProcessTransport(proc, { ...createConsoleLogger('acp-env-test'), warn: acpWarn });
      const lines: string[] = [];
      const closed = vi.fn();
      transport.onLine(line => lines.push(line));
      transport.onClose(closed);
      expect(spawned[0].inheritEnv).toBe(inheritEnv);
      spawned[0].proc.stdout.write('{"jsonrpc":"2.0","id":1,"result":"business-result"}\n');
      spawned[0].proc.stderr.write('synthetic-environment-');
      spawned[0].proc.stderr.write('token');
      spawned[0].proc.emit('exit', 1, null);
      expect(lines).toEqual(['{"jsonrpc":"2.0","id":1,"result":"business-result"}']);
      expect(closed).toHaveBeenCalledWith({ reason: 'peer-exited', detail: 'exit 1' });
      if (inheritEnv) {
        const output = JSON.stringify([warn.mock.calls, acpWarn.mock.calls]);
        expect(output).toContain('[REDACTED]');
        expect(output).not.toContain('synthetic-environment-');
        expect(output).not.toContain('token');
      } else {
        expect(acpWarn).toHaveBeenCalledWith('acp endpoint exited', {
          detail: 'exit 1', stderrTail: 'synthetic-environment-token',
        });
      }
    } finally { broker.destroyAll(); }
  });

  it('starts the declared entry in raw stdio mode without childSpawn and logs bounded stderr', async () => {
    const ghost = harnessGhost();
    const { broker, spawned, warn } = setupHarness(ghost);
    try {
      const proc = await broker.spawnHarness('node-ghost', 'dsh');
      expect(spawned).toHaveLength(1);
      expect(spawned[0]).toMatchObject({
        entryPath: path.resolve(ghost.dir, 'node', 'engine.cjs'), cwd: resolvePluginProcessCwd(), args: [],
      });
      expect(proc).toBe(spawned[0].proc);
      expect(broker.harnessProcessCount('node-ghost')).toBe(1);
      spawned[0].proc.stderr.write('x'.repeat(70 * 1024));
      spawned[0].proc.stderr.write('more');
      await new Promise<void>(resolve => setImmediate(resolve));
      const logged = warn.mock.calls.filter(([message]) => message === 'ghost harness stderr');
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.every(([, meta]) => String(meta?.text).length <= 4_096)).toBe(true);
      expect(warn).toHaveBeenCalledWith('ghost harness stderr truncated', { ghostId: 'node-ghost', harnessId: 'dsh' });
      spawned[0].proc.kill();
      await vi.waitFor(() => expect(broker.harnessProcessCount('node-ghost')).toBe(0));
    } finally { broker.destroyAll(); cleanupPluginProcessCwd(); }
  });

  it('passes only the host-authored remote/guest workspace arguments to an engine started for another computer', async () => {
    const { broker, spawned } = setupHarness(harnessGhost());
    try {
      await broker.spawnHarness('node-ghost', 'dsh', { remoteWorkspace: true });
      expect(spawned[0].args).toEqual(['--cindy-remote-workspace']);
      await broker.spawnHarness('node-ghost', 'dsh', { remoteWorkspace: true, guestWorkspace: true });
      expect(spawned[1].args).toEqual(['--cindy-remote-workspace', '--cindy-guest-workspace']);
      await broker.spawnHarness('node-ghost', 'dsh');
      expect(spawned[2].args).toEqual([]);
      await broker.spawnHarness('node-ghost', 'dsh', { remoteWorkspace: true, hostToolsOnly: true });
      expect(spawned[3].args).toEqual(['--cindy-remote-workspace', '--cindy-host-tools-only']);
    } finally { broker.destroyAll(); }
  });

  it('uses a validated local workingDir for local harnesses and falls back to isolated plugin cwd for invalid, plugin-root, isolated, childSpawn, and ordinary workers', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-acp-local-cwd-'));
    const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-acp-plugin-root-'));
    const pluginNodeDir = path.join(pluginRoot, 'node');
    fs.mkdirSync(pluginNodeDir, { recursive: true });
    const regularFile = path.join(projectDir, 'not-a-dir.txt');
    fs.writeFileSync(regularFile, 'hello');
    const missingDir = path.join(projectDir, 'missing-dir');
    const ghost = harnessGhost((g) => { g.dir = pluginRoot; });
    const { broker, spawned } = setupHarness(ghost);
    try {
      await broker.spawnHarness('node-ghost', 'dsh', { workingDir: projectDir });
      await broker.spawnHarness('node-ghost', 'dsh', { workingDir: pluginRoot });
      await broker.spawnHarness('node-ghost', 'dsh', { workingDir: pluginNodeDir });
      await broker.spawnHarness('node-ghost', 'dsh', { workingDir: missingDir });
      await broker.spawnHarness('node-ghost', 'dsh', { workingDir: regularFile });
      await broker.spawnHarness('node-ghost', 'dsh', { workingDir: 'relative/path' });
      await broker.spawnHarness('node-ghost', 'dsh');
      await broker.spawnHarness('node-ghost', 'dsh', { remoteWorkspace: true, workingDir: projectDir });
      await broker.spawnHarness('node-ghost', 'dsh', { remoteWorkspace: true, guestWorkspace: true, workingDir: projectDir });
      await broker.spawnHarness('node-ghost', 'dsh', { remoteWorkspace: true, hostToolsOnly: true, workingDir: projectDir });

      const isolatedCwd = resolvePluginProcessCwd();
      expect(isolatedCwd).not.toBe(os.tmpdir());
      expect(isolatedCwd).not.toBe(pluginRoot);
      expect(spawned[0]?.cwd).toBe(projectDir);
      expect(spawned[1]?.cwd).toBe(isolatedCwd);
      expect(spawned[2]?.cwd).toBe(isolatedCwd);
      expect(spawned[3]?.cwd).toBe(isolatedCwd);
      expect(spawned[4]?.cwd).toBe(isolatedCwd);
      expect(spawned[5]?.cwd).toBe(isolatedCwd);
      expect(spawned[6]?.cwd).toBe(isolatedCwd);
      expect(spawned[7]?.cwd).toBe(isolatedCwd);
      expect(spawned[8]?.cwd).toBe(isolatedCwd);
      expect(spawned[9]?.cwd).toBe(isolatedCwd);

      const childCases = [
        { childArgs: [] as string[], cwd: projectDir, expected: projectDir },
        { childArgs: [] as string[], cwd: pluginNodeDir, expected: isolatedCwd },
        { childArgs: [] as string[], cwd: missingDir, expected: isolatedCwd },
        { childArgs: [] as string[], cwd: regularFile, expected: isolatedCwd },
        { childArgs: undefined, cwd: projectDir, expected: isolatedCwd },
      ];
      for (const item of childCases) {
        const fakeChild = new FakeUtilityProcess();
        const fork = vi.fn<(modulePath: string, args?: string[], options?: { cwd?: string }) => FakeUtilityProcess>(
          () => fakeChild,
        );
        const worker = createUtilityNodeWorkerProcess(
          path.resolve(ghost.dir, 'node', 'engine.cjs'),
          item.cwd,
          'node-ghost',
          fork as never,
          item.childArgs,
        );
        try {
          expect(fork.mock.calls[0]?.[2]?.cwd).toBe(item.expected);
        } finally {
          fakeChild.pid = undefined;
          worker.kill();
        }
      }
    } finally {
      broker.destroyAll();
      cleanupPluginProcessCwd();
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ['disabled', (g: InstalledGhost) => { g.enabled = false; }],
    ['not approved', (g: InstalledGhost) => { g.approval = { state: 'legacy-unapproved' }; }],
    ['receipt without engine approval', (g: InstalledGhost) => { g.approvedHarnesses = undefined; }],
    ['unknown protocol', (g: InstalledGhost) => { g.manifest.harnesses![0].protocol = 'acp/2'; }],
    ['undeclared engine', (g: InstalledGhost) => { g.manifest.harnesses![0].id = 'other'; g.approvedHarnesses = ['other']; }],
    ['entry outside node.entries', (g: InstalledGhost) => { g.manifest.harnesses![0].entry = 'node/worker.cjs'; }],
    ['entry escaping the install dir', (g: InstalledGhost) => {
      g.manifest.node!.entries = ['../escape.cjs']; g.manifest.harnesses![0].entry = '../escape.cjs';
    }],
    ['no node worker', (g: InstalledGhost) => { g.manifest.node = undefined; }],
  ])('refuses to fork when %s', async (_label, patch) => {
    const { broker, spawned } = setupHarness(harnessGhost(patch));
    try {
      await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toBeInstanceOf(AgentStartupStoppedError);
      expect(spawned).toHaveLength(0);
    } finally { broker.destroyAll(); }
  });

  it('allows spawning more than 8 task engine processes for a plugin and tracks exits', async () => {
    const { broker, spawned } = setupHarness(harnessGhost());
    try {
      for (let i = 0; i < 9; i++) await broker.spawnHarness('node-ghost', 'dsh');
      expect(spawned).toHaveLength(9);
      expect(broker.harnessProcessCount('node-ghost')).toBe(9);

      spawned[0].proc.emit('exit', 0);
      await vi.waitFor(() => expect(broker.harnessProcessCount('node-ghost')).toBe(8));
    } finally { broker.destroyAll(); }
  });

  it('refuses while the account boundary is switching', async () => {
    const ghost = harnessGhost();
    const spawnChildProcess = vi.fn();
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost, spawnProcess: () => { throw new Error('unused'); }, spawnChildProcess,
      ownerScope: { capture: () => 1, isCurrent: () => true, isStable: () => false },
    });
    try {
      await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toThrow('owner');
      expect(spawnChildProcess).not.toHaveBeenCalled();
    } finally { broker.destroyAll(); }
  });

  it('hands the failed startup process back for confirmed cleanup', async () => {
    const { broker, spawned } = setupHarness(harnessGhost(), false);
    try {
      const starting = broker.spawnHarness('node-ghost', 'dsh').catch((error: unknown) => error);
      const proc = spawned[0]!.proc;
      const kill = vi.spyOn(proc, 'kill').mockReturnValue(true);
      proc.emit('error', new Error('bootstrap failed'));
      const error = await starting;
      expect(error).toBeInstanceOf(AgentStartupCleanupPendingError);
      if (!(error instanceof AgentStartupCleanupPendingError)) throw error;
      const release = vi.fn();
      void error.whenStopped.then(release);
      await Promise.resolve();
      expect(release).not.toHaveBeenCalled();
      expect(broker.harnessProcessCount('node-ghost')).toBe(1);

      const retry = error.retryCleanup?.();
      expect(kill).toHaveBeenCalledTimes(2);
      expect(kill).toHaveBeenLastCalledWith('SIGKILL');
      proc.emit('exit', null, 'SIGKILL');
      await retry;
      await error.whenStopped;
      expect(release).toHaveBeenCalledOnce();
      expect(broker.harnessProcessCount('node-ghost')).toBe(0);
    } finally { broker.destroyAll(); }
  });

  it('kills an engine that was disabled or updated before its startup handshake', async () => {
    const ghost = harnessGhost();
    const { broker, spawned } = setupHarness(ghost, false);
    try {
      const starting = broker.spawnHarness('node-ghost', 'dsh');
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      ghost.approval = { state: 'approved', revision: 'r2' };
      spawned[0].proc.emit('spawn');
      await expect(starting).rejects.toThrow('changed');
      expect(spawned[0].proc.killed).toBe(true);
    } finally { broker.destroyAll(); }
  });

  it('stopAndWait waits for running engines and blocks new ones until the plugin is resumed', async () => {
    const ghost = harnessGhost();
    const { broker, spawned } = setupHarness(ghost);
    try {
      await broker.spawnHarness('node-ghost', 'dsh');
      const starting = broker.spawnHarness('node-ghost', 'dsh');
      let settled = false;
      const stopping = broker.stopAndWait('node-ghost').then(() => { settled = true; });
      expect(spawned.every(entry => entry.proc.killed)).toBe(true);
      expect(settled).toBe(false);
      await stopping;
      await starting.catch(() => undefined);
      expect(broker.harnessProcessCount('node-ghost')).toBe(0);
      await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toThrow('stopping or updating');
      expect(spawned).toHaveLength(2);
      broker.resumeHarnesses('node-ghost');
      await expect(broker.spawnHarness('node-ghost', 'dsh')).resolves.toBeDefined();
    } finally { broker.destroyAll(); }
  });

  it('terminates BYOK relay authority when the plugin is disabled before the registry changes', async () => {
    const { broker, spawned } = setupHarness(harnessGhost(ghost => { ghost.approvedByokModelRelay = ['dsh']; }));
    const retireRelay = vi.fn();
    try {
      const proc = await broker.spawnHarness('node-ghost', 'dsh', { hostModelProxy: {
        url: 'http://127.0.0.1:40000/v1', token: 'synthetic-token', modelId: 'model', protocol: 'anthropic-messages',
        contextWindow: 200_000, maxOutputTokens: 32_000,
        byokRelay: { current: () => true, revoke: retireRelay },
      } });
      const entry = spawned[0]!;
      expect(entry.args).toEqual([]);
      expect(entry.overrideEnv).toEqual({
        CINDY_HOST_MODEL_PROXY_URL: 'http://127.0.0.1:40000/v1',
        CINDY_HOST_MODEL_PROXY_TOKEN: 'synthetic-token',
        CINDY_HOST_MODEL_PROTOCOL: 'anthropic-messages',
        CINDY_HOST_MODEL_ID: 'model',
        CINDY_HOST_MODEL_CONTEXT_WINDOW: '200000',
        CINDY_HOST_MODEL_MAX_OUTPUT_TOKENS: '32000',
      });
      const closed = vi.fn();
      createAcpProcessTransport(proc, createConsoleLogger('relay-stop-fixture')).onClose(closed);
      await broker.stopAndWait('node-ghost');
      expect(closed).toHaveBeenCalledWith(expect.objectContaining({ hostStopReason: 'byok-model-relay-revoked' }));
      expect(retireRelay).toHaveBeenCalled();
    } finally { broker.destroyAll(); }
  });

  it('passes only known limits to an ordinary host-routed plugin wrapper', async () => {
    const { broker, spawned } = setupHarness(harnessGhost());
    try {
      const route = { url: 'http://127.0.0.1:40000/v1', token: 'synthetic-token', modelId: 'model',
        protocol: 'openai-responses' as const };
      await broker.spawnHarness('node-ghost', 'dsh', { hostModelProxy: { ...route, contextWindow: 128_000, maxOutputTokens: 8_000 } });
      await broker.spawnHarness('node-ghost', 'dsh', { hostModelProxy: route });
      expect(spawned[0]?.overrideEnv).toMatchObject({
        CINDY_HOST_MODEL_CONTEXT_WINDOW: '128000', CINDY_HOST_MODEL_MAX_OUTPUT_TOKENS: '8000',
      });
      expect(spawned[1]?.overrideEnv).not.toHaveProperty('CINDY_HOST_MODEL_CONTEXT_WINDOW');
      expect(spawned[1]?.overrideEnv).not.toHaveProperty('CINDY_HOST_MODEL_MAX_OUTPUT_TOKENS');
    } finally { broker.destroyAll(); }
  });

  it('removes reserved host model variables before starting routed and standalone harnesses', async () => {
    vi.stubEnv('CINDY_HOST_MODEL_CONTEXT_WINDOW', '99999');
    vi.stubEnv('CINDY_HOST_MODEL_MAX_OUTPUT_TOKENS', '7777');
    vi.stubEnv('CINDY_HOST_MODEL_PROXY_TOKEN', 'invalid-parent-token');
    vi.stubEnv('CINDY_HOST_MODEL_PROFILE_DIR', '/fixture/other-owner');
    const r = setupHarness(harnessGhost(ghost => { ghost.manifest.node!.inheritEnv = true; }));
    const route = { url: 'http://127.0.0.1:40000/v1', token: 'invalid-session-token',
      modelId: 'model', protocol: 'google-generative-ai' as const, profileDir: '/fixture/current-owner' };
    try {
      await r.broker.spawnHarness('node-ghost', 'dsh', { hostModelProxy: route });
      await r.broker.spawnHarness('node-ghost', 'dsh');
      for (const [index, entry] of r.spawned.entries()) {
        const child = new FakeUtilityProcess();
        const fork = vi.fn((_module: unknown, _args: unknown, _options: unknown) => child);
        const worker = createUtilityNodeWorkerProcess(entry.entryPath, entry.cwd, 'node-ghost', fork as never,
          entry.args, entry.inheritEnv, undefined, undefined, entry.overrideEnv);
        try {
          const env = (fork.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env;
          expect.soft(env.CINDY_HOST_MODEL_CONTEXT_WINDOW).toBeUndefined();
          expect.soft(env.CINDY_HOST_MODEL_MAX_OUTPUT_TOKENS).toBeUndefined();
          expect.soft(env.CINDY_HOST_MODEL_PROXY_TOKEN).toBe(index === 0 ? route.token : undefined);
          expect.soft(env.CINDY_HOST_MODEL_PROFILE_DIR).toBe(index === 0 ? route.profileDir : undefined);
        } finally { child.pid = undefined; worker.kill(); }
      }
    } finally {
      r.broker.destroyAll();
      vi.unstubAllEnvs();
    }
  });

  it('keeps an authorized BYOK relay bootstrap error ordinary until the child exits', async () => {
    const { openByokModelRelay } = await import('../../maker-host/byokModelRelay.js');
    const relay = await openByokModelRelay({
      metadata: { modelId: 'model', protocol: 'anthropic-messages' },
      current: () => true, resolveUpstream: () => null, outboundFetch: vi.fn(), beginUsage: () => vi.fn(),
      watchAuthority: () => () => {},
    });
    const { broker, spawned } = setupHarness(harnessGhost(ghost => { ghost.approvedByokModelRelay = ['dsh']; }), false);
    try {
      const startup = broker.spawnHarness('node-ghost', 'dsh', { hostModelProxy: {
        url: relay.url, token: relay.token, modelId: 'model', protocol: 'anthropic-messages', byokRelay: relay.byokRelay,
      } }).catch((error: unknown) => error);
      const proc = spawned[0]!.proc;
      const fault = new Error('bootstrap failed without loss of authority');
      vi.spyOn(proc, 'kill').mockReturnValue(true);
      proc.emit('error', fault);
      const error = await startup;
      expect(error).toBeInstanceOf(AgentStartupCleanupPendingError);
      if (!(error instanceof AgentStartupCleanupPendingError)) throw error;
      expect(error.cause).toBe(fault);
      expect(error.cause).not.toBeInstanceOf(AcpConnectionClosedError);
      expect(broker.harnessProcessCount('node-ghost')).toBe(1);
      proc.emit('exit', null, 'SIGKILL');
      await error.whenStopped;
    } finally {
      broker.destroyAll();
      await relay.close();
    }
  });

  it.each(['BYOK relay revocation', 'BYOK relay plugin update', 'BYOK relay crash', 'ordinary crash'] as const)(
    'keeps the startup classification for %s', async (scenario) => {
      const revoked = scenario === 'BYOK relay revocation';
      const usesByokRelay = scenario !== 'ordinary crash';
      const { broker, spawned } = setupHarness(harnessGhost(ghost => { ghost.approvedByokModelRelay = ['dsh']; }), false);
      try {
        const retire = vi.fn();
        const starting = broker.spawnHarness('node-ghost', 'dsh', usesByokRelay ? { hostModelProxy: {
          url: 'http://127.0.0.1:40000/v1', token: 'synthetic-token', modelId: 'model', protocol: 'anthropic-messages',
          byokRelay: { current: () => true, revoke: retire },
        } } : undefined).catch((error: unknown) => error);
        expect(spawned).toHaveLength(1);
        if (revoked) await broker.stopAndWait('node-ghost');
        else if (scenario === 'BYOK relay plugin update') await broker.stopAndWait('node-ghost', 'plugin-update');
        else spawned[0]!.proc.emit('exit', 1, null);
        const error = await starting;
        expect(error).toBeInstanceOf(AgentStartupStoppedError);
        if (revoked) {
          expect((error as Error).message).toBe(ACP_BYOK_MODEL_RELAY_REVOKED_MESSAGE);
          expect(error).toMatchObject({ cause: { info: { hostStopReason: 'byok-model-relay-revoked' } } });
          expect(retire).toHaveBeenCalled();
        } else if (scenario === 'BYOK relay plugin update') {
          expect(error).toMatchObject({ message: ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE });
          expect((error as AgentStartupStoppedError).cause).not.toHaveProperty('info');
        } else {
          expect((error as Error).message).toContain('exited before it was ready');
        }
      } finally { broker.destroyAll(); }
    },
  );

  it('binds update stop context to the stopped engine process, not its replacement', async () => {
    const { broker } = setupHarness(harnessGhost());
    try {
      const proc = await broker.spawnHarness('node-ghost', 'dsh');
      const closed = vi.fn();
      createAcpProcessTransport(proc, createConsoleLogger('update-fixture')).onClose(closed);
      await broker.stopAndWait('node-ghost', 'plugin-update');
      expect(closed).toHaveBeenCalledWith(expect.objectContaining({ hostStopReason: 'plugin-update' }));
      broker.resumeHarnesses('node-ghost');
      const next = await broker.spawnHarness('node-ghost', 'dsh');
      const nextClosed = vi.fn();
      createAcpProcessTransport(next, createConsoleLogger('update-fixture')).onClose(nextClosed);
      await broker.stopAndWait('node-ghost');
      expect(nextClosed).toHaveBeenCalledWith({ reason: 'peer-exited', detail: 'exit null SIGTERM' });
    } finally { broker.destroyAll(); }
  });

  it.each(['false', 'throw'] as const)('does not attribute an exit to a %s update kill', async (failure) => {
    const { broker, spawned } = setupHarness(harnessGhost());
    try {
      const proc = await broker.spawnHarness('node-ghost', 'dsh');
      vi.spyOn(proc, 'kill').mockImplementationOnce(() => {
        if (failure === 'throw') throw new Error('fixture kill rejected');
        return false;
      });
      const closed = vi.fn();
      createAcpProcessTransport(proc, createConsoleLogger('update-fixture')).onClose(closed);
      const stopping = broker.stopAndWait('node-ghost', 'plugin-update');
      spawned[0]!.proc.emit('exit', 0, null);
      await stopping;
      expect(closed).toHaveBeenCalledWith({ reason: 'peer-exited', detail: 'exit 0' });
    } finally { broker.destroyAll(); }
  });

  it('recovers harnessSpawnBlocked via whenProcessesExited after stopAndWait timeout only when not superseded', async () => {
    vi.useFakeTimers();
    const ghost = harnessGhost();
    const spawned: Array<FakeHarnessProcess & { holdExit: boolean }> = [];
    const broker = new GhostNodeRuntimeBroker({
      getGhost: () => ghost,
      spawnProcess: () => { throw new Error('worker must not start'); },
      spawnChildProcess: () => {
        const proc = Object.assign(new FakeHarnessProcess(), { holdExit: true });
        proc.kill = () => {
          proc.killed = true;
          if (!proc.holdExit) queueMicrotask(() => proc.emit('exit', null, 'SIGKILL'));
          return true;
        };
        spawned.push(proc);
        queueMicrotask(() => proc.emit('spawn'));
        return proc as unknown as NodeWorkerProcess;
      },
      log: { info: vi.fn(), warn: vi.fn() },
    });
    try {
      await broker.spawnHarness('node-ghost', 'dsh');
      const stopping = broker.stopAndWait('node-ghost');
      const rejection = expect(stopping).rejects.toThrow('停止超时');
      await vi.advanceTimersByTimeAsync(3_100);
      await rejection;

      const onDrained = vi.fn(() => broker.resumeHarnesses('node-ghost'));
      broker.whenProcessesExited('node-ghost', onDrained);
      expect(onDrained).not.toHaveBeenCalled();
      await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toThrow('stopping or updating');

      spawned[0].emit('exit', null, 'SIGKILL');
      expect(onDrained).toHaveBeenCalledTimes(1);
      await expect(broker.spawnHarness('node-ghost', 'dsh')).resolves.toBeDefined();

      const stopping2 = broker.stopAndWait('node-ghost');
      const rejection2 = expect(stopping2).rejects.toThrow('停止超时');
      await vi.advanceTimersByTimeAsync(3_100);
      await rejection2;
      const superseded = vi.fn(() => broker.resumeHarnesses('node-ghost'));
      broker.whenProcessesExited('node-ghost', superseded);
      broker.stop('node-ghost');
      spawned[1].emit('exit', null, 'SIGKILL');
      expect(superseded).not.toHaveBeenCalled();
      await expect(broker.spawnHarness('node-ghost', 'dsh')).rejects.toThrow('stopping or updating');

      const immediate = vi.fn(() => broker.resumeHarnesses('node-ghost'));
      broker.whenProcessesExited('node-ghost', immediate);
      expect(immediate).toHaveBeenCalledTimes(1);
      await expect(broker.spawnHarness('node-ghost', 'dsh')).resolves.toBeDefined();

      const snapRunning = broker.getDiagnosticsSnapshot();
      expect(snapRunning.destroyed).toBe(false);
      expect(snapRunning.byGhost['node-ghost']).toMatchObject({
        harnessProcessCount: 1,
        harnessSpawnBlocked: false,
      });
      broker.stop('node-ghost');
      expect(broker.getDiagnosticsSnapshot().byGhost['node-ghost']).toMatchObject({
        harnessSpawnBlocked: true,
        stopped: true,
      });
      await expect(broker.spawnHarness('node-ghost', 'dsh', { remoteWorkspace: true })).rejects.toThrow(
        /The plugin is stopping or updating; try again after it is enabled.*ghostId=node-ghost.*harness=dsh.*remoteWorkspace=true/,
      );
    } finally {
      broker.destroyAll();
      vi.useRealTimers();
    }
  });

  it('reports startingWorkerEntries cleanly and handles Object.prototype plugin IDs like constructor', async () => {
    const base = fakeGhost();
    const ghost: InstalledGhost = {
      ...base,
      manifest: { ...base.manifest, id: 'constructor' },
      dir: '/fake/constructor',
    };
    const child = new FakeNodeProcess(undefined, false);
    const spawnProcess = vi.fn(() => child as unknown as NodeWorkerProcess);
    const broker = new GhostNodeRuntimeBroker({
      getGhost: (id) => (id === 'constructor' ? ghost : null),
      spawnProcess,
    });
    try {
      const pending = broker.handleRequest('constructor', rpcRequest('ping'));
      await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledTimes(1));

      const startingSnap = broker.getDiagnosticsSnapshot();
      expect(startingSnap.byGhost['constructor']).toMatchObject({
        workerEntries: ['node/worker.cjs'],
        startingWorkerEntries: ['node/worker.cjs'],
      });

      child.emit('spawn');
      await vi.waitFor(() => expect(child.received).toHaveLength(1));

      const runningSnap = broker.getDiagnosticsSnapshot();
      expect(runningSnap.byGhost['constructor']).toMatchObject({
        workerEntries: ['node/worker.cjs'],
        startingWorkerEntries: [],
      });

      child.send({ jsonrpc: '2.0', id: child.received[0].id, result: { pong: true } });
      await expect(pending).resolves.toMatchObject({ ok: true, result: { pong: true } });
    } finally {
      broker.destroyAll();
    }
  });
});

describe('resolvePluginChildCwd link boundaries', () => {

  const cwdTestDirs: string[] = [];

  function tempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cwdTestDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    cleanupPluginProcessCwd();
    for (const dir of cwdTestDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('distinguishes nested dot-prefixed directories from parents and peers', () => {
    const project = tempDir('cindy-acp-workspace-');
    const root = path.join(project, 'plugin');
    const nested = path.join(root, '..cache');
    const sibling = path.join(project, 'plugin-sample');
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(sibling);
    expect(resolvePluginChildCwd(project, root)).toBe(project);
    expect(resolvePluginChildCwd(sibling, root)).toBe(sibling);
    expect(resolvePluginChildCwd(nested, root)).toBe(resolvePluginProcessCwd());
  });

  it('falls back to the isolated cwd when a project link resolves into the plugin root', () => {
    const projectDir = tempDir('cindy-acp-link-project-');
    const pluginRoot = tempDir('cindy-acp-link-plugin-');
    const pluginNodeDir = path.join(pluginRoot, 'node');
    fs.mkdirSync(pluginNodeDir);
    const rootLink = path.join(projectDir, 'root-link');
    const nodeLink = path.join(projectDir, 'node-link');
    fs.symlinkSync(pluginRoot, rootLink, 'junction');
    fs.symlinkSync(pluginNodeDir, nodeLink, 'junction');

    const isolated = resolvePluginProcessCwd();
    expect(resolvePluginChildCwd(rootLink, pluginRoot)).toBe(isolated);
    expect(resolvePluginChildCwd(nodeLink, pluginRoot)).toBe(isolated);
    expect(resolvePluginChildCwd(projectDir, rootLink)).toBe(projectDir);
  });

  it('keeps a linked project directory outside the plugin root as given', () => {
    const realProject = tempDir('cindy-acp-link-real-');
    const holder = tempDir('cindy-acp-link-holder-');
    const pluginRoot = tempDir('cindy-acp-link-plugin-');
    const projectLink = path.join(holder, 'project-link');
    fs.symlinkSync(realProject, projectLink, 'junction');

    expect(resolvePluginChildCwd(projectLink, pluginRoot)).toBe(projectLink);
  });

  it('rejects blank, NUL-bearing and missing candidates without touching the plugin root', () => {
    const pluginRoot = tempDir('cindy-acp-link-plugin-');
    const isolated = resolvePluginProcessCwd();

    expect(resolvePluginChildCwd('   ', pluginRoot)).toBe(isolated);
    expect(resolvePluginChildCwd(`${pluginRoot}\0x`, pluginRoot)).toBe(isolated);
    expect(resolvePluginChildCwd(undefined, pluginRoot)).toBe(isolated);
    expect(resolvePluginChildCwd(path.join(pluginRoot, 'missing'), undefined)).toBe(isolated);
  });
});
