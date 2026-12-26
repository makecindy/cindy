import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { DeviceLinkClient, REMOTE_AGENT_CHANNEL, providerShareHostPeer } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import type { ShareGuestOutboundLink } from '../device-link/shareGuestOutboundLinkCore.ts';
import { owner } from '../test-support/provider-group-fixture.ts';
import { shareDirectoryFixture, until } from '../test-support/share-directory-fixture.ts';
import { outboundPayload, shareOutboundOwner, waitFor } from '../test-support/share-guest-outbound-owner.ts';
import { createHostShareGuestOutbound } from './provider-share-guest-outbound.ts';

const message = (content: string) => [{ type: 'user', content }];
const refused = /PERMISSION_DENIED|PRECONDITION_FAILED|PROVIDER_SHARE_OUTBOUND_UNAVAILABLE|REMOTE_AGENT_UNAVAILABLE|NOT_FOUND|NOT_CONNECTED|changed|closed|lost|stopped|revoked/i;

async function joint(t: TestContext) {
  const f = await shareDirectoryFixture(t, 'desktop', [['a', 'desk']]);
  f.list.reply({ rows: [{ shareId: 'a' }] });
  f.received.guest.start();
  await until(() => f.received.guest.state() === 'confirmed');
  f.release();
  const remote = shareOutboundOwner(t, 'host');
  const shareHost = f.hosts['a@desk']!;
  shareHost.remote.handle = (src, request) => remote.host.handle(src, request);
  const links = new WeakMap<object, ShareGuestOutboundLink>();
  const linkFor = (live: NonNullable<ReturnType<typeof f.current>>) => {
    let port = links.get(live);
    if (!port) {
      port = live.createShareGuestOutboundLink();
      links.set(live, port);
    }
    return port;
  };
  const outbound = createHostShareGuestOutbound({
    writable: () => !f.received.profileHold.held,
    shareDirectory: () => f.directory,
    link: () => { const live = f.current(); return live ? linkFor(live) : null; },
    changes: [
      listener => f.received.guest.onChanged(listener),
      listener => {
        const live = f.current();
        const offs = live ? linkFor(live).changes.map(subscribe => subscribe(listener)) : [];
        return () => { for (const off of offs) off(); };
      },
    ],
  });
  t.after(() => outbound.dispose());
  const frames = () => shareHost.remote.frames;
  const writes = (op: string, method?: string) => frames().filter(frame => frame.op === op && frame.method === method).length;
  const nonPoll = () => frames().filter(frame => frame.op !== 'poll').map(frame => frame.method ? `${frame.op}:${frame.method}` : frame.op);
  return { f, remote, outbound, shareHost, frames, writes, nonPoll };
}

test('a received share starts, continues and stops a conversation over the real share link, one owner frame per request', { timeout: 60_000 }, async t => {
  const j = await joint(t);
  if (!j.f.trusted) return t.skip('profile directory identity unavailable');
  const run = await j.outbound.start(j.remote.input('a'));
  assert.equal(j.remote.state.starts, 1);
  assert.equal(j.shareHost.linkOpens(), 1);
  await j.outbound.send('guest-session', message('hello owner'), { runId: run.runId });
  await waitFor(() => j.remote.state.sends.length === 1, 'owner send');
  await j.outbound.send('guest-session', message('and again'), { runId: run.runId });
  await waitFor(() => j.remote.state.sends.length === 2, 'owner second send');
  assert.equal(await j.outbound.stop('guest-session'), 'stopped');
  await waitFor(() => j.remote.state.aborts === 1, 'owner abort');
  await j.outbound.close('guest-session');
  assert.deepEqual(j.nonPoll(), ['open', 'call:send', 'call:send', 'call:abort', 'close']);
  const keyed = j.frames().filter(frame => frame.op === 'open' || frame.op === 'call')
    .map(frame => JSON.stringify([frame.op, frame.runId, frame.callId ?? null]));
  assert.equal(new Set(keyed).size, keyed.length, 'no open or call reaches the owner twice');
  assert.equal(j.shareHost.linkOpens(), 1);
  assert.ok(j.frames().every(frame => frame.runId === run.runId || frame.op === 'poll'));
});

