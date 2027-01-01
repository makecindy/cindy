import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../shared/ghost.js';
import { ServerApiError } from '../../serverApiClient.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { runMarketOperation, type MarketScope } from '../stage5MarketCatalogCore.js';
import { prepareMarketShare, createLocalMarketSharing, type MarketSharePorts, type LocalMarketSharePorts } from '../stage5MarketShareCore.js';

const url = 'https://share.example.test';
const id = 'c123456789012345678901234';
const shareId = 's'.repeat(32);
const result = { schemaVersion: 1, kind: 'plugin', shareId, includeAttribution: true, url: url + '/s/' + shareId,
  imageSvg: '<svg />', plugin: { schemaVersion: 1, pluginId: id, name: 'Example', description: null, author: null,
    version: '1.0.0', publishedAt: '2026-10-15T00:00:00.000Z' } };
function scope(document: string): MarketScope {
  return { owner: 'owner:1', holdGeneration: 1, realm: 'global', serverRoot: url, document, revision: 'installed:1' };
}

it('accepts a legacy market ID only if it resolves to the same public plugin for the Host', async () => {
  const legacy = 'c' + '2'.repeat(24);
  const stamp = { ...scope('original'), serverRoot: 'https://plugins.example.test' };
  const request = vi.fn();
  const ports: MarketSharePorts = {
    serverError: ServerApiError, session: () => ({ ownerGeneration: 1, mode: 'local', isAuthenticated: false }),
    realm: () => 'global', baseUrl: () => url, region: 'global', token: () => null, refresh: vi.fn(), allowClipboard: vi.fn(), request,
  };
  const send = () => runMarketOperation({ scope: () => stamp, assertCurrent() {}, assertReply() {} },
    () => prepareMarketShare(ports, legacy, { includeAttribution: false }));
  request.mockResolvedValueOnce({ ...result, includeAttribution: false }).mockResolvedValueOnce(result.plugin);
  await expect(send()).resolves.toMatchObject({ url: result.url });
  expect(request).toHaveBeenLastCalledWith('/api/public/plugins/' + legacy, expect.objectContaining({
    baseUrl: stamp.serverRoot, token: null, redirect: 'error', skipAutoRefresh: true, skipSessionInvalidation: true,
  }));
  request.mockResolvedValueOnce({ ...result, includeAttribution: false }).mockResolvedValueOnce({ ...result.plugin, pluginId: legacy });
  await expect(send()).rejects.toThrow();
  expect(ports.allowClipboard).toHaveBeenCalledTimes(1);
});

it.each(['authorized', 'revoked', 'no-writer', 'timeout'])('binds 401 refresh and replay to the first writer (%s)', async mode => {
  const stamp = scope('original');
  const sends: string[] = [];
  const refresh = vi.fn(async (check: () => void) => { check(); return true; });
  const allowClipboard = vi.fn();
  const fallback = vi.fn(async () => true);
  const ports: MarketSharePorts = {
    serverError: ServerApiError, session: () => ({ ownerGeneration: 1, mode: 'cloud', isAuthenticated: true, user: { id: 'owner' } }),
    realm: () => 'global', baseUrl: () => url, region: 'global', token: () => 'fixture', refresh: fallback, allowClipboard,
    async request<T>(route: string, options: Parameters<MarketSharePorts['request']>[1]) {
      expect(options.skipAutoRefresh).toBe(true);
      options.beforeDispatch?.();
      sends.push(route);
      if (sends.length === 1) {
        if (mode === 'revoked') stamp.holdGeneration = 2;
        if (mode === 'timeout') throw new Error('response lost');
        throw new ServerApiError('TOKEN_EXPIRED', 401, 'expired');
      }
      return result as T;
    },
  };
  const pending = runMarketOperation({ scope: () => stamp, assertCurrent() {}, refresh: mode === 'no-writer' ? undefined : refresh },
    () => prepareMarketShare(ports, id, { includeAttribution: true }));
  if (mode === 'authorized') await expect(pending).resolves.toMatchObject({ url: result.url });
  else await expect(pending).rejects.toThrow();
  expect([sends.length, refresh.mock.calls.length, allowClipboard.mock.calls.length, fallback.mock.calls.length])
    .toEqual(mode === 'authorized' ? [2, 1, 1, 0] : [1, 0, 0, 0]);
});

