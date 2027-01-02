import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2, DeviceLinkClient, DeviceLinkError, PROVIDER_SHARE_GROUP_STATUS_REQUEST, providerShareHostPeer,
  type InvokeResultPayload,
} from '@cindy/device-link';
import {
  DEVICE_LINK_REVOCATION_COUNTS_V1, DeviceLinkRevocationError, deviceLinkRevocationKey, shareHostRevocationTarget, type DeviceLinkCloseEpochs,
} from '@cindy/maker-shared/device-link-revocation';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.ts';
import { createDesktopOwnedSettings } from '../device-link/desktop-owned-settings.ts';

import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { publishProviderShareAuthorityObservation } from '../../../desktop/src/main/device-link/providerShareListContinuity.ts';
import { LIVE_SHARE_CATALOG_REQUEST } from '../../../desktop/src/shared/controlledModelCatalog.ts';
import { LOCAL, owner } from '../test-support/provider-group-fixture.ts';
import { SHARE_CATALOG, shareDirectoryFixture, shareMember, until } from '../test-support/share-directory-fixture.ts';

const ARGS = [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }];
const UNAVAILABLE = /REMOTE_AGENT_SHARE_UNAVAILABLE/;
const SHARE_UNAVAILABLE = '[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now';
const ROWS = [{ shareId: 'a' }, { shareId: 'b' }];
const guard = { signal: new AbortController().signal, assertCurrent() {} };
const CLOSES = {
  'device setting': ['device', 'desk'],
  'share setting': ['share', 'a'],
} as const;

async function confirmed(t: TestContext, settingsAuthority: 'desktop' | 'host' = 'desktop',
  options?: Parameters<typeof shareDirectoryFixture>[3]) {
  const f = await shareDirectoryFixture(t, settingsAuthority, undefined, options);
  f.list.reply({ rows: ROWS });
  f.received.guest.start();
  await until(() => f.received.guest.state() === 'confirmed');
  return {
    ...f,
    read: (shareId: string) => f.directory.readCatalog(shareId, ARGS, guard),
    opened: () => f.relay.frames('link-open'),
    async refreshStillActive() {
      f.list.reply({ rows: ROWS });
      await f.received.guest.refresh('poll');
    },
  };
}

function gateOpenLink(t: TestContext) {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const original = DeviceLinkClient.prototype.openLink;
  t.mock.method(DeviceLinkClient.prototype, 'openLink', async function (this: DeviceLinkClient, ...args: Parameters<typeof original>) {
    entered.resolve();
    await release.promise;
    return original.apply(this, args);
  });
  return { entered: entered.promise, release: release.resolve };
}

const ok = { ok: true, result: SHARE_CATALOG };

test('get reads each shared computer once through the guarded link and reports the shared member available, writing nothing', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return assert.rejects(f.read('a'), DeviceLinkRevocationError);
  f.desktopReplace(f.files.groups, { groups: { anthropic: { members: [LOCAL, shareMember('a'), shareMember('b')] } } });
  const view = await f.command({ action: 'get', providerId: 'anthropic' }) as { members: { key: string; state: string }[] };
  assert.deepEqual(view.members.map(member => [member.key, member.state]),
    [['local', 'available'], ['share:a:anthropic', 'available'], ['share:b:anthropic', 'available']]);
  const candidates = await f.command({ action: 'candidates', providerId: 'anthropic' }) as { key: string }[];
  assert.deepEqual(candidates.map(candidate => candidate.key), ['device:mini:anthropic-1a2b3c4d', 'share:a:anthropic', 'share:b:anthropic']);
  await f.drain();
  assert.deepEqual([...f.invoked].sort(), ['a@desk maker:provider:list', 'b@desk maker:provider:list']);
  assert.deepEqual([f.opened(), f.list.hits, f.writes, f.statuses], [2, 1, [], [200, 200]]);
  await assert.rejects(f.directory.readCatalog('a', [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2], extra: true }], guard), { code: 'INVALID_PARAMS' });
});

