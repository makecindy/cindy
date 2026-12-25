import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2, providerShareGuestPeer, providerShareHostPeer } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { owner } from '../test-support/provider-group-fixture.ts';
import { shareDirectoryFixture, until } from '../test-support/share-directory-fixture.ts';
import { shareOutboundOwner, waitFor } from '../test-support/share-guest-outbound-owner.ts';
import { createHostShareGuestOutbound, type HostShareGuestOutboundLink } from './provider-share-guest-outbound.ts';

const WIRE = providerShareHostPeer('a', 'desk');
const refused = /PROVIDER_SHARE_OUTBOUND_UNAVAILABLE|REMOTE_AGENT_UNAVAILABLE|REMOTE_AGENT_SHARE_UNAVAILABLE|NOT_CONNECTED|revoked|changed/i;
const CATALOG_ARGS = [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }];
const READ_GUARD = { signal: new AbortController().signal, assertCurrent() {} };
const message = (content: string) => [{ type: 'user', content }];

async function joint(t: TestContext) {
  const f = await shareDirectoryFixture(t, 'desktop', [['a', 'desk']]);
  f.list.reply({ rows: [{ shareId: 'a' }] });
  f.received.guest.start();
  await until(() => f.received.guest.state() === 'confirmed');
  f.release();
  const row = f.received.guest.list().find(share => share.shareId === 'a')!;
  const remote = shareOutboundOwner(t, providerShareGuestPeer('a', row.memberId, 'guest-device'));
  const ports = new WeakMap<object, HostShareGuestOutboundLink>();
  let links = 0;
  const portFor = (live: object) => {
    let port = ports.get(live);
    if (!port) {
      const generation = ++links;
      port = {
        connectionStamp: wirePeer => wirePeer === WIRE && f.current() === live ? String(generation) : null,
        send: (_wirePeer, args, options) => remote.send(args, options),
      };
      ports.set(live, port);
    }
    return port;
  };
  const outbound = createHostShareGuestOutbound({
    writable: () => !f.received.profileHold.held,
    shareDirectory: () => f.directory,
    link: () => { const live = f.current(); return live ? portFor(live) : null; },
    changes: [listener => f.received.guest.onChanged(listener), listener => f.link.onRemoteLinkClosed(listener)],
  });
  t.after(() => outbound.dispose());
  return { f, remote, outbound, row };
}

test('guest outbound stays dormant without production imports or registration', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-guest-outbound|providerShareGuestOutboundCore|createProviderShareGuestOutboundCore|createHostShareGuestOutbound/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(files.sort(), ['agent/wave4/providerShareExecutorLinkContract.ts', 'agent/wave4/providerShareGuestOutboundCore.ts',
    'assembly/provider-share-executor-outbound.ts', 'assembly/provider-share-guest-outbound.ts']
    .map(file => path.normalize(file)));
  for (const file of files) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'),
    /setInterval|registerHost|hostIpcEntries|hostIpcDomains|REMOTE_AGENT_CHANNEL|device-link\.js'/);
  assert.doesNotThrow(() => createHostShareGuestOutbound({
    writable: () => { throw new Error('eager'); }, shareDirectory: () => { throw new Error('eager'); },
    link: () => { throw new Error('eager'); }, changes: [],
  }));
});

test('a received share starts, continues and stops a conversation on the real owner host', { timeout: 40_000 }, async t => {
  const { f, remote, outbound } = await joint(t);
  if (!f.trusted) return t.skip('profile directory identity unavailable');
  const run = await outbound.start(remote.input('a'));
  assert.equal(run.shareId, 'a');
  assert.equal(remote.state.starts, 1);
  await outbound.send('guest-session', message('hello owner'), { runId: run.runId });
  await waitFor(() => remote.state.sends.length === 1, 'owner send');
  assert.equal(await outbound.stop('guest-session'), 'stopped');
  await waitFor(() => remote.state.aborts === 1, 'owner abort');
  await outbound.close('guest-session');
  assert.deepEqual([remote.count('open'), remote.count('call', 'send'), remote.count('call', 'abort'), remote.count('close')], [1, 1, 1, 1]);
});

