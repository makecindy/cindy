import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createServerApiClient, ServerApiError } from '../../serverApiClient.js';
import { PluginMarketApi, type Fetcher } from '../api.js';
import { marketRequestOptions, runMarketOperation, type MarketScope } from '../stage5MarketCatalogCore.js';
import { marketPackageReads } from '../stage5MarketShareCore.js';
import { readGhostReadmeFromDir } from '../../cindy-brain/ghostReadme.js';
import { discoveredPackageReads, discoverMarketplace } from '../sources/discover.js';
import { MarketSourceManager, marketCloneSlug } from '../sources/index.js';
import { MarketSourceStore } from '../sources/store.js';
import { createMarketSourceIdOf } from '../sources/sourceId.js';
import { releaseCachePath, removeCachePath, retainCachePath, settleCachePathRemovals } from '../sources/cacheLease.js';

const roots: string[] = [];
function directory() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'market-read-')));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function manifest(root: string, source: string) {
  const dir = path.join(root, '.agents/plugins');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'marketplace.json'), JSON.stringify({ name: 'fixture', plugins: [{ source }] }));
}
function tree(root: string) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { bigint: true });
    return [name, stat.mtimeNs, stat.isFile() ? fs.readFileSync(file).toString('hex') : null];
  });
}
it('reads a backup-only source list and legacy checkout without publishing a pointer, draining deletion or rotating a key', async () => {
  const root = directory();
  const source = { type: 'git' as const, url: 'https://fixture.invalid/catalog', sparsePaths: [] };
  const cloneRoot = path.join(root, 'sources');
  const slot = path.join(cloneRoot, marketCloneSlug('fixture', source));
  manifest(slot, 'missing');
  const file = path.join(root, 'sources.json');
  fs.writeFileSync(file + '.bak', JSON.stringify({ schemaVersion: 1, sources: [
    { name: 'fixture', source, addedAt: '2026-01-01', lastSyncedAt: null, lastRevision: null },
  ] }));
  const key = path.join(root, 'source-id');
  const check = () => {};
  const sourceIdOf = createMarketSourceIdOf(key, check, { readOnly: true });
  const manager = new MarketSourceManager({ store: new MarketSourceStore(file), cloneRoot, sourceIdOf,
    assertCurrent: check, readOnly: true, discoveryReads: dir => marketPackageReads(dir, check) });
  retainCachePath(slot);
  try {
    await removeCachePath(slot);
    const before = tree(root);
    expect(await manager.listSources()).toMatchObject([{ name: 'fixture' }]);
    expect(tree(root)).toEqual(before);
    expect(sourceIdOf.keyId()).toBeNull();
    const writer = createMarketSourceIdOf(key);
    await writer.prepare?.();
    const reader = createMarketSourceIdOf(key, check, { readOnly: true });
    await reader.prepare?.();
    expect(reader.keyId()).toBe(writer.keyId());
    fs.writeFileSync(path.join(key, 'v1/key'), 'damaged');
    const damaged = createMarketSourceIdOf(key, check, { readOnly: true });
    await damaged.prepare?.();
    expect(damaged.keyId()).toBeNull();
    expect(fs.readdirSync(key)).toEqual(['v1']);
  } finally { releaseCachePath(slot); await settleCachePathRemovals(slot); }
});
it('rejects a linked Git version before opening a marketplace manifest', async () => {
  const root = directory();
  const source = { type: 'git' as const, url: 'https://fixture.invalid/catalog', sparsePaths: [] };
  const store = new MarketSourceStore(path.join(root, 'sources.json'));
  store.add({ name: 'fixture', source, addedAt: '2026-01-01', lastSyncedAt: null, lastRevision: null });
  const cloneRoot = path.join(root, 'sources');
  const slot = path.join(cloneRoot, marketCloneSlug('fixture', source));
  fs.mkdirSync(path.join(slot, 'versions'), { recursive: true });
  fs.writeFileSync(path.join(slot, 'current'), 'v1');
  const fixture = directory();
  manifest(fixture, 'sample');
  fs.symlinkSync(fixture, path.join(slot, 'versions/v1'), process.platform === 'win32' ? 'junction' : 'dir');
  const manager = new MarketSourceManager({ store, cloneRoot, readOnly: true,
    discoveryReads: approved => marketPackageReads(approved, () => {}) });
  const open = vi.spyOn(fs.promises, 'open');
  try {
    expect(await manager.discoverSource('fixture')).toMatchObject({ result: { ok: false } });
    expect(open.mock.calls.some(([file]) => String(file).endsWith('marketplace.json'))).toBe(false);
  } finally { open.mockRestore(); }
});

