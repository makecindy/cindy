import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { iconDigest } from '../../../../desktop/src/main/plugin-market/iconCacheSlotCore.js';
import { createIconRuntime } from './iconRuntime.js';

const bytes = Buffer.from('89504e470d0a1a0a121212', 'hex');
const input = { sha256: iconDigest(bytes), variant: 'full', url: 'https://fixture.invalid/icon', fetch: true };
const cached = 'plugin-market:cached-server-icon';
const disk = { skip: process.platform === 'win32' };

async function setup(t: TestContext) {
  const profile = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'icons-owner-')));
  const directory = path.join(profile, 'slots');
  await fs.promises.mkdir(directory, { mode: 0o700 });
  const state = { owner: 'A', ownerGeneration: 1, holdGeneration: 1, held: false, ended: false,
    published: 0, afterCommit() {}, beforeLock() {} };
  const writer = {
    async runExclusive<T>(run: () => T) {
      state.beforeLock();
      const value = run();
      state.published++;
      state.afterCommit();
      return value;
    },
  };
  const a = { directory, writer, secret: randomBytes(32) };
  const b = { directory, writer, secret: randomBytes(32) };
  const runtime = createIconRuntime({
    profile, current: () => state, partition: id => id === 'A' ? a : b,
    async guardedFetch(request) {
      assert.equal(request.url, input.url);
      return { response: new Response(Uint8Array.from(bytes)), finalUrl: input.url, release: async () => {} };
    },
  });
  t.after(() => { runtime.close(); fs.rmSync(profile, { recursive: true, force: true }); });
  const lease = { profile, assertCurrent() { assert.ok(!state.held && !state.ended); },
    assertDeliveryCurrent() { assert.ok(!state.ended); } };
  const checks: Array<() => boolean> = [];
  const document = { assertCurrent() {}, registerReplyCheck(check: () => boolean) { checks.push(check); } };
  const bind = () => runtime.bind(document, lease);
  const hold = () => { state.held = true; state.holdGeneration++; };
  return { state, directory, bind, hold, checks, lease, document, profile };
}

test('a committed icon survives hold only and its reply still checks the pinned partition', disk, async t => {
  const f = await setup(t);
  f.state.afterCommit = f.hold;
  assert.match((await f.bind()[cached](input))!, /^data:image\/png/);
  assert.equal(f.state.published, 1);
  assert.equal(f.checks[0]!(), true);
  fs.renameSync(f.directory, f.directory + '.old');
  fs.mkdirSync(f.directory);
  assert.equal(f.checks[0]!(), false);
});

test('same icon and physical directory do not grant another account a cache hit', disk, async t => {
  const f = await setup(t);
  const first = f.bind();
  assert.ok(await first[cached](input));
  f.state.owner = 'B';
  f.state.ownerGeneration++;
  assert.equal(f.checks[0]!(), false);
  await assert.rejects(first[cached](input));
  assert.equal(await f.bind()[cached]({ ...input, fetch: false }), null);
});

test('revocation inside the writer prevents every journal and slot write', disk, async t => {
  const f = await setup(t);
  f.state.beforeLock = f.hold;
  await assert.rejects(f.bind()[cached](input));
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('server and local abilities fail independently', async t => {
  const f = await setup(t);
  await assert.rejects(f.bind()['plugin-market:local-icons']([]), /UNSUPPORTED_CAPABILITY/);
  const local = createIconRuntime({ profile: f.profile, current: () => f.state });
  t.after(() => local.close());
  const handlers = local.bind(f.document, f.lease, async () => []);
  assert.deepEqual(await handlers['plugin-market:local-icons']([]), []);
  await assert.rejects(handlers[cached](input), /UNSUPPORTED_CAPABILITY/);
  f.state.ended = true;
  assert.equal(f.checks[0]!(), false);
});

test('a read-only slot can serve a cold miss but cannot initiate a download', disk, async t => {
  const f = await setup(t);
  const slot = { directory: f.directory, secret: randomBytes(32) };
  let fetched = 0;
  const runtime = createIconRuntime({ profile: f.profile, current: () => f.state, partition: () => slot,
    guardedFetch: async () => { fetched++; throw new Error('unexpected download'); } });
  t.after(() => runtime.close());
  const handlers = runtime.bind(f.document, f.lease);
  assert.equal(await handlers[cached]({ ...input, fetch: false }), null);
  await assert.rejects(handlers[cached](input), /UNSUPPORTED_CAPABILITY/);
  assert.equal(fetched, 0);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});