it('uses the standalone Desktop document generation and refresh writer for signed shares', async () => {
  let invalidate = () => {};
  let owner = 'original';
  const refresh = vi.fn(async () => true);
  const clipboard = vi.fn();
  const request = vi.fn();
  type Handler = (...args: unknown[]) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  vi.doMock('electron', () => ({ ipcMain: { handle: (key: string, fn: Handler) => handlers.set(key, fn) } }));
  vi.doMock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent() {} }));
  vi.doMock('../../cindy-brain/index.js', () => ({ setGhostUninstallLedgerPreparer() {} }));
  vi.doMock('../../appSessionState.js', () => ({ onAppSessionInvalidated: (fn: () => void) => { invalidate = fn; },
    getActiveAppSession: () => ({ dataOwnerId: owner }), isAppSessionBoundaryPending: () => false }));
  vi.doMock('../../authManager.js', () => ({ refresh, getActiveAuthRealm: () => 'global', getAccessToken: () => 'fixture',
    getAuthState: () => ({ ownerGeneration: 1, mode: 'cloud', user: { id: owner }, isAuthenticated: true }) }));
  vi.doMock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => url, getBuildClientEndpoint: () => url }));
  vi.doMock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: request, ServerApiError }));
  vi.doMock('../../textClipboard.js', () => ({ rememberIssuedClipboardText: clipboard }));
  vi.doMock('../ledger.js', () => ({ pluginMarketLedgerRevision: () => 1 }));
  for (const module of ['../localSharing.js', '../service.desktop.js', '../serverIconCacheHost.js']) vi.doMock(module, () => ({}));
  const { registerPluginMarketIpc } = await import('../registerIpc.js');
  registerPluginMarketIpc();
  const frame = { isDestroyed: () => false, detached: false, frameToken: 'original' };
  const invoke = () => handlers.get('plugin-market:prepare-share')!({ senderFrame: frame, sender: { isDestroyed: () => false, mainFrame: frame } }, id, { includeAttribution: true });
  const preview = () => handlers.get('plugin-market:public-share-preview')!({ senderFrame: frame, sender: { isDestroyed: () => false, mainFrame: frame } }, result.url);
  request.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ kind: 'other' }).mockResolvedValueOnce(result);
  await expect(preview()).rejects.toThrow();
  await expect(preview()).resolves.toBeNull();
  await expect(preview()).resolves.toMatchObject({ pluginId: id });
  for (const mode of ['valid', 'invalidate', 'switch']) {
    request.mockReset(); refresh.mockClear(); clipboard.mockClear();
    request.mockImplementationOnce(async () => {
      await Promise.resolve();
      if (mode === 'invalidate') invalidate();
      if (mode === 'switch') owner = 'new';
      throw new ServerApiError('TOKEN_EXPIRED', 401, 'expired');
    }).mockResolvedValueOnce(result);
    if (mode === 'valid') await expect(invoke()).resolves.toMatchObject({ url: result.url });
    else await expect(invoke()).rejects.toThrow();
    expect([request.mock.calls.length, refresh.mock.calls.length, clipboard.mock.calls.length])
      .toEqual(mode === 'valid' ? [2, 1, 1] : [1, 0, 0]);
  }
});