test('get does not reuse the shared catalog after closing access while the share is still listed', { timeout: 15_000 }, async t => {
  for (const [label, target] of Object.entries(CLOSES)) {
    await t.test(label, async t => {
      const fixture = await confirmed(t);
      fixture.desktopReplace(fixture.files.groups, { groups: { anthropic: { members: [LOCAL, shareMember('a')] } } });
      const getSharedState = async () => {
        const view = await fixture.command({ action: 'get', providerId: 'anthropic' }) as { members: { key: string; state: string }[] };
        const member = view.members.find(entry => entry.key === 'share:a:anthropic');
        assert.ok(member);
        return member.state;
      };
      const frameCounts = () => [fixture.opened(), fixture.relay.frames('invoke')];
      if (!fixture.trusted) {
        assert.notEqual(await getSharedState(), 'available');
        assert.deepEqual(frameCounts(), [0, 0]);
        return;
      }
      assert.equal(await getSharedState(), 'available');
      assert.equal(await getSharedState(), 'available');
      assert.deepEqual(frameCounts(), [1, 1]);
      await fixture.closeSetting(target);
      assert.equal(fixture.received.guest.list().find(row => row.shareId === 'a')?.status, 'active');
      assert.notEqual(await getSharedState(), 'available');
      await fixture.drain();
      assert.deepEqual(frameCounts(), [1, 1]);
    });
  }
});

test('persistent closes refuse new reads with zero frames, even after a list refresh still shows the share active', { timeout: 30_000 }, async t => {
  for (const [label, target] of Object.entries(CLOSES)) {
    await t.test(label, async t => {
      const f = await confirmed(t);
      if (!f.trusted) return;
      await f.closeSetting(target);
      await f.refreshStillActive();
      assert.throws(() => f.directory.captureShareGuestAccess('a'), DeviceLinkRevocationError);
      await assert.rejects(f.read('a'), DeviceLinkRevocationError);
      if (label === 'share setting') assert.deepEqual(await f.read('b'), ok);
      else await assert.rejects(f.read('b'), DeviceLinkRevocationError);
      await f.drain();
      assert.deepEqual(f.invoked, label === 'share setting' ? ['b@desk maker:provider:list'] : []);
      assert.equal(f.opened(), label === 'share setting' ? 1 : 0);
    });
  }
  await t.test('unknown evidence', async t => {
    const f = await confirmed(t);
    f.evidence.format = undefined;
    await assert.rejects(f.read('a'), DeviceLinkRevocationError);
    await f.drain();
    assert.deepEqual([f.invoked, f.opened()], [[], 0]);
  });
  await t.test('the default Host settings authority offers no revocation evidence', async t => {
    const f = await confirmed(t, 'host');
    assert.equal(f.link.settingsRevocation, null);
    assert.throws(() => f.directory.captureShareGuestAccess('a'), DeviceLinkRevocationError);
    await assert.rejects(f.read('a'), DeviceLinkRevocationError);
    await f.drain();
    assert.deepEqual([f.invoked, f.opened()], [[], 0]);
  });
  await t.test('the list pauses the share', async t => {
    const f = await confirmed(t);
    f.list.reply({ rows: [{ shareId: 'a', status: 'paused' }, { shareId: 'b' }] });
    await f.received.guest.refresh('poll');
    await assert.rejects(f.read('a'), UNAVAILABLE);
    await f.drain();
    assert.deepEqual([f.invoked, f.opened()], [[], 0]);
  });
});

test('a read captured before a persistent close and held before its first frame sends nothing once released', { timeout: 30_000 }, async t => {
  const closes: Record<string, (f: Awaited<ReturnType<typeof confirmed>>) => Promise<void> | void> = {
    'device setting': f => f.closeSetting(CLOSES['device setting']),
    'share setting': f => f.closeSetting(CLOSES['share setting']),
    'unknown evidence': f => { f.evidence.format = undefined; },
    'list pause': async f => {
      f.list.reply({ rows: [{ shareId: 'a', status: 'paused' }, { shareId: 'b' }] });
      await f.received.guest.refresh('poll');
    },
  };
  for (const [label, close] of Object.entries(closes)) {
    await t.test(label, async t => {
      const f = await confirmed(t);
      if (!f.trusted) return;
      const open = gateOpenLink(t);
      const stale = f.read('a');
      await open.entered;
      await close(f);
      open.release();
      await assert.rejects(stale);
      await f.drain();
      assert.deepEqual([f.invoked, f.opened()], [[], 0]);
    });
  }
});

