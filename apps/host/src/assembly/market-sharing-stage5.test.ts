import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServerApiClient, ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { assembleMarketSharing } from './market-sharing-stage5.js';

test('binds the private commands to one owner, with the original lease checked at transport dispatch', async t => {
  const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), 'host-market-')));
  const unavailable = () => { throw new Error('unexpected service'); };
  let holdGeneration = 1;
  let revokeAtDispatch = false;
  let signed = false;
  let expired = false;
  const sent: string[] = [];
  const allowed: string[] = [];
  const baseUrl = 'https://share.example.test';
  const pluginId = 'c123456789012345678901234';
  const shareId = 's'.repeat(32);
  const request = createServerApiClient({
    log: { debug() {}, warn() {}, error() {} }, locale: () => 'zh-CN',
    auth: { getAccessToken: () => null, refresh: unavailable, invalidateSession: unavailable },
    async fetch(url, init) {
      await Promise.resolve();
      if (revokeAtDispatch) holdGeneration++;
      (init as RequestInit & {beforeDispatch(): void}).beforeDispatch();
      sent.push(String(url));
      if (expired) return Response.json({ error: { code: 'TOKEN_EXPIRED' } }, { status: 401 });
      return Response.json({ schemaVersion: 1, kind: 'plugin', shareId, includeAttribution: signed,
        url: baseUrl + '/s/' + shareId, imageSvg: '<svg />', plugin: { schemaVersion: 1,
          pluginId, name: 'Example', description: null, author: null, version: '1.0.0', publishedAt: '2026-10-15T00:00:00.000Z' } });
    },
  });
  let localSends = 0;
  const notices = ['once'];
  type Runtime = Parameters<typeof assembleMarketSharing>[0];
  const ownerMarket = new Proxy({ consumeRemovalNotice: () => notices.shift() ?? null }, {
    get: (target, key) => Reflect.get(target, key) ?? unavailable,
  }) as unknown as Runtime['ownerMarket'];
  try {
    const bind = assembleMarketSharing({ profile, ownerMarketDirectory: () => profile, ownerMarket, current: () => ({
      owner: 'account:1', realm: 'global', serverRoot: baseUrl, document: '', holdGeneration, revision: 'installed:1',
    }), share: { serverError: ServerApiError, baseUrl: () => baseUrl, region: 'global', realm: () => 'global',
      session: () => ({ ownerGeneration: 1, user: signed ? { id: 'owner' } : null, mode: signed ? 'cloud' : 'local', isAuthenticated: signed }),
      token: () => signed ? 'fixture' : null, refresh: unavailable, request, allowClipboard: url => allowed.push(url) },
    local: { access: check => ({ owner: 'account:1', realm: 'global', shareBaseUrl: baseUrl,
      assertCurrent() { check?.(); }, async request() { await Promise.resolve(); holdGeneration++; check?.(); localSends++; return {}; } }),
      list: unavailable, tempRoot: unavailable, inspect: unavailable,
      region: unavailable, objectUrls: unavailable, put: unavailable, allowClipboard: unavailable } });
    const connect = (id: string) => bind({ id, caller: 1, assertCurrent() {} }, { profile, assertCurrent() {} });
    const first = connect('first');
    assert.equal(Object.keys(first).length, 24);
    assert.equal(typeof first['plugin-market:public-previews'], 'function');
    assert.equal(typeof first['plugin-market:organization-previews'], 'function');
    assert.equal(typeof first['plugin-market:public-share-preview'], 'function');
    assert.equal(typeof first['plugin-market:reviews:v4'], 'function');
    assert.equal(typeof first['plugin-market:feedback'], 'function');
    assert.equal(typeof first['plugin-market:feedback-write'], 'function');
    await writeFile(path.join(profile, 'sources.v1.json.bak'), JSON.stringify({ schemaVersion: 1, sources: [] }));
    assert.deepEqual(await first['plugin-market:list-sources'](), []);
    assert.deepEqual(await readdir(profile), ['sources.v1.json.bak']);
    assert.equal(await first['plugin-market:consume-removal-notice'](), 'once');
    assert.equal(await connect('second')['plugin-market:consume-removal-notice'](), null);
    await assert.rejects(first['plugin-market:local-icons'](Array(9).fill({})), /Too many/);
    await first['plugin-market:prepare-share'](pluginId);
    revokeAtDispatch = true;
    await assert.rejects(first['plugin-market:prepare-share'](pluginId));
    await assert.rejects(first['plugin-market:local-share-detail'](shareId));
    assert.equal(localSends, 0);
    assert.deepEqual(sent, [baseUrl + '/api/shares']);
    assert.deepEqual(allowed, [baseUrl + '/s/' + shareId]);
    signed = true;
    revokeAtDispatch = false;
    for (const mode of ['missing', 'revoked', 'authorized']) {
      expired = true;
      const before = sent.length;
      let refreshWrites = 0;
      const bound = bind({ id: 'signed', caller: 1, assertCurrent() {} }, { profile, assertCurrent() {} },
        mode === 'missing' ? undefined : async check => {
          await Promise.resolve();
          if (mode === 'revoked') holdGeneration++;
          check(); refreshWrites++; expired = false; return true;
        });
      const pending = bound['plugin-market:prepare-share'](pluginId, { includeAttribution: true });
      if (mode === 'authorized') await pending;
      else await assert.rejects(pending, mode === 'missing' ? /ACCOUNT_REAUTH_REQUIRED/ : /PRECONDITION_FAILED/);
      assert.deepEqual([sent.length - before, refreshWrites], mode === 'authorized' ? [2, 1] : [1, 0]);
    }
  } finally { await rm(profile, { recursive: true, force: true }); }
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const proof = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.equal(proof.seed, Number(process.env.CINDY_TEST_SLOW_FS_SEED));
    assert.ok(proof.first.some((ms: number) => ms > 0));
    t.diagnostic('slow-fs seed=' + proof.seed + ' delays-ms=' + proof.first.join(','));
  }
});
