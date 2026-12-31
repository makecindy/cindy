import { mkdtemp, mkdir, writeFile, symlink, rm, truncate, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPageAssets, createPluginAssets } from '../pluginAssets.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app, protocol, session, webFrameMain, type WebContents, type WebFrameMain } from 'electron';
import { runInNewContext } from 'node:vm';
import { McpAppController } from '@cindy/maker-shared/mcp-app-controller';
import { EventEmitter } from 'node:events';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { withHostAppSdk } from '@cindy/maker-shared/mcp-app-sdk';
import { HOST_APP_SDK_PATH } from '../../../shared/mcpApps.js';
import { loadHostAppSdkAsset } from '../hostSdk.js';
import type { McpAppsHost } from '../host.js';
import { setMcpAppsHost } from '../runtime.js';
vi.mock('electron', async (original) => {
  const electron = await original<typeof import('electron')>();
  return {
    ...electron,
    webFrameMain: { fromId: vi.fn() },
    session: {
      ...electron.session,
      defaultSession: {
        ...electron.session.defaultSession,
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        webRequest: { onBeforeSendHeaders: vi.fn((_filter: unknown, listener: typeof state.beforeHeaders) => {
          state.beforeHeaders = listener;
        }) },
      },
    },
  };
});
const state = vi.hoisted(() => ({ owner: {} as object | null,
  beforeHeaders: undefined as ((details: Electron.OnBeforeSendHeadersListenerDetails,
    callback: (response: Electron.BeforeSendResponse) => void) => void) | undefined,
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => state.owner,
}));
import {
  assertMcpAppDocumentCaller,
  clearMcpAppDocuments,
  mountRemoteAppDocument,
  registerMcpAppProtocol,
  removeMcpAppDocument,
  isMcpAppFrameNavigationAllowed,
  isMcpAppPermissionRequest,
  supplyMcpAppDocument,
  setMcpAppCallerCleanup,
  setMcpAppFileReader,
  unmountRemoteAppDocument,
} from '../sandboxProtocol.js';
afterEach(() => {
  clearMcpAppDocuments();
  setMcpAppCallerCleanup();
  setMcpAppFileReader(undefined);
  app.removeAllListeners('web-contents-created');
  vi.restoreAllMocks();
  state.owner = {};
});
function commitNavigation(contents: EventEmitter, url: string, isMainFrame: boolean,
  frame?: { frameTreeNodeId: number; processId: number; routingId: number }): void {
  vi.mocked(webFrameMain.fromId).mockReturnValueOnce(frame as WebFrameMain | undefined);
  contents.emit('did-frame-navigate', {}, url, -1, '', isMainFrame, frame?.processId ?? 0, frame?.routingId ?? 0);
}