test('an authenticated scoped close rejects only captures taken before it; a new read relinks and the other share is untouched', { timeout: 30_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  assert.deepEqual(await f.read('a'), ok);
  await f.scopedClose('a', 'desk', 'transport-timeout');
  const open = gateOpenLink(t);
  const unsent = f.read('a');
  await open.entered;
  await f.scopedClose('a', 'desk', 'peer-closed');
  open.release();
  await assert.rejects(unsent, /PERMISSION_DENIED/);
  assert.deepEqual([f.invoked.length, f.opened()], [1, 1]);
  assert.deepEqual(await f.read('a'), ok);
  assert.deepEqual([f.invoked.length, f.opened()], [2, 2]);
  f.hosts['a@desk']!.state.behaviour = 'hold';
  const sent = f.read('a');
  const sentRejected = assert.rejects(sent);
  await until(() => f.hosts['a@desk']!.held() === 1);
  await f.scopedClose('a', 'desk', 'peer-closed');
  f.hosts['a@desk']!.finish();
  await sentRejected;
  f.hosts['a@desk']!.state.behaviour = 'catalog';
  assert.deepEqual(await f.read('a'), ok);
  assert.deepEqual(await f.read('b'), ok);
  await f.drain();
  assert.deepEqual(f.invoked.filter(entry => entry.startsWith('b@')), ['b@desk maker:provider:list']);
  assert.equal(f.list.hits, 1, 'a scoped close is not a list event');
});

test('a read in flight is not delivered after a newer refusal, a list change, a setting close or a scoped close of its share', { timeout: 40_000 }, async t => {
  const events: Record<string, (f: Awaited<ReturnType<typeof confirmed>>) => Promise<void>> = {
    async 'a newer refusal of the same share'(f) {
      f.hosts['a@desk']!.state.behaviour = 'refuse';
      assert.deepEqual(await f.read('a'), { ok: false, error: { code: 'IPC_ERROR', message: SHARE_UNAVAILABLE } });
    },
    async 'a list change of the member'(f) {
      f.list.reply({ rows: [{ shareId: 'a', memberId: 'member-a-2' }, { shareId: 'b' }] });
      await f.received.guest.refresh('poll');
    },
    async 'a list change that only advances the access epoch'(f) {
      const epoch = f.received.guest.accessEpoch('a');
      f.list.reply({ rows: [{ shareId: 'a', providerId: 'anthropic-relabelled' }, { shareId: 'b' }] });
      await f.received.guest.refresh('poll');
      assert.notEqual(f.received.guest.accessEpoch('a'), epoch);
    },
    async 'a setting close'(f) { await f.closeSetting(CLOSES['share setting']); },
    async 'a scoped close'(f) {
      await f.scopedClose('a', 'desk', 'peer-closed');
      await f.drain();
    },
  };
  for (const [label, event] of Object.entries(events)) {
    await t.test(label, async t => {
      const f = await confirmed(t);
      if (!f.trusted) return;
      const epoch = f.received.guest.accessEpoch('a');
      const hits = f.list.hits;
      f.hosts['a@desk']!.state.behaviour = 'hold';
      const old = f.read('a');
      const oldRejected = label === 'a newer refusal of the same share'
        ? assert.rejects(old, UNAVAILABLE)
        : assert.rejects(old);
      await until(() => f.hosts['a@desk']!.held() === 1);
      await event(f);
      f.hosts['a@desk']!.finish();
      await oldRejected;
      await f.drain();
      f.hosts['a@desk']!.state.behaviour = 'catalog';
      if (label === 'a setting close') await assert.rejects(f.read('a'), DeviceLinkRevocationError);
      else assert.deepEqual(await f.read('a'), ok);
      await f.drain();
      if (label === 'a newer refusal of the same share') {
        assert.equal(f.list.hits, hits + 1, 'only the adopted refusal asked for a list refresh');
        assert.equal(f.received.guest.accessEpoch('a'), epoch);
      }
    });
  }
});

