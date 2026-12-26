import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FIRST, RENEW_MS, SECOND, groupShareAccess, receivedShare, type GroupShareAccess, type GroupShareTurn,
} from '../test-support/provider-group-share-access.fixture.js';
import { LEASE_MS, SHARE } from '../test-support/share-executor-peers.js';
import { waitFor } from '../test-support/share-guest-outbound-owner.js';

type Cut = (h: GroupShareAccess, refused?: () => void) => Promise<void>;

const counts = (h: GroupShareAccess) => ({
  sends: h.executor.sends.length, starts: h.executor.starts, writes: h.executorWrites(), first: h.allocations(FIRST), second: h.allocations(SECOND),
});
const ended = (turn: GroupShareTurn) => turn.events.some(event => event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal);
const gone = (h: GroupShareAccess) => { assert.equal(h.command.group.shareDirectory(), null); };

const CUTS: Record<string, Cut> = {
  async 'the directory disappears and comes back'(h, refused) {
    h.state.connected = false;
    gone(h);
    refused?.();
    h.boundary();
    await h.p.settle();
    gone(h);
    refused?.();
    h.state.connected = true;
    h.boundary();
    await h.ready();
  },
  async 'the directory is replaced while the account and hold stay the same'(h, refused) {
    const before = h.command.lifecycle.runtimeKey();
    h.state.policy++;
    refused?.();
    h.boundary();
    await h.ready();
    assert.notEqual(h.command.lifecycle.runtimeKey(), before);
  },
  async 'the share leaves the list and is accepted again'(h, refused) {
    await h.refresh({ rows: [] });
    refused?.();
    await h.refresh({ rows: [receivedShare()] });
  },
  async 'the owner pauses and resumes the share'(h, refused) {
    await h.refresh({ rows: [receivedShare({ status: 'paused' })] });
    refused?.();
    await h.refresh({ rows: [receivedShare()] });
  },
  async 'the membership is issued again'(h) {
    await h.refresh({ rows: [receivedShare({ memberId: 'member-2' })] });
  },
  async 'the share moves to another owner computer and back'(h, refused) {
    await h.refresh({ rows: [receivedShare({ hostDeviceId: 'another-desk' })] });
    refused?.();
    await h.refresh({ rows: [receivedShare()] });
  },
  async 'the owner computer refuses this member'(h) {
    h.state.catalog = { ok: false, error: { code: 'ACCESS_REVOKED', message: 'refused' } };
    const reply = await h.command.group.shareDirectory()!.readCatalog(SHARE, [{ capabilities: [] }],
      { signal: new AbortController().signal, assertCurrent() {} });
    assert.equal(reply.ok, false);
  },
  async 'this computer closes and reopens the share'(h) {
    h.state.closes++;
  },
  async 'the account changes and comes back'(h, refused) {
    await h.switchAccount(() => { gone(h); refused?.(); });
  },
  async 'the profile is held and released'(h, refused) {
    h.state.held = true;
    h.state.hold++;
    refused?.();
    h.boundary();
    await h.p.settle();
    gone(h);
    h.state.held = false;
    h.boundary();
    await h.ready();
  },
};

const UNANNOUNCED = new Set(['the owner computer refuses this member', 'this computer closes and reopens the share']);

test('first and continued turns keep one lease through list refreshes, a brief list outage and renewal', async t => {
  const h = await groupShareAccess(t);
  const first = await h.begin(FIRST, 'hello');
  assert.equal(first.allocated, true);
  assert.equal(h.lastResumed(), null);
  await first.answer('hi');
  await first.finish();

  const second = await h.begin(FIRST, 'again');
  assert.equal(second.allocated, false);
  assert.equal(h.lastResumed(), first.handle.id);
  await h.refresh({ rows: [receivedShare()] });
  await h.refresh({ rows: [receivedShare(), receivedShare({ shareId: 'share-new', memberId: 'member-new' })] });
  await h.refresh({ offline: true });
  await h.refresh({ status: 500 });
  h.authorized(FIRST, second.admission);
  await h.p.advance(RENEW_MS);
  await h.refresh({ rows: [receivedShare()] });
  await h.p.advance(LEASE_MS - RENEW_MS + 60_000);
  h.authorized(FIRST, second.admission);
  assert.equal(h.allocations(FIRST), 2);
  await second.answer('still here');
  await second.say('one more');
  await second.answer('done');
  assert.equal(ended(second), false);
  await second.finish();
  await h.combo.handoff.release(FIRST, second.admission);
  assert.equal(h.p.ledger.slots.size, 0);
  assert.equal(h.executor.starts, 2);
});

