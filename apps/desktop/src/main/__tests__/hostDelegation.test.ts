import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import { createHostWallpaperProgressFrame, hostWallpaperProgressHeaders, type HostWallpaperStream } from '@cindy/maker-shared/host-event-stream';
import { DEVICE_LINK_RECONCILIATION_PROBE_MARKER } from '@cindy/maker-shared/device-link-contract';

import {
  HOST_CLIENT_CAPABILITIES,
  PROXIED_CHANNELS,
  claimProxiedChannels,
  claimProxiedEventChannels,
  createHostClient,
  createHostGhostComposerRead,
  createHostRelaunchActivityClientDelegate,
  installUnsupportedMakerFallbacks,
  readHostCapabilities,
  registerHostDelegatedIpc,
  registerHostDelegatedSync,
  forwardScheduleEvent,
  pushBelongsToOwner,
  resolveHostDelegation,
  startHostEventBridge,
} from '../host-delegation';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { deliverHostPreferencePush } from '../hostPluginPushDelivery';
import { createIpcChannelUsage } from '../ipcChannelUsage';
import { GhostInstallConsentWindowBridge } from '../cindy-brain/ghostInstallConsentWindowBridge.js';
import { __testing as invokeRegistry, dispatchLocalInvoke } from '../device-link/invoke-registry';

vi.mock('electron', () => ({ ipcMain: {} }));
vi.mock('../logger', () => ({ createLogger: () => ({}) }));

const roots: string[] = [];

function profileWithToken(token: string | null): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-delegation-'));
  roots.push(root);
  if (token !== null) fs.writeFileSync(path.join(root, 'host-api-token'), `${token}\n`, 'utf-8');
  return root;
}

afterEach(() => {
  invokeRegistry.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('forwards the legacy reconciliation probe without admitting a remote owner-stamped read', async () => {
  const session = { id: 'probe-session' };
  const request = vi.fn(async () => session);
  const assertTrusted = vi.fn(() => { throw new Error('UNTRUSTED_RENDERER'); });
  const ipcMain = { handle: invokeRegistry.register, removeHandler: vi.fn() };
  const channel = 'local-db:sessions:get';
  registerHostDelegatedIpc({ client: { request }, ipcMain, assertTrusted });

  await expect(dispatchLocalInvoke(channel, [session.id, DEVICE_LINK_RECONCILIATION_PROBE_MARKER]))
    .resolves.toEqual(session);
  expect(assertTrusted).not.toHaveBeenCalled();
  await expect(dispatchLocalInvoke(channel, [session.id, { dataOwnerId: 'fixture', ownerGeneration: 1 }]))
    .rejects.toThrow('UNTRUSTED_RENDERER');
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/sessions/get', { sessionId: session.id });
});

describe('resolveHostDelegation', () => {
  it('stays off without the env var', () => {
    expect(resolveHostDelegation({ env: {}, userDataDir: profileWithToken('t') })).toBeNull();
  });

  it('does not change desktop mode just because a host endpoint exists', () => {
    const userDataDir = profileWithToken('unit-test-token');
    fs.writeFileSync(path.join(userDataDir, 'host-endpoint.json'), JSON.stringify({pid: process.pid, baseUrl: 'http://127.0.0.1:3456'}));
    expect(resolveHostDelegation({env: {}, userDataDir})).toBeNull();
  });

  it('ignores an endpoint file whose process is gone', () => {
    const userDataDir = profileWithToken('unit-test-token');
    fs.writeFileSync(
      path.join(userDataDir, 'host-endpoint.json'),
      JSON.stringify({ pid: 999_999_999, baseUrl: 'http://127.0.0.1:3456' }),
    );
    expect(resolveHostDelegation({ env: {}, userDataDir })).toBeNull();
  });

  it('reads the loopback target and the profile token', () => {
    const userDataDir = profileWithToken('unit-test-token');
    expect(
      resolveHostDelegation({ env: { CINDY_HOST_API: 'http://127.0.0.1:3456/' }, userDataDir }),
    ).toEqual({ baseUrl: 'http://127.0.0.1:3456', token: 'unit-test-token' });
  });

  it('refuses a non-loopback host instead of sending the token off-machine', () => {
    expect(() =>
      resolveHostDelegation({
        env: { CINDY_HOST_API: 'https://example.com' },
        userDataDir: profileWithToken('unit-test-token'),
      }),
    ).toThrow(/loopback/);
  });

  it('refuses to boot without a profile token', () => {
    expect(() =>
      resolveHostDelegation({
        env: { CINDY_HOST_API: 'http://127.0.0.1:3456' },
        userDataDir: profileWithToken(null),
      }),
    ).toThrow(/host-api-token/);
  });
});

describe('host proxies', () => {
  it('replaces the covered channels and forwards the renderer args', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const removed: string[] = [];
    const ipcMain = {
      removeHandler: (channel: string) => {
        removed.push(channel);
      },
      handle: (
        channel: string,
        listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
      ) => {
        handlers.set(channel, listener);
      },
    };
    const requests: Array<{ path: string; body: unknown }> = [];
    const client = {
      request: async (requestPath: string, body?: unknown) => {
        requests.push({ path: requestPath, body });
        return [];
      },
    };

    const installed = registerHostDelegatedIpc({ client, ipcMain });

    expect(installed).toEqual(PROXIED_CHANNELS.map((entry) => entry.channel));
    expect(removed).toEqual(installed);
    await handlers.get('local-db:messages:list')!({} as IpcMainInvokeEvent, 'task-1', { limit: 50 });
    expect(requests.at(-1)).toEqual({
      path: '/api/messages/list',
      body: { sessionId: 'task-1', limit: 50, before: null },
    });
    await handlers.get('maker:input:enqueue')!({} as IpcMainInvokeEvent, 'task-1', {
      clientId: 'c1',
      text: 'hi',
    });
    expect(requests.at(-1)).toEqual({
      path: '/api/input/enqueue',
      body: { sessionId: 'task-1', item: { clientId: 'c1', text: 'hi' } },
    });

    await handlers.get('local-db:sessions:create')!({} as IpcMainInvokeEvent, { model: 'm' });
    expect(requests.at(-1)).toEqual({ path: '/api/sessions/create', body: { model: 'm' } });
    await handlers.get('maker:input:remove')!({} as IpcMainInvokeEvent, 'task-1', 'c1');
    expect(requests.at(-1)).toEqual({
      path: '/api/input/remove',
      body: { sessionId: 'task-1', clientId: 'c1' },
    });

    await handlers.get('maker:list-agent-commands')!({} as IpcMainInvokeEvent, 'codex', {
      sessionId: 'task-1',
    });
    expect(requests.at(-1)).toEqual({
      path: '/api/agent-commands',
      body: { agentKind: 'codex', sessionId: 'task-1' },
    });

    const accepted = await handlers.get('maker:send')!({} as IpcMainInvokeEvent, 'task-1', 'hello', {
      model: 'm1',
      workingDir: '/tmp',
    });
    expect(accepted).toEqual({ accepted: true });
    const send = requests.at(-1) as { path: string; body: { item: { text: string; model: string } } };
    expect(send.path).toBe('/api/input/enqueue');
    expect(send.body.item.text).toBe('hello');
    expect(send.body.item.model).toBe('m1');
  });

  it('sends only local folder and plugin worktree creations through the calling window', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipcMain = { removeHandler() {}, handle: (key: string, handler: never) => { handlers.set(key, handler); } };
    const direct: unknown[] = [];
    const client = { request: async (_path: string, body?: unknown) => { direct.push(body); return { id: 'direct' }; } };
    const trusted = {} as IpcMainInvokeEvent;
    const createWindowTask = vi.fn(async () => ({ id: 'window' }));
    registerHostDelegatedIpc({ client, ipcMain: ipcMain as never, createWindowTask, assertTrusted(event) {
      if (event !== trusted) throw new Error('untrusted page');
    } });
    const create = async (body: unknown, event = trusted) => handlers.get('local-db:sessions:create')!(event, body);
    const local = [{ writableDirs: ['/fixture'] }, { localPluginWorktree: { name: 'tree', sourceBranch: 'main' } }];
    for (const body of local) {
      expect(await create(body)).toEqual({ id: 'window' });
      expect(createWindowTask).toHaveBeenLastCalledWith(trusted, body);
      await expect(create(body, {} as IpcMainInvokeEvent)).rejects.toThrow('untrusted page');
    }
    expect(createWindowTask).toHaveBeenCalledTimes(2);
    expect(direct).toEqual([]);
    const ordinary = [{ model: 'm' }, { writableDirs: [] }, { writableDirs: ['/fixture'], remoteHostId: 'ssh' }];
    for (const body of ordinary) expect(await create(body)).toEqual({ id: 'direct' });
    expect(direct).toEqual(ordinary);
    expect(createWindowTask).toHaveBeenCalledTimes(2);
  });
});