test('a verified refusal is adopted without advancing the access epoch and asks the throttled tail for one list refresh', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  const epoch = f.received.guest.accessEpoch('a');
  const host = f.hosts['a@desk']!;
  host.state.behaviour = 'refuse';
  const refused = { ok: false, error: { code: 'IPC_ERROR', message: SHARE_UNAVAILABLE } };
  assert.deepEqual(await f.read('a'), refused);
  await f.drain();
  assert.deepEqual([f.list.hits, f.received.guest.accessEpoch('a')], [2, epoch]);
  host.state.refusal = { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] off' } };
  assert.deepEqual(await f.read('a'), refused);
  await f.drain();
  assert.deepEqual([f.list.hits, f.received.guest.accessEpoch('a')], [2, epoch], 'a second refusal inside ten seconds rides the throttle');
  host.state.refusal = { ok: false, error: { code: 'IPC_ERROR', message: 'disk full' } };
  assert.deepEqual(await f.read('a'), host.state.refusal);
  host.state.refusal = { ok: true, result: { providers: 'none' } };
  await assert.rejects(f.read('a'), { code: 'INTERNAL' });
  host.state.behaviour = 'catalog';
  assert.deepEqual(await f.read('a'), ok);
  await f.drain();
  assert.equal(f.list.hits, 2, 'an ordinary failure is not a refusal');
});

test('a refusal that arrives after its capture went stale is settled without adopting or refreshing', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  const host = f.hosts['a@desk']!;
  host.state.behaviour = 'hold';
  const stale = f.read('a');
  await until(() => host.held() === 1);
  f.holdChanged();
  host.finish(host.state.refusal);
  await assert.rejects(stale, { code: 'NOT_CONNECTED' });
  await f.drain();
  assert.equal(f.list.hits, 1);
  host.state.behaviour = 'catalog';
  assert.deepEqual(await f.read('a'), ok);
});

test('a list refresh requested by an adopted refusal and answered after the account went away and came back is not adopted', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  const host = f.hosts['a@desk']!;
  host.state.behaviour = 'refuse';
  f.list.replyHeld({ rows: [{ shareId: 'a', memberId: 'member-a-elsewhere' }, { shareId: 'b' }] });
  await f.read('a');
  await until(() => f.list.hits === 2);
  commitVolatileAppSession('cloud', 'synthetic-other-owner', true);
  commitVolatileAppSession('cloud', owner, true);
  f.list.reply({ rows: ROWS });
  f.received.guest.start();
  await until(() => f.received.guest.state() === 'confirmed');
  const epoch = f.received.guest.accessEpoch('a');
  f.list.release();
  await f.drain();
  assert.equal(f.received.guest.accessEpoch('a'), epoch);
  assert.deepEqual(f.received.guest.list({ retainUnavailable: true }).map(row => row.memberId), ['member-a', 'member-b']);
});

test('a refusal to a read sent before the account went away and came back is neither delivered nor adopted', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  const host = f.hosts['a@desk']!;
  host.state.behaviour = 'hold';
  const old = f.read('a');
  await until(() => host.held() === 1);
  commitVolatileAppSession('cloud', 'synthetic-other-owner', true);
  commitVolatileAppSession('cloud', owner, true);
  f.list.reply({ rows: ROWS });
  f.received.guest.start();
  await until(() => f.received.guest.state() === 'confirmed');
  const hits = f.list.hits, epoch = f.received.guest.accessEpoch('a');
  host.finish(host.state.refusal);
  await assert.rejects(old, { code: 'NOT_CONNECTED' });
  await f.drain();
  assert.deepEqual([f.list.hits, f.received.guest.accessEpoch('a')], [hits, epoch]);
});

test('a refusal thrown by the link before the first invoke is adopted only while its capture is still current', { timeout: 20_000 }, async t => {
  for (const stale of [false, true]) {
    await t.test(stale ? 'stale capture' : 'current capture', async t => {
      const f = await confirmed(t);
      if (!f.trusted) return;
      const host = f.hosts['a@desk']!;
      host.state.acceptLinks = false;
      const refused = f.read('a');
      await until(() => host.linkOpens() === 1);
      if (stale) {
        f.list.reply({ rows: [{ shareId: 'a', providerId: 'anthropic-relabelled' }, { shareId: 'b' }] });
        await f.received.guest.refresh('poll');
      }
      const hits = f.list.hits, epoch = f.received.guest.accessEpoch('a');
      f.relay.inject(providerShareHostPeer('a', 'desk'), 'link-close', { reason: 'revoked' });
      await assert.rejects(refused, { code: 'ACCESS_REVOKED', message: SHARE_UNAVAILABLE });
      await f.drain();
      assert.deepEqual([f.list.hits, f.received.guest.accessEpoch('a'), f.invoked], [hits + (stale ? 0 : 1), epoch, []]);
    });
  }
});

