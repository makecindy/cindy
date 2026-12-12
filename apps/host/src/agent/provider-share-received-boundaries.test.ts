import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createParityServer } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { providerGroupFixture } from '../test-support/provider-group-fixture.ts';
import { assembleHostReceivedShares } from '../test-support/received-shares.ts';

let owners = 0;

function setup(t: TestContext, overrides: Parameters<typeof assembleHostReceivedShares>[2] = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-share-boundaries-'));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'boundary-owner-' + ++owners, true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const server = createParityServer();
  return { server, ...assembleHostReceivedShares(t, server, overrides) };
}

function countingServerApi() {
  const calls = { refresh: 0, invalidate: 0 };
  const serverApi = createHostServerApi({ token: () => 'synthetic-boundary-token', locale: () => 'en',
    refresh: async () => { calls.refresh++; return false; },
    invalidate: async () => { calls.invalidate++; } });
  return { calls, serverApi };
}

test('switching to encrypted-only demotes the cached list and the binding before any new poll, and only a new read confirms again', async t => {
  const { guest, server, policy, profileHold } = setup(t);
  const group = await providerGroupFixture(t, { receivedShares: guest, profileHold });
  server.reply({ rows: ['share-a'] });
  guest.start();
  await guest.refresh('join start');
  assert.equal(guest.state(), 'confirmed');
  const epochBefore = guest.accessEpoch('share-a');
  policy.set(true);
  assert.equal(guest.state(), 'unavailable');
  assert.deepEqual(guest.list().map(share => share.shareId), []);
  assert.deepEqual(guest.list({ retainUnavailable: true }).map(share => share.shareId), ['share-a']);
  assert.deepEqual(guest.snapshot().confirmedRegions, []);
  assert.deepEqual(guest.snapshot().unavailableShareIds, ['share-a']);
  assert.ok(guest.accessEpoch('share-a') > epochBefore);
  await assert.rejects(group.command({ action: 'candidates', providerId: 'anthropic' }), /shared computer list is unavailable/);
  await guest.refresh('encrypted read');
  assert.equal(server.hits, 1);
  assert.equal(guest.state(), 'unavailable');
  policy.set(false);
  assert.equal(guest.state(), 'unavailable');
  server.reply({ rows: ['share-a'] });
  await guest.refresh('legacy read again');
  assert.equal(server.hits, 2);
  assert.equal(guest.state(), 'confirmed');
  assert.deepEqual(guest.list().map(share => share.shareId), ['share-a']);
});

test('a 401 on the list read during a profile hold calls neither token refresh nor session invalidation', async t => {
  let held = true;
  const { calls, serverApi } = countingServerApi();
  const { guest, server, authority } = setup(t, { serverApi, isProfileHeld: () => held });
  server.reply({ status: 401, code: 'UNAUTHORIZED' }, { status: 401, code: 'ACCOUNT_UNAVAILABLE' });
  guest.start();
  await guest.refresh('held first read');
  await guest.refresh('held second read');
  assert.equal(server.hits, 2);
  assert.deepEqual(calls, { refresh: 0, invalidate: 0 });
  assert.equal(authority.deferredUnauthorized(), activeOwnerScopeKey());
  held = false;
  server.reply({ status: 401, code: 'UNAUTHORIZED' });
  await authority.listReceived().catch(() => undefined);
  assert.equal(authority.deferredUnauthorized(), null);
  assert.deepEqual(calls, { refresh: 1, invalidate: 0 });
  server.reply({ status: 401, code: 'ACCOUNT_UNAVAILABLE' });
  await authority.listReceived().catch(() => undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, { refresh: 1, invalidate: 1 });
});