test('each real share, account, hold and link change refuses the next write with zero owner frames', { timeout: 120_000 }, async t => {
  const changes: Record<string, (j: Awaited<ReturnType<typeof joint>>) => Promise<void> | void> = {
    async 'the share leaves the received list'({ f }) {
      f.list.reply({ rows: [] });
      await f.received.guest.refresh('poll');
    },
    async 'the member changes'({ f }) {
      f.list.reply({ rows: [{ shareId: 'a', memberId: 'member-a-2' }] });
      await f.received.guest.refresh('poll');
    },
    async 'only the access epoch advances'({ f }) {
      const epoch = f.received.guest.accessEpoch('a');
      f.list.reply({ rows: [{ shareId: 'a', providerId: 'anthropic-relabelled' }] });
      await f.received.guest.refresh('poll');
      assert.notEqual(f.received.guest.accessEpoch('a'), epoch);
    },
    async 'a committed share setting close'({ f }) { await f.closeSetting(['share', 'a']); },
    'the profile hold generation changes'({ f }) { f.holdChanged(); },
    'the profile is held'({ f }) { f.hold(); },
    'the account changes'() { commitVolatileAppSession('cloud', 'synthetic-other-owner', true); },
    async 'an authenticated scoped close of the owner link'({ f }) {
      assert.equal((await f.directory.readCatalog('a', CATALOG_ARGS, READ_GUARD)).ok, true);
      await f.scopedClose('a', 'desk', 'peer-closed');
    },
    async 'the device link restarts'({ f }) {
      await f.stopLink();
      await f.relink();
    },
  };
  for (const [label, change] of Object.entries(changes)) {
    await t.test(label, async t => {
      const j = await joint(t);
      t.after(() => commitVolatileAppSession('cloud', owner, true));
      if (!j.f.trusted) return t.skip('profile directory identity unavailable');
      await j.outbound.start(j.remote.input('a'));
      const writes = j.remote.state.writes.filter(w => w.op !== 'poll').length;
      await change(j);
      await assert.rejects(j.outbound.send('guest-session', message('after ' + label)), refused);
      assert.equal(j.remote.state.writes.filter(w => w.op !== 'poll').length, writes);
      assert.equal(j.remote.state.sends.length, 0);
      assert.equal(j.outbound.running('guest-session'), false);
      assert.deepEqual(j.remote.seen.closed, ['share-access-changed']);
    });
  }
});

test('a reply that arrives after a real setting close is stale and ends the conversation', { timeout: 40_000 }, async t => {
  const { f, remote, outbound } = await joint(t);
  if (!f.trusted) return t.skip('profile directory identity unavailable');
  await outbound.start(remote.input('a'));
  remote.state.beforeReply = async request => { if (request.method === 'send') await f.closeSetting(['share', 'a']); };
  await assert.rejects(outbound.send('guest-session', message('raced')), refused);
  assert.equal(remote.count('call', 'send'), 1);
  assert.equal(outbound.running('guest-session'), false);
  remote.state.beforeReply = async () => {};
  await assert.rejects(outbound.start(remote.input('a', 'next-session')));
  assert.equal(remote.count('open'), 1);
});

test('a hold change while the open waits to be written stops it before the owner sees it', { timeout: 40_000 }, async t => {
  const { f, remote, outbound } = await joint(t);
  if (!f.trusted) return t.skip('profile directory identity unavailable');
  remote.state.beforeWrite = async request => { if (request.op === 'open') f.holdChanged(); };
  await assert.rejects(outbound.start(remote.input('a')), refused);
  assert.equal(remote.count('open'), 0);
  assert.equal(remote.state.starts, 0);
  assert.equal(outbound.running('guest-session'), false);
});