const document = {
  viewId: 'untrusted-id',
  html: '<!doctype html><body>App',
  csp: 'default-src *',
  prefersBorder: true,
};
describe('MCP App local protocol isolation', () => {
  it('only installs the resource loading and interaction scripts when requested', async () => {
    let handler!: (request: Request) => Promise<Response> | Response;
    vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
    registerMcpAppProtocol();
    supplyMcpAppDocument(document);
    supplyMcpAppDocument({ ...document, viewId: 'document-task', readyWhen: 'document-load' });
    supplyMcpAppDocument({ ...document, viewId: 'local-plugin' }, 'renderer:1', undefined, undefined, undefined, undefined, true);
    const load = async (id: string) => (await handler(new Request('cindy-mcp-app://' + id + '-view/resource'))).text();
    expect(await load('document-task')).toContain('data-cindy-resource-presented');
    expect(await load(document.viewId)).not.toContain('data-cindy-resource-presented');
    expect(await load(document.viewId)).not.toContain('data-cindy-retention-interaction');
    expect(await load('local-plugin')).toContain('data-cindy-retention-interaction');
  });
  it('gives remotely mounted documents the same authenticated bridge and releases their Main binding', async () => {
    let handler!: (request: Request) => Promise<Response> | Response;
    vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
    registerMcpAppProtocol();
    const invoke = vi.fn(async () => ({}));
    const dispose = vi.fn();
    const id = mountRemoteAppDocument(document, 'renderer:1', invoke, dispose);
    const response = await handler(new Request(`cindy-mcp-app://${id}/sandbox`));
    expect(response.headers.get('Content-Security-Policy')).toContain("connect-src 'self'");
    expect(await response.text()).toContain(`cindy-mcp-app://${id}/bridge`);
    expect((await handler(new Request(`cindy-mcp-app://${id}/bridge`, { method: 'POST', body: '{}' }))).status).toBe(403);
    expect(invoke).not.toHaveBeenCalled();
    unmountRemoteAppDocument(id, 'renderer:1');
    clearMcpAppDocuments();
    expect(dispose).toHaveBeenCalledOnce();
  });
  it('authenticates the remote package entry and does not install local interaction tracking', async () => {
    let handler!: (request: Request) => Promise<Response> | Response;
    vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
    registerMcpAppProtocol();
    const html = '<!doctype html><html><head></head><body>Remote page</body></html>';
    const assets = createPageAssets('/__cindy/assets/index.html', Buffer.byteLength(html), () => {}, () => undefined);
    const id = mountRemoteAppDocument({ ...document, html }, 'renderer:1', undefined, undefined, undefined, assets);
    const url = `cindy-mcp-app://${id}-view${assets.entryPath}`;
    const details = {
      url, method: 'GET', webContentsId: 1,
      frame: { url, parent: { url: `cindy-mcp-app://${id}/sandbox` } }, requestHeaders: {},
    };
    for (const request of [
      { ...details, frame: { url: 'file:///host.html' } },
      { ...details, frame: { url, parent: { url: 'cindy-mcp-app://other/sandbox' } } },
      { ...details, webContentsId: 2 },
    ]) {
      const denied = vi.fn();
      state.beforeHeaders!(request as never, denied);
      expect(denied).toHaveBeenCalledExactlyOnceWith({ cancel: true });
    }
    expect((await handler(new Request(url))).status).toBe(404);
    const authorized = vi.fn();
    state.beforeHeaders!(details as never, authorized);
    const response = await handler(new Request(url, { headers: authorized.mock.calls[0][0].requestHeaders }));
    expect(response.status).toBe(200);
    const actual = await response.text();
    expect(actual).toContain('Remote page');
    expect(actual).toContain('data-cindy-runtime');
    expect(actual).toContain('cindy:resource-activation');
    expect(actual).not.toContain('data-cindy-retention-interaction');
  });
  it('serves only bounded files from a declared directory to its current resource frame', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'view-assets-'));
    try {
      await mkdir(path.join(dir, 'web'));
      await writeFile(path.join(dir, 'web', 'data.json'), '[1]');
      const wasmHeader = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
      await writeFile(path.join(dir, 'web', 'module.wasm'), wasmHeader);
      await writeFile(path.join(dir, 'web', 'main.js'), 'private fixture');
      await writeFile(path.join(dir, 'web', 'ghost.json'), '{}');
      await writeFile(path.join(dir, 'web', '.cindy-trust.json'), '{}');
      await writeFile(path.join(dir, 'outside.json'), 'private fixture');
      await symlink(path.join(dir, 'outside.json'), path.join(dir, 'web', 'link.json'));
      await writeFile(path.join(dir, 'web', 'oversize.json'), '');
      await truncate(path.join(dir, 'web', 'oversize.json'), 4 * 1024 * 1024 + 1);
      let current = true;
      const assets = createPluginAssets(dir, 'web', 'web/page.html', 32 * 1024 * 1024 - 3, async () => {
        if (!current) throw new Error('View closed');
      });
      let handler!: (request: Request) => Promise<Response> | Response;
      vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
      registerMcpAppProtocol();
      const origin = 'cindy-mcp-app://' + document.viewId + '-view';
      const url = origin + '/__cindy/assets/data.json';
      supplyMcpAppDocument(document, 'renderer:1');
      expect((await handler(new Request(url))).status).toBe(404);
      supplyMcpAppDocument(document, 'renderer:1', undefined, undefined, undefined, assets);
      expect((await handler(new Request(url))).status).toBe(404);
      const callback = vi.fn();
      const entryUrl = origin + assets.entryPath;
      const requestFrom = (frameUrl: string) => state.beforeHeaders!({
        url, method: 'GET', webContentsId: 1, frame: { url: frameUrl }, requestHeaders: {},
      } as never, callback);
      for (const otherPage of [entryUrl + '?preview#settings', origin + '/another.html#settings']) {
        requestFrom(otherPage);
        expect(callback).toHaveBeenCalledWith({ cancel: true });
        callback.mockClear();
      }
      requestFrom(entryUrl + '#/settings');
      const read = (file: string) => handler(new Request(origin + '/__cindy/assets/' + file, { headers: callback.mock.calls[0][0].requestHeaders }));
      for (const forbidden of ['link.json', 'main.js', 'ghost.json', '.cindy-trust.json', '%252e%252e/outside.json', '../outside.json']) {
        expect((await read(forbidden)).status).toBe(404);
      }
      expect(await (await read('data.json')).json()).toEqual([1]);
      expect((await read('data.json')).status).toBe(413);
      let pauseOnRead = false;
      const fresh = createPluginAssets(dir, 'web', 'web/page.html', 0, async () => {
        if (!current) throw new Error('View closed');
        if (pauseOnRead) fresh.invalidatePending();
      });
      supplyMcpAppDocument(document, 'renderer:1', undefined, undefined, undefined, fresh);
      callback.mockClear();
      state.beforeHeaders!({ url, method: 'GET', webContentsId: 1, frame: { url: origin + fresh.entryPath }, requestHeaders: {} } as never, callback);
      const module = await read('module.wasm');
      expect(module.status).toBe(200);
      expect(module.headers.get('Content-Type')).toBe('application/wasm');
      expect(new Uint8Array(await module.arrayBuffer())).toEqual(wasmHeader);
      expect((await read('oversize.json')).status).toBe(413);
      pauseOnRead = true;
      expect((await read('data.json')).status).toBe(404);
      pauseOnRead = false;
      expect((await read('data.json')).status).toBe(200);
      current = false;
      expect((await read('data.json')).status).toBe(404);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('serves assets through a linked installation prefix and rejects linked package and asset roots', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'view-asset-roots-'));
    try {
      const installed = path.join(dir, 'installed');
      const prefix = path.join(dir, 'alias');
      const plugin = path.join(installed, 'plugin');
      const web = path.join(plugin, 'web');
      await mkdir(web, { recursive: true });
      await writeFile(path.join(web, 'data.json'), '[42]');
      await symlink(installed, prefix, 'junction');
      await symlink(plugin, path.join(installed, 'linked-plugin'), 'junction');
      await symlink(web, path.join(plugin, 'linked-web'), 'junction');
      const read = (packageName: string, root: string) => {
        const assets = createPluginAssets(path.join(prefix, packageName), root, root + '/page.html', 0, async () => {});
        return assets.read('data.json', new Request('cindy-mcp-app://test-view/__cindy/assets/data.json'));
      };
      const response = await read('plugin', 'web');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([42]);
      expect((await read('linked-plugin', 'web')).status).toBe(404);
      expect((await read('plugin', 'linked-web')).status).toBe(404);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('reads the exact asset name after decoding each URL segment once', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'view-asset-names-'));
    try {
      const folder = '目录 一';
      const nested = path.join(dir, 'web', folder);
      await mkdir(nested, { recursive: true });
      const assets = createPluginAssets(dir, 'web', 'web/page.html', 0, async () => {});
      let handler!: (request: Request) => Promise<Response> | Response;
      vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
      registerMcpAppProtocol();
      supplyMcpAppDocument(document, 'renderer:1', undefined, undefined, undefined, assets);
      const origin = 'cindy-mcp-app://' + document.viewId + '-view';
      const fetchAsset = async (suffix: string) => {
        const request = new Request(origin + '/__cindy/assets/' + suffix);
        const authorize = vi.fn();
        state.beforeHeaders!({ url: request.url, method: 'GET', webContentsId: 1, frame: { url: origin + assets.entryPath }, requestHeaders: {} } as never, authorize);
        return handler(new Request(request, { headers: authorize.mock.calls[0][0].requestHeaders }));
      };
      for (const name of ['plain', 'two words', '中文', '中 文']) {
        await writeFile(path.join(nested, name + '.json'), JSON.stringify(name));
        expect(await (await fetchAsset(folder + '/' + name + '.json?build=2#version')).json()).toBe(name);
      }
      for (const separator of ['%2F', '%5c', '%252F', '%255C', '//']) {
        expect((await fetchAsset(folder + separator + 'plain.json')).status).toBe(404);
      }
      for (const suffix of ['%00.json', 'a%0A.json', 'a%7F.json', '%ZZ.json', '%E4.json', '%252e%252e/plain.json']) {
        expect((await fetchAsset(folder + '/' + suffix)).status).toBe(404);
      }

      const composed = 'café.json';
      const decomposed = composed.normalize('NFD');
      await writeFile(path.join(nested, composed), 'composed');
      const nativeLookup = await readFile(path.join(nested, decomposed), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      const alternate = await fetchAsset(folder + '/' + decomposed);
      expect(alternate.status).toBe(nativeLookup === undefined ? 404 : 200);
      if (nativeLookup === undefined) await writeFile(path.join(nested, decomposed), 'decomposed', { flag: 'wx' });
      expect(await (await fetchAsset(folder + '/' + composed)).text()).toBe('composed');
      expect(await (await fetchAsset(folder + '/' + decomposed)).text()).toBe(nativeLookup ?? 'decomposed');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('authenticates the real sandbox frame, never the top Renderer or a forged channel key', async () => {
    let handler!: (request: Request) => Promise<Response> | Response;
    vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
    registerMcpAppProtocol();
    const beforeHeaders = state.beforeHeaders!;
    const invoke = vi.fn(async () => ({ ok: true }));
    supplyMcpAppDocument(document, 'renderer:1', invoke);
    const frame = { url: 'cindy-mcp-app://untrusted-id/sandbox?scheme=dark' };
    const details = { url: 'cindy-mcp-app://untrusted-id/bridge', method: 'POST',
      webContentsId: 1, frame, requestHeaders: { 'x-cindy-mcp-app-frame': 'forged' } };
    for (const invalid of [null, { url: 'file:///host.html' },
      { url: 'cindy-mcp-app://untrusted-id-view/resource' }]) {
      const callback = vi.fn();
      beforeHeaders({ ...details, frame: invalid } as never, callback);
      expect(callback).toHaveBeenCalledWith({ cancel: true });
    }
    const otherWindow = vi.fn();
    beforeHeaders({ ...details, webContentsId: 2 } as never, otherWindow);
    expect(otherWindow).toHaveBeenCalledWith({ cancel: true });
    const callback = vi.fn();
    beforeHeaders(details as never, callback);
    const headers = callback.mock.calls[0][0].requestHeaders;
    expect(headers['X-Cindy-Mcp-App-Frame']).not.toBe('forged');
    expect(headers['x-cindy-mcp-app-frame']).toBeUndefined();
    const request = (key: string) => new Request(details.url, { method: 'POST',
      headers: { 'X-Cindy-Mcp-App-Frame': key }, body: JSON.stringify({ op: 'message', message: {} }) });
    expect((await handler(request('forged'))).status).toBe(403);
    expect(invoke).not.toHaveBeenCalled();
    const { JSDOM } = createRequire(import.meta.url)('jsdom');
    const sandboxUrl = 'cindy-mcp-app://untrusted-id/sandbox';
    for (const [query, scheme] of [['?scheme=dark', 'dark'], ['', 'light'], ['?scheme=light', 'light'], ['?scheme=unknown', 'light']]) {
      const response = await handler(new Request(sandboxUrl + query));
      const html = await response.text();
      expect(html).not.toContain(headers['X-Cindy-Mcp-App-Frame']);
      const { window } = new JSDOM(html);
      try {
        expect(window.getComputedStyle(window.document.documentElement).colorScheme).toBe(scheme);
      } finally {
        window.close();
      }
    }
    const response = await handler(request(headers['X-Cindy-Mcp-App-Frame']));
    expect(await response.json()).toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledOnce();
    frame.url = 'https://navigated.example.org';
    expect((await handler(request(headers['X-Cindy-Mcp-App-Frame']))).status).toBe(403);
    expect(invoke).toHaveBeenCalledOnce();
    frame.url = 'cindy-mcp-app://untrusted-id/sandbox';
    const oversized = new Request(details.url, { method: 'POST',
      headers: { 'X-Cindy-Mcp-App-Frame': headers['X-Cindy-Mcp-App-Frame'] },
      body: 'x'.repeat(4 * 1024 * 1024 + 1) });
    expect((await handler(oversized)).status).toBe(400);
    expect(invoke).toHaveBeenCalledOnce();
    state.owner = {};
    expect((await handler(request(headers['X-Cindy-Mcp-App-Frame']))).status).toBe(404);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('keeps the controller quota and bridge when its bound carrier navigation is blocked', async () => {
    let handle!: (request: Request) => Promise<Response> | Response;
    vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handle = callback; });
    registerMcpAppProtocol();
    const carrier = Object.assign(new EventEmitter(), { id: 2, isDestroyed: () => false, isCrashed: () => false });
    app.emit('web-contents-created', {}, carrier);
    const initial = { url: 'about:blank', frameTreeNodeId: 8, processId: 3, routingId: 6, executeJavaScript: vi.fn(async () => {}) };
    const invoke = vi.fn(async () => ({ mounted: true }));
    const onLost = vi.fn(async () => {});
    const dispose = vi.fn();
    const display = { carrier: { contents: carrier as unknown as WebContents, frame: initial as unknown as WebFrameMain }, onLost };
    for (let count = 0; count < 15; count++) mountRemoteAppDocument(document, 'renderer:1');
    const id = mountRemoteAppDocument(document, 'renderer:1', invoke, dispose, undefined, undefined, display);
    const frame = { ...initial, url: `cindy-mcp-app://${id}/sandbox`, processId: 4, routingId: 7 };
    commitNavigation(carrier, frame.url, false, frame);
    const url = `cindy-mcp-app://${id}/bridge`;
    const headers = (contentsId: number, sender: typeof frame) => {
      const callback = vi.fn();
      state.beforeHeaders!({ url, method: 'POST', webContentsId: contentsId, frame: sender, requestHeaders: {} } as never, callback);
      return callback.mock.calls[0][0];
    };

    expect(headers(2, { ...initial, url: frame.url })).toEqual({ cancel: true });
    expect(headers(1, frame)).toEqual({ cancel: true });
    expect(headers(3, frame)).toEqual({ cancel: true });
    expect(() => unmountRemoteAppDocument(id, 'renderer:2')).toThrow('MCP_APP_VIEW_UNAVAILABLE');
    expect(() => mountRemoteAppDocument(document, 'renderer:1')).toThrow('MCP_APP_VIEW_LIMIT');
    const unrelated = mountRemoteAppDocument(document, 'renderer:3');
    const authorized = headers(2, frame).requestHeaders;
    const message = () => handle(new Request(url, { method: 'POST', body: '{}', headers: authorized }));
    expect(await (await message()).json()).toEqual({ mounted: true });

    const blockedUrl = 'https://blocked.example';
    const preventDefault = vi.fn();
    carrier.emit('did-start-navigation', { frame, url: blockedUrl }, blockedUrl, false, false);
    carrier.emit('will-frame-navigate', { frame, url: blockedUrl, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect((await message()).status).toBe(200);
    expect(frame.executeJavaScript).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    expect(onLost).not.toHaveBeenCalled();

    commitNavigation(carrier, frame.url, false, frame);
    expect((await message()).status).toBe(404);
    expect(dispose).toHaveBeenCalledOnce();
    expect(onLost).toHaveBeenCalledOnce();
    expect(() => assertMcpAppDocumentCaller(unrelated, 'renderer:3')).not.toThrow();
    expect(() => mountRemoteAppDocument(document, 'renderer:1')).not.toThrow();
    expect(() => mountRemoteAppDocument(document, 'renderer:1')).toThrow('MCP_APP_VIEW_LIMIT');
  });

  it.each([true, false])('releases the carrier before its first bridge POST after a committed navigation (main=%s)', isMainFrame => {
    registerMcpAppProtocol();
    const carrier = Object.assign(new EventEmitter(), { id: 2, isDestroyed: () => false, isCrashed: () => false });
    app.emit('web-contents-created', {}, carrier);
    const initial = { frameTreeNodeId: 8, processId: 3, routingId: 6, url: 'about:blank' };
    const dispose = vi.fn();
    const onLost = vi.fn(async () => {});
    const id = mountRemoteAppDocument(document, 'renderer:1', vi.fn(), dispose, undefined, undefined,
      { carrier: { contents: carrier as unknown as WebContents, frame: initial as unknown as WebFrameMain }, onLost });
    const loaded = { ...initial, processId: 4, routingId: 7, url: `cindy-mcp-app://${id}/sandbox?scheme=dark` };
    commitNavigation(carrier, loaded.url, isMainFrame, loaded);
    expect(dispose).not.toHaveBeenCalled();
    expect(() => assertMcpAppDocumentCaller(id, 'renderer:1')).not.toThrow();

    const redirected = { ...loaded, processId: 5, routingId: 8, url: 'https://other.example' };
    commitNavigation(carrier, redirected.url, isMainFrame, redirected);
    expect(() => assertMcpAppDocumentCaller(id, 'renderer:1')).toThrow('MCP_APP_VIEW_UNAVAILABLE');
    expect(dispose).toHaveBeenCalledOnce();
    expect(onLost).toHaveBeenCalledOnce();
  });

  it.each(['destroyed', 'render-process-gone', 'reload'] as const)(
    'retires the carrier mount on %s and rejects its late reply and old header after replacement',
    async cause => {
      let handle!: (request: Request) => Promise<Response> | Response;
      vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handle = callback; });
      registerMcpAppProtocol();
      const carrier = Object.assign(new EventEmitter(), { id: 2, isDestroyed: () => false, isCrashed: () => false });
      app.emit('web-contents-created', {}, carrier);
      const frame = { frameTreeNodeId: 8, processId: 3, routingId: 6, url: `cindy-mcp-app://${document.viewId}/sandbox` };
      const onLost = vi.fn(async () => {});
      const options = { carrier: { contents: carrier as unknown as WebContents, frame: frame as unknown as WebFrameMain }, onLost };
      const url = `cindy-mcp-app://${document.viewId}/bridge`;
      const authorize = (sender: typeof frame, contentsId: number) => {
        const callback = vi.fn();
        state.beforeHeaders!({ url, method: 'POST', webContentsId: contentsId, frame: sender, requestHeaders: {} } as never, callback);
        return callback.mock.calls[0][0];
      };
      const message = (headers: HeadersInit) => handle(new Request(url, { method: 'POST', body: '{}', headers }));
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<string>();
      const dispose = vi.fn();
      supplyMcpAppDocument(document, 'renderer:1', async () => {
        entered.resolve();
        return finish.promise;
      }, dispose, undefined, undefined, false, undefined, options);
      const nextFrame = { ...frame, frameTreeNodeId: 9, processId: 5, routingId: 7 };
      const nextCarrier = Object.assign(new EventEmitter(), { id: 3, isDestroyed: () => false, isCrashed: () => false });
      const old = authorize(frame, carrier.id).requestHeaders;
      expect(authorize(nextFrame, nextCarrier.id)).toEqual({ cancel: true });
      const pending = message(old);
      await entered.promise;

      if (cause === 'reload') commitNavigation(carrier, frame.url, true, frame);
      else carrier.emit(cause);
      expect(dispose).toHaveBeenCalledOnce();
      expect(onLost).toHaveBeenCalledOnce();
      const replacement = vi.fn(async () => 'replacement');
      supplyMcpAppDocument(document, 'renderer:1', replacement, undefined, undefined, undefined, false, undefined,
        { carrier: { contents: nextCarrier as unknown as WebContents, frame: nextFrame as unknown as WebFrameMain } });
      finish.resolve('stale result');

      expect((await pending).status).toBe(403);
      expect((await message(old)).status).toBe(403);
      expect(authorize(frame, carrier.id)).toEqual({ cancel: true });
      expect(replacement).not.toHaveBeenCalled();
      expect(await (await message(authorize(nextFrame, nextCarrier.id).requestHeaders)).json()).toBe('replacement');
    },
  );

  it('delivers a revoked plugin failure to the loaded card while ordinary bridge failures stay generic', async () => {
    let handler!: (request: Request) => Promise<Response> | Response;
    vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
    registerMcpAppProtocol();
    const invoke = vi.fn().mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] MCP_APP_SERVER_CHANGED'))
      .mockRejectedValueOnce(new Error('connection lost'));
    supplyMcpAppDocument(document, 'renderer:1', invoke);
    const onError = vi.fn();
    const controller = new McpAppController(async () => ({ viewId: document.viewId, transport: 'sandbox' }),
      'task', 'card', vi.fn(), vi.fn(), onError);
    await controller.open({});
    controller.receive({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    const frame = { url: 'cindy-mcp-app://untrusted-id/sandbox', executeJavaScript: async (script: string) =>
      runInNewContext(script, { window: { parent: { postMessage: controller.receive.bind(controller) } } }) };
    const url = 'cindy-mcp-app://untrusted-id/bridge';
    const details = { url, method: 'POST', webContentsId: 1, frame, requestHeaders: {} };
    const authorize = vi.fn();
    state.beforeHeaders!(details as never, authorize);
    const poll = () => handler(new Request(url, { method: 'POST', body: '{"op":"poll"}',
      headers: authorize.mock.calls[0][0].requestHeaders }));
    try {
      const revokedPoll = await poll();
      const networkFailure = await poll();
      removeMcpAppDocument(document.viewId, 'MCP_PLUGIN_UNAVAILABLE');
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'MCP_PLUGIN_UNAVAILABLE' }));
      expect(revokedPoll.status).toBe(410);
      expect(await revokedPoll.json()).toEqual({ code: 'MCP_APP_SERVER_CHANGED' });
      expect(networkFailure.status).toBe(400);
    } finally { await controller.close(); }
  });
  it('installs both permission handlers and denies App and opaque subframe requests', () => {
    registerMcpAppProtocol();
    const request = vi
      .mocked(session.defaultSession.setPermissionRequestHandler)
      .mock.calls.at(-1)![0]!;
    const check = vi
      .mocked(session.defaultSession.setPermissionCheckHandler)
      .mock.calls.at(-1)![0]!;
    const callback = vi.fn();
    const details = { isMainFrame: false, requestingUrl: 'cindy-mcp-app://view-view/resource' };
    request(null as unknown as WebContents, 'notifications', callback, details);
    expect(callback).toHaveBeenCalledWith(false);
    expect(check(null, 'midi', 'cindy-mcp-app://view-view', details)).toBe(false);
    expect(check(null, 'serial', 'null', { isMainFrame: false })).toBe(false);
    expect(
      check(null, 'media', 'file://', { isMainFrame: true, requestingUrl: 'file:///host.html' }),
    ).toBe(true);
  });
  it('preserves Electron host permission defaults without enabling synchronous clipboard reads', () => {
    registerMcpAppProtocol();
    const request = vi.mocked(session.defaultSession.setPermissionRequestHandler).mock.calls.at(-1)![0]!;
    const check = vi.mocked(session.defaultSession.setPermissionCheckHandler).mock.calls.at(-1)![0]!;
    const details = { isMainFrame: true, requestingUrl: 'file:///host.html' };
    const callback = vi.fn();
    request(null as unknown as WebContents, 'notifications', callback, details);
    expect(callback).toHaveBeenCalledExactlyOnceWith(true);
    for (const permission of ['media', 'notifications', 'geolocation'] as const) {
      expect(check(null, permission, 'file://', details)).toBe(true);
    }
    expect(check(null, 'deprecated-sync-clipboard-read', 'file://', details)).toBe(false);
  });
  it('denies permissions for external descendants by their real ancestry', () => {
    const resource = { url: 'cindy-mcp-app://view-view/resource', parent: null };
    const nested = { url: 'https://embed.example.org', parent: resource };
    const unrelated = { url: 'https://other.example.org', parent: null };
    const contents = {
      mainFrame: { framesInSubtree: [resource, nested, unrelated] },
    } as unknown as WebContents;
    expect(
      isMcpAppPermissionRequest(contents, { isMainFrame: false, requestingUrl: nested.url }),
    ).toBe(true);
    expect(isMcpAppPermissionRequest(contents, { isMainFrame: false })).toBe(true);
    expect(
      isMcpAppPermissionRequest(contents, { isMainFrame: false, requestingUrl: unrelated.url }),
    ).toBe(false);
  });
  it('forwards unmodified Escape from the focused App into its trusted sandbox only', () => {
    registerMcpAppProtocol();
    const id = mountRemoteAppDocument(document, 'renderer:1');
    const sandbox = {
      url: `cindy-mcp-app://${id}/sandbox`,
      parent: null,
      executeJavaScript: vi.fn(async () => {}),
    };
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      focusedFrame: { url: `cindy-mcp-app://${id}-view/resource`, parent: sandbox },
    });
    app.emit('web-contents-created', {}, contents);
    const event = { preventDefault: vi.fn() };
    contents.emit('before-input-event', event, {
      type: 'keyDown',
      key: 'Escape',
      isComposing: true,
    });
    expect(sandbox.executeJavaScript).not.toHaveBeenCalled();
    contents.emit('before-input-event', event, { type: 'keyDown', key: 'Escape' });
    expect(sandbox.executeJavaScript).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    state.owner = {};
    contents.emit('before-input-event', event, { type: 'keyDown', key: 'Escape' });
    expect(sandbox.executeJavaScript).toHaveBeenCalledOnce();
  });
  it.each([
    { split: false, event: 'did-fail-provisional-load' },
    { split: true, event: 'did-fail-load' },
  ])('reports one resource loss from $event (split=$split)', async ({ split, event }) => {
    let handle!: (request: Request) => Promise<Response> | Response;
    vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handle = callback; });
    registerMcpAppProtocol();
    const invoke = vi.fn(async () => ({ mounted: true }));
    const controller = Object.assign(new EventEmitter(), { id: 1 });
    const contents = Object.assign(new EventEmitter(), { id: split ? 2 : 1, isDestroyed: () => false, isCrashed: () => false });
    app.emit('web-contents-created', {}, contents);
    if (split) app.emit('web-contents-created', {}, controller);
    const id = document.viewId;
    const sandbox = { url: `cindy-mcp-app://${id}/sandbox?scheme=dark`, frameTreeNodeId: 8,
      executeJavaScript: vi.fn(async () => {}) };
    supplyMcpAppDocument(document, 'renderer:1', invoke, undefined, undefined, undefined, false, undefined,
      split ? { carrier: { contents: contents as unknown as WebContents, frame: sandbox as unknown as WebFrameMain } } : undefined);
    const bridge = `cindy-mcp-app://${id}/bridge`;
    const authorize = vi.fn();
    state.beforeHeaders!({ url: bridge, method: 'POST', webContentsId: contents.id, frame: sandbox, requestHeaders: {} } as never, authorize);
    const post = (headers = authorize.mock.calls[0][0].requestHeaders) =>
      handle(new Request(bridge, { method: 'POST', body: '{}', headers }));
    const entry = `cindy-mcp-app://${id}-view/resource`;
    const blocked = 'https://blocked.invalid/';
    const frame = { parent: sandbox, frameTreeNodeId: 5, url: blocked, processId: 2, routingId: 3 };
    const fail = (sender: EventEmitter, source = frame, name = event, description = 'ERR_BLOCKED_BY_CSP') => {
      vi.mocked(webFrameMain.fromId).mockReturnValueOnce(source as unknown as WebFrameMain);
      sender.emit(name, {}, -30, description, blocked, false, 2, 3);
    };
    fail(contents);
    frame.url = entry;
    commitNavigation(contents, entry, false, frame);
    fail(contents);
    frame.url = blocked;
    if (split) fail(controller);
    fail(contents, { ...frame, parent: { ...sandbox } });
    fail(contents, { ...frame, frameTreeNodeId: 6 });
    fail(contents, frame, 'did-fail-load', 'ERR_ABORTED');
    expect(sandbox.executeJavaScript).not.toHaveBeenCalled();
    expect((await post()).status).toBe(200);
    fail(contents);
    fail(contents, frame, event === 'did-fail-load' ? 'did-fail-provisional-load' : 'did-fail-load');
    expect(sandbox.executeJavaScript).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('MCP_APP_RESOURCE_NAVIGATION_FAILED'));
    const response = await post();
    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ code: 'MCP_APP_RESOURCE_NAVIGATION_FAILED' });
    expect((await post({ 'X-Cindy-Mcp-App-Frame': 'forged' })).status).toBe(403);
    expect(invoke).toHaveBeenCalledOnce();
    removeMcpAppDocument(id);
    expect((await post()).status).toBe(404);
  });
  it('keeps a disposed render frame from escaping WebContents callbacks and quitting the app', () => {
    registerMcpAppProtocol();
    const disposed = () => {
      throw new Error('Render frame was disposed before WebFrameMain could be accessed');
    };
    const contents = new EventEmitter();
    app.emit('web-contents-created', {}, contents);
    const input = { preventDefault: vi.fn() };
    const escape = { type: 'keyDown', key: 'Escape' };
    Object.defineProperty(contents, 'focusedFrame', { configurable: true, get: disposed });
    expect(() => contents.emit('before-input-event', input, escape)).not.toThrow();
    Object.defineProperty(contents, 'focusedFrame', {
      configurable: true,
      value: { get url() { return disposed(); }, parent: null },
    });
    expect(() => contents.emit('before-input-event', input, escape)).not.toThrow();
    expect(input.preventDefault).not.toHaveBeenCalled();
    const gone = { get frame() { return disposed(); }, url: 'https://example.org', preventDefault: vi.fn() };
    expect(() => contents.emit('will-frame-navigate', gone)).not.toThrow();
    expect(gone.preventDefault).toHaveBeenCalledOnce();
    const ancestorGone = {
      frame: { url: 'cindy-mcp-app://example-view/resource', get parent() { return disposed(); } },
      url: 'https://example.org',
      preventDefault: vi.fn(),
    };
    expect(() => contents.emit('will-frame-navigate', ancestorGone)).not.toThrow();
    expect(ancestorGone.preventDefault).toHaveBeenCalledOnce();
    Object.defineProperty(contents, 'focusedFrame', {
      configurable: true,
      get() { throw new Error('boom'); },
    });
    expect(() => contents.emit('before-input-event', input, escape)).toThrow('boom');
  });
  it('rebuilds remote CSP and serves only the current owner through distinct origins', async () => {
    let handler!: (request: Request) => Promise<Response> | Response;
    vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => {
      handler = callback;
    });
    registerMcpAppProtocol();
    const id = mountRemoteAppDocument(document, 'renderer:1');
    const resource = await handler(new Request('cindy-mcp-app://' + id + '-view/resource'));
    expect(resource.status).toBe(200);
    expect(resource.headers.get('Content-Security-Policy')).toContain("connect-src 'none'");
    expect(resource.headers.get('Content-Security-Policy')).toContain("form-action 'none'");
    expect((await resource.text()).replace(/<script data-cindy-runtime>[\s\S]*?<\/script>/, '').replace(/<script type="importmap">[\s\S]*?<\/script>/, '')).toBe(document.html);
    const sandbox = await handler(new Request('cindy-mcp-app://' + id + '/sandbox'));
    expect(sandbox.headers.get('Content-Security-Policy')).toContain(
      'frame-src cindy-mcp-app://' + id + '-view',
    );
    for (const path of [
      'cindy-mcp-app://' + id + '/resource',
      'cindy-mcp-app://' + id + '-view/sandbox',
      'cindy-mcp-app://' + id + '/secret',
    ])
      expect((await handler(new Request(path))).status).toBe(404);
    state.owner = {};
    expect((await handler(new Request('cindy-mcp-app://' + id + '-view/resource'))).status).toBe(
      404,
    );
  });
  it('binds local mounts and privileged links to the mounting renderer and owner', () => {
    const id = mountRemoteAppDocument(document, 'renderer:1');
    expect(() => assertMcpAppDocumentCaller(id, 'renderer:1')).not.toThrow();
    expect(() => unmountRemoteAppDocument(id, 'renderer:2')).toThrow('MCP_APP_VIEW_UNAVAILABLE');
    state.owner = {};
    expect(() => assertMcpAppDocumentCaller(id, 'renderer:1')).toThrow('MCP_APP_VIEW_UNAVAILABLE');
  });
  it.each(['destroyed', 'render-process-gone', 'reload'] as const)(
    'reclaims only the affected renderer documents and Host Views on %s',
    async (cause) => {
      const releaseCaller = vi.fn(async () => {});
      setMcpAppsHost({ releaseCaller } as unknown as McpAppsHost);
      let handler!: (request: Request) => Promise<Response> | Response;
      vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => {
        handler = callback;
      });
      registerMcpAppProtocol();
      const contents = Object.assign(new EventEmitter(), { id: 1 });
      app.emit('web-contents-created', {}, contents);
      const oldIds = Array.from({ length: 16 }, () =>
        mountRemoteAppDocument(document, 'renderer:1'),
      );
      const otherId = mountRemoteAppDocument(document, 'renderer:2');
      supplyMcpAppDocument({ ...document, viewId: 'host-document' });
      expect(() => mountRemoteAppDocument(document, 'renderer:1')).toThrow('MCP_APP_VIEW_LIMIT');

      contents.emit('did-start-navigation', {}, 'cindy://app#task', true, true);
      contents.emit('did-start-navigation', {}, 'cindy-mcp-app://view/resource', false, false);
      expect(() => assertMcpAppDocumentCaller(oldIds[0], 'renderer:1')).not.toThrow();
      expect(releaseCaller).not.toHaveBeenCalled();
      if (cause === 'reload') commitNavigation(contents, 'cindy://app', true);
      else contents.emit(cause);
      expect(releaseCaller).toHaveBeenCalledExactlyOnceWith('renderer:1');

      for (const id of oldIds) {
        expect(() => assertMcpAppDocumentCaller(id, 'renderer:1')).toThrow(
          'MCP_APP_VIEW_UNAVAILABLE',
        );
        expect((await handler(new Request(`cindy-mcp-app://${id}-view/resource`))).status).toBe(
          404,
        );
      }
      expect((await handler(new Request(`cindy-mcp-app://${otherId}-view/resource`))).status).toBe(
        200,
      );
      expect(
        (await handler(new Request('cindy-mcp-app://host-document-view/resource'))).status,
      ).toBe(200);
      const replacement = mountRemoteAppDocument(document, 'renderer:1');
      expect(() => assertMcpAppDocumentCaller(replacement, 'renderer:1')).not.toThrow();
    },
  );
  it('does not allow a policy-bearing App to navigate itself into a privileged or external page', () => {
    const source = 'cindy-mcp-app://example-view/resource';
    expect(isMcpAppFrameNavigationAllowed(source, source + '#section')).toBe(true);
    expect(isMcpAppFrameNavigationAllowed('cindy-mcp-app://example/sandbox', source)).toBe(true);
    for (const target of [
      'https://example.org',
      'file:///private',
      'cindy-mcp-app://other-view/resource',
      'cindy-mcp-app://example/sandbox',
    ])
      expect(isMcpAppFrameNavigationAllowed(source, target)).toBe(false);
    expect(
      isMcpAppFrameNavigationAllowed('https://existing-cindy-view', 'https://existing-link'),
    ).toBe(true);
  });
  it('allows nested navigation only to the owning App approved frame domains', () => {
    const source = 'cindy-mcp-app://example-view/resource';
    const domains = ['https://frames.example.org', 'https://*.embed.example.org:*'];
    expect(isMcpAppFrameNavigationAllowed(source, 'https://frames.example.org/view', domains)).toBe(
      true,
    );
    expect(
      isMcpAppFrameNavigationAllowed(
        'https://frames.example.org',
        'https://sub.embed.example.org:8443/view',
        domains,
      ),
    ).toBe(true);
    for (const target of [
      'https://other.example.org',
      'http://frames.example.org',
      'file:///private',
      'cindy-mcp-app://other-view/resource',
    ])
      expect(isMcpAppFrameNavigationAllowed(source, target, domains)).toBe(false);
    expect(isMcpAppFrameNavigationAllowed(source, 'https://frames.example.org', [])).toBe(false);
    expect(isMcpAppFrameNavigationAllowed(source, 'https://frames.example.org')).toBe(false);
  });
});