test('a share the list layer holds back is not read: sharing policy changed but not yet confirmed, or encrypted-only sharing confirmed', { timeout: 20_000 }, async t => {
  for (const confirmedPolicy of [false, true]) {
    await t.test(confirmedPolicy ? 'encrypted-only sharing confirmed by a refresh' : 'policy changed, not yet confirmed', async t => {
      const f = await confirmed(t);
      if (!f.trusted) return;
      f.received.policy.set(true);
      if (confirmedPolicy) {
        await f.received.guest.refresh('agent-net');
        await f.drain();
      }
      assert.deepEqual([f.received.guest.state(), f.received.guest.list()], ['unavailable', []]);
      assert.throws(() => f.directory.captureShareGuestAccess('a'), { code: 'ACCESS_REVOKED', message: SHARE_UNAVAILABLE });
      await assert.rejects(f.read('a'), { code: 'ACCESS_REVOKED', message: SHARE_UNAVAILABLE });
      await f.drain();
      assert.deepEqual([f.invoked, f.opened()], [[], 0]);
    });
  }
});

test('a shared member still refuses every channel other than the catalog read, and live provider metadata, without a frame', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  await assert.rejects(f.runtime.remoteClient().view('share:a', 'anthropic'), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(await f.runtime.directory.probe('share:a', 'anthropic'), 'offline');
  await f.drain();
  assert.deepEqual([f.invoked, f.opened(), f.list.hits], [[], 0, 1]);
});

test('a picker read reaches the sharer on the channel it asked for, a live read as a plain one, and any other channel not at all', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  const groupStatus = [{ [PROVIDER_SHARE_GROUP_STATUS_REQUEST]: true }];
  const reads: Array<[channel: string, args: unknown[], sent?: unknown[]]> = [
    ['maker:provider:list', ARGS], ['maker:provider:list', groupStatus], ['maker:provider:list', [LIVE_SHARE_CATALOG_REQUEST], []],
    ['maker:get-capabilities', ['claude-code']], ['maker:agent:status', ['codex']], ['maker:list-available-agents', []],
  ];
  for (const [channel, args] of reads) assert.deepEqual(await f.directory.readModelSource('a', channel, args, guard), ok);
  await assert.rejects(f.directory.readModelSource('a', 'maker:session:create', [], guard), { code: 'INVALID_PARAMS' });
  await f.drain();
  assert.deepEqual(f.hosts['a@desk']!.asked, reads.map(([channel, args, sent]) => [channel, sent ?? args]));
});

test('a picker read returns what the sharer answers, adopts its refusal, rejects a malformed reply and stops once the share is turned off', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  const host = f.hosts['a@desk']!;
  const read = () => f.directory.readModelSource('a', 'maker:list-available-agents', [], guard);
  host.state.behaviour = 'refuse';
  assert.deepEqual(await read(), { ok: false, error: { code: 'IPC_ERROR', message: SHARE_UNAVAILABLE } });
  await f.drain();
  assert.equal(f.list.hits, 2);
  host.state.refusal = { ok: true, result: ['claude-code'] };
  assert.deepEqual(await read(), host.state.refusal);
  host.state.refusal = { ok: false } as InvokeResultPayload;
  await assert.rejects(read(), { code: 'INTERNAL' });
  const before = host.asked.length;
  await f.closeSetting(CLOSES['share setting']);
  await assert.rejects(read(), DeviceLinkRevocationError);
  await f.drain();
  assert.equal(host.asked.length, before);
});