it('checks the declared path before discovery resolves it and rejects a replaced icon directory', async () => {
  const root = directory();
  const plugin = path.join(root, 'plugins/sample');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'ghost.json'), JSON.stringify({ schemaVersion: 2, id: 'sample', name: 'Sample', version: '1.0.0', entry: 'main.js', slots: ['notify'] }));
  fs.writeFileSync(path.join(plugin, 'icon.png'), 'sample');
  fs.symlinkSync(path.dirname(plugin), path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  manifest(root, 'alias/sample');
  const reads = marketPackageReads(root, () => {});
  expect(await discoverMarketplace(root)).toMatchObject({ marketplace: { plugins: [{ ghostId: 'sample' }] } });
  expect(await discoverMarketplace(root, reads)).toMatchObject({ marketplace: { plugins: [] } });
  manifest(root, 'plugins/sample');
  expect(await discoverMarketplace(root, reads)).toMatchObject({ marketplace: { plugins: [{ ghostId: 'sample' }] } });
  expect((await reads.read(path.join(plugin, 'icon.png'), 8)).bytes.toString()).toBe('sample');
  fs.renameSync(plugin, plugin + '-old');
  fs.mkdirSync(plugin);
  fs.writeFileSync(path.join(plugin, 'icon.png'), 'new');
  await expect(reads.read(path.join(plugin, 'icon.png'), 8)).rejects.toThrow();
});

it.each(['root', 'ancestor'])('accepts a saved source alias at the %s and rejects retargeting', async position => {
  const root = directory();
  const parent = path.join(root, 'physical');
  const source = path.join(parent, 'catalog');
  const alias = path.join(root, 'alias');
  const target = position === 'root' ? source : parent;
  const saved = position === 'root' ? alias : path.join(alias, 'catalog');
  manifest(source, 'sample');
  fs.mkdirSync(path.join(source, 'sample'));
  fs.writeFileSync(path.join(source, 'sample', 'ghost.json'), JSON.stringify({ schemaVersion: 2, id: 'sample',
    name: 'Sample', version: '1.0.0', entry: 'main.js', slots: ['notify'] }));
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(target, alias, linkType);
  const reads = marketPackageReads(saved, () => {});
  expect(await discoverMarketplace(saved, reads)).toMatchObject({ marketplace: { plugins: [{ ghostId: 'sample' }] } });
  const replacement = path.join(root, 'replacement');
  fs.cpSync(target, replacement, { recursive: true });
  fs.unlinkSync(alias);
  fs.symlinkSync(replacement, alias, linkType);
  expect(() => reads.directory(saved)).toThrow('Plugin directory changed');
});

it('binds custom detail markdown and images to the discovered package directory', async () => {
  const root = directory();
  const dir = path.join(root, 'sample');
  fs.mkdirSync(dir);
  manifest(root, 'sample');
  fs.writeFileSync(path.join(dir, 'ghost.json'), JSON.stringify({ schemaVersion: 2, slots: ['notify'], id: 'sample', name: 'Sample',
    version: '1.0.0', entry: 'main.js', readme: { en: 'README.md' } }));
  const text = 'Original ![icon](icon.png)';
  fs.writeFileSync(path.join(dir, 'README.md'), text);
  fs.writeFileSync(path.join(dir, 'icon.png'), 'image');
  const projection = await discoverMarketplace(root, marketPackageReads(root, () => {}));
  if (!projection.ok) throw new Error('discovery failed');
  const plugin = projection.marketplace.plugins[0]!;
  const detail = () => readGhostReadmeFromDir(plugin.dir, plugin.manifest, 'en', discoveredPackageReads.get(plugin));
  expect(await detail()).toMatchObject({ markdown: text, images: { 'icon.png': 'data:image/png;base64,aW1hZ2U=' } });
  fs.renameSync(dir, dir + '-original');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'README.md'), 'Replacement');
  expect(await detail()).toBeNull();
});

const reviewFixture = JSON.parse(fs.readFileSync(new URL('../../../../../../packages/plugin-protocol/src/__tests__/fixtures/plugin-review-contract-v1.json', import.meta.url), 'utf8'));
it.each(['owner', 'holdGeneration', 'realm', 'serverRoot', 'document', 'revision'] as const)('checks %s at review dispatch', async key => {
  const stamp: MarketScope = { owner: 'a:1', holdGeneration: 1, realm: 'cn', serverRoot: 'https://fixture.invalid', document: 'original', revision: 'v1' };
  let writes = 0;
  const api = new PluginMarketApi(async (_path, options) => {
    await Promise.resolve();
    if (key === 'holdGeneration') stamp.holdGeneration = 2;
    else stamp[key] = 'replaced';
    options.beforeDispatch?.();
    writes++;
    return reviewFixture.created;
  });
  await expect(runMarketOperation({ scope: () => stamp, assertCurrent() {} }, () =>
    api.putMyReview('plugin', { stars: 5, anonymous: true, text: '', installedVersion: '1.0.0' },
      { token: 'fixture', assertCurrent() { marketRequestOptions().beforeDispatch?.(); } }))).rejects.toThrow();
  expect(writes).toBe(0);
});
it('reconciles a lost PUT response against the accepted review without sending another PUT', async () => {
  const receipt = reviewFixture.created;
  const requests: string[] = [];
  const unexpected = () => { throw new Error('unexpected authentication'); };
  const request = createServerApiClient({
    auth: { getAccessToken: () => null, refresh: unexpected, invalidateSession: unexpected },
    locale: () => 'zh-CN', log: { debug() {}, warn() {}, error() {} },
    async fetch(url, init) {
      requests.push(init!.method!);
      if (init!.method === 'PUT') throw new Error('response lost');
      return Response.json(String(url).endsWith('/mine') ? { ...reviewFixture.unrated, review: receipt.review } : reviewFixture.page);
    },
  });
  const fetcher: Fetcher = (route, options) => request(route, { ...options, baseUrl: 'https://fixture.invalid' });
  const result = await new PluginMarketApi(fetcher).putMyReview('fixture', {
    anonymous: receipt.review.anonymous, text: receipt.review.text, stars: receipt.review.stars, installedVersion: receipt.review.version,
  }, { token: 'fixture', assertCurrent() {} });
  expect(result.review).toEqual(receipt.review);
  expect(requests).toEqual(['PUT', 'GET', 'GET']);
});

