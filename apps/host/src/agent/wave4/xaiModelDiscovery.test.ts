import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resetXaiDiscoveryForTest, waitForXaiDiscoveryIdleForTest } from '../../../../desktop/src/main/maker-host/model-discovery/xaiDiscoveryCore.ts';
import type { XaiDiscoveredModel } from '../../../../desktop/src/main/maker-host/active-catalog.ts';
import { ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostXaiModelDiscovery } from './xaiModelDiscovery.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let ownerSeq = 0;
const cleanups: Array<() => void> = [];
const cacheFile = (providerId: string) => ownerScopedUserDataPath('model-discovery', `${providerId}-models.json`);
const signInAs = (profileDir: string, ownerId: string | null) => configureHostOwner({ userDataDir: profileDir, ownerId });

function fixture(options: { accounts?: string[]; tokens?: Record<string, string>; hold?: Promise<void> } = {}) {
  const cleared: string[] = [];
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xai-discovery-')));
  configureUserDataDir(profileDir);
  signInAs(profileDir, `owner-xai-${process.pid}-${++ownerSeq}`);
  cleanups.push(() => { signInAs(profileDir, null); fs.rmSync(profileDir, { recursive: true, force: true }); });
  const tokens = { xai: 'token-xai', 'grok-work': 'token-work', ...options.tokens };
  const served: Record<string, string[]> = { 'token-xai': ['grok-4.5'], 'token-work': ['grok-work-only'] };
  const failing = new Set<string>();
  const applied: Array<{ providerId: string; ids: string[] }> = [];
  const calls: Array<{ url: string; token: string }> = [];
  const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
    const token = String(init?.headers?.Authorization ?? '').replace(/^Bearer /, '');
    calls.push({ url, token });
    if (options.hold && !url.includes('/user')) await options.hold;
    if (failing.has(token)) return json({}, 500);
    if (url.includes('/user')) return json({ userId: 'user-' + token });
    return json({ data: (served[token] ?? []).map(model => ({ model })) });
  }) as typeof fetch;
  const discovery = createHostXaiModelDiscovery({
    grok: {
      hasGrokOAuthLogin: (id: string) => Boolean(tokens[id as keyof typeof tokens]),
      getGrokAccessToken: async (id: string) => {
        const token = tokens[id as keyof typeof tokens];
        if (!token) throw new Error('The xAI sign-in has expired');
        return token;
      },
      peekGrokAccessToken: (id: string) => tokens[id as keyof typeof tokens] ?? null,
      recoverGrokAuthAfterRejection: async () => 'failed',
      setGrokAuthInvalidatedHandler: () => {},
    } as never,
    fetchImpl,
    accountIds: () => options.accounts ?? ['grok-work'],
    isCurrent: () => true,
    apply: (models: readonly XaiDiscoveredModel[], providerId) => { applied.push({ providerId, ids: models.map(model => model.id) }); },
    clear: providerId => { cleared.push(providerId); },
    overrides: { getConnectionSource: () => 'explicit-provider-oauth', getScopeKey: () => 'owner', hasLogin: () => true },
  });
  return { discovery, applied, cleared, calls, served, failing, profileDir, tokens };
}

test.afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  resetXaiDiscoveryForTest();
  await waitForXaiDiscoveryIdleForTest();
});

test('the Host provides xAI account model discovery for the default Grok account', async () => {
  const f = fixture();
  const controller = new AbortController();
  const publish = await f.discovery.discoverScoped({ signal: controller.signal, assertBeforeCommit() {} });
  assert.equal(publish(), true);
  assert.deepEqual(f.applied, [{ providerId: 'xai', ids: ['xai/grok-4.5'] }]);
});

test('an extra Grok account such as grok-work is discovered with its own sign-in and published under its own id', async () => {
  const f = fixture();
  assert.equal(await f.discovery.refreshAccount('grok-work'), true);
  assert.deepEqual(f.applied, [{ providerId: 'grok-work', ids: ['xai/grok-work-only'] }]);
  assert.ok(f.calls.length > 0 && f.calls.every(call => call.token === 'token-work'));
  assert.ok(fs.existsSync(cacheFile('grok-work')));
  assert.ok(!fs.existsSync(cacheFile('xai')));
});