describe('host proxy round trip', () => {
  it('keeps the Host response window open for repository imports only and refuses redirects', async () => {
    const timeouts: Array<number | undefined> = [];
    const trace = channel('undici:request:create');
    const observe = (event: unknown) => {
      const { request } = event as { request: { path: string; headersTimeout?: number } };
      if (request.path === '/api/project-info/desktop-set') timeouts.push(request.headersTimeout);
    };
    const server = http.createServer((req, res) => {
      req.resume();
      if (req.url === '/api/project-info/desktop-set') res.writeHead(307, { location: '/unexpected' });
      res.end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    trace.subscribe(observe);
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing Host port');
      const client = createHostClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: 'fixture' });
      for (const input of [{ create: true }, { create: true, repositoryUrl: 'https://example.com/repo.git' }]) {
        await expect(client.request('/api/project-info/desktop-set', { requestId: 'test', input })).rejects.toThrow();
      }
      expect(timeouts).toHaveLength(2);
      expect(timeouts[0] ?? 300_000).toBe(300_000);
      expect(timeouts[1]).toBe(61 * 60_000);
    } finally {
      trace.unsubscribe(observe);
      server.close();
      server.closeAllConnections();
    }
  });

  it('reaches a real loopback server with the bearer and maps the reply', async () => {
    const seen: Array<{ url?: string; auth?: string; body?: string }> = [];
    const server = http.createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        seen.push({ url: request.url, auth: request.headers.authorization, body });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify([{ id: 'task-1', title: 'from host' }]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
      const ipcMain = {
        removeHandler: () => {},
        handle: (
          channel: string,
          listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
        ) => {
          handlers.set(channel, listener);
        },
      };
      const client = createHostClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'unit-token' });
      registerHostDelegatedIpc({ client, ipcMain });

      const sessions = await handlers.get('local-db:sessions:list')!({} as IpcMainInvokeEvent);
      expect(sessions).toEqual([{ id: 'task-1', title: 'from host' }]);
      expect(seen.at(-1)).toMatchObject({
        url: '/api/sessions/list',
        auth: 'Bearer unit-token',
        body: 'null',
      });

      const projection = await handlers.get('maker:input:get-projection')!(
        {} as IpcMainInvokeEvent,
        'task-1',
      );
      expect(projection).toEqual([{ id: 'task-1', title: 'from host' }]);
      expect(JSON.parse(seen.at(-1)!.body!)).toEqual({ sessionId: 'task-1' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('createHostClient', () => {
  it('requires the selected trusted owner window and preserves preload confirmation objects', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const client = { request: vi.fn(async () => ({ handled: true })) };
    const ipcMain = { removeHandler() {}, handle: (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      handlers.set(channel, listener);
    } };
    const window = {} as IpcMainInvokeEvent;
    registerHostDelegatedIpc({ client, ipcMain });
    await expect(handlers.get('ghosts:confirm:resolve')!(window, { requestId: 'r1', confirmed: true }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(client.request).not.toHaveBeenCalled();
    registerHostDelegatedIpc({ client, ipcMain, authorizePluginApproval: event => event === window });
    await expect(handlers.get('ghosts:confirm:resolve')!({} as IpcMainInvokeEvent, { requestId: 'r1', confirmed: true }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(handlers.get('ghosts:confirm:resolve')!(window, { requestId: 'r1', confirmed: true }))
      .resolves.toEqual({ handled: true });
    expect(client.request).toHaveBeenCalledExactlyOnceWith('/api/ghosts/confirm/resolve', { requestId: 'r1', confirmed: true });
  });
  it('routes install decisions to the Desktop or Host that owns the pending prompt', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const client = { request: vi.fn(async () => ({ handled: true })) };
    const ownerWindow = { sender: { id: 7 } } as IpcMainInvokeEvent;
    const otherWindow = { sender: { id: 8 } } as IpcMainInvokeEvent;
    const bridge = new GhostInstallConsentWindowBridge();
    const assertTrusted = vi.fn((event: IpcMainInvokeEvent) => {
      if (event !== ownerWindow && event !== otherWindow) throw Object.assign(new Error('untrusted frame'), { code: 'PERMISSION_DENIED' });
    });
    registerHostDelegatedIpc({
      client,
      ipcMain: { removeHandler() {}, handle: (channel, handler) => { handlers.set(channel, handler); } },
      assertTrusted,
      authorizePluginApproval: (event, _, args) => event === ownerWindow
        && (args[0] as { requestId: string }).requestId === 'host-install',
      resolveLocalPluginInstallConsent: (senderId, raw) => {
        const { requestId, confirmed } = raw as { requestId: string; confirmed: boolean };
        return bridge.resolve(senderId, requestId, confirmed);
      },
    });
    const resolve = handlers.get('ghosts:install-consent:resolve')!;
    try {
      for (const confirmed of [true, false]) {
        let requestId = '';
        const pending = bridge.request({
          id: ownerWindow.sender.id,
          send: request => { requestId = request.requestId; return true; },
          dismiss() {},
        }, {
          initiator: 'user', origin: 'local-file',
          facts: { kind: 'install', ghostId: 'example-plugin', name: 'Example', version: '1.0.0', permissions: [] },
        });
        const reply = { requestId, confirmed };
        await expect(resolve(otherWindow, reply)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
        await expect(resolve({ sender: ownerWindow.sender } as IpcMainInvokeEvent, reply)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
        await expect(resolve(ownerWindow, reply)).resolves.toEqual({ handled: true });
        await expect(pending).resolves.toBe(confirmed);
        await expect(resolve(ownerWindow, reply)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      }
      expect(client.request).not.toHaveBeenCalled();
      const hostReply = { requestId: 'host-install', confirmed: true };
      await expect(resolve(otherWindow, hostReply)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      await expect(resolve(ownerWindow, hostReply)).resolves.toEqual({ handled: true });
      expect(client.request).toHaveBeenCalledExactlyOnceWith('/api/ghosts/install-consent/resolve', hostReply);

      const deferReply = { requestId: 'host-install', confirmed: true, deferAfterEngineTurns: true };
      await expect(resolve(ownerWindow, deferReply)).resolves.toEqual({ handled: true });
      expect(client.request).toHaveBeenLastCalledWith('/api/ghosts/install-consent/resolve', deferReply);

      const confirmResolve = handlers.get('ghosts:confirm:resolve')!;
      for (const bad of [
        { requestId: 'host-install', confirmed: false, deferAfterEngineTurns: true },
        { requestId: 'host-install', confirmed: true, deferAfterEngineTurns: 'yes' },
        { requestId: 'host-install', confirmed: true, deferAfterEngineTurns: true, alwaysAllowForge: true },
        { requestId: 'host-install', confirmed: true, grantForgeAlwaysAllow: true },
        { requestId: 'host-install', confirmed: true, permissionUpdates: [] },
        { requestId: 'host-install', cancel: true },
      ]) {
        await expect(resolve(ownerWindow, bad)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      }
      await expect(confirmResolve(ownerWindow, { requestId: 'host-install', confirmed: true, deferAfterEngineTurns: true }))
        .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    } finally {
      bridge.cancelAll();
    }
  });
  it('pins requests to the original Host instance and refuses redirects', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await createHostClient({ baseUrl: 'http://127.0.0.1:3456', token: 'fixture', instanceId: 'original' }).request('/api/input/enqueue', {});
    const [, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(options.headers).toMatchObject({ 'x-cindy-host-instance': 'original' });
    expect(options.redirect).toBe('error');
  });
  it('returns preload-compatible approval, steer and auth verdicts', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    registerHostDelegatedIpc({
      ipcMain: {
        removeHandler() {},
        handle: (channel, handler) => { handlers.set(channel, handler); },
      },
      client: { request: async () => ({ accepted: false, ok: true, isAuthenticated: false }) },
    });
    const event = {} as IpcMainInvokeEvent;
    await expect(handlers.get('maker:resolve-interaction')!(event, 'request-1', { behavior: 'allow' }))
      .resolves.toEqual({ accepted: false });
    await expect(handlers.get('maker:input:steer')!(event, 'task-1', { text: 'next' })).resolves.toBe(true);
    await expect(handlers.get('auth:refresh')!(event)).resolves.toBe(false);
  });

  it('sends the profile bearer and returns the parsed body', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const token = 'unit-test-token';
    const client = createHostClient({ baseUrl: 'http://127.0.0.1:3456', token });
    await expect(client.request('/api/providers', null)).resolves.toEqual({ ok: true });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:3456/api/providers');
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${token}`);
  });

  it('maps Host route rejections to typed IPC errors instead of a JSON message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' },
    }), { status: 409 })));
    const client = createHostClient({ baseUrl: 'http://127.0.0.1:3456', token: 't' });
    await expect(client.request('/api/ghosts/composer-list', {})).rejects.toMatchObject({
      code: 'OWNER_CHANGED',
      message: expect.stringContaining('The active account changed'),
    });
  });

  it('maps an unadvertised Host route to UNSUPPORTED_CAPABILITY', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })));
    const client = createHostClient({ baseUrl: 'http://127.0.0.1:3456', token: 't' });
    await expect(client.request('/api/ghosts/composer-list', {})).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
  });

  it('surfaces the host error text instead of a silent empty result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));
    const client = createHostClient({ baseUrl: 'http://127.0.0.1:3456', token: 't' });
    await expect(client.request('/api/providers')).rejects.toThrow('boom');
  });
});

describe('delegated failure exits', () => {
  it('re-checks the owner on the failure exit and keeps the business error when it is unchanged', async () => {
    let owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    const boom = new Error('boom');
    const read = createHostGhostComposerRead({ client: { request: async () => { throw boom; } }, readOwner: () => owner });
    await expect(read('/proj')).rejects.toBe(boom);

    const switching = {
      request: async () => {
        owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
        throw boom;
      },
    };
    const readWhileSwitching = createHostGhostComposerRead({ client: switching, readOwner: () => owner });
    await expect(readWhileSwitching('/proj'))
      .rejects.toMatchObject({ code: 'OWNER_CHANGED' });
  });

  it('passes the EventEmitter return value through the claimed on()', () => {
    const chained = { __marker: 7 };
    const target = {
      on(_channel: string, _listener: (...args: never[]) => unknown) { return chained; },
    } as unknown as {
      on(channel: string, listener: (...args: never[]) => unknown): unknown;
      __originalOn?: (channel: string, listener: (...args: never[]) => unknown) => unknown;
    };
    claimProxiedEventChannels(target, ['ghosts:errand-prefs'], () => {});
    expect(target.on('ghosts:other', () => {})).toBe(chained);
    expect(target.on('ghosts:errand-prefs', () => {})).toBe(target);
  });
});

describe('Host capability negotiation', () => {
  async function hostReply(handler: (pathname: string, body: unknown) => { status: number; body: unknown }) {
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk as Buffer));
      request.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        const reply = handler(request.url ?? '/', body);
        response.writeHead(reply.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return { baseUrl: `http://127.0.0.1:${port}`, close: () => server.close() };
  }

  function fakeIpc() {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    return {
      handlers,
      ipcMain: {
        removeHandler: (channel: string) => { handlers.delete(channel); },
        handle: (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
          handlers.set(channel, listener);
        },
      },
    };
  }

  it('leaves the local composer handler and mirrors alone when the Host does not advertise them', async () => {
    const host = await hostReply((pathname) => pathname === '/control/attachment'
      ? { status: 200, body: { protocol: 1, instanceId: 'base-point-host', ready: true } }
      : { status: 404, body: { error: 'not_found' } });
    afterEach(() => host.close());
    const client = createHostClient({ baseUrl: host.baseUrl, token: 'fixture' });
    const capabilities = await readHostCapabilities(client);
    expect(capabilities.size).toBe(0);
    expect(capabilities.has(HOST_CLIENT_CAPABILITIES.ghostComposerList)).toBe(false);

    const { handlers, ipcMain } = fakeIpc();
    const localComposer = async () => [{ manifest: { id: 'local-plugin', name: 'Local' } }];
    handlers.set('ghosts:composer-list', localComposer);
    const deps = { client, ipcMain, deferChannels: ['ghosts:composer-list'] as const };
    registerHostDelegatedIpc(deps);
    claimProxiedChannels(ipcMain, () => {}, [], deps.deferChannels);
    const desktopOwned = async () => [{ manifest: { id: 'desktop-owned', name: 'Owned' } }];
    ipcMain.handle('ghosts:composer-list', desktopOwned);
    expect(handlers.get('ghosts:composer-list')).toBe(desktopOwned);

    host.close();
  });

  it('uses the advertised Host composer route with the current owner stamp', async () => {
    const seen: Array<{ pathname: string; body: unknown }> = [];
    const host = await hostReply((pathname, body) => {
      seen.push({ pathname, body });
      if (pathname === '/control/attachment') {
        return { status: 200, body: { protocol: 1, instanceId: 'new-host', ready: true,
          capabilities: ['ghosts-mirrors', 'ghosts-composer-list'] } };
      }
      if (pathname === '/api/ghosts/composer-list') return { status: 200, body: [{ manifest: { id: 'host-plugin', name: 'Host' } }] };
      return { status: 404, body: { error: 'not_found' } };
    });
    const client = createHostClient({ baseUrl: host.baseUrl, token: 'fixture' });
    const capabilities = await readHostCapabilities(client);
    expect([...capabilities].sort()).toEqual(['ghosts-composer-list', 'ghosts-mirrors']);

    const owner = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
    const read = createHostGhostComposerRead({ client, readOwner: () => owner });
    await expect(read('/proj'))
      .resolves.toEqual([{ manifest: { id: 'host-plugin', name: 'Host' } }]);
    expect(seen.at(-1)).toEqual({
      pathname: '/api/ghosts/composer-list',
      body: { workingDir: '/proj', ownerId: 'owner-a', ownerGeneration: 3 },
    });
    host.close();
  });
});

describe('claimProxiedChannels and unsupported fallbacks', () => {
  it('allows registerHostDelegatedIpc even after claimProxiedChannels is called', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipcMain = {
      removeHandler: () => {},
      handle: (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      },
    };
    const client = { request: async () => ({ ok: true }) };

    claimProxiedChannels(ipcMain, () => {});
    registerHostDelegatedIpc({ client, ipcMain });

    expect(handlers.has('maker:get-capabilities')).toBe(true);
    const caps = await handlers.get('maker:get-capabilities')!({} as IpcMainInvokeEvent, 'codex');
    expect(caps).toEqual({ ok: true });
  });

  it('drops subsequent registrations of proxied channels without throwing', () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const dropped: string[] = [];
    const ipcMain = {
      removeHandler: () => {},
      handle: (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      },
    };
    const client = { request: async () => [] };
    registerHostDelegatedIpc({ client, ipcMain });
    claimProxiedChannels(ipcMain, (ch) => dropped.push(ch));

    ipcMain.handle('local-db:sessions:list', () => ['competing']);
    expect(dropped).toContain('local-db:sessions:list');
  });

  it('fails with UNSUPPORTED_CAPABILITY for unproxied maker:* channels via _invokeHandlers map', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipcMain = {
      _invokeHandlers: handlers,
      removeHandler: () => {},
      handle: (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      },
    };

    installUnsupportedMakerFallbacks({ ipcMain });

    const fallback = handlers.get('maker:remote-ssh:connect');
    expect(fallback).toBeDefined();
    await expect(fallback!({} as IpcMainInvokeEvent)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
  });

  function electronLikeIpcMain() {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipcMain = {
      _invokeHandlers: handlers,
      removeHandler: (channel: string) => { handlers.delete(channel); },
      handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) {
        if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
        handlers.set(channel, listener);
      },
      handleOnce(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) {
        this.handle(channel, listener);
      },
    };
    const invoke = async (channel: string) => {
      if (!handlers.has(channel)) throw new Error(`No handler registered for '${channel}'`);
      return handlers.get(channel)!({} as IpcMainInvokeEvent);
    };
    return { ipcMain, invoke };
  }

  it('answers the has() lookup Electron makes before get(), and counts unserved invokes', async () => {
    const { ipcMain, invoke } = electronLikeIpcMain();
    const usage = createIpcChannelUsage({ mode: 'client' });
    const logged: string[] = [];
    installUnsupportedMakerFallbacks({ ipcMain, usage, log: (channel) => logged.push(channel) });

    await expect(invoke('maker:remote-ssh:connect')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(invoke('maker:remote-ssh:connect')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(invoke('skillhub:list')).rejects.toThrow(/No handler registered/);

    expect(logged).toEqual(['maker:remote-ssh:connect']);
    expect(usage.report().channels).toEqual({
      'invoke:maker:remote-ssh:connect': { kind: 'invoke', count: 2, handled: 0, missing: 0, unsupported: 2 },
      'invoke:skillhub:list': { kind: 'invoke', count: 1, handled: 0, missing: 1, unsupported: 0 },
    });
  });

  it('still lets the desktop register a maker:* channel after the fallback is installed', async () => {
    const { ipcMain, invoke } = electronLikeIpcMain();
    const usage = createIpcChannelUsage({ mode: 'client' });
    installUnsupportedMakerFallbacks({ ipcMain, usage });

    expect(() => ipcMain.handle('maker:open-session-in-new-window', () => 'opened')).not.toThrow();
    expect(() => ipcMain.handleOnce('maker:once', () => 'once')).not.toThrow();
    await expect(invoke('maker:open-session-in-new-window')).resolves.toBe('opened');
    await expect(invoke('maker:once')).resolves.toBe('once');
    expect(() => ipcMain.handle('maker:open-session-in-new-window', () => 'again')).toThrow(/second handler/);
    expect(usage.report().channels).toEqual({});
  });

  it('fails with UNSUPPORTED_CAPABILITY for explicit unproxied channels list', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipcMain = {
      removeHandler: () => {},
      handle: (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      },
    };

    installUnsupportedMakerFallbacks({
      ipcMain,
      channels: ['maker:project-automation:pending-imports', 'maker:send'],
    });

    expect(handlers.has('maker:send')).toBe(false);
    expect(handlers.has('maker:project-automation:pending-imports')).toBe(true);
    await expect(
      handlers.get('maker:project-automation:pending-imports')!({} as IpcMainInvokeEvent),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
  });

  it('covers appearance, layout, project aliases, and auth in PROXIED_CHANNELS', () => {
    const channelNames = PROXIED_CHANNELS.map((c) => c.channel);
    expect(channelNames).toContain('appearance-settings:set-patch');
    expect(channelNames).toContain('appearance-settings:reset');
    expect(channelNames).toContain('layout:set');
    expect(channelNames).toContain('layout:reset');
    expect(channelNames).toContain('local-db:project-aliases:set');
    expect(channelNames).toContain('local-db:project-aliases:delete');
    expect(channelNames).toContain('auth:refresh');
    expect(channelNames).toContain('auth:get-state');
  });

  it('relays SSE events through startHostEventBridge and dispatches typed callbacks', async () => {
    const broadcasts: unknown[] = [];
    const projections: unknown[] = [];
    const interactions: unknown[] = [];
    const settingsChanged: Array<{ domain: string; value: unknown }> = [];
    const sessionEvents: unknown[] = [];
    const messageEvents: unknown[] = [];
    const historyChanges: unknown[] = [];
    const sidebarChanges: unknown[] = [];
    let projectAliasesNotified = false;
    const taskTagsChanges: Array<{ payload: unknown; ownerStamp: unknown }> = [];
    const errors: unknown[] = [];
    const pluginPushes: unknown[] = [];
    const scheduleEvents: Array<{ event: unknown; ownerStamp: unknown }> = [];

    const server = http.createServer((req, res) => {
      try {
        if (req.url?.startsWith('/events')) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          res.flushHeaders();
          res.write('data: {"seq":1,"type":"settings_changed","domain":"appearance","value":{"theme":"dark"}}\n\n');
          res.write('data: {"seq":2,"type":"session_changed","action":"create","sessionId":"s1"}\n\n');
          res.write('data: {"seq":3,"type":"message_created","sessionId":"s1","messageId":"m1"}\n\n');
          res.write('data: {"seq":4,"type":"project_aliases_changed","catalogChanged":true}\n\n');
          res.write('data: {"seq":5,"type":"input_projection","projection":{"sessionId":"s1","turnInProgress":true}}\n\n');
          res.write('data: {"seq":6,"type":"interaction_request","sessionId":"s1","request":{"requestId":"r1"}}\n\n');
          res.write('data: {"seq":7,"type":"text","sessionId":"s1"}\n\n');
          res.write('data: {"seq":8,"type":"message_deleted","sessionId":"s1","clientId":"draft"}\n\n');
          res.write('data: {"seq":9,"type":"error_persisted","sessionId":"s1","persistId":"err"}\n\n');
          res.write('data: {"seq":10,"type":"subagent_runs_changed","sessionId":"s1"}\n\n');
          res.write('data: {"seq":11,"type":"right_sidebar_tabs_changed","sessionId":"s1"}\n\n');
          res.write('data: {"seq":12,"type":"plugin_push","channel":"ghosts:changed","payload":{"ghosts":[]}}\n\n');
          res.write('data: {"seq":13,"type":"schedule_event","event":{"type":"fired","scheduleId":"s1","runId":"r1"},"ownerStamp":{"dataOwnerId":"o1","ownerGeneration":3}}\n\n');
          res.write('data: {"seq":14,"type":"group_resource_changed","groupId":"group-fixture","ownerStamp":{"dataOwnerId":"list-owner","ownerGeneration":7}}\n\n');
          res.write('data: {"seq":15,"type":"plugin_push","channel":"companion-wallpapers:changed","payload":{"buddy":{"wallpaperId":"cindy-studio"}},"ownerStamp":{"dataOwnerId":"o1","ownerGeneration":3}}\n\n');
          res.write('data: {"seq":16,"type":"plugin_push","channel":"session-import:progress","payload":{"requestId":"job","status":"done","startedAt":1,"finishedAt":2,"items":[]},"ownerStamp":{"dataOwnerId":"o1","ownerGeneration":3}}\n\n');
          res.write('data: {"seq":17,"type":"task_tags_changed","payload":{"tags":[{"id":"tag-1","name":"Review","color":"blue"}]},"ownerStamp":{"dataOwnerId":"o1","ownerGeneration":3}}\n\n');
        } else {
          res.writeHead(404);
          res.end();
        }
      } catch (e) {
        console.error('SERVER HANDLER ERROR:', e);
        res.writeHead(500);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    const stop = startHostEventBridge({
      baseUrl: `http://127.0.0.1:${port}`,
      token: 'test-token',
      broadcast: (payload) => broadcasts.push(payload),
      onInputProjection: (payload) => projections.push(payload),
      onInteractionRequest: (payload) => interactions.push(payload),
      onPluginPush: (channel, payload, ownerStamp) => pluginPushes.push({ channel, payload, ownerStamp }),
      onScheduleEvent: (event, ownerStamp) => scheduleEvents.push({ event, ownerStamp }),
      onSettingsChanged: (domain, value) => settingsChanged.push({ domain, value }),
      onSessionChanged: (event) => sessionEvents.push(event),
      onMessageCreated: (event) => messageEvents.push(event),
      onMessageDeleted: (event) => historyChanges.push(event),
      onErrorPersisted: (event) => historyChanges.push(event),
      onSubagentRunsChanged: (event) => historyChanges.push(event),
      onRightSidebarTabsChanged: (event) => sidebarChanges.push(event),
      onProjectAliasesChanged: event => {
        projectAliasesNotified = event.catalogChanged === true;
      },
      onTaskTagsChanged: (payload, ownerStamp) => taskTagsChanges.push({ payload, ownerStamp }),
      onError: (err) => {
        console.error('SSE bridge error:', err);
        errors.push(err);
      },
    });

    for (let i = 0; i < 20; i++) {
      if (historyChanges.length >= 3 && sidebarChanges.length && pluginPushes.length >= 4 && scheduleEvents.length && taskTagsChanges.length) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));

    expect(errors).toHaveLength(0);
    expect(broadcasts).toEqual([{ seq: 7, type: 'text', sessionId: 's1' }]);
    expect(projections).toEqual([{ sessionId: 's1', turnInProgress: true }]);
    expect(interactions).toEqual([{ sessionId: 's1', request: { requestId: 'r1' } }]);
    expect(pluginPushes).toEqual([
      { channel: 'ghosts:changed', payload: { ghosts: [] } },
      {
        channel: 'maker:bot-group:changed',
        payload: { groupId: 'group-fixture', change: 'updated' },
        ownerStamp: { dataOwnerId: 'list-owner', ownerGeneration: 7 },
      },
      {
        channel: 'companion-wallpapers:changed',
        payload: { buddy: { wallpaperId: 'cindy-studio' } },
        ownerStamp: { dataOwnerId: 'o1', ownerGeneration: 3 },
      },
      {
        channel: 'session-import:progress',
        payload: { requestId: 'job', status: 'done', startedAt: 1, finishedAt: 2, items: [] },
        ownerStamp: { dataOwnerId: 'o1', ownerGeneration: 3 },
      },
    ]);
    expect(scheduleEvents).toEqual([{
      event: { type: 'fired', scheduleId: 's1', runId: 'r1' },
      ownerStamp: { dataOwnerId: 'o1', ownerGeneration: 3 },
    }]);
    expect(settingsChanged).toEqual([{ domain: 'appearance', value: { theme: 'dark' } }]);
    expect(sessionEvents).toEqual([{ seq: 2, type: 'session_changed', action: 'create', sessionId: 's1' }]);
    expect(messageEvents).toEqual([{ seq: 3, type: 'message_created', sessionId: 's1', messageId: 'm1' }]);
    expect(historyChanges).toEqual([
      { seq: 8, type: 'message_deleted', sessionId: 's1', clientId: 'draft' },
      { seq: 9, type: 'error_persisted', sessionId: 's1', persistId: 'err' },
      { seq: 10, type: 'subagent_runs_changed', sessionId: 's1' },
    ]);
    expect(sidebarChanges).toEqual([{ sessionId: 's1' }]);
    expect(projectAliasesNotified).toBe(true);
    expect(taskTagsChanges).toEqual([{
      payload: { tags: [{ id: 'tag-1', name: 'Review', color: 'blue' }] },
      ownerStamp: { dataOwnerId: 'o1', ownerGeneration: 3 },
    }]);
  });

  it('forwards only validly stamped task_tags_changed SSE events and drops missing or malformed stamps', async () => {
    const activeOwner = { dataOwnerId: 'o1', ownerGeneration: 3 };
    const sent: unknown[][] = [];
    const broadcasts: unknown[] = [];
    const receivedStamps: unknown[] = [];

    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/events')) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.flushHeaders();
        res.write('data: {"seq":1,"type":"task_tags_changed","payload":{"tags":[{"id":"tag-1","name":"Review","color":"blue"}]},"ownerStamp":{"dataOwnerId":"o1","ownerGeneration":3}}\n\n');
        res.write('data: {"seq":2,"type":"task_tags_changed","payload":{"tags":[{"id":"tag-2","name":"Unstamped","color":"red"}]}}\n\n');
        res.write('data: {"seq":3,"type":"task_tags_changed","payload":{"tags":[{"id":"tag-3","name":"EmptyOwner","color":"green"}]},"ownerStamp":{"dataOwnerId":"","ownerGeneration":3}}\n\n');
        res.write('data: {"seq":4,"type":"task_tags_changed","payload":{"tags":[{"id":"tag-4","name":"Malformed","color":"yellow"}]},"ownerStamp":{"dataOwnerId":"o1"}}\n\n');
        res.write('data: {"seq":5,"type":"task_tags_changed","payload":{"tags":[{"id":"tag-5","name":"WrongOwner","color":"purple"}]},"ownerStamp":{"dataOwnerId":"o2","ownerGeneration":3}}\n\n');
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const stop = startHostEventBridge({
      baseUrl: `http://127.0.0.1:${port}`,
      token: 'test-token',
      broadcast: (payload) => broadcasts.push(payload),
      onTaskTagsChanged: (payload, ownerStamp) => {
        receivedStamps.push(ownerStamp);
        if (isDataOwnerPushStamp(ownerStamp) && ownerStamp.dataOwnerId && matchesHostIpcOwnerStamp(ownerStamp, activeOwner)) {
          sent.push(['local-db:task-tags:changed', payload, ownerStamp]);
        }
      },
    });

    try {
      await vi.waitFor(() => {
        expect(receivedStamps).toHaveLength(5);
      }, { timeout: 2000 });
    } finally {
      stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(broadcasts).toEqual([]);
    expect(receivedStamps).toHaveLength(5);
    expect(sent).toEqual([
      [
        'local-db:task-tags:changed',
        { tags: [{ id: 'tag-1', name: 'Review', color: 'blue' }] },
        activeOwner,
      ],
    ]);
  });
});

describe('forwardScheduleEvent', () => {
  const send = () => {
    const sent: unknown[] = [];
    return { sent, send: (event: unknown) => { sent.push(event); } };
  };

  it('uses the Host authoritative stamp, not the local process generation', () => {
    const hostAuthoritative = { dataOwnerId: 'owner-a', ownerGeneration: 7 };
    const localGeneration = { dataOwnerId: 'owner-a', ownerGeneration: 42 };
    const out = send();
    const event = { type: 'fired', scheduleId: 's1', runId: 'r1' };
    expect(forwardScheduleEvent({
      event,
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 7 },
      boundaryPending: false,
      currentOwner: hostAuthoritative,
      send: out.send,
    })).toBe(true);
    expect(out.sent).toEqual([event]);
    expect(pushBelongsToOwner({ dataOwnerId: 'owner-a', ownerGeneration: 7 }, localGeneration)).toBe(false);
  });

  it('drops a stale Host generation', () => {
    const out = send();
    expect(forwardScheduleEvent({
      event: { type: 'completed' },
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 6 },
      boundaryPending: false,
      currentOwner: { dataOwnerId: 'owner-a', ownerGeneration: 7 },
      send: out.send,
    })).toBe(false);
    expect(out.sent).toEqual([]);
  });

  it('after a reconnect only the new Host generation passes', () => {
    const out = send();
    const next = { dataOwnerId: 'owner-a', ownerGeneration: 8 };
    expect(forwardScheduleEvent({ event: {}, ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 7 },
      boundaryPending: false, currentOwner: next, send: out.send })).toBe(false);
    expect(forwardScheduleEvent({ event: { type: 'read' }, ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 8 },
      boundaryPending: false, currentOwner: next, send: out.send })).toBe(true);
  });

  it('drops everything while an account switch is pending', () => {
    const out = send();
    expect(forwardScheduleEvent({ event: {}, ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 7 },
      boundaryPending: true, currentOwner: { dataOwnerId: 'owner-a', ownerGeneration: 7 }, send: out.send })).toBe(false);
    expect(out.sent).toEqual([]);
  });
});

describe('pushBelongsToOwner', () => {
  const current = { dataOwnerId: 'owner-a', ownerGeneration: 4 };

  it('accepts only a well-formed stamp for the account the window shows', () => {
    expect(pushBelongsToOwner({ dataOwnerId: 'owner-a', ownerGeneration: 4 }, current)).toBe(true);
    expect(pushBelongsToOwner({ dataOwnerId: 'owner-b', ownerGeneration: 4 }, current)).toBe(false);
    expect(pushBelongsToOwner({ dataOwnerId: 'owner-a', ownerGeneration: 3 }, current)).toBe(false);
  });

  it('rejects a missing or malformed stamp instead of guessing an owner', () => {
    expect(pushBelongsToOwner(undefined, current)).toBe(false);
    expect(pushBelongsToOwner(null, current)).toBe(false);
    expect(pushBelongsToOwner({ dataOwnerId: 'owner-a' }, current)).toBe(false);
    expect(pushBelongsToOwner({ dataOwnerId: 'owner-a', ownerGeneration: '4' }, current)).toBe(false);
    expect(pushBelongsToOwner('owner-a', current)).toBe(false);
  });
});

it('delegates browser settings only from the trusted renderer and keeps Host authoritative', async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const ipcMain = { removeHandler: (key: string) => handlers.delete(key), handle: (key: string, fn: (...args: any[]) => unknown) => { handlers.set(key, fn); } };
  const trusted = {} as IpcMainInvokeEvent;
  const request = vi.fn(async () => ({ ok: true, active: 'user-browser' }));
  registerHostDelegatedIpc({ client: { request }, ipcMain, assertTrusted: event => { if (event !== trusted) throw Error('UNTRUSTED'); } });
  claimProxiedChannels(ipcMain, () => {});
  const local = vi.fn();
  ipcMain.handle('browser-backend:set-kind', local);
  await expect(handlers.get('browser-backend:set-kind')!({}, { kind: 'user-browser' })).rejects.toThrow('UNTRUSTED');
  expect(request).not.toHaveBeenCalled();
  await expect(handlers.get('browser-backend:set-kind')!(trusted, { kind: 'user-browser' })).resolves.toEqual({ ok: true, active: 'user-browser' });
  expect(request).toHaveBeenCalledWith('/api/browser-backend/set-kind', { kind: 'user-browser' });
  expect(local).not.toHaveBeenCalled();
});

it('routes a delegated project mutation through its window-bound authorization adapter', async () => {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const ipcMain = { removeHandler() {}, handle(channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) { handlers.set(channel, fn); } };
  const client = { request: vi.fn(async () => ({})) };
  const event = {} as IpcMainInvokeEvent;
  const input = { create: true, projectKey: 'local:', repositoryUrl: 'https://gitlab.com/team/demo' };
  const channel = 'sidebar-settings:set-project-info';
  registerHostDelegatedIpc({ client, ipcMain, assertTrusted() {} });
  await expect(handlers.get(channel)!(event, input)).rejects.toThrow('PERMISSION_DENIED');
  const forwardProjectWrite = vi.fn(async () => ({}));
  registerHostDelegatedIpc({ client, ipcMain, assertTrusted() {}, forwardProjectWrite });
  await handlers.get(channel)!(event, input);
  expect(forwardProjectWrite).toHaveBeenCalledWith(client, event, input);
  expect(client.request).not.toHaveBeenCalled();
});

it('enforces trusted renderer admission for local-db:messages:work-details in Host client mode', async () => {
  const event = {} as IpcMainInvokeEvent;
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const ipcMain = {
    handle: (ch: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => handlers.set(ch, fn),
    removeHandler: (ch: string) => handlers.delete(ch),
  };
  let trustedChecks = 0;
  let requestedPath: string | null = null;
  registerHostDelegatedIpc({
    ipcMain,
    client: {
      request: async (path: string) => { requestedPath = path; return { messages: [] }; },
    },
    assertTrusted: () => { trustedChecks += 1; },
  });
  const handler = handlers.get('local-db:messages:work-details');
  expect(handler).toBeTypeOf('function');
  await handler!(event, 's1', { key: 'work-1', firstMessageId: 'm1', lastMessageId: 'm2' }, {});
  expect(trustedChecks).toBe(1);
  expect(requestedPath).toBe('/api/messages/work-details');

  const noGuardHandlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  registerHostDelegatedIpc({
    ipcMain: {
      handle: (ch: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => noGuardHandlers.set(ch, fn),
      removeHandler: (ch: string) => noGuardHandlers.delete(ch),
    },
    client: { request: async () => ({ messages: [] }) },
  });
  await expect(noGuardHandlers.get('local-db:messages:work-details')!(event, 's1', {}, {})).rejects.toThrow(/Trusted renderer admission is required/);
});

it('forwards new_maker_worktree_branch_changed SSE events through onPluginPush with strict ownerStamp gating', async () => {
  const activeOwner = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
  const staleOwner = { dataOwnerId: 'owner-a', ownerGeneration: 2 };
  const sent: unknown[][] = [];
  const broadcasts: unknown[] = [];
  const pluginPushes: Array<{ channel: string; payload: unknown; ownerStamp?: unknown }> = [];
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/events')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.flushHeaders();
      res.write('data: {"seq":1,"type":"new_maker_worktree_branch_changed","snapshot":{"baseRepo":"/repo","sourceBranch":"release/v2","revision":2},"ownerStamp":{"dataOwnerId":"owner-a","ownerGeneration":3}}\n\n');
      res.write('data: {"seq":2,"type":"new_maker_worktree_branch_changed","snapshot":{"baseRepo":"/repo","sourceBranch":"missing-stamp","revision":3}}\n\n');
      res.write('data: {"seq":3,"type":"new_maker_worktree_branch_changed","snapshot":{"baseRepo":"/repo","sourceBranch":"stale-stamp","revision":4},"ownerStamp":{"dataOwnerId":"owner-a","ownerGeneration":2}}\n\n');
      res.write('data: {"seq":4,"type":"text","sessionId":"s1"}\n\n');
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (...args: unknown[]) => {
        sent.push(args);
      },
    },
  };
  const stop = startHostEventBridge({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'test-token',
    broadcast: (payload) => {
      broadcasts.push(payload);
      if ((payload as { seq?: number } | null)?.seq === 4) resolveDone();
    },
    onPluginPush: (channel, payload, ownerStamp) => {
      pluginPushes.push({ channel, payload, ownerStamp });
      deliverHostPreferencePush(channel, payload, ownerStamp, [win], () => true, () => activeOwner);
    },
  });

  try {
    await done;
  } finally {
    stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  expect(broadcasts).toEqual([{ seq: 4, type: 'text', sessionId: 's1' }]);
  expect(pluginPushes).toEqual([
    {
      channel: 'maker:new-maker-worktree-branch:changed',
      payload: { baseRepo: '/repo', sourceBranch: 'release/v2', revision: 2 },
      ownerStamp: activeOwner,
    },
    {
      channel: 'maker:new-maker-worktree-branch:changed',
      payload: { baseRepo: '/repo', sourceBranch: 'missing-stamp', revision: 3 },
      ownerStamp: undefined,
    },
    {
      channel: 'maker:new-maker-worktree-branch:changed',
      payload: { baseRepo: '/repo', sourceBranch: 'stale-stamp', revision: 4 },
      ownerStamp: staleOwner,
    },
  ]);
  expect(sent).toEqual([
    [
      'maker:new-maker-worktree-branch:changed',
      { baseRepo: '/repo', sourceBranch: 'release/v2', revision: 2 },
      activeOwner,
    ],
  ]);
});

it('proxies all 9 single-writer auth account & login channels with trusted-renderer admission and sanitized error decoding', async () => {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const ipcMain = {
    handle: (ch: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => handlers.set(ch, fn),
    removeHandler: (ch: string) => handlers.delete(ch),
  };
  const trusted = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;
  const untrusted = { sender: { id: 2 } } as unknown as IpcMainInvokeEvent;
  const calls: Array<{ path: string; body: unknown }> = [];
  registerHostDelegatedIpc({
    ipcMain,
    assertTrusted: (event) => {
      if (event !== trusted) throw new Error('UNTRUSTED_RENDERER');
    },
    client: {
      request: async (reqPath: string, body: unknown) => {
        calls.push({ path: reqPath, body });
        return { ok: true, path: reqPath };
      },
    },
  });

  const authChannels: Array<[string, string, unknown[]]> = [
    ['auth:logout', '/api/auth/logout', []],
    ['auth:accounts:list', '/api/auth/accounts/list', []],
    ['auth:accounts:sync', '/api/auth/accounts/sync', []],
    ['auth:accounts:switch', '/api/auth/accounts/switch', ['["global","b"]', { interruptConfirmed: true }]],
    ['auth:accounts:begin-add', '/api/auth/accounts/add/begin', []],
    ['auth:accounts:cancel-add', '/api/auth/accounts/add/cancel', []],
    ['auth:dispatch-login-action', '/api/auth/accounts/add/action', [{ type: 'discover', email: 'a@b.invalid' }]],
    ['auth:get-login-state', '/api/auth/accounts/add/state', []],
    ['auth:get-captcha-challenge-url', '/api/auth/accounts/add/captcha-url', []],
  ];

  for (const [channel, expectedPath, args] of authChannels) {
    const fn = handlers.get(channel);
    expect(fn, `handler registered for ${channel}`).toBeTypeOf('function');
    await expect(fn!(untrusted, ...args)).rejects.toThrow('UNTRUSTED_RENDERER');
    await fn!(trusted, ...args);
    expect(calls.at(-1)?.path).toBe(expectedPath);
  }
  const switchCall = calls.find((c) => c.path === '/api/auth/accounts/switch');
  expect(switchCall?.body).toEqual({ accountKey: '["global","b"]', interruptConfirmed: true });

  await handlers.get('auth:accounts:switch')!(trusted, '["global","target"]', {
    accountKey: '["global","hijack"]',
    interruptConfirmed: 'yes',
    extra: 1,
  });
  expect(calls.at(-1)?.body).toEqual({ accountKey: '["global","target"]' });

  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    const client = createHostClient({ baseUrl: 'http://127.0.0.1:1', token: 'tok', instanceId: 'inst-1' });
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'RUNNING_TURNS_CONFIRMATION_REQUIRED' }), { status: 409 }),
    );
    await expect(client.request('/api/auth/logout', {}))
      .rejects.toMatchObject({ code: 'RUNNING_TURNS_CONFIRMATION_REQUIRED' });
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'RUNNING_TURNS_CONFIRMATION_REQUIRED' }), { status: 409 }),
    );
    await expect(client.request('/api/auth/accounts/switch', { accountKey: 'b' }))
      .rejects.toMatchObject({ code: 'RUNNING_TURNS_CONFIRMATION_REQUIRED', message: '[RUNNING_TURNS_CONFIRMATION_REQUIRED] RUNNING_TURNS_CONFIRMATION_REQUIRED' });

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'HOST_PROFILE_IN_USE_BY_DESKTOP' }), { status: 409 }),
    );
    await expect(client.request('/api/auth/accounts/switch', { accountKey: 'b' }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP' });
  } finally {
    fetchSpy.mockRestore();
  }
});