it('serves granted files only to their own real App frame', async () => {
  let handler!: (request: Request) => Promise<Response> | Response;
  vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
  registerMcpAppProtocol();
  supplyMcpAppDocument(document, 'renderer:1');
  const read = vi.fn(async () => new Response('file'));
  setMcpAppFileReader(read);
  const url = 'cindy-mcp-app://untrusted-id-view/__cindy/files/token';
  const details = { url, method: 'GET', webContentsId: 1,
    frame: { url: 'cindy-mcp-app://untrusted-id-view/resource' }, requestHeaders: {} };
  for (const altered of [{ frame: { url: 'file:///host.html' } }, { frame: { url: 'cindy-mcp-app://other-view/resource' } }, { webContentsId: 2 }, { method: 'POST' }]) {
    const cb = vi.fn(); state.beforeHeaders!({ ...details, ...altered } as never, cb);
    expect(cb).toHaveBeenCalledWith({ cancel: true });
  }
  expect((await handler(new Request(url))).status).toBe(404);
  const cb = vi.fn(); state.beforeHeaders!(details as never, cb);
  expect(await (await handler(new Request(url, { headers: cb.mock.calls[0][0].requestHeaders }))).text()).toBe('file');
  expect(read).toHaveBeenCalledExactlyOnceWith('untrusted-id', 'token', expect.any(Request));
  clearMcpAppDocuments();
  expect((await handler(new Request(url, { headers: cb.mock.calls[0][0].requestHeaders }))).status).toBe(404);
});