for (const [name, cut] of Object.entries(CUTS)) {
  test(`after ${name}, earlier authority cannot dispatch, send or renew, and the task continues on a new handoff`, async t => {
    const h = await groupShareAccess(t);
    const opening = await h.begin(FIRST, 'opening');
    await opening.answer('opened');
    await opening.finish();
    const live = await h.begin(FIRST, 'in flight');
    const waiting = h.admit(SECOND);
    await h.handoff(SECOND, waiting);
    const reserved = await h.reserve(SECOND);
    const access = h.combo.shareAccess(SHARE)!;
    const unused = h.admit(FIRST);
    access();
    reserved.assertCurrent();
    h.authorized(FIRST, live.admission);
    h.authorized(SECOND, waiting);
    const before = counts(h);
    const refused = () => {
      assert.throws(access);
      assert.throws(() => reserved.assertCurrent());
      assert.throws(() => h.launch(SECOND));
      assert.throws(() => h.authorized(FIRST, live.admission));
      assert.throws(() => h.authorized(SECOND, waiting));
    };

    await cut(h, refused);

    refused();
    await assert.rejects(h.handoff(FIRST, unused));
    if (!UNANNOUNCED.has(name)) await waitFor(() => ended(live), 'the earlier turn to end without being asked');
    await live.handle.send({ type: 'user', content: 'late' }).catch(() => undefined);
    await waitFor(() => ended(live), 'the earlier turn to end');
    await h.p.advance(RENEW_MS);
    assert.deepEqual(counts(h), before);
    live.release();
    reserved.release();

    const next = await h.begin(FIRST, 'after');
    assert.equal(next.allocated, true);
    assert.equal(h.lastResumed(), opening.handle.id);
    await next.answer('back');
    await h.p.advance(RENEW_MS);
    assert.equal(h.allocations(FIRST), before.first + 2);
    await next.finish();
    await h.combo.handoff.release(FIRST, next.admission);
    assert.equal(h.p.ledger.slots.has(FIRST), false);
  });
}

test('a share list the server refuses for a moment ends every lease, and unchanged membership needs a new handoff before dispatch', async t => {
  const h = await groupShareAccess(t);
  const live = await h.begin(FIRST, 'in flight');
  const waiting = h.admit(SECOND);
  await h.handoff(SECOND, waiting);
  const reserved = await h.reserve(SECOND);
  const access = h.combo.shareAccess(SHARE)!;
  const before = counts(h);
  await h.refresh({ status: 403 });
  assert.throws(access);
  assert.throws(() => reserved.assertCurrent());
  await h.refresh({ rows: [receivedShare()] });
  access();
  reserved.assertCurrent();
  await waitFor(() => ended(live), 'the earlier turn to end');
  assert.throws(() => h.authorized(FIRST, live.admission));
  assert.throws(() => h.authorized(SECOND, waiting));
  await assert.rejects(h.launch(SECOND), /no current executor/);
  await h.p.advance(RENEW_MS);
  assert.deepEqual(counts(h), before);
  live.release();
  reserved.release();
  const next = await h.begin(SECOND, 'after');
  assert.equal(next.allocated, true);
  await next.answer('back');
  await next.finish();
});

test('a share closed on this computer is refused at renewal even when nothing was sent', async t => {
  const h = await groupShareAccess(t);
  const live = await h.begin(FIRST, 'in flight');
  h.state.closes++;
  await h.p.advance(RENEW_MS);
  await waitFor(() => ended(live), 'the earlier turn to end');
  assert.equal(h.allocations(FIRST), 1);
  live.release();
});

test('an allocation answered while the directory is gone authorizes nothing before or after it returns', async t => {
  const h = await groupShareAccess(t);
  const admission = h.admit(FIRST);
  const allocation = h.holdNextAllocation();
  const pending = h.handoff(FIRST, admission);
  pending.catch(() => undefined);
  await allocation.entered;
  h.state.connected = false;
  h.boundary();
  allocation.release();
  await assert.rejects(pending);
  gone(h);
  assert.equal(h.p.ledger.releases.length, 0);
  assert.throws(() => h.authorized(FIRST, admission));
  h.state.connected = true;
  h.boundary();
  await h.ready();
  assert.throws(() => h.authorized(FIRST, admission));
  const next = await h.begin(FIRST, 'after');
  assert.equal(next.allocated, true);
  await next.answer('back');
  await next.finish();
  await h.combo.handoff.release(FIRST, next.admission);
  assert.equal(h.p.ledger.slots.size, 0);
});

for (const name of [
  'the directory disappears and comes back', 'the directory is replaced while the account and hold stay the same',
  'the share leaves the list and is accepted again', 'the account changes and comes back', 'the profile is held and released',
]) {
  test(`an allocation or renewal answered after ${name} authorizes nothing and gives its slot back`, async t => {
    const h = await groupShareAccess(t);
    const allocation = h.holdNextAllocation();
    const pending = h.handoff(SECOND, h.admit(SECOND));
    pending.catch(() => undefined);
    await allocation.entered;
    await CUTS[name]!(h);
    allocation.release();
    await assert.rejects(pending);
    await waitFor(() => h.p.ledger.slots.size === 0, 'the late allocation to be given back');
    assert.deepEqual([h.allocations(SECOND), h.p.ledger.releases.length], [1, 1]);

    const live = await h.begin(FIRST, 'in flight');
    const renewal = h.holdNextAllocation();
    await h.p.advance(RENEW_MS);
    await renewal.entered;
    await CUTS[name]!(h);
    const before = counts(h);
    assert.equal(before.first, 2);
    renewal.release();
    await waitFor(() => ended(live), 'the earlier turn to end');
    await waitFor(() => h.p.ledger.slots.size === 0, 'the late renewal to be given back');
    assert.throws(() => h.authorized(FIRST, live.admission));
    await h.p.advance(RENEW_MS);
    assert.deepEqual(counts(h), before);
    live.release();

    const next = await h.begin(FIRST, 'after');
    assert.equal(next.allocated, true);
    await next.answer('back');
    await next.finish();
  });
}
