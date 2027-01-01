import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createIconCacheTransactions } from '../../../desktop/src/main/plugin-market/iconCacheTransactions.js';
import { iconDigest } from '../../../desktop/src/main/plugin-market/iconCacheSlotCore.js';
import type { GuardedImageFetch } from '../../../desktop/src/main/im/publicImageFetch.js';
import type { PluginMarketLocalIconRequest } from '../../../desktop/src/shared/pluginMarket.js';
import { assemblePluginMarketIcons } from './plugin-market-icons-stage5.js';

const png = Buffer.from('89504e470d0a1a0a121212', 'hex');
const full = { sha256: iconDigest(png), variant: 'full', url: 'https://market.test/icon', fetch: true };
const flags = { timeout: 15_000 };
const cacheTest = { ...flags, skip: process.platform === 'win32' };
function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icon-host-')));
  const directory = path.join(root, 'cache');
  fs.mkdirSync(directory, { mode: 0o700 });
  const state = { owner: 'A', ownerGeneration: 1, holdGeneration: 2, leased: true, doc: true, writes: 0, downloads: 0 };
  const entered = barrier();
  const download = barrier();
  let store: ReturnType<typeof createIconCacheTransactions> | undefined;
  function storage() {
    return store ??= createIconCacheTransactions({ profile: root, directory, owner: 'A', secret: Buffer.alloc(32, 17),
      writer: { runExclusive: async run => { state.writes++; return run(); } } });
  }
  t.after(() => { store?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const fetch: GuardedImageFetch = async input => {
    assert.equal(input.requireHttps, true);
    assert.equal(input.maxRedirects, 3);
    assert.equal(input.url, full.url);
    state.downloads++;
    entered.release();
    await download.wait;
    return { response: new Response(Uint8Array.from(png)), finalUrl: input.url, release: async () => {} };
  };
  const bind = assemblePluginMarketIcons({ profile: root, current: () => state, storage, guardedFetch: fetch });
  const lease = { profile: root, assertCurrent() { if (!state.leased) throw Error('expired lease'); } };
  const document = { assertCurrent() { if (!state.doc) throw Error('expired document'); } };
  const handlers = bind(document, lease, async requests => requests.map(input => ({ ...input, status: 'missing' as const })));
  return { state, entered, download, directory, cached: handlers['plugin-market:cached-server-icon'],
    local: handlers['plugin-market:local-icons'], bind, lease, document };
}
test('rotated URLs for the same slot issue one download and one publication, then work offline', cacheTest, async t => {
  const f = fixture(t);
  const first = f.cached(full);
  await f.entered.wait;
  const next = f.cached({ ...full, url: full.url + '?second' });
  f.download.release();
  const url = 'data:image/png;base64,' + png.toString('base64');
  assert.deepEqual(await Promise.all([first, next]), [url, url]);
  assert.equal(await f.cached({ ...full, fetch: false }), url);
  assert.equal(await f.cached({ ...full, variant: 'thumb', fetch: false }), null);
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.writes, 1);
  assert.equal(fs.readdirSync(f.directory).length, 1);
});
for (const change of ['owner', 'owner-generation', 'hold', 'lease', 'document']) {
  test('late download cannot publish or deliver after ' + change, cacheTest, async t => {
    const f = fixture(t);
    const run = f.cached(full);
    await f.entered.wait;
    if (change === 'owner') f.state.owner = 'B';
    if (change === 'owner-generation') f.state.ownerGeneration += 2;
    if (change === 'hold') f.state.holdGeneration++;
    if (change === 'lease') f.state.leased = false;
    if (change === 'document') f.state.doc = false;
    f.download.release();
    await assert.rejects(run);
    assert.equal(f.state.writes, 0);
    assert.deepEqual(fs.readdirSync(f.directory), []);
  });
}
test('a waiting document must remain current even when another caller commits successfully', cacheTest, async t => {
  const f = fixture(t);
  const independent = f.bind({ assertCurrent() {} }, f.lease, async () => []);
  const first = independent['plugin-market:cached-server-icon'](full);
  await f.entered.wait;
  const waiter = f.cached(full);
  f.state.doc = false;
  f.download.release();
  await assert.rejects(waiter);
  assert.match((await first)!, /^data:image\/png/);
  assert.equal(f.state.writes, 1);
});
test('validates both wire shapes before processing and preserves ordered local projections', flags, async t => {
  const f = fixture(t);
  for (const raw of [null, 'x', {}, { ...full, sha256: 'no' }, { ...full, variant: 'raw' },
    { ...full, url: 'x'.repeat(2049) }, { ...full, fetch: 1 }]) await assert.rejects(f.cached(raw), /INVALID_PARAMS/);
  const item = { pluginId: 'local:test', expectedIconKey: 'a'.repeat(64) };
  for (const raw of [null, {}, [null], [item, {}], new Array(9).fill(item),
    [{ ...item, pluginId: ' ' }], [{ ...item, expectedIconKey: '0'.repeat(64) }]]) {
    await assert.rejects(f.local(raw), /INVALID_PARAMS/);
  }
  const inputs = [item, { ...item, pluginId: 'local:other' }];
  assert.deepEqual(await f.local(inputs), inputs.map(input => ({ ...input, status: 'missing' })));
  assert.equal(f.state.downloads, 0);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});
test('limits outstanding local batches across bindings and releases permits on failure', flags, async t => {
  const f = fixture(t);
  const b = barrier();
  const delayed = async (_: PluginMarketLocalIconRequest[]) => { await b.wait; throw Error('read failed'); };
  const one = f.bind(f.document, f.lease, delayed)['plugin-market:local-icons']([]);
  const two = f.bind(f.document, f.lease, delayed)['plugin-market:local-icons']([]);
  await assert.rejects(f.local([]), /PRECONDITION_FAILED/);
  b.release();
  await assert.rejects(one, /read failed/);
  await assert.rejects(two, /read failed/);
  assert.deepEqual(await f.local([]), []);
});


test('discards an already read local projection after the original document navigates', flags, async t => {
  const f = fixture(t);
  const b = barrier();
  const local = f.bind(f.document, f.lease, async inputs => {
    await b.wait;
    return inputs.map(input => ({ ...input, status: 'loaded' as const, dataUrl: 'data:image/png;base64,AAAA' }));
  })['plugin-market:local-icons'];
  const reading = local([{ pluginId: 'original', expectedIconKey: 'a'.repeat(64) }]);
  f.state.doc = false;
  b.release();
  await assert.rejects(reading, /expired document/);
});