it('serves the executor SDK and importmap without widening CSP', async () => {
  let handler!: (request: Request) => Promise<Response> | Response;
  vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
  registerMcpAppProtocol();
  const sdk = await loadHostAppSdkAsset();
  expect(sdk.source).toBe(readFileSync(createRequire(import.meta.url).resolve('@modelcontextprotocol/ext-apps/app-with-deps'), 'utf8'));
  const id = mountRemoteAppDocument({ ...document, html: '<!doctype html><html><head><script type="module">import {App} from "@modelcontextprotocol/ext-apps"</script></head></html>', sdk }, 'renderer:1');
  const request = (path: string) => handler(new Request('cindy-mcp-app://' + id + '-view/' + path));
  const page = await request('resource');
  const legacyId = mountRemoteAppDocument(document, 'renderer:1');
  const legacy = await handler(new Request('cindy-mcp-app://' + legacyId + '-view/resource'));
  expect(page.headers.get('Content-Security-Policy')).toBe(legacy.headers.get('Content-Security-Policy'));
  const legacyHtml = await legacy.text();
  expect(legacyHtml).toContain('data-cindy-runtime');
  expect(legacyHtml).toContain('cindy-mcp-app://' + legacyId + '-view/__cindy/sdk/ext-apps/app.js');
  expect((await handler(new Request('cindy-mcp-app://' + legacyId + '-view/__cindy/sdk/ext-apps/app.js'))).status).toBe(404);
  expect(legacyHtml.replace(/<script data-cindy-runtime>[\s\S]*?<\/script>/, '').replace(/<script type="importmap">[\s\S]*?<\/script>/, '')).toBe(document.html);
  const html = await page.text();
  expect(html).toContain('cindy-mcp-app://' + id + '-view/__cindy/sdk/ext-apps/app.js');
  expect(html.indexOf('type="importmap"')).toBeLessThan(html.indexOf('type="module"'));
  const asset = await request('__cindy/sdk/ext-apps/app.js');
  expect(asset.headers.get('Content-Type')).toContain('text/javascript');
  expect(await asset.text()).toBe(sdk.source);
  for (const [path, bytes] of [
    ['__cindy/sdk/cindy/view-state.js', sdk.addons['cindy/view-state'].source],
    ['__cindy/sdk/cindy/view-state-react.js', sdk.addons['cindy/view-state'].reactSource],
    ['__cindy/sdk/cindy/composer-attachment.js', sdk.addons['cindy/composer-attachment'].source],
  ]) {
    expect(await (await request(path)).text()).toBe(bytes);
    expect((await request(path + '?invalid=1')).status).toBe(404);
    expect((await handler(new Request('cindy-mcp-app://' + id + '-view/' + path, { method: 'POST' }))).status).toBe(404);
    expect((await handler(new Request('cindy-mcp-app://' + legacyId + '-view/' + path))).status).toBe(404);
  }
  expect((await request('__cindy/sdk/ext-apps/app.js?version=1')).status).toBe(404);
  expect((await handler(new Request('cindy-mcp-app://' + id + '/__cindy/sdk/ext-apps/app.js'))).status).toBe(404);
  unmountRemoteAppDocument(id, 'renderer:1');
  expect((await request('__cindy/sdk/ext-apps/app.js')).status).toBe(404);
  supplyMcpAppDocument(document);
  expect((await handler(new Request('cindy-mcp-app://untrusted-id-view/__cindy/sdk/ext-apps/app.js'))).status).toBe(404);
});