it.each([true, false])('refreshes authenticated review reads only through a captured writer (writer=%s)', async writer => {
  const tokens: (string | null | undefined)[] = [];
  let refreshes = 0;
  const fetcher: Fetcher = async (_route, options) => {
    options.beforeDispatch?.();
    tokens.push(options.token);
    if (tokens.length === 1) throw Object.assign(new Error('expired'), { statusCode: 401, code: 'TOKEN_EXPIRED' });
    return reviewFixture.page;
  };
  const scope = () => ({ owner: 'owner:1', holdGeneration: 1, realm: 'global', serverRoot: 'fixture', document: 'original' });
  const pending = runMarketOperation({ scope, assertCurrent() {}, refresh: writer ? async check => { check(); refreshes++; return true; } : undefined },
    () => new PluginMarketApi(fetcher).reviews('fixture', null, { token: 'one', currentToken: () => 'two', assertCurrent() {} }));
  if (writer) await expect(pending).resolves.toMatchObject({ summary: reviewFixture.page.summary });
  else await expect(pending).rejects.toThrow();
  expect(tokens).toEqual(writer ? ['one', 'two'] : ['one']);
  expect(refreshes).toBe(writer ? 1 : 0);
});

it('retries the standalone Desktop catalog only under current authority', async () => {
  const serverRoot = 'https://fixture.invalid';
  const stamp: MarketScope = { owner: 'a:1', holdGeneration: 1, realm: 'global', serverRoot, document: 'original' };
  let expireRefreshedToken = false;
  let token = 'old';
  const authorizations: (string | null)[] = [];
  const unexpected = () => { throw new Error('unexpected implicit auth action'); };
  const serverApiFetch = createServerApiClient({
    auth: { getAccessToken: () => token, refresh: unexpected, invalidateSession: unexpected },
    locale: () => 'zh-CN', log: { debug() {}, warn() {}, error() {} },
    async fetch(_url, init) {
      (init as RequestInit & { beforeDispatch?: () => void }).beforeDispatch?.();
      const authorization = new Headers(init?.headers).get('Authorization');
      authorizations.push(authorization);
      return authorization === 'Bearer old' || expireRefreshedToken
        ? Response.json({ error: { code: 'TOKEN_EXPIRED' } }, { status: 401 })
        : Response.json({ schemaVersion: 2, plugins: [], currentOrganization: null, nextCursor: null, counts: null });
    },
  });
  vi.doMock('electron', () => ({ app: { getVersion: () => '1.0.0' } }));
  vi.doMock('../../authManager.js', () => ({ getAccessToken: () => token }));
  vi.doMock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => serverRoot }));
  vi.doMock('../../serverApiClient.desktop.js', () => ({ serverApiFetch, ServerApiError }));
  vi.doMock('../objectUrlPolicy.js', () => ({ pluginObjectUrlOptions: () => undefined }));
  try {
    const { createDesktopPluginMarketApi } = await import('../api.desktop.js');
    for (const mode of ['current', 'revoked', 'no-writer', 'expired-again']) {
      expireRefreshedToken = mode === 'expired-again';
      token = 'old';
      authorizations.length = 0;
      const refresh = vi.fn(async (check: () => void) => {
        check();
        token = 'fresh';
        if (mode === 'revoked') stamp.holdGeneration = 2;
        return true;
      });
      const result = runMarketOperation({ scope: () => stamp, assertCurrent() {}, refresh: mode === 'no-writer' ? undefined : refresh },
        () => createDesktopPluginMarketApi().catalog({ query: 'sample' }));
      if (mode === 'current') await expect(result).resolves.toMatchObject({ plugins: [] });
      else await expect(result).rejects.toMatchObject({ code: mode === 'revoked' ? 'PRECONDITION_FAILED' : 'ACCOUNT_REAUTH_REQUIRED' });
      expect(refresh).toHaveBeenCalledTimes(mode === 'no-writer' ? 0 : 1);
      expect(authorizations).toEqual(mode === 'current' || mode === 'expired-again'
        ? ['Bearer old', 'Bearer fresh'] : ['Bearer old']);
    }
  } finally {
    vi.doUnmock('electron');
    vi.doUnmock('../../authManager.js');
    vi.doUnmock('../../clientEndpointsService.js');
    vi.doUnmock('../../serverApiClient.desktop.js');
    vi.doUnmock('../objectUrlPolicy.js');
  }
});