test('a failed query keeps the last discovered list instead of clearing it', async () => {
  const f = fixture();
  await f.discovery.refreshAccount('xai');
  const before = fs.readFileSync(cacheFile('xai'), 'utf8');
  f.failing.add('token-xai');
  assert.equal(await f.discovery.refreshAccount('xai'), false);
  assert.equal(f.applied.length, 1);
  assert.equal(fs.readFileSync(cacheFile('xai'), 'utf8'), before);
});

test('an expired sign-in whose token cannot be renewed keeps the last discovered list', async () => {
  const f = fixture();
  await f.discovery.refreshAccount('grok-work');
  f.tokens['grok-work'] = '';
  assert.equal(await f.discovery.refreshAccount('grok-work'), false);
  assert.equal(f.applied.length, 1);
});

test('switching accounts never writes one account\'s list to the other', async () => {
  const f = fixture();
  await Promise.all([f.discovery.refreshAccount('xai'), f.discovery.refreshAccount('grok-work')]);
  const byAccount = Object.fromEntries(f.applied.map(entry => [entry.providerId, entry.ids]));
  assert.deepEqual(byAccount, { xai: ['xai/grok-4.5'], 'grok-work': ['xai/grok-work-only'] });
  assert.equal(f.applied.length, 2);
});

test('a refresh whose operation has already ended publishes nothing', async () => {
  const f = fixture();
  const controller = new AbortController();
  let ended = false;
  const scope = { signal: controller.signal, assertBeforeCommit() { if (ended) throw new Error('ended'); } };
  const pending = f.discovery.discoverScoped(scope);
  ended = true;
  await assert.rejects(pending);
  assert.deepEqual(f.applied, []);
});

test('the lists the desktop app left on disk are restored at start-up for every Grok account', async () => {
  const f = fixture();
  for (const [id, model] of [['xai', 'grok-4.5'], ['grok-work', 'grok-work-only']] as const) {
    fs.mkdirSync(path.dirname(cacheFile(id)), { recursive: true });
    fs.writeFileSync(cacheFile(id), JSON.stringify({ fetchedAt: new Date().toISOString(), models: [{ id: 'xai/' + model }] }));
  }
  await f.discovery.hydrateFromCache();
  const byAccount = Object.fromEntries(f.applied.map(entry => [entry.providerId, entry.ids]));
  assert.deepEqual(byAccount, { xai: ['xai/grok-4.5'], 'grok-work': ['xai/grok-work-only'] });
});

test('another Cindy account never reads the previous account\'s saved list', async () => {
  const f = fixture();
  await f.discovery.refreshAccount('xai');
  await waitForXaiDiscoveryIdleForTest();
  assert.ok(fs.existsSync(cacheFile('xai')));
  f.applied.length = 0;
  signInAs(f.profileDir, `owner-other-${process.pid}-${++ownerSeq}`);
  await f.discovery.hydrateFromCache();
  assert.deepEqual(f.applied, []);
});

test('closing the Host clears the published list of every Grok account and publishes nothing afterwards', async () => {
  const f = fixture();
  await f.discovery.refreshAccount('xai');
  await f.discovery.refreshAccount('grok-work');
  f.applied.length = 0;
  f.discovery.close();
  assert.deepEqual([...f.cleared].sort(), ['grok-work', 'xai']);
  await f.discovery.refreshAccount('xai');
  assert.deepEqual(f.applied, []);
});

test('a refresh that replaces an ended one still publishes the list the shared request brings back', async () => {
  let release!: () => void;
  const f = fixture({ hold: new Promise<void>(resolve => { release = resolve; }) });
  let firstEnded = false;
  const first = f.discovery.discoverScoped({ signal: new AbortController().signal, assertBeforeCommit() { if (firstEnded) throw new Error('ended'); } });
  const firstSettled = first.then(() => 'resolved', () => 'rejected');
  const second = f.discovery.discoverScoped({ signal: new AbortController().signal, assertBeforeCommit() {} });
  firstEnded = true;
  release();
  assert.equal(await firstSettled, 'rejected');
  assert.equal((await second)(), true);
  assert.deepEqual(f.applied, [{ providerId: 'xai', ids: ['xai/grok-4.5'] }]);
  assert.equal(f.calls.filter(call => !call.url.includes('/user')).length, 1);
});