test('a hold that begins while the list read is in flight still keeps the 401 from refreshing or invalidating', async t => {
  let held = false;
  const { calls, serverApi } = countingServerApi();
  const { server, authority } = setup(t, { serverApi, isProfileHeld: () => held });
  server.replyHeld({ status: 401, code: 'UNAUTHORIZED' });
  const read = authority.listReceived().catch(() => undefined);
  await new Promise(resolve => setImmediate(resolve));
  held = true;
  server.release();
  await read;
  assert.equal(server.hits, 1);
  assert.deepEqual(calls, { refresh: 0, invalidate: 0 });
  assert.notEqual(authority.deferredUnauthorized(), null);
});

test('a 401 deferred during a hold is dropped when the account changed before the hold ended', async t => {
  let held = true;
  const { calls, serverApi } = countingServerApi();
  const { server, authority } = setup(t, { serverApi, isProfileHeld: () => held });
  server.reply({ status: 401, code: 'UNAUTHORIZED' });
  await authority.listReceived().catch(() => undefined);
  const deferred = authority.deferredUnauthorized();
  assert.notEqual(deferred, null);
  commitVolatileAppSession('cloud', 'boundary-owner-' + ++owners, true);
  held = false;
  server.reply({ rows: ['share-b'] });
  const list = await authority.listReceived();
  assert.deepEqual(list.map(share => share.shareId), ['share-b']);
  assert.equal(authority.deferredUnauthorized(), null);
  assert.deepEqual(calls, { refresh: 0, invalidate: 0 });
});

test('the actual dispatch re-checks the sharing mode, so a switch after routing sends nothing', async t => {
  let encrypted = false;
  const { server, authority } = setup(t, { encryptedSharing: () => encrypted });
  let admitted: boolean | undefined;
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, check?: () => void) => {
    encrypted = true;
    try { check?.(); admitted = true; } catch { admitted = false; }
    if (admitted) return server.fetch(url, init);
    throw new Error('request not sent');
  });
  await assert.rejects(authority.listReceived());
  assert.equal(admitted, false);
  assert.equal(server.hits, 0);
});

test('a same-owner session generation change keeps the confirmed share through a transient outage, as the desktop does', async t => {
  const { guest, server, authority } = setup(t);
  server.reply({ rows: ['share-a'] });
  guest.start();
  await guest.refresh('join start');
  assert.equal(guest.state(), 'confirmed');
  commitVolatileAppSession('cloud', getActiveAppSession().dataOwnerId, true);
  server.reply({ offline: true });
  await guest.refresh('new session generation offline');
  assert.deepEqual({
    visible: guest.list().map(share => share.shareId), retained: guest.list({ retainUnavailable: true }).map(share => share.shareId),
    unavailable: guest.snapshot().unavailableShareIds ?? [], hits: server.hits,
  }, { visible: ['share-a'], retained: ['share-a'], unavailable: [], hits: 2 });
  server.reply({ offline: true });
  assert.deepEqual((await authority.listReceived()).map(share => share.shareId), ['share-a']);
});

test('a response for an account that left and came back does not fill the returned account', async t => {
  const { authority, guest, server } = setup(t);
  server.reply({ rows: ['share-a'] });
  guest.start();
  await guest.refresh('join start');
  server.replyHeld({ rows: ['old'] });
  const stale = assert.rejects(authority.listReceived());
  const original = getActiveAppSession().dataOwnerId;
  commitVolatileAppSession('cloud', 'boundary-other-owner', true);
  commitVolatileAppSession('cloud', original, true);
  server.release();
  await stale;
  assert.deepEqual(guest.list(), []);
  assert.equal(guest.state(), 'unavailable');
});

test('looking up the source of every row of the largest supported list stays linear', async t => {
  const { server, authority } = setup(t);
  const count = 10_000;
  server.reply({ rows: Array.from({ length: count }, (_, i) => 's' + i) });
  const list = await authority.listReceived();
  const some = Array.prototype.some;
  let scanned = 0;
  Array.prototype.some = function (this: unknown[], predicate, thisArg) {
    return some.call(this, (value, index, rows) => { scanned++; return predicate.call(thisArg, value, index, rows); });
  };
  const started = process.hrtime.bigint();
  let found = 0;
  try {
    for (const row of list) if (list.authoritySource?.(row.shareId)) found++;
  } finally {
    Array.prototype.some = some;
  }
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  t.diagnostic(`source lookup rows=${count} scanned=${scanned} elapsedMs=${elapsedMs.toFixed(2)}`);
  assert.equal(found, count);
  assert.ok(scanned <= count, `scanned ${scanned} rows`);
});

