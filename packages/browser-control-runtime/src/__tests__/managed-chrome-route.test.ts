import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { getBrowserControlState } from '../_generated/extension/src/browser-control-state.js';
import {
  isChromeCdpReady,
  isChromeReachable,
} from '../_generated/extension/src/browser/chrome.js';
import { startBrowserControlServiceFromConfig } from '../_generated/extension/src/browser/control-service.js';
import { refreshResolvedBrowserConfigFromDisk } from '../_generated/extension/src/browser/resolved-config-refresh.js';
import { resolveProfile } from '../_generated/extension/src/browser/config.js';
import {
  createBrowserControlRuntime,
  createWindowsChromeProxyGuard,
  ManagedChromeVerificationError,
} from '../index.js';
import type { BrowserControlRequest } from '../types.js';
import { setBrowserRuntimeConfig } from '../shim/runtime-config-snapshot.js';
import {
  findChromeListenerBefore,
  type ManagedChromeLaunchIdentity,
  type ManagedChromeListener,
  type WindowsChromeProcessControl,
} from '../shim/chrome-startup.js';

vi.mock('../_generated/extension/src/browser/chrome.js', async (original) => ({
  ...await original<typeof import('../_generated/extension/src/browser/chrome.js')>(),
  isChromeCdpReady: vi.fn(async () => true),
  isChromeReachable: vi.fn(async () => true),
}));

const profileName = 'IsolatedChrome';
const port = 41231;

async function registerHandoff(cdpPort = port) {
  const runtime = createBrowserControlRuntime({
    config: { browser: {
      enabled: true,
      defaultProfile: profileName,
      profiles: { [profileName]: { cdpPort, color: '#ff6600' } },
    } },
  });
  const state = await startBrowserControlServiceFromConfig();
  if (state) {
    refreshResolvedBrowserConfigFromDisk({ current: state, refreshConfigFromDisk: true, mode: 'cached' });
  }
  const profile = state && resolveProfile(state.resolved, profileName);
  if (!state || !profile) throw new Error('isolated profile is missing');

  const verify = vi.fn(async () => false);
  const close = vi.fn(async () => false);
  const windowsHandoff = { listener: { pid: 6321, createdAt: 1 }, verify, close };
  state.profiles.set(profile.name, {
    profile,
    running: {
      pid: windowsHandoff.listener.pid,
      exe: { kind: 'chrome', path: '/isolated/chrome.exe' },
      userDataDir: '/isolated/profile',
      cdpPort,
      startedAt: 1,
      proc: { exitCode: 0, signalCode: null } as ChildProcess,
      windowsHandoff,
    },
  });
  return { runtime, verify, close };
}

afterEach(() => {
  getBrowserControlState()?.profiles.clear();
  vi.clearAllMocks();
});

