import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareGuestPeer, type ProviderShareListing, type ProviderShareOwned } from '@cindy/device-link';
import { publishProviderShareAuthorityObservation } from '../../../desktop/src/main/device-link/providerShareListContinuity.js';
import { createHostOwnedShareSnapshot, providerShareOwnedReadSequence } from './provider-share-owned.ts';

const joined = '2026-12-01T00:00:00.000Z';
const row = (memberStatus = 'active'): ProviderShareOwned => ({
  shareId: 'share-a', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'owner-device', createdAt: joined,
  members: [{ displayName: 'Guest', avatarUrl: null, region: 'global', memberId: 'member-a', status: memberStatus, joinedAt: joined }],
  requests: [],
} as unknown as ProviderShareOwned);

type Reply = { rows?: ProviderShareOwned[]; lost?: string; incomplete?: boolean; unavailable?: string[]; retained?: string[]; fail?: boolean };

function harness() {
  const state = { authenticated: true, flicker: 0, scope: 'scope-1' };
  const replies: Array<{ reply: Reply; gate?: Promise<void> }> = [];
  let armed = false;
  const snapshot = createHostOwnedShareSnapshot({
    async listOwned() {
      const next = replies.shift() ?? { reply: {} };
      await next.gate;
      if (next.reply.fail) throw new Error('owner list offline');
      const listing = (next.reply.rows ?? [row()]).map(item => structuredClone(item)) as ProviderShareListing<ProviderShareOwned>;
      if (next.reply.incomplete) Object.defineProperty(listing, 'authorityIncomplete', { value: true });
      if (next.reply.unavailable) Object.defineProperty(listing, 'unavailableShareIds', { value: next.reply.unavailable });
      if (next.reply.retained) Object.defineProperty(listing, 'retainedShareIds', { value: next.reply.retained });
      if (next.reply.lost !== undefined) {
        Object.defineProperty(listing, 'authoritySource', { value: (id: string) => id === 'share-b' ? 'second' : 'first' });
        Object.defineProperty(listing, 'authorityConfirmed', { value: (source: string) => source !== next.reply.lost });
      }
      armed = state.flicker > 0;
      return listing;
    },
    ownerScopeKey: () => state.scope, ownerLifetime: () => 1, shareOwnerKey: () => 'cloud:owner',
    isAuthenticated() {
      if (armed && state.flicker > 0) { state.flicker--; armed = false; return false; }
      return state.authenticated;
    },
    isBoundaryPending: () => false, isProfileHeld: () => false, profileHoldGeneration: () => 0,
    selfDeviceId: () => 'owner-device', remoteControlEnabled: () => true, providerRemote: () => true, memberReady: () => true,
  });
  return {
    snapshot, state,
    reply(reply: Reply, gate?: Promise<void>) { replies.push({ reply, gate }); },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  return { promise, resolve };
}

async function freshRead(h: ReturnType<typeof harness>) {
  h.reply({});
  await h.snapshot.refresh('test');
  const at = h.snapshot.lastReadFinished();
  assert.ok(at > 0);
  assert.ok(h.snapshot.complete());
  return at;
}

test('a read that leaves early because the snapshot was briefly not current never counts as a finished read', async () => {
  const h = harness();
  const before = await freshRead(h);
  const mark = providerShareOwnedReadSequence();
  h.state.flicker = 1;
  h.reply({ rows: [row('paused')] });
  await h.snapshot.refresh('reconnect');
  assert.equal(h.state.flicker, 0, 'the read did see the snapshot as not current once');
  assert.ok(h.snapshot.complete(), 'the old complete list is still there');
  assert.equal(h.snapshot.lastReadFinished(), before, 'the early exit applied nothing new');
  assert.ok(h.snapshot.lastReadFinished() <= mark);
  h.reply({ rows: [row('paused')] });
  await h.snapshot.refresh('retry');
  assert.ok(h.snapshot.lastReadFinished() > mark, 'a later read in the same generation that applies the list recovers');
  assert.deepEqual(h.snapshot.guestAccess(providerShareGuestPeer('share-a', 'member-a', 'guest-device')), { denied: 'member-not-active' });
});

test('a failed read, an incomplete list and a list that keeps old rows do not count as a finished read', async () => {
  const h = harness();
  const before = await freshRead(h);
  for (const reply of [{ fail: true }, { incomplete: true }, { unavailable: ['share-a'] }, { retained: ['share-a'] }] satisfies Reply[]) {
    h.reply(reply);
    await h.snapshot.refresh('test');
    assert.equal(h.snapshot.lastReadFinished(), before, JSON.stringify(reply));
  }
  const mark = providerShareOwnedReadSequence();
  h.reply({});
  await h.snapshot.refresh('retry');
  assert.ok(h.snapshot.lastReadFinished() > mark, 'the next complete read recovers');
});

test('a refresh merged into a read that began earlier carries that read\'s number, not a newer one', async () => {
  const h = harness();
  await freshRead(h);
  const hold = deferred();
  h.reply({}, hold.promise);
  const first = h.snapshot.refresh('poll');
  const mark = providerShareOwnedReadSequence();
  const merged = h.snapshot.refresh('reconnect');
  hold.resolve();
  await Promise.all([first, merged]);
  assert.equal(h.snapshot.lastReadFinished(), mark, 'the merged refresh finished the read that began before the mark');
  h.reply({});
  await h.snapshot.refresh('reconnect');
  assert.ok(h.snapshot.lastReadFinished() > mark);
});

test('a finished read belongs to the snapshot generation that ran it', async () => {
  const h = harness();
  await freshRead(h);
  const hold = deferred();
  h.reply({}, hold.promise);
  const reading = h.snapshot.refresh('poll');
  h.state.authenticated = false;
  assert.equal(h.snapshot.lastReadFinished(), 0, 'the old generation is gone');
  h.state.authenticated = true;
  hold.resolve();
  await reading;
  assert.equal(h.snapshot.lastReadFinished(), 0, 'a read from the retired generation does not mark the new one');
  assert.equal(h.snapshot.complete(), null);
  const mark = providerShareOwnedReadSequence();
  h.reply({});
  await h.snapshot.refresh('retry');
  assert.ok(h.snapshot.lastReadFinished() > mark);
});

test('a list that misses one source still offers the others, and a source lost afterwards is no longer offered', async () => {
  const h = harness();
  assert.equal(h.snapshot.reachable(), null);
  const second = { ...row(), shareId: 'share-b' };
  const offered = () => {
    const listed = h.snapshot.reachable()!;
    return { shares: listed.shares.map(share => share.shareId), first: listed.confirmed('first'), second: listed.confirmed('second') };
  };
  h.reply({ rows: [row(), second], lost: '' });
  await h.snapshot.refresh('test');
  assert.deepEqual(offered(), { shares: ['share-a', 'share-b'], first: true, second: true });
  const mark = providerShareOwnedReadSequence();
  h.reply({ rows: [row(), second], lost: 'second', incomplete: true, retained: ['share-b'] });
  await h.snapshot.refresh('test');
  assert.deepEqual(offered(), { shares: ['share-a'], first: true, second: false });
  assert.ok(h.snapshot.reachable()!.sequence > mark && h.snapshot.lastReadFinished() <= mark);
  publishProviderShareAuthorityObservation({ received: false, shareIds: new Set(['share-a']), incomplete: true, isCurrent: () => true });
  assert.deepEqual(offered(), { shares: [], first: false, second: false });
});