function policyToggles(t: TestContext) {
  let encrypted = false, generation = 0;
  const shares = setup(t, { encryptedSharing: () => encrypted, sharingPolicyGeneration: () => generation });
  return { ...shares, toggle: (value: boolean) => { encrypted = value; generation++; } };
}

const view = (guest: ReturnType<typeof setup>['guest']) => ({ state: guest.state(), list: guest.list().map(share => share.shareId),
  regions: guest.snapshot().confirmedRegions });

test('turning encrypted-only on and back off with no read in between leaves the old list unconfirmed and moves the binding', async t => {
  const { guest, server, toggle } = policyToggles(t);
  server.reply({ rows: ['share-a'] });
  guest.start();
  await guest.refresh('join start');
  const epoch = guest.accessEpoch('share-a');
  toggle(true);
  toggle(false);
  assert.deepEqual(view(guest), { state: 'unavailable', list: [], regions: [] });
  assert.notEqual(guest.accessEpoch('share-a'), epoch);
  server.reply({ offline: true });
  await guest.refresh('first read after the round trip is offline');
  assert.deepEqual(view(guest), { state: 'unavailable', list: [], regions: [] });
  server.reply({ rows: ['share-b'] });
  await guest.refresh('fresh read');
  assert.deepEqual(view(guest), { state: 'confirmed', list: ['share-b'], regions: ['global'] });
});

test('after an observed switch back, an offline first refresh still delivers no item from the earlier policy', async t => {
  const { guest, server, toggle } = policyToggles(t);
  server.reply({ rows: ['share-a'] });
  guest.start();
  await guest.refresh('join start');
  toggle(true);
  assert.equal(guest.state(), 'unavailable');
  toggle(false);
  assert.equal(guest.state(), 'unavailable');
  server.reply({ offline: true });
  await guest.refresh('switch-back read is offline');
  assert.deepEqual(view(guest), { state: 'unavailable', list: [], regions: [] });
  server.reply({ rows: ['share-b'] });
  await guest.refresh('fresh read');
  assert.deepEqual(view(guest).list, ['share-b']);
});

test('on, off, on and then off again with an offline refresh delivers no old item at any step', async t => {
  const { guest, server, toggle } = policyToggles(t);
  server.reply({ rows: ['share-a'] });
  guest.start();
  await guest.refresh('join start');
  const delivered: string[] = [];
  for (const encrypted of [true, false, true, false]) {
    toggle(encrypted);
    server.reply({ offline: true });
    await guest.refresh('offline after toggle');
    delivered.push(...guest.list().map(share => share.shareId));
    assert.equal(guest.state(), 'unavailable');
  }
  assert.deepEqual(delivered, []);
});

test('a hold taken through the joint provider-group fixture keeps both list 401s from refreshing or invalidating', async t => {
  const { calls, serverApi } = countingServerApi();
  const { guest, server, profileHold } = setup(t, { serverApi });
  const group = await providerGroupFixture(t, { receivedShares: guest, profileHold });
  group.release();
  group.hold();
  server.reply({ status: 401, code: 'UNAUTHORIZED' }, { status: 401, code: 'ACCOUNT_UNAVAILABLE' });
  guest.start();
  await guest.refresh('held first read');
  await guest.refresh('held second read');
  assert.equal(server.hits, 2);
  assert.deepEqual(calls, { refresh: 0, invalidate: 0 });
  group.release();
  server.reply({ status: 401, code: 'UNAUTHORIZED' });
  await guest.refresh('released read');
  assert.deepEqual(calls, { refresh: 1, invalidate: 0 });
});