test('a link failure that is not a refusal keeps its code and is neither adopted nor turned into a list refresh', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  const original = DeviceLinkClient.prototype.openLink;
  const failing = t.mock.method(DeviceLinkClient.prototype, 'openLink', async function (this: DeviceLinkClient) {
    throw new DeviceLinkError('LINK_NOT_OPEN', 'control link closed by peer');
  });
  await assert.rejects(f.read('a'), { code: 'LINK_NOT_OPEN', message: 'control link closed by peer' });
  await f.drain();
  assert.equal(f.list.hits, 1);
  failing.mock.restore();
  assert.equal(DeviceLinkClient.prototype.openLink, original);
  assert.deepEqual(await f.read('a'), ok);
});

test('a read in flight when the share moves to another host is not delivered or adopted', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  const host = f.hosts['a@desk']!;
  host.state.behaviour = 'hold';
  const old = f.read('a');
  await until(() => host.held() === 1);
  f.list.reply({ rows: [{ shareId: 'a', hostDeviceId: 'desk2' }, { shareId: 'b' }] });
  await f.received.guest.refresh('poll');
  host.finish();
  await assert.rejects(old, { code: 'ACCESS_REVOKED', message: SHARE_UNAVAILABLE });
  await f.drain();
  assert.deepEqual([f.list.hits, f.invoked], [2, ['a@desk maker:provider:list']]);
});

test('a read in flight when the list layer holds its share back without moving the access epoch is not delivered or adopted', { timeout: 15_000 }, async t => {
  const f = await confirmed(t);
  if (!f.trusted) return;
  const host = f.hosts['a@desk']!;
  const epoch = f.received.guest.accessEpoch('a');
  host.state.behaviour = 'hold';
  const old = f.read('a');
  await until(() => host.held() === 1);
  const opened = f.opened();
  publishProviderShareAuthorityObservation({ received: true, shareIds: new Set(['a']), incomplete: true, isCurrent: () => true });
  assert.deepEqual([f.received.guest.accessEpoch('a'), f.received.guest.list().map(row => row.shareId)], [epoch, ['b']]);
  host.finish();
  await assert.rejects(old, { code: 'ACCESS_REVOKED', message: SHARE_UNAVAILABLE });
  await assert.rejects(f.read('a'), { code: 'ACCESS_REVOKED', message: SHARE_UNAVAILABLE });
  await f.drain();
  assert.deepEqual([f.list.hits, f.invoked, f.opened(), f.received.guest.accessEpoch('a')], [1, ['a@desk maker:provider:list'], opened, epoch]);
});

test('an injected Desktop settings reader is the one reader for device and share checks and sees the link\'s own peer close epochs', { timeout: 20_000 }, async t => {
  let attached = 0;
  let epochs: (() => DeviceLinkCloseEpochs) | undefined;
  let injected: Pick<ReturnType<typeof createDesktopOwnedSettings>, 'capture' | 'assertCurrent'> | undefined;
  const f = await confirmed(t, 'desktop', {
    desktopSettings(store, closeEpochs, profile) {
      attached++;
      epochs = closeEpochs;
      const reader = createDesktopOwnedSettings(store, {
        profileDir: profile, ownerId: activeOwnerScopeKey, closeEpochs,
        evidence: () => ({ format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: { [deviceLinkRevocationKey(['owner'])]: 1 } }),
      });
      injected = { capture: reader.capture, assertCurrent: reader.assertCurrent };
      return { store: reader.store, settings: injected };
    },
  });
  if (!f.trusted) return;
  assert.equal(attached, 1);
  assert.equal(f.link.settingsRevocation?.capture, injected!.capture);
  assert.equal(f.link.settingsRevocation?.assertCurrent, injected!.assertCurrent);
  const target = shareHostRevocationTarget({ shareId: 'a', hostDeviceId: 'desk' });
  const key = deviceLinkRevocationKey(target);
  assert.deepEqual(await f.read('a'), ok);
  const before = epochs!().get(key) ?? 0;
  const stale = f.link.settingsRevocation!.capture(target);
  assert.equal(stale.state, 'current');
  await f.scopedClose('a', 'desk', 'peer-closed');
  assert.equal(epochs!().get(key), before + 1);
  assert.throws(() => f.link.settingsRevocation!.assertCurrent(stale));
  assert.deepEqual(await f.read('a'), ok);
  assert.deepEqual([f.invoked.length, attached], [2, 1]);
});