test('a change while the owner is answering drops the late reply, ends the conversation and nothing is written again', { timeout: 240_000 }, async t => {
  const changes: Record<string, (j: Awaited<ReturnType<typeof joint>>) => Promise<void> | void> = {
    async 'the share setting is closed (revoked)'({ f }) { await f.closeSetting(['share', 'a']); },
    async 'the share leaves the received list'({ f }) {
      f.list.reply({ rows: [] });
      await f.received.guest.refresh('poll');
    },
    async 'the owner closes the share link'({ f }) { await f.scopedClose('a', 'desk', 'peer-closed'); },
    async 'the relay drops and the guest reconnects'({ f }) {
      const live = f.current()!;
      f.relay.dropGuest();
      await until(() => live.state().status !== 'online');
      await until(() => live.state().status === 'online');
    },
    'the hold generation changes'({ f }) { f.holdChanged(); },
    'the profile is held'({ f }) { f.hold(); },
    'the account changes'() { commitVolatileAppSession('cloud', 'synthetic-other-owner', true); },
    async 'the device link stops'({ f }) { await f.stopLink(); },
  };
  for (const [label, change] of Object.entries(changes)) {
    await t.test(label, async t => {
      const j = await joint(t);
      t.after(() => commitVolatileAppSession('cloud', owner, true));
      if (!j.f.trusted) return t.skip('profile directory identity unavailable');
      const run = await j.outbound.start(j.remote.input('a'));
      j.shareHost.remote.holdNext = 1;
      const pending = j.outbound.send('guest-session', message('raced ' + label), { runId: run.runId });
      void pending.catch(() => undefined);
      await waitFor(() => j.shareHost.remote.held.length === 1, 'owner holds the send');
      await change(j);
      await j.shareHost.remote.held.shift()!();
      await assert.rejects(pending, refused);
      await waitFor(() => !j.outbound.running('guest-session'), 'conversation ended');
      assert.equal(j.remote.seen.closed.length, 1);
      assert.ok(['share-access-changed', 'read-failed'].includes(j.remote.seen.closed[0]!), j.remote.seen.closed[0]);
      const total = j.frames().length;
      await assert.rejects(j.outbound.send('guest-session', message('after ' + label), { runId: run.runId }));
      // real-wait: a frame that is never written has no event to await, so give a resend time to reach the owner.
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(j.frames().length, total, `${label}: no request of any kind reaches the owner after the change`);
      assert.deepEqual(j.nonPoll(), ['open', 'call:send']);
      assert.equal(j.remote.state.sends.length, 1, 'the owner handled the raced send exactly once');
    });
  }
});

test('a reconnect while the open is answered never resends the written open; a new start uses a new run', { timeout: 60_000 }, async t => {
  const j = await joint(t);
  if (!j.f.trusted) return t.skip('profile directory identity unavailable');
  j.shareHost.remote.holdNext = 1;
  const starting = j.outbound.start(j.remote.input('a'));
  void starting.catch(() => undefined);
  await waitFor(() => j.shareHost.remote.held.length === 1, 'owner holds the open');
  const live = j.f.current()!;
  j.f.relay.dropGuest();
  await until(() => live.state().status !== 'online');
  await until(() => live.state().status === 'online');
  await j.shareHost.remote.held.shift()!();
  await assert.rejects(starting, refused);
  assert.equal(j.writes('open'), 1);
  await assert.rejects(j.outbound.start(j.remote.input('a', 'stale-session')), /connection changed/);
  assert.equal(j.writes('open'), 1, 'the stale cached connection is refused before anything is written');
  const next = await j.outbound.start(j.remote.input('a', 'next-session'));
  const opens = j.frames().filter(frame => frame.op === 'open');
  assert.equal(opens.length, 2);
  assert.notEqual(opens[0]!.runId, opens[1]!.runId);
  assert.equal(opens[1]!.runId, next.runId);
  await j.outbound.close('next-session');
});