it.each([false, true])('isolates two documents and cleans only its frozen package (foreign file=%s)', async foreign => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'market-share-')));
  const dir = path.join(root, 'installed');
  const manifest = { schemaVersion: 3, id: 'local-example', name: 'Example', version: '1.0.0', entry: 'index.js' };
  const approval = { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000001' };
  const ghost = { dir, manifest, approval, namespace: null, namespaceState: 'confirmed', builtin: false, publishingSource: { kind: 'local' } } as InstalledGhost;
  const expected = { version: manifest.version, approvalToken: ghostInstallApprovalToken(approval) };
  const receipt = { schemaVersion: 1, snapshotId: shareId, ghostId: manifest.id, name: manifest.name, description: null, author: null,
    version: manifest.version, contentSha256: '', sha256: '', sizeBytes: 0, createdAt: '2026-10-28T00:00:00.000Z', icon: null };
  const sends: string[] = [];
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let pause = true;
  let frozen = '';
  let uploadFailure: 'reauth' | 'network' | undefined;
  let replacement: 'none' | 'copy' | 'edited' = 'none';
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const ports: LocalMarketSharePorts = {
    list: () => [ghost], tempRoot: () => root, allowClipboard() {}, region: () => 'global', objectUrls: () => undefined,
    inspect: async file => ({ packageSha256: createHash('sha256').update(await fs.readFile(file)).digest('hex'), canonicalManifest: manifest }) as Awaited<ReturnType<LocalMarketSharePorts['inspect']>>,
    access: (check = () => {}) => ({ owner: 'owner', realm: 'global', shareBaseUrl: url, assertCurrent: check,
      async request(_service, route, _method, raw) {
        check();
        sends.push(route);
        const body = raw as typeof receipt;
        if (route.endsWith('/check')) return { status: 'upload_required', contentSha256: body.contentSha256 };
        if (route.endsWith('/uploads')) {
          frozen = path.join(root, (await fs.readdir(root)).find(name => name.startsWith('cindy-local-share-'))!);
          if (uploadFailure === 'reauth') throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Expired token');
          if (replacement !== 'none') {
            const file = path.join(frozen, 'plugin.cindy');
            if (replacement === 'edited') await fs.writeFile(file, Buffer.alloc(body.sizeBytes));
            else {
              await fs.rename(file, file + '.original');
              await fs.copyFile(file + '.original', file);
            }
          }
          Object.assign(receipt, { sha256: body.sha256, sizeBytes: body.sizeBytes, contentSha256: body.contentSha256 });
          return { snapshotId: shareId, status: 'uploading', putUrl: 'https://object.example.test/upload',
            headers: { 'Content-Type': 'application/octet-stream', 'x-oss-forbid-overwrite': 'true' }, expiresAt };
        }
        if (route.endsWith('/commit')) return { snapshotId: shareId, status: 'ready', expiresAt, snapshot: receipt };
        return { ...result, kind: 'local-plugin', includeAttribution: false, snapshot: receipt };
      } }),
    async put(handle, _upload, bytes, check) {
      if (pause) { entered.resolve(); await resume.promise; }
      if (uploadFailure === 'network') throw new Error('Temporary upload failure');
      check(); expect((await handle.stat()).size).toBe(bytes); sends.push('PUT');
    },
  };
  const core = createLocalMarketSharing(ports);
  const operationId = 'operation_00000001';
  const run = <T>(doc: string, fn: () => T) => runMarketOperation({ scope: () => scope(doc), assertCurrent() {} }, fn);
  const prepare = (doc: string, confirm: boolean) => run(doc, () => core.prepareLocalPluginShare(7, manifest.id, operationId,
    { includeAttribution: false }, expected, confirm));
  try {
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'ghost.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(dir, 'index.js'), 'export default {};');
    for (const doc of ['first', 'second']) await expect(prepare(doc, false)).resolves.toEqual({ confirmationRequired: true });
    expect(sends).toEqual(Array(2).fill('/api/local-plugin-shares/check'));
    const pending = prepare('first', true);
    await Promise.race([entered.promise, pending.then(() => { throw new Error('expected upload wait'); })]);
    const marker = path.join(frozen, 'foreign.bin');
    if (foreign) await fs.writeFile(marker, 'keep me');
    const released = run('first', () => core.releaseLocalPluginShare(7, operationId));
    resume.resolve();
    await expect(pending).rejects.toThrow();
    await released;
    expect(sends.filter(route => route === 'PUT' || route.endsWith('/commit'))).toHaveLength(0);
    if (foreign) {
      expect(await fs.readdir(frozen)).toEqual(['foreign.bin']);
      expect(await fs.readFile(marker, 'utf8')).toBe('keep me');
      await fs.unlink(marker);
      await fs.rmdir(frozen);
    }
    expect(await fs.readdir(root)).toEqual(['installed']);
    pause = false;
    await expect(prepare('first', true)).rejects.toThrow();
    uploadFailure = 'reauth';
    await expect(prepare('second', true)).rejects.toMatchObject({ code: 'ACCOUNT_REAUTH_REQUIRED' });
    const originalPackage = frozen;
    uploadFailure = 'network';
    await expect(prepare('second', true)).rejects.toMatchObject({ code: 'SHARE_READ_FAILED' });
    expect(frozen).toBe(originalPackage);
    uploadFailure = undefined;
    await expect(prepare('second', true)).resolves.toMatchObject({ url: result.url });
    expect(frozen).toBe(originalPackage);
    await expect(prepare('second', true)).resolves.toMatchObject({ url: result.url });
    expect(sends.filter(route => route === 'PUT')).toHaveLength(1);
    expect(sends.filter(route => route.endsWith('/commit'))).toHaveLength(1);
    expect(await fs.readdir(root)).toEqual(['installed']);
    await fs.mkdir(frozen);
    await fs.writeFile(path.join(frozen, 'marker'), 'new directory');
    await run('second', () => core.releaseLocalPluginShare(7, operationId));
    expect(await fs.readFile(path.join(frozen, 'marker'), 'utf8')).toBe('new directory');
    await fs.rm(frozen, { recursive: true });
    for (const mode of ['copy', 'edited'] as const) {
      replacement = mode;
      await prepare(mode, false);
      const before = sends.length;
      await expect(prepare(mode, true)).rejects.toThrow();
      expect(sends.slice(before)).toEqual(['/api/local-plugin-shares/uploads']);
      await fs.rename(frozen, frozen + '-old');
      await fs.mkdir(frozen);
      await fs.writeFile(path.join(frozen, 'marker'), 'replacement');
      await run(mode, () => core.releaseLocalPluginShare(7, operationId));
      expect(await fs.readFile(path.join(frozen, 'marker'), 'utf8')).toBe('replacement');
      await fs.rm(frozen, { recursive: true });
      await fs.rm(frozen + '-old', { recursive: true });
    }
  } finally { resume.resolve(); await core.close(); await fs.rm(root, { recursive: true, force: true }); }
});