it('uses the refreshed plugin roster for trusted task review batches without re-fetching it', async () => {
  let resolve!: (value: unknown) => void;
  const request = vi.fn().mockResolvedValueOnce([['review', 'Reviews']])
    .mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const roster = registerHostDelegatedSync({
    channel: 'ghosts:list', path: '/api/ghosts', client: { request }, ipcMain: { on: vi.fn() },
  });
  await roster.ready;
  const readTaskPrPlugins = vi.fn(async () => await roster.readCurrent() as [string, string][]);
  const channel = 'ghosts:card:list-by-session';
  const cards = vi.fn().mockResolvedValue({ taskPrs: [{ ghostId: 'review' }] });
  let trusted = false;
  let ownerGeneration = 1;
  registerHostDelegatedIpc({
    client: { request: cards }, ipcMain: { handle: invokeRegistry.register, removeHandler: vi.fn() },
    assertTrusted: () => { if (!trusted) throw new Error('UNTRUSTED_RENDERER'); },
    readOwnerStamp: () => ({ dataOwnerId: 'test', ownerGeneration }), readTaskPrPlugins,
  });
  const query = [{ taskPrSessionIds: ['one'] }];
  await expect(dispatchLocalInvoke(channel, query)).rejects.toThrow('UNTRUSTED_RENDERER');
  expect(cards).not.toHaveBeenCalled();
  cards.mockResolvedValueOnce({ cards: [] });
  await expect(dispatchLocalInvoke(channel, ['one'])).resolves.toEqual({ cards: [] });
  expect(readTaskPrPlugins).not.toHaveBeenCalled();
  trusted = true;
  const refresh = roster.refresh();
  const batch = dispatchLocalInvoke(channel, query);
  await vi.waitFor(() => expect(readTaskPrPlugins).toHaveBeenCalledOnce());
  resolve([]);
  await refresh;
  await expect(batch).resolves.toEqual({ taskPrs: [{ ghostId: 'review' }], taskPrPlugins: [] });
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce([['review', 'Reviews']]).mockRejectedValueOnce(new Error('offline'));
  await roster.refresh();
  await expect(roster.readCurrent()).resolves.toEqual([['review', 'Reviews']]);
  await expect(roster.refresh()).rejects.toThrow('offline');
  request.mockResolvedValueOnce([['review', 'Reviews']]);
  await expect(dispatchLocalInvoke(channel, query)).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
  const recovered = await Promise.all([dispatchLocalInvoke(channel, query), dispatchLocalInvoke(channel, query)]);
  expect(recovered).toEqual(Array(2).fill({ taskPrs: [{ ghostId: 'review' }], taskPrPlugins: [['review', 'Reviews']] }));
  expect(request).toHaveBeenCalledTimes(5);
  const changed = dispatchLocalInvoke(channel, query);
  ownerGeneration++;
  await expect(changed).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
});

