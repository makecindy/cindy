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
import { createWindowsChromeProxyGuard } from '../_generated/extension/src/browser/local-dispatch.runtime.js';
import { refreshResolvedBrowserConfigFromDisk } from '../_generated/extension/src/browser/resolved-config-refresh.js';
import { resolveProfile } from '../_generated/extension/src/browser/config.js';
import { createBrowserControlRuntime } from '../runtime.js';
import type { BrowserControlRequest } from '../types.js';
import { setBrowserRuntimeConfig } from '../shim/runtime-config-snapshot.js';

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
});