test('a share access change only the core can see, between two pre-write checks of the real client, stops the write', { timeout: 60_000 }, async t => {
  const j = await joint(t);
  if (!j.f.trusted) return t.skip('profile directory identity unavailable');
  const run = await j.outbound.start(j.remote.input('a'));
  const guest = j.f.received.guest as { accessEpoch(shareId: string): number };
  const epoch = guest.accessEpoch.bind(guest);
  let bump = 0;
  t.mock.method(guest, 'accessEpoch', (shareId: string) => epoch(shareId) + bump);
  let armed = true;
  let firstPassed = false;
  let laterRefusal: unknown = null;
  const original = DeviceLinkClient.prototype.invoke;
  t.mock.method(DeviceLinkClient.prototype, 'invoke', function (this: DeviceLinkClient, ...args: Parameters<DeviceLinkClient['invoke']>) {
    const [, payload, , options] = args;
    const request = payload.args?.[0] as { op?: string } | undefined;
    if (armed && payload.channel === REMOTE_AGENT_CHANNEL && request?.op === 'call' && options?.preSend) {
      armed = false;
      const preSend = options.preSend;
      preSend();
      firstPassed = true;
      bump++;
      args[3] = { ...options, preSend: () => {
        try { preSend(); } catch (error) { laterRefusal ??= error; throw error; }
      } };
    }
    return original.apply(this, args);
  });
  const before = j.frames().length;
  await assert.rejects(j.outbound.send('guest-session', message('after the access changed'), { runId: run.runId }), refused);
  assert.equal(firstPassed, true, 'the first pre-write check passed before the access changed');
  assert.match(String((laterRefusal as Error | null)?.message), /access changed/, 'the refusal came from a later pre-write check of the real client');
  assert.equal(j.remote.state.sends.length, 0, 'the owner never receives the refused send');
  // real-wait: a refused frame has no event to await, so give a late write time to reach the owner.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(j.frames().slice(before).every(frame => frame.op !== 'call'), 'no call reaches the owner after the access changed');
});

test('the same-account remote agent path still refuses the share owner peer', { timeout: 30_000 }, async t => {
  const j = await joint(t);
  if (!j.f.trusted) return t.skip('profile directory identity unavailable');
  const live = j.f.current()!;
  await assert.rejects(live.invokeRemoteAgent(providerShareHostPeer('a', 'desk'), REMOTE_AGENT_CHANNEL, [{ op: 'caps' }]), /PERMISSION_DENIED|authorization/);
  assert.equal(j.frames().length, 0);
});

test('a large payload (>64 KiB) starts on a cold link and recovers after link loss without breaking small opens', { timeout: 90_000 }, async t => {
  const j = await joint(t);
  if (!j.f.trusted) return t.skip('profile directory identity unavailable');
  const largeInput = (sessionId: string) => ({
    ...j.remote.input('a', sessionId),
    payload: { ...outboundPayload(sessionId), padding: randomBytes(200_000).toString('base64') },
  });

  assert.equal(j.shareHost.linkOpens(), 0);
  const first = await j.outbound.start(largeInput('cold-big'));
  assert.equal(j.shareHost.linkOpens(), 1);
  assert.equal(j.remote.state.starts, 1);
  const firstOps = j.nonPoll();
  assert.ok(firstOps.filter(op => op === 'upload').length >= 2, 'large payload uploaded in chunks before open');
  assert.equal(firstOps.at(-1), 'open');
  await j.outbound.send('cold-big', message('after cold big open'), { runId: first.runId });
  await waitFor(() => j.remote.state.sends.length === 1, 'owner received send after cold large open');
  await j.outbound.close('cold-big');

  await j.f.scopedClose('a', 'desk', 'peer-closed');
  const recovered = await j.outbound.start(largeInput('recovered-big'));
  assert.equal(j.shareHost.linkOpens(), 2);
  assert.equal(j.remote.state.starts, 2);
  assert.notEqual(recovered.runId, first.runId);
  await j.outbound.close('recovered-big');

  const uploadsBeforeSmall = j.frames().filter(frame => frame.op === 'upload').length;
  const small = await j.outbound.start(j.remote.input('a', 'small-session'));
  assert.equal(j.remote.state.starts, 3);
  assert.equal(j.frames().filter(frame => frame.op === 'upload').length, uploadsBeforeSmall);
  await j.outbound.close('small-session');
  assert.ok(small.runId);
});

test('revoking share access mid-upload stops remaining chunks and never writes open', { timeout: 60_000 }, async t => {
  const j = await joint(t);
  if (!j.f.trusted) return t.skip('profile directory identity unavailable');
  let revoked = false;
  const originalHandle = j.shareHost.remote.handle!;
  j.shareHost.remote.handle = async (src, request) => {
    const result = await originalHandle(src, request);
    if (!revoked && (request as { op?: string } | undefined)?.op === 'upload') {
      revoked = true;
      await j.f.closeSetting(['share', 'a']);
    }
    return result;
  };
  const large = {
    ...j.remote.input('a', 'revoked-big'),
    payload: { ...outboundPayload('revoked-big'), padding: randomBytes(400_000).toString('base64') },
  };
  await assert.rejects(j.outbound.start(large), refused);
  assert.equal(revoked, true);
  assert.equal(j.writes('open'), 0);
  assert.equal(j.remote.state.starts, 0);
});