it('shapes a delegated sync reply for the window that asked without changing the cache', async () => {
  const listeners = new Map<string, (event: { returnValue: unknown }) => void>();
  const guest = { returnValue: undefined as unknown };
  const handle = registerHostDelegatedSync({
    channel: 'ghosts:list', path: '/api/ghosts',
    client: { request: async () => ['shared', 'trusted-only'] },
    replyFor: (event, value) => event === guest ? (value as string[]).slice(0, 1) : value,
    ipcMain: { on: (channel, listener) => { listeners.set(channel, listener); } },
  });
  await handle.ready;
  const trusted = { returnValue: undefined as unknown };
  listeners.get('ghosts:list')!(guest);
  listeners.get('ghosts:list')!(trusted);
  expect(guest.returnValue).toEqual(['shared']);
  expect(trusted.returnValue).toEqual(['shared', 'trusted-only']);
});

it('clears and refreshes registerHostDelegatedSync caches on account switch and discards stale in-flight A responses (§8.6)', async () => {
  const listeners = new Map<string, (event: { returnValue: unknown }) => void>();
  const ipcMain = {
    on: (ch: string, fn: (event: { returnValue: unknown }) => void) => { listeners.set(ch, fn); },
  };
  let resolveA!: (val: unknown) => void;
  let callIndex = 0;
  const client = {
    request: vi.fn(() => {
      callIndex += 1;
      if (callIndex === 1) return Promise.resolve([{ id: 'ghost-a' }]);
      if (callIndex === 2) return new Promise((r) => { resolveA = r; });
      return Promise.resolve([{ id: 'ghost-b' }]);
    }),
  };

  const handle = registerHostDelegatedSync({
    channel: 'ghosts:list',
    path: '/api/ghosts',
    client,
    map: (res) => ({ ghosts: Array.isArray(res) ? res : [] }),
    fallback: { ghosts: [] },
    ipcMain,
  });

  expect(listeners.has('ghosts:list')).toBe(true);
  const preReadyEvt: { returnValue: unknown } = { returnValue: undefined };
  listeners.get('ghosts:list')!(preReadyEvt);
  expect(preReadyEvt.returnValue).toEqual({ ghosts: [] });

  await handle.ready;

  const readSync = () => {
    const evt: { returnValue: unknown } = { returnValue: undefined };
    listeners.get('ghosts:list')!(evt);
    return evt.returnValue;
  };
  expect(readSync()).toEqual({ ghosts: [{ id: 'ghost-a' }] });

  const staleRefresh = handle.refresh();
  const staleRead = handle.readCurrent();
  handle.clear();
  expect(readSync()).toEqual({ ghosts: [] });

  await handle.refresh();
  resolveA([{ id: 'stale-ghost-a' }]);
  await staleRefresh;
  await expect(staleRead).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(handle.readCurrent()).resolves.toEqual({ ghosts: [{ id: 'ghost-b' }] });
  expect(readSync()).toEqual({ ghosts: [{ id: 'ghost-b' }] });

  const failedListeners = new Map<string, (event: { returnValue: unknown }) => void>();
  const failedHandle = registerHostDelegatedSync({
    channel: 'ghosts:list-signed-out',
    path: '/api/ghosts',
    client: { request: vi.fn(async () => { throw new Error('409 owner_runtime_unavailable'); }) },
    fallback: { ghosts: [] },
    ipcMain: { on: (ch, fn) => { failedListeners.set(ch, fn); } },
  });
  await expect(failedHandle.ready).resolves.toBeUndefined();
  const signedOutEvt: { returnValue: unknown } = { returnValue: undefined };
  failedListeners.get('ghosts:list-signed-out')!(signedOutEvt);
  expect(signedOutEvt.returnValue).toEqual({ ghosts: [] });
});