describe('Windows Chrome handoff ownership', () => {
  it.each<BrowserControlRequest>([
    { action: 'tabs' },
    { action: 'focus', targetId: 'fixture-tab' },
    { action: 'close', targetId: 'fixture-tab' },
    { action: 'open', url: 'about:blank' },
    { action: 'status' },
    { action: 'doctor' },
    { action: 'profiles' },
    { action: 'recipeCommand', targetId: 'fixture-tab', recipeCommand: { method: 'Cindy.begin' } },
    { action: 'recipeCommand', targetId: 'fixture-tab', recipeCommand: { method: 'DOM.getDocument' } },
  ])('rejects $action before CDP access when the registered owner cannot be verified', async (request) => {
    const { runtime, verify, close } = await registerHandoff();

    await expect(runtime.call(request)).resolves.toMatchObject({
      ok: false, status: 409, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    expect(verify).toHaveBeenCalledOnce();
    expect(isChromeCdpReady).not.toHaveBeenCalled();
    expect(isChromeReachable).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it.each(['another operation', 'a capture event'])('releases the recipe when %s detects lost ownership', async (entry) => {
    const server = createServer((_request, response) => {
      const { port: fixturePort } = server.address() as AddressInfo;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify([{
        id: 'fixture-tab',
        type: 'page',
        url: 'about:blank',
        webSocketDebuggerUrl: 'ws://127.0.0.1:' + fixturePort + '/devtools/page/fixture-tab',
      }]));
    });
    const sockets = new WebSocketServer({ server });
    const connected = once(sockets, 'connection') as Promise<[WebSocket]>;
    const commands: string[] = [];
    sockets.on('connection', socket => {
      socket.on('message', raw => {
        const { id, method } = JSON.parse(String(raw)) as { id: number; method: string };
        commands.push(method);
        socket.send(JSON.stringify({ id, result: { body: 'fixture response' } }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const fixturePort = (server.address() as AddressInfo).port;
    const { runtime, verify } = await registerHandoff(fixturePort);
    verify.mockResolvedValue(true);
    try {
      const begin = await runtime.call({
        action: 'recipeCommand', targetId: 'fixture-tab', recipeCommand: { method: 'Cindy.begin' },
      });
      expect(begin.ok, begin.message).toBe(true);
      const sessionId = (begin.data as { sessionId: string }).sessionId;
      const [socket] = await connected;
      expect(await runtime.call({
        action: 'recipeCommand', targetId: 'fixture-tab', recipeCommand: { method: 'Cindy.captureStart', sessionId },
      })).toMatchObject({ ok: true });
      expect(commands).toEqual(['Network.enable']);

      verify.mockResolvedValue(false);
      if (entry === 'another operation') {
        await expect(createWindowsChromeProxyGuard(profileName)?.assertOwnership()).rejects.toThrow('ownership could not be verified');
      }
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          method: 'Network.requestWillBeSent',
          params: { requestId: 'fixture-request', request: { url: 'https://example.invalid/' } },
        }));
        socket.send(JSON.stringify({ method: 'Network.loadingFinished', params: { requestId: 'fixture-request' } }));
      }

      await vi.waitFor(() => expect(socket.readyState, commands.join(', ')).toBe(WebSocket.CLOSED), { timeout: 1_200 });
      expect(commands).toEqual(['Network.enable']);
      expect(await runtime.call({
        action: 'recipeCommand', targetId: 'fixture-tab', recipeCommand: { method: 'DOM.getDocument', sessionId },
      })).toMatchObject({ ok: false, status: 409 });
    } finally {
      runtime.dispose?.();
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('shares only an in-progress ownership check across guards for the same handoff', async () => {
    const { verify, close } = await registerHandoff();
    const guards = [createWindowsChromeProxyGuard(profileName), createWindowsChromeProxyGuard(profileName)];
    const check = () => guards.map(guard => {
      if (!guard) throw new Error('isolated handoff guard is missing');
      return guard.assertOwnership();
    });

    const firstCheck = Promise.withResolvers<boolean>();
    verify.mockReturnValue(firstCheck.promise);
    const firstBatch = Promise.all(check());
    await vi.waitFor(() => expect(verify).toHaveBeenCalled());
    firstCheck.resolve(true);
    await firstBatch;
    expect(verify).toHaveBeenCalledTimes(1);

    const secondCheck = Promise.withResolvers<boolean>();
    verify.mockReturnValue(secondCheck.promise);
    const secondBatch = Promise.allSettled(check());
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2));
    secondCheck.resolve(false);
    for (const result of await secondBatch) {
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { name: 'ManagedChromeOwnershipError' },
      });
    }
    expect(verify).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
  });

  it('keeps the handoff revoked even after ownership observations return', async () => {
    const { runtime, verify, close } = await registerHandoff();
    await expect(runtime.call({ action: 'status' })).resolves.toMatchObject({ ok: false, status: 409 });

    verify.mockResolvedValue(true);
    await expect(runtime.call({ action: 'start' })).resolves.toMatchObject({ ok: false, status: 409 });
    expect(verify).toHaveBeenCalledOnce();
    expect(isChromeCdpReady).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('revokes the old listener when the configured profile moves to another CDP endpoint', async () => {
    const { runtime, verify } = await registerHandoff();
    verify.mockResolvedValue(true);
    setBrowserRuntimeConfig({ browser: {
      enabled: true,
      defaultProfile: profileName,
      profiles: { [profileName]: { cdpPort: port + 1, color: '#ff6600' } },
    } });

    await expect(runtime.call({ action: 'tabs' })).resolves.toMatchObject({ ok: false, status: 409 });
    expect(verify).not.toHaveBeenCalled();
    expect(isChromeCdpReady).not.toHaveBeenCalled();
  });

  it('rejects a timed-out verification under load without permanently revoking a still-owned listener', async () => {
    vi.useFakeTimers();
    const slowProbe = Promise.withResolvers<ManagedChromeListener | null>();
    try {
      const listener: ManagedChromeListener = { pid: 6321, createdAt: 1 };
      const launch: ManagedChromeLaunchIdentity = {
        cdpUrl: `http://127.0.0.1:${port}`,
        cdpPort: port,
        userDataDir: '/isolated/profile',
        executablePath: '/isolated/chrome.exe',
        launchedAt: 1,
      };
      const find = vi.fn<WindowsChromeProcessControl['find']>()
        .mockReturnValueOnce(slowProbe.promise)
        .mockResolvedValueOnce(listener)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(listener);
      const control: WindowsChromeProcessControl = {
        find,
        close: vi.fn(async () => false),
      };

      const { runtime, verify, close } = await registerHandoff();
      verify.mockImplementation(async () => {
        const current = await findChromeListenerBefore(control, launch, Date.now() + 5_000);
        return current?.pid === listener.pid && current.createdAt === listener.createdAt;
      });

      const timedOutCall = runtime.call({ action: 'status' });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(timedOutCall).resolves.toMatchObject({
        ok: false,
        status: 503,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
      });
      expect(isChromeCdpReady).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();

      slowProbe.resolve(listener);
      await Promise.resolve();

      await expect(runtime.call({ action: 'status' })).resolves.toMatchObject({ ok: true });
      expect(find).toHaveBeenCalledTimes(2);

      await expect(runtime.call({ action: 'status' })).resolves.toMatchObject({
        ok: false,
        status: 409,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
      });
      expect(find).toHaveBeenCalledTimes(3);

      await expect(runtime.call({ action: 'status' })).resolves.toMatchObject({
        ok: false,
        status: 409,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
      });
      expect(find).toHaveBeenCalledTimes(3);
    } finally {
      slowProbe.resolve(null);
      vi.useRealTimers();
    }
  });

  it('rejects concurrent calls on an in-flight verification timeout without revoking and re-verifies next call', async () => {
    const { verify, close } = await registerHandoff();
    const firstCheck = Promise.withResolvers<boolean>();
    verify.mockReturnValueOnce(firstCheck.promise).mockResolvedValueOnce(true);

    const guards = [
      createWindowsChromeProxyGuard(profileName),
      createWindowsChromeProxyGuard(profileName),
    ];
    const batch = Promise.allSettled(
      guards.map((guard) => {
        if (!guard) throw new Error('isolated handoff guard is missing');
        return guard.assertOwnership();
      }),
    );
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
    firstCheck.reject(new ManagedChromeVerificationError(profileName, 'timeout'));

    for (const outcome of await batch) {
      expect(outcome).toMatchObject({
        status: 'rejected',
        reason: { name: 'ManagedChromeVerificationError' },
      });
    }
    expect(close).not.toHaveBeenCalled();

    await expect(guards[0]?.assertOwnership()).resolves.toBeUndefined();
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('still revokes with 409 if the profile changes while a transient verification timeout is in flight', async () => {
    const { runtime, verify } = await registerHandoff();
    const pending = Promise.withResolvers<boolean>();
    verify.mockReturnValueOnce(pending.promise);

    const callPromise = runtime.call({ action: 'status' });
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1));

    setBrowserRuntimeConfig({
      browser: {
        enabled: true,
        defaultProfile: profileName,
        profiles: { [profileName]: { cdpPort: port + 1, color: '#ff6600' } },
      },
    });
    const state = getBrowserControlState();
    if (state) {
      refreshResolvedBrowserConfigFromDisk({ current: state, refreshConfigFromDisk: true, mode: 'cached' });
    }
    pending.reject(new ManagedChromeVerificationError(profileName, 'timeout'));

    await expect(callPromise).resolves.toMatchObject({
      ok: false,
      status: 409,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it('propagates ManagedChromeVerificationError inside handoff verify while returning null on startup', async () => {
    const listener: ManagedChromeListener = { pid: 6321, createdAt: 1 };
    const launch: ManagedChromeLaunchIdentity = {
      cdpUrl: `http://127.0.0.1:${port}`,
      cdpPort: port,
      userDataDir: '/isolated/profile',
      executablePath: '/isolated/chrome.exe',
      launchedAt: 1,
    };
    const control: WindowsChromeProcessControl = {
      find: vi.fn<WindowsChromeProcessControl['find']>().mockRejectedValue(
        new ManagedChromeVerificationError('', 'command-failed'),
      ),
      close: vi.fn(async () => false),
    };

    await expect(findChromeListenerBefore(control, launch, Date.now() + 5_000)).resolves.toBeNull();

    const { runtime, verify } = await registerHandoff();
    verify.mockImplementation(async () => {
      const current = await findChromeListenerBefore(control, launch, Date.now() + 5_000);
      return current?.pid === listener.pid && current.createdAt === listener.createdAt;
    });
    await expect(runtime.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      status: 503,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    expect(isChromeCdpReady).not.toHaveBeenCalled();
  });
});
