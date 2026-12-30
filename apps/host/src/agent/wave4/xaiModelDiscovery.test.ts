import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resetXaiDiscoveryForTest, waitForXaiDiscoveryIdleForTest } from '../../../../desktop/src/main/maker-host/model-discovery/xaiDiscoveryCore.ts';
import type { XaiDiscoveredModel } from '../../../../desktop/src/main/maker-host/active-catalog.ts';
import { createHostXaiModelDiscovery } from './xaiModelDiscovery.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fixture(options: { accounts?: string[]; tokens?: Record<string, string> } = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-discovery-'));
  const tokens = { xai: 'token-xai', 'grok-work': 'token-work', ...options.tokens };
  const served: Record<string, string[]> = { 'token-xai': ['grok-4.5'], 'token-work': ['grok-work-only'] };
  const failing = new Set<string>();
  const applied: Array<{ providerId: string; ids: string[] }> = [];
  const calls: Array<{ url: string; token: string }> = [];
  const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
    const token = String(init?.headers?.Authorization ?? '').replace(/^Bearer /, '');
    calls.push({ url, token });
    if (failing.has(token)) return json({}, 500);
    if (url.includes('/user')) return json({ userId: 'user-' + token });
    return json({ data: (served[token] ?? []).map(model => ({ model })) });
  }) as typeof fetch;
  const discovery = createHostXaiModelDiscovery({
    profileDir,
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
    overrides: { getConnectionSource: () => 'explicit-provider-oauth', getScopeKey: () => 'owner', hasLogin: () => true },
  });
  return { discovery, applied, calls, served, failing, profileDir, tokens };
}

test.afterEach(async () => {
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
  assert.ok(fs.existsSync(path.join(f.profileDir, 'model-discovery', 'grok-work-models.json')));
  assert.ok(!fs.existsSync(path.join(f.profileDir, 'model-discovery', 'xai-models.json')));
});

test('a failed query keeps the last discovered list instead of clearing it', async () => {
  const f = fixture();
  await f.discovery.refreshAccount('xai');
  const cacheFile = path.join(f.profileDir, 'model-discovery', 'xai-models.json');
  const before = fs.readFileSync(cacheFile, 'utf8');
  f.failing.add('token-xai');
  assert.equal(await f.discovery.refreshAccount('xai'), false);
  assert.equal(f.applied.length, 1);
  assert.equal(fs.readFileSync(cacheFile, 'utf8'), before);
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

test('the saved lists of every Grok account are restored from disk at start-up', async () => {
  const f = fixture();
  await f.discovery.refreshAccount('xai');
  await f.discovery.refreshAccount('grok-work');
  await waitForXaiDiscoveryIdleForTest();
  const second = fixture();
  fs.cpSync(path.join(f.profileDir, 'model-discovery'), path.join(second.profileDir, 'model-discovery'), { recursive: true });
  await second.discovery.hydrateFromCache();
  const byAccount = Object.fromEntries(second.applied.map(entry => [entry.providerId, entry.ids]));
  assert.deepEqual(byAccount, { xai: ['xai/grok-4.5'], 'grok-work': ['xai/grok-work-only'] });
});