it('proxies update-relaunch:blocking-activity and blocking-summary with trusted admission, local driver busy, post-await re-check, and unconditional fail-closed', async () => {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const ipcMain = {
    handle: (ch: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => handlers.set(ch, fn),
    removeHandler: (ch: string) => handlers.delete(ch),
  };
  const trusted = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;
  const untrusted = { sender: { id: 2 } } as unknown as IpcMainInvokeEvent;
  let localBusy = false;
  let flipLocalBusyDuringRequest = false;
  let nextResponse: unknown = { busy: false };
  let nextError: Error | null = null;
  const calls: Array<{ path: string; body: unknown }> = [];
  const client = {
    request: async (reqPath: string, body: unknown) => {
      calls.push({ path: reqPath, body });
      if (flipLocalBusyDuringRequest) localBusy = true;
      if (nextError) throw nextError;
      return nextResponse;
    },
  };

  registerHostDelegatedIpc({
    ipcMain,
    client,
    assertTrusted: (ev) => {
      if (ev !== trusted) throw new Error('PERMISSION_DENIED');
    },
    relaunchActivity: {
      isLocalBusy: () => localBusy,
    },
  });

  const blocking = handlers.get('update-relaunch:blocking-activity')!;
  const summary = handlers.get('update-relaunch:blocking-summary')!;
  expect(blocking).toBeTypeOf('function');
  expect(summary).toBeTypeOf('function');

  await expect(blocking(untrusted)).rejects.toThrow('PERMISSION_DENIED');
  await expect(summary(untrusted)).rejects.toThrow('PERMISSION_DENIED');
  expect(calls).toHaveLength(0);

  await expect(blocking(trusted, { silent: true, extra: 'drop' })).resolves.toBe(false);
  expect(calls.at(-1)).toEqual({ path: '/api/relaunch/blocking-activity', body: { silent: true } });
  await expect(blocking(trusted, { silent: 'yes' })).resolves.toBe(false);
  expect(calls.at(-1)).toEqual({ path: '/api/relaunch/blocking-activity', body: {} });

  nextResponse = { busy: true, categories: ['companion'], companionNames: ['Alice'] };
  await expect(summary(trusted)).resolves.toEqual({ busy: true, categories: ['companion'], companionNames: ['Alice'] });
  nextResponse = { busy: 'not-a-bool', categories: ['companion'], companionNames: ['Alice'] };
  await expect(summary(trusted)).resolves.toEqual({ busy: true, categories: [], companionNames: [] });

  localBusy = true;
  nextResponse = { busy: true, categories: ['companion'], companionNames: ['Alice'] };
  const callsBeforeLocal = calls.length;
  await expect(blocking(trusted)).resolves.toBe(true);
  await expect(summary(trusted)).resolves.toEqual({ busy: true, categories: [], companionNames: [] });
  expect(calls.length).toBe(callsBeforeLocal);
  localBusy = false;

  nextResponse = { busy: false, categories: [], companionNames: [] };
  flipLocalBusyDuringRequest = true;
  await expect(blocking(trusted)).resolves.toBe(true);
  localBusy = false;
  nextResponse = { busy: true, categories: ['companion'], companionNames: ['Alice'] };
  await expect(summary(trusted)).resolves.toEqual({ busy: true, categories: [], companionNames: [] });
  flipLocalBusyDuringRequest = false;
  localBusy = false;

  nextError = new Error('connect ECONNREFUSED');
  await expect(blocking(trusted)).resolves.toBe(true);
  await expect(summary(trusted)).resolves.toEqual({ busy: true, categories: [], companionNames: [] });
  nextError = new Error(JSON.stringify({ error: 'owner_runtime_unavailable' }));
  await expect(blocking(trusted)).resolves.toBe(true);
  await expect(summary(trusted)).resolves.toEqual({ busy: true, categories: [], companionNames: [] });

  const delegate = createHostRelaunchActivityClientDelegate(client, {
    isLocalBusy: () => localBusy,
  });
  await expect(delegate.readBlockingActivity()).resolves.toEqual({ busy: true, reasons: ['host-probe-failed'] });
  await expect(delegate.readActivityStatus()).resolves.toEqual({ busy: true });
  await expect(delegate.readBackgroundActivity()).resolves.toEqual({ busy: true, reasons: ['host-probe-failed'] });

  nextError = null;
  nextResponse = { busy: false, activeTaskCount: 0, hasNonResumableBackgroundWork: false };
  await expect(delegate.readBlockingActivity()).resolves.toEqual({ busy: false, reasons: [] });
  await expect(delegate.readActivityStatus()).resolves.toEqual({
    busy: false,
    activeTaskCount: 0,
    hasNonResumableBackgroundWork: false,
  });
  await expect(delegate.readBackgroundActivity()).resolves.toEqual({ busy: false, reasons: [] });

  flipLocalBusyDuringRequest = true;
  await expect(delegate.readBlockingActivity()).resolves.toEqual({ busy: true, reasons: ['computer-driver-maintenance'] });
  localBusy = false;
  await expect(delegate.readActivityStatus()).resolves.toEqual({
    busy: true,
    activeTaskCount: 0,
    hasNonResumableBackgroundWork: true,
  });
  localBusy = false;
  await expect(delegate.readBackgroundActivity()).resolves.toEqual({ busy: true, reasons: ['computer-driver-maintenance'] });
  flipLocalBusyDuringRequest = false;
  localBusy = false;

  nextResponse = { busy: true, activeTaskCount: 2, hasNonResumableBackgroundWork: false };
  await expect(delegate.readActivityStatus()).resolves.toEqual({
    busy: true,
    activeTaskCount: 2,
    hasNonResumableBackgroundWork: false,
  });
  localBusy = true;
  await expect(delegate.readActivityStatus()).resolves.toEqual({
    busy: true,
    activeTaskCount: 2,
    hasNonResumableBackgroundWork: true,
  });
});

it('uses long-running node:http transport instead of undici fetch for synchronous repository clones', async () => {
  const received: Array<{ path: string; body: unknown }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push({ path: req.url ?? '', body: parsed });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, createdProjectKey: 'local:/Projects/Demo' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    const client = createHostClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'tok', instanceId: 'inst-clone' });
    const desktopSyncReply = await client.request('/api/project-info/desktop-set', {
      input: {
        create: true,
        repositoryUrl: 'https://github.com/makecindy/cindy',
        projectKey: 'local:',
        field: 'profile',
        value: { name: 'Cindy' },
      },
    });
    expect(desktopSyncReply).toEqual({ ok: true, createdProjectKey: 'local:/Projects/Demo' });
    const directSyncReply = await client.request('/api/project-info/set', {
      create: true,
      repositoryUrl: 'https://github.com/makecindy/cindy',
      projectKey: 'local:',
      field: 'profile',
      value: { name: 'Cindy' },
    });
    expect(directSyncReply).toEqual({ ok: true, createdProjectKey: 'local:/Projects/Demo' });
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, importJob: { id: 'imp-1' } }), { status: 200 }),
    );
    const asyncReply = await client.request('/api/project-info/desktop-set', {
      input: {
        create: true,
        asyncImport: true,
        repositoryUrl: 'https://github.com/makecindy/cindy',
        projectKey: 'local:',
        field: 'profile',
        value: { name: 'Cindy' },
      },
    });
    expect(asyncReply).toEqual({ ok: true, importJob: { id: 'imp-1' } });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(received).toHaveLength(2);
  } finally {
    fetchSpy.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('rejects cleanly without unhandled errors when a long-running sync clone request signal is already aborted or aborts in flight', async () => {
  let requestsSeen = 0;
  const openResponses: http.ServerResponse[] = [];
  const server = http.createServer((_req, res) => {
    requestsSeen += 1;
    openResponses.push(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const client = createHostClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'tok', instanceId: 'inst-abort' });
  const body = {
    input: {
      create: true,
      repositoryUrl: 'https://github.com/makecindy/cindy',
      projectKey: 'local:',
      field: 'profile',
      value: { name: 'Cindy' },
    },
  };
  try {
    const preAborted = new AbortController();
    preAborted.abort(new Error('already cancelled'));
    await expect(client.request('/api/project-info/desktop-set', body, preAborted.signal)).rejects.toThrow('already cancelled');
    expect(requestsSeen).toBe(0);

    const preAbortedDefault = new AbortController();
    preAbortedDefault.abort();
    await expect(client.request('/api/project-info/desktop-set', body, preAbortedDefault.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestsSeen).toBe(0);

    const midFlight = new AbortController();
    const pending = client.request('/api/project-info/desktop-set', body, midFlight.signal);
    await vi.waitFor(() => expect(requestsSeen).toBe(1));
    midFlight.abort(new Error('aborted mid flight'));
    await expect(pending).rejects.toThrow('aborted mid flight');
  } finally {
    for (const res of openResponses) {
      if (!res.writableEnded) res.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('routes negotiated wallpaper progress only to the original stream, document, owner and download', async () => {
  const owner = { dataOwnerId: 'account', ownerGeneration: 2 };
  const ownerStamp = { ...owner };
  const a = '019c1234-5678-7abc-8def-000000000001';
  const b = '019c1234-5678-7abc-8def-000000000002';
  const first = new AbortController(), second = new AbortController();
  const left = vi.fn(), right = vi.fn(), broadcast = vi.fn(), onPluginPush = vi.fn();
  const ready = Promise.withResolvers<HostWallpaperStream>();
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { output = controller; } });
  let streamId = '';
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    streamId = new Headers(init.headers).get('x-cindy-model-connection')!;
    return new Response(body, { headers: {
      'x-cindy-event-protocol': '2', ...hostWallpaperProgressHeaders(new URL(url).searchParams, true),
    } });
  });
  const encode = new TextEncoder();
  const send = (...frames: object[]) => output.enqueue(encode.encode(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('')));
  const control = { type: 'host_stream', runtime: 'host', seq: 0, reason: 'initial' };
  const stop = startHostEventBridge({
    baseUrl: 'http://127.0.0.1', instanceId: 'host', token: 'fixture', owner: () => owner,
    broadcast, onPluginPush, onModelConnection: vi.fn(), onWallpaperProgressReady: ready.resolve, onError: ready.reject,
  });
  try {
    send({ ...control, phase: 'start' }, { ...control, phase: 'ready' });
    const stream = await ready.promise;
    expect(stream.streamId).toBe(streamId);
    const remove = stream.subscribe(a, 'job', first.signal, left);
    stream.subscribe(b, 'job', second.signal, right);
    expect(() => stream.subscribe(a, 'job', second.signal, right)).toThrow();
    const progress = { wallpaperId: 'cindy-neon', kind: 'image' as const, loaded: 0, total: 100 };
    const frame = createHostWallpaperProgressFrame({ documentId: a, streamId, downloadId: 'job', ownerStamp, progress });
    const barrier = async (seq: number, ...frames: object[]) => {
      const sent = Promise.withResolvers<void>();
      broadcast.mockImplementationOnce(() => sent.resolve());
      send(...frames, { type: 'sentinel', seq });
      await sent.promise;
      expect(broadcast.mock.calls).toEqual([[{ type: 'sentinel', seq }]]);
      broadcast.mockClear();
    };
    await barrier(1, { ...frame, streamId: 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
      { ...frame, downloadId: 'other' }, { ...frame, ownerStamp: { ...ownerStamp, ownerGeneration: 3 } }, frame);
    expect(left.mock.calls).toEqual([[progress]]);
    expect(right).not.toHaveBeenCalled();
    first.abort();
    const unsubscribe = stream.subscribe(b, 'other', second.signal, left);
    unsubscribe();
    await barrier(2, frame, { ...frame, documentId: b, downloadId: 'other' }, { ...frame, documentId: b });
    remove();
    expect(left).toHaveBeenCalledOnce();
    expect(right).toHaveBeenCalledOnce();
    owner.ownerGeneration++;
    await barrier(3, { ...frame, documentId: b });
    owner.dataOwnerId = 'other';
    owner.ownerGeneration--;
    await barrier(4, { ...frame, documentId: b });
    expect(right).toHaveBeenCalledOnce();
    expect(onPluginPush).not.toHaveBeenCalled();
    stop();
    expect(stream.signal.aborted).toBe(true);
    expect(() => stream.subscribe(b, 'another', second.signal, right)).toThrow();
  } finally { stop(); }
});

it('forwards string withdrawalReason on interaction_dismissed SSE events without forwarding decision', async () => {
  const dismissed: unknown[] = [];
  const broadcasts: unknown[] = [];
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/events')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.flushHeaders();
      res.write('data: {"seq":1,"type":"interaction_dismissed","sessionId":"s1","requestId":"ask-1","reason":"question_withdrawn","withdrawalReason":"已从日志确认","decision":{"kind":"ask_user_question","answers":{"q1":"private-draft"}}}\n\n');
      res.write('data: {"seq":2,"type":"interaction_dismissed","sessionId":"s1","requestId":"ask-empty","reason":"question_withdrawn","withdrawalReason":""}\n\n');
      res.write('data: {"seq":3,"type":"interaction_dismissed","sessionId":"s1","requestId":"ask-nonstring","reason":"question_withdrawn","withdrawalReason":123}\n\n');
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const stop = startHostEventBridge({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'test-token',
    broadcast: (payload) => broadcasts.push(payload),
    onInteractionDismissed: (payload) => {
      dismissed.push(payload);
      if (dismissed.length >= 3) resolveDone();
    },
  });

  try {
    await done;
  } finally {
    stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  expect(broadcasts).toEqual([]);
  expect(dismissed).toEqual([
    { sessionId: 's1', requestId: 'ask-1', reason: 'question_withdrawn', withdrawalReason: '已从日志确认' },
    { sessionId: 's1', requestId: 'ask-empty', reason: 'question_withdrawn', withdrawalReason: '' },
    { sessionId: 's1', requestId: 'ask-nonstring', reason: 'question_withdrawn' },
  ]);
});

it('binds account previews and confirmations to a live trusted document and discards late previews', async () => {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const trusted = {} as IpcMainInvokeEvent;
  const owner = { dataOwnerId: 'alice', ownerGeneration: 1 };
  const request = vi.fn().mockResolvedValue({});
  const source = new AbortController();
  registerHostDelegatedIpc({
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
    client: { request },
    assertTrusted: event => { if (event !== trusted) throw new Error('UNTRUSTED'); },
    readOwnerStamp: () => ({ ...owner }),
    openAccountWindow: async () => ({ id: 'main', signal: source.signal, stream: 'connection' }),
  });
  const preview = { leaveAction: 'switch', accountKey: 'target' };
  const proof = { sharedExecutionConfirmed: true, sharedExecutionReceipt: 'single-use' };
  await handlers.get('auth:accounts:list')!(trusted);
  expect(request).toHaveBeenLastCalledWith('/api/auth/accounts/list', {});
  await handlers.get('auth:accounts:list')!(trusted, preview);
  expect(request).toHaveBeenLastCalledWith('/api/auth/accounts/list', preview, undefined,
    expect.objectContaining({ 'x-cindy-host-owner': 'alice', 'x-cindy-host-owner-generation': '1', 'x-cindy-ipc-document': 'main' }));
  await handlers.get('auth:accounts:switch')!(trusted, 'target', { ...proof, accountKey: 'other' });
  expect(request.mock.calls.at(-1)?.[1]).toEqual({ accountKey: 'target', ...proof });
  for (const channel of ['auth:logout', 'auth:accounts:begin-add']) {
    await handlers.get(channel)!(trusted, proof);
    expect(request.mock.calls.at(-1)?.[1]).toEqual(proof);
  }
  for (const channel of ['auth:dispatch-login-action', 'auth:get-login-state', 'auth:accounts:cancel-add']) {
    await handlers.get(channel)!(trusted, { type: 'back' });
    expect(request.mock.calls.at(-1)?.[3]).toMatchObject({
      'x-cindy-host-owner': 'alice', 'x-cindy-host-owner-generation': '1', 'x-cindy-ipc-document': 'main',
    });
    await expect(handlers.get(channel)!({} as IpcMainInvokeEvent)).rejects.toThrow(/UNTRUSTED/);
  }
  request.mockImplementationOnce(async () => { owner.ownerGeneration += 2; return proof; });
  await expect(handlers.get('auth:get-login-state')!(trusted)).rejects.toThrow(/OWNER_CHANGED/);
  request.mockImplementationOnce(async () => { owner.ownerGeneration += 2; return proof; });
  await expect(handlers.get('auth:accounts:list')!(trusted, preview)).rejects.toThrow(/OWNER_CHANGED/);
  source.abort();
  await expect(handlers.get('auth:logout')!(trusted, proof)).rejects.toThrow(/OWNER_CHANGED/);
});

it.each(['auth:dispatch-login-action', 'auth:get-login-state', 'auth:accounts:cancel-add'])(
  'rejects late %s before forwarding after a same-window reopen', async channel => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const event = { sender: {} } as IpcMainInvokeEvent;
    const doc = { id: 'main', signal: new AbortController().signal, stream: 'connection' };
    const opening = Promise.withResolvers<typeof doc>();
    const request = vi.fn().mockResolvedValue({});
    registerHostDelegatedIpc({
      ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
      client: { request },
      assertTrusted: () => {},
      readOwnerStamp: () => ({ dataOwnerId: 'D', ownerGeneration: 1 }),
      openAccountWindow: vi.fn(async () => doc).mockReturnValueOnce(opening.promise),
    });
    const late = handlers.get(channel)!(event, { type: 'verify-code' });
    await handlers.get('auth:accounts:cancel-add')!(event);
    await handlers.get('auth:accounts:begin-add')!(event, { sharedExecutionConfirmed: true, sharedExecutionReceipt: 'fresh' });
    opening.resolve(doc);
    await expect(late).rejects.toThrow(/AUTH_FLOW_SUPERSEDED/);
    expect(request.mock.calls.map(call => call[0])).toEqual(['/api/auth/accounts/add/cancel', '/api/auth/accounts/add/begin']);
  },
);

it('waits for an already forwarded login action to settle before a new confirmed begin', async () => {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const event = { sender: {} } as IpcMainInvokeEvent;
  const signal = new AbortController().signal;
  const reply = Promise.withResolvers<unknown>();
  const sent = Promise.withResolvers<void>();
  const request = vi.fn().mockResolvedValue({}).mockImplementationOnce(() => { sent.resolve(); return reply.promise; });
  registerHostDelegatedIpc({
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
    client: { request },
    assertTrusted: () => {},
    readOwnerStamp: () => ({ dataOwnerId: 'D', ownerGeneration: 1 }),
    openAccountWindow: async () => ({ id: 'main', signal, stream: 'connection' }),
  });
  const late = handlers.get('auth:dispatch-login-action')!(event, { type: 'verify-code' });
  await sent.promise;
  await handlers.get('auth:accounts:cancel-add')!(event);
  const begin = handlers.get('auth:accounts:begin-add')!(event, { sharedExecutionConfirmed: true, sharedExecutionReceipt: 'fresh' });
  await Promise.resolve();
  expect(request).toHaveBeenCalledTimes(2);
  reply.resolve({});
  await expect(late).rejects.toThrow(/AUTH_FLOW_SUPERSEDED/);
  await begin;
  expect(request.mock.calls.at(-1)?.[0]).toBe('/api/auth/accounts/add/begin');
});

it('does not wait for browser login from a replaced document on the same WebContents', async () => {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const event = { sender: {} } as IpcMainInvokeEvent;
  let doc = new AbortController();
  const reply = Promise.withResolvers<unknown>();
  const sent = Promise.withResolvers<void>();
  const request = vi.fn().mockResolvedValue({}).mockImplementationOnce(() => { sent.resolve(); return reply.promise; });
  registerHostDelegatedIpc({
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
    client: { request }, assertTrusted: () => {},
    readOwnerStamp: () => ({ dataOwnerId: 'D', ownerGeneration: 1 }),
    openAccountWindow: async () => ({ id: 'main', signal: doc.signal, stream: 'connection' }),
  });
  const late = handlers.get('auth:dispatch-login-action')!(event, { type: 'start-browser' });
  await sent.promise;
  doc.abort();
  doc = new AbortController();
  const begin = handlers.get('auth:accounts:begin-add')!(event, { sharedExecutionConfirmed: true, sharedExecutionReceipt: 'fresh' });
  await Promise.resolve();
  expect(request).toHaveBeenCalledTimes(2);
  reply.resolve({});
  await expect(late).rejects.toThrow(/AUTH_FLOW_SUPERSEDED/);
  await begin;
});