test('a refresh that finishes after the Host closed reports nothing applied', async () => {
  const f = fixture();
  f.discovery.close();
  assert.equal(await f.discovery.refreshAccount('xai'), false);
  assert.equal((await f.discovery.discoverScoped({ signal: new AbortController().signal, assertBeforeCommit() {} }))(), false);
  assert.deepEqual(f.applied, []);
});

test('an ended refresh of one Grok account is not kept alive by a valid refresh of another account', async () => {
  let release!: () => void;
  const f = fixture({ hold: new Promise<void>(resolve => { release = resolve; }) });
  let defaultEnded = false;
  const defaultRefresh = f.discovery.discoverScoped({ signal: new AbortController().signal, assertBeforeCommit() { if (defaultEnded) throw new Error('ended'); } })
    .then(() => 'resolved', () => 'rejected');
  const workRefresh = f.discovery.refreshAccount('grok-work', () => {});
  for (let turn = 0; turn < 500 && f.calls.filter(call => !call.url.includes('/user')).length < 2; turn += 1) await new Promise(resolve => setImmediate(resolve));
  defaultEnded = true;
  release();
  assert.equal(await defaultRefresh, 'rejected');
  assert.equal(await workRefresh, true);
  assert.deepEqual(f.applied, [{ providerId: 'grok-work', ids: ['xai/grok-work-only'] }]);
});

test('restoring the saved list at start-up is not blocked by a refresh that already ended', async () => {
  let release!: () => void;
  const f = fixture({ hold: new Promise<void>(resolve => { release = resolve; }) });
  fs.mkdirSync(path.dirname(cacheFile('xai')), { recursive: true });
  fs.writeFileSync(cacheFile('xai'), JSON.stringify({ fetchedAt: new Date().toISOString(), models: [{ id: 'grok-4.5' }] }));
  let ended = false;
  const refresh = f.discovery.discoverScoped({ signal: new AbortController().signal, assertBeforeCommit() { if (ended) throw new Error('ended'); } })
    .then(() => 'resolved', () => 'rejected');
  for (let turn = 0; turn < 500 && f.calls.filter(call => !call.url.includes('/user')).length < 1; turn += 1) await new Promise(resolve => setImmediate(resolve));
  ended = true;
  await f.discovery.hydrateFromCache();
  assert.ok(f.applied.some(entry => entry.providerId === 'xai'));
  release();
  assert.equal(await refresh, 'rejected');
});

test('before any discovery ran, an account change does nothing', async () => {
  const f = fixture();
  f.discovery.accountChanged({ clear: true });
  await waitForXaiDiscoveryIdleForTest();
  assert.deepEqual(f.cleared, []);
  assert.deepEqual(f.calls, []);
});

test('a change to another default Grok account drops the old list and the saved list, then fetches the new one', async () => {
  const f = fixture();
  fs.mkdirSync(path.dirname(cacheFile('xai')), { recursive: true });
  fs.writeFileSync(cacheFile('xai'), JSON.stringify({ fetchedAt: new Date().toISOString(), models: [{ id: 'grok-old' }] }));
  await f.discovery.hydrateFromCache();
  f.applied.length = 0;
  f.discovery.accountChanged({ clear: true });
  for (let turn = 0; turn < 500 && !f.applied.some(entry => entry.providerId === 'xai'); turn += 1) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.cleared, ['xai']);
  assert.deepEqual(f.applied.filter(entry => entry.providerId === 'xai'), [{ providerId: 'xai', ids: ['xai/grok-4.5'] }]);
  await waitForXaiDiscoveryIdleForTest();
  assert.ok(!fs.readFileSync(cacheFile('xai'), 'utf8').includes('grok-old'));
});

test('an account change without a certain new identity refreshes but keeps the published list until the new one arrives', async () => {
  const f = fixture();
  await f.discovery.refreshAccount('xai');
  f.applied.length = 0;
  f.discovery.accountChanged({ clear: false });
  for (let turn = 0; turn < 500 && !f.applied.some(entry => entry.providerId === 'xai'); turn += 1) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.cleared, []);
  assert.ok(f.applied.some(entry => entry.providerId === 'xai'));
});