it('prepares each supplied document once for repeated resource requests', async () => {
  const sdk = await import('@cindy/maker-shared/mcp-app-sdk');
  const prepare = vi.spyOn(sdk, 'withHostAppSdk');
  let handler!: (request: Request) => Promise<Response> | Response;
  vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
  registerMcpAppProtocol();
  supplyMcpAppDocument({ ...document, html: '<script type="module">import "@modelcontextprotocol/ext-apps"</script>', sdk: await loadHostAppSdkAsset() });
  for (let i = 0; i < 2; i++) expect((await handler(new Request('cindy-mcp-app://untrusted-id-view/resource'))).status).toBe(200);
  expect(prepare).toHaveBeenCalledTimes(1);
});

it('reuses parsed preparation while applying each view URL and current theme at the parsed head end', async () => {
  const sdk = await import('@cindy/maker-shared/mcp-app-sdk');
  const prepare = vi.spyOn(sdk, 'withHostAppSdk');
  let handler!: (request: Request) => Promise<Response> | Response;
  vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
  registerMcpAppProtocol();
  const authoredLiteral = '__CINDY_VIEW_ID__';
  const authoredScript = "const end = '</head>';";
  const html = `<!doctype html><head><meta name="color-scheme" content="light dark"><script>${authoredScript}</script></head><body><p>${authoredLiteral}</p>`;
  for (const [viewId, theme] of [['first-view', 'dark'], ['second-view', 'light']]) {
    supplyMcpAppDocument({ ...document, viewId, html, sdk: await loadHostAppSdkAsset() },
      undefined, undefined, undefined, { theme });
    expect(prepare).toHaveBeenCalledOnce();
    const result = await (await handler(new Request(`cindy-mcp-app://${viewId}-view/resource`))).text();
    const parsed = parse(result);
    expect(parsed.mode).toBe('no-quirks');
    const root = documentElement(parsed);
    const head = root.childNodes.find(node => node.nodeName === 'head') as DefaultTreeAdapterTypes.Element;
    const themes = themeNodes(parsed);
    expect(themes).toHaveLength(1);
    expect(head.childNodes.at(-1)).toBe(themes[0]);
    const text = (node: DefaultTreeAdapterTypes.Element) => node.childNodes.map(child => 'value' in child ? child.value : '').join('');
    const scripts = head.childNodes.filter((node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node && node.tagName === 'script');
    expect(scripts.map(text)).toContain(authoredScript);
    const map = scripts.find(node => node.attrs.some(attr => attr.name === 'type' && attr.value === 'importmap'))!;
    expect(JSON.parse(text(map)).imports['@modelcontextprotocol/ext-apps'])
      .toBe(`cindy-mcp-app://${viewId}-view/__cindy/sdk/ext-apps/app.js`);
    const style = { colorScheme: '', setProperty() {} };
    new Function('document', 'getComputedStyle', 'addEventListener', 'parent', text(themes[0]))(
      { documentElement: { style } }, () => ({ colorScheme: 'light dark' }), () => {}, {},
    );
    expect(style.colorScheme).toBe(theme);
    const body = root.childNodes.find(node => node.nodeName === 'body') as DefaultTreeAdapterTypes.Element;
    expect(text(body.childNodes[0] as DefaultTreeAdapterTypes.Element)).toBe(authoredLiteral);
  }
  expect(prepare).toHaveBeenCalledOnce();
});
it('preheats Cindy theme variables for dual-scheme pages and leaves single-scheme pages alone', async () => {
  let handler!: (request: Request) => Promise<Response> | Response;
  vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
  registerMcpAppProtocol();
  const context = {
    theme: 'dark',
    styles: { variables: {
      '--color-background-primary': '#111', '--color-text-primary': '#eee',
      '--font-sans': 'Author Font',
    } },
  };
  const dual = mountRemoteAppDocument({ ...document,
    html: '<!doctype html><html><head><meta name="color-scheme" content="light dark"><style>:root{--color-background-primary:#author}</style></head><body>App</body></html>',
  }, 'renderer:1', undefined, undefined, context);
  const dualResponse = await handler(new Request(`cindy-mcp-app://${dual}-view/resource`));
  const dualHtml = await dualResponse.text();
  expect(dualHtml).toContain('data-cindy-theme');
  expect(dualHtml).toContain('"theme":"dark"');
  expect(dualHtml).toContain('"--color-background-primary":"#111"');
  expect(dualHtml).not.toContain('--font-sans');
  expect(dualHtml.indexOf('data-cindy-theme')).toBeLessThan(dualHtml.indexOf('</head>'));
  expect(dualResponse.headers.get('Content-Security-Policy')).toContain("script-src 'self' 'unsafe-inline'");

  const singleSource = '<!doctype html><html><head><style>:root{color-scheme:light}</style></head><body>App</body></html>';
  const single = mountRemoteAppDocument({ ...document, viewId: 'single', html: singleSource }, 'renderer:1', undefined, undefined, context);
  const singleHtml = await (await handler(new Request(`cindy-mcp-app://${single}-view/resource`))).text();
  expect(singleHtml.replace(/<script data-cindy-runtime>[\s\S]*?<\/script>/, '').replace(/<script type="importmap">[\s\S]*?<\/script>/, '')).toBe(singleSource);

  const style = { colorScheme: '', values: new Map<string, string>(),
    setProperty(name: string, value: string) { this.values.set(name, value); } };
  const authored = new Map([['--color-background-primary', '#author']]);
  const listeners: ((event: { data: unknown; source?: unknown }) => void)[] = [];
  const fakeDocument = { documentElement: { style }, querySelectorAll: () => [{
    getAttribute: () => 'light dark',
  }] };
  const themeSource = dualHtml.match(/<script data-cindy-theme>([\s\S]*?)<\/script>/)?.[1];
  expect(themeSource).toBeDefined();
  const parent = {};
  new Function('document', 'getComputedStyle', 'addEventListener', 'parent', themeSource!)(
    fakeDocument, () => ({
      colorScheme: style.colorScheme || 'light dark',
      getPropertyValue: (name: string) => style.values.get(name) ?? authored.get(name) ?? '',
    }), (_name: string, listener: (event: { data: unknown; source?: unknown }) => void) => listeners.push(listener), parent,
  );
  expect(style.colorScheme).toBe('dark');
  expect(style.values.has('--color-background-primary')).toBe(false);
  expect(authored.get('--color-background-primary')).toBe('#author');
  listeners[0]({ source: parent, data: {
    jsonrpc: '2.0', method: 'ui/notifications/host-context-changed',
    params: { theme: 'light', styles: { variables: {
      '--color-background-primary': '#updated-author', '--color-text-primary': '#111', '--font-sans': 'Updated Font',
    } } },
  } });
  expect(style.colorScheme).toBe('light');
  expect(style.values.get('--color-text-primary')).toBe('#111');
  expect(style.values.has('--color-background-primary')).toBe(false);
  expect(style.values.has('--font-sans')).toBe(false);
  listeners[0]({ source: {}, data: {
    jsonrpc: '2.0', method: 'ui/notifications/host-context-changed',
    params: { theme: 'dark', styles: { variables: { '--color-text-primary': '#evil' } } },
  } });
  expect(style.values.get('--color-text-primary')).toBe('#111');
});

it.each(['', ' \n\t', '<!-- before document -->', '\uFEFF \n<!-- <!doctype html> is only a comment -->\n'])(
  'preserves the doctype and parsing mode of headless documents with prefix %j', async (prefix) => {
    let handler!: (request: Request) => Promise<Response> | Response;
    vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
    registerMcpAppProtocol();
    supplyMcpAppDocument({ ...document, html: prefix + '<!doctype html><body>App' },
      undefined, undefined, undefined, { theme: 'dark' });
    const response = await handler(new Request('cindy-mcp-app://untrusted-id-view/resource'));
    const html = await response.text();
    const parsed = parse(html, { sourceCodeLocationInfo: true });
    expect(parsed.mode).toBe('no-quirks');
    const first = parsed.childNodes.find((node) => node.nodeName !== '#comment');
    expect(first?.nodeName).toBe('#documentType');
    const doctypeEnd = first!.sourceCodeLocation!.endOffset;
    expect(themeNodes(parsed)).toHaveLength(1);
    expect(themeNodes(parsed)[0].sourceCodeLocation!.startOffset).toBeGreaterThanOrEqual(doctypeEnd);
  },
);

it.each([false, true])('handles 5000 leading comments with doctype=%s', async (hasDoctype) => {
  const prefix = '<!--x-->'.repeat(5000);
  const html = prefix + (hasDoctype ? '<!doctype html>' : '') + '<body>App';
  const parsed = parse(await suppliedThemeHtml(html));
  expect(parsed.mode).toBe(hasDoctype ? 'no-quirks' : 'quirks');
  expect(themeNodes(parsed)).toHaveLength(1);
  const body = documentElement(parsed).childNodes.find(node => node.nodeName === 'body') as DefaultTreeAdapterTypes.Element;
  expect(body.childNodes).toEqual([expect.objectContaining({ nodeName: '#text', value: 'App' })]);
});

it.each([
  ['unclosed comment', '<!-- no end <!doctype html>'],
  ['unclosed meta tags', '<meta '.repeat(5000)],
  ['unclosed head tags', '<head '.repeat(5000)],
])('keeps the leading insertion fallback for %s', async (_name, html) => {
  const parsed = parse(await suppliedThemeHtml(html));
  expect(parsed.mode).toBe('quirks');
  expect(themeNodes(parsed)).toHaveLength(1);
});

it.each([
  ['script', "window.ok=1;const tpl='<html><head></head><body>';window.tplLen=tpl.length;"],
  ['style', ':root{--example:"</head><head>";color-scheme:light dark}'],
  ['comment', ' </head><head> '],
])('keeps head-like text inside an authored %s intact', async (kind, content) => {
  let handler!: (request: Request) => Promise<Response> | Response;
  vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
  registerMcpAppProtocol();
  const authored = kind === 'comment' ? `<!--${content}-->` : `<${kind} id="author">${content}</${kind}>`;
  const html = `<!doctype html><html><head><meta name="color-scheme" content="light dark">${authored}</head><body><div id="x">App</div></body></html>`;
  supplyMcpAppDocument({ ...document, html }, undefined, undefined, undefined, { theme: 'dark' });
  const result = parse(await (await handler(new Request('cindy-mcp-app://untrusted-id-view/resource'))).text());
  expect(result.mode).toBe('no-quirks');
  const root = result.childNodes.find(node => node.nodeName === 'html') as DefaultTreeAdapterTypes.Element;
  const head = root.childNodes.find(node => node.nodeName === 'head') as DefaultTreeAdapterTypes.Element;
  const author = head.childNodes.find(node => kind === 'comment'
    ? node.nodeName === '#comment'
    : 'attrs' in node && node.attrs.some(attr => attr.name === 'id' && attr.value === 'author'))!;
  expect('data' in author ? author.data : 'childNodes' in author
    ? author.childNodes.map(node => 'value' in node ? node.value : '').join('') : undefined).toBe(content);
  const themes = head.childNodes.filter(node => 'attrs' in node && node.tagName === 'script'
    && node.attrs.some(attr => attr.name === 'data-cindy-theme'));
  expect(themes).toHaveLength(1);
  const body = root.childNodes.find(node => node.nodeName === 'body') as DefaultTreeAdapterTypes.Element;
  expect(body.childNodes.map(node => node.nodeName)).toEqual(['div']);
});

function documentElement(parsed: DefaultTreeAdapterTypes.Document): DefaultTreeAdapterTypes.Element {
  return parsed.childNodes.find(node => node.nodeName === 'html') as DefaultTreeAdapterTypes.Element;
}
function themeNodes(parsed: DefaultTreeAdapterTypes.Document): DefaultTreeAdapterTypes.Element[] {
  const head = documentElement(parsed).childNodes.find(node => node.nodeName === 'head') as DefaultTreeAdapterTypes.Element;
  return head.childNodes.filter((node): node is DefaultTreeAdapterTypes.Element => 'attrs' in node
    && node.tagName === 'script' && node.attrs.some(attr => attr.name === 'data-cindy-theme'));
}
async function suppliedThemeHtml(html: string, context: { theme?: string; cindy?: { composerPet: boolean } } = { theme: 'dark' }): Promise<string> {
  let handler!: (request: Request) => Promise<Response> | Response;
  vi.spyOn(protocol, 'handle').mockImplementation((_scheme, callback) => { handler = callback; });
  registerMcpAppProtocol();
  supplyMcpAppDocument({ ...document, html }, undefined, undefined, undefined, context);
  return (await handler(new Request('cindy-mcp-app://untrusted-id-view/resource'))).text();
}
it.each([{}, { theme: 'dark' }])('removes the prepared marker without changing single-theme output for context %j', async (context) => {
  const html = '<!doctype html><head><style>:root{color-scheme:light}</style></head><body>App';
  const supplied = await suppliedThemeHtml(html, context);
  expect(supplied).toBe(withHostAppSdk(html, 'cindy-mcp-app://untrusted-id-view' + HOST_APP_SDK_PATH));
  const parsed = parse(supplied);
  expect(parsed.mode).toBe('no-quirks');
  expect(themeNodes(parsed)).toHaveLength(0);
});

it.each(['normal', 'light'])('matches the host scheme for transparent %s pet resources', async scheme => {
  const html = await suppliedThemeHtml(`<!doctype html><head><style>:root{color-scheme:${scheme}}</style></head>`,
    { theme: 'dark', cindy: { composerPet: true } });
  const style = { colorScheme: scheme };
  const parent = {};
  const listen = vi.fn();
  const script = themeNodes(parse(html))[0].childNodes.map(child => 'value' in child ? child.value : '').join('');
  runInNewContext(script, { document: { documentElement: { style }, querySelectorAll: () => [] },
    getComputedStyle: () => style, addEventListener: listen, parent });
  expect(style.colorScheme).toBe('dark');
  listen.mock.calls[0][1]({ source: parent, data: {
    jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' },
  } });
  expect(style.colorScheme).toBe('light');
});
