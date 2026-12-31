import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { type TestContext } from 'node:test';
import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { controlFileVersion } from '../../../desktop/src/main/device-link/controlCommitCore.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import {
  createDesktopDeviceLinkSettingsStore, createDeviceLinkSettingsStore, observeDesktopControlSettings,
} from '../../../desktop/src/main/device-link/settings-store.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { FIRST, RENEW_MS, SECOND, groupShareAccess, type GroupShareAccess } from '../test-support/provider-group-share-access.fixture.js';
import { shareBoundaryHost, type ShareBoundaryHost } from '../test-support/provider-share-boundary.fixture.js';
import { SHARE } from '../test-support/share-executor-peers.js';
import { shareOutboundLinkHarness, until } from '../test-support/share-guest-outbound-link.js';
import { waitFor } from '../test-support/share-guest-outbound-owner.js';

type Trip = { away(host: ShareBoundaryHost): void; back(host: ShareBoundaryHost): void };

const TRIPS: Record<string, Trip> = {
  'the connection drops and returns': { away: host => host.connect(false), back: host => host.connect(true) },
  'the sign-in is lost and returns': { away: host => host.login(false), back: host => host.login(true) },
  'encrypted-only sharing is switched on and off again': { away: host => host.encrypt(true), back: host => host.encrypt(false) },
  'the desktop app switches encrypted-only sharing on and off again': {
    away: host => host.desktopEncrypts(true), back: host => host.desktopEncrypts(false),
  },
  'the profile is held and released': { away: host => host.hold(), back: host => host.release() },
  'the device link is taken down and built again': {
    away: host => host.replaceLink(null), back: host => host.replaceLink(host.newLink()),
  },
};
const SAME_SCOPE = Object.entries(TRIPS).slice(0, 2);
const SETTINGS_FILE = Object.entries(TRIPS).slice(2, 4);

async function supplied(t: TestContext) {
  let host!: ShareBoundaryHost;
  const h = await groupShareAccess(t, { boundary: state => (host = shareBoundaryHost(t, state)).boundary });
  t.after(() => host.boundary.close());
  return { h, host };
}

const counts = (h: GroupShareAccess) => ({
  sends: h.executor.sends.length, starts: h.executor.starts, writes: h.executorWrites(), first: h.allocations(FIRST), second: h.allocations(SECOND),
});

async function granted(h: GroupShareAccess) {
  const live = await h.begin(FIRST, 'in flight');
  const waiting = h.admit(SECOND);
  await h.handoff(SECOND, waiting);
  const reserved = await h.reserve(SECOND);
  const access = h.combo.shareAccess(SHARE)!;
  const unused = h.admit(FIRST);
  const checks = [
    access, () => reserved.assertCurrent(), () => h.authorized(FIRST, live.admission), () => h.authorized(SECOND, waiting),
  ];
  const ended = () => live.events.some(event => event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal);
  const passes = () => { for (const check of checks) check(); };
  passes();
  return {
    live, ended, passes,
    async refused() {
      for (const check of checks) assert.throws(check);
      assert.throws(() => h.launch(SECOND));
      await assert.rejects(h.handoff(FIRST, unused));
    },
    release() { live.release(); reserved.release(); },
  };
}

for (const [name, trip] of SAME_SCOPE) {
  test(`when ${name} with nobody told and nobody looking, the earlier authority passes again`, async t => {
    const { h, host } = await supplied(t);
    const earlier = await granted(h);
    host.silently(() => { trip.away(host); trip.back(host); });
    earlier.passes();
    earlier.release();
  });

  test(`when ${name} with nobody told, a single look ends the earlier authority for good and the next read opens sharing again`, async t => {
    const { h, host } = await supplied(t);
    const earlier = await granted(h);
    host.silently(() => {
      trip.away(host);
      assert.equal(h.command.lifecycle.live(), null);
      trip.back(host);
    });
    assert.equal(h.command.lifecycle.live(), null);
    await earlier.refused();
    await h.command.lifecycle.refresh('poll');
    await waitFor(earlier.ended, 'the earlier turn to end');
    earlier.release();
    await h.ready();
    await earlier.refused();
  });
}

for (const [name, trip] of SETTINGS_FILE) {
  test(`when ${name} with nobody told and nobody looking, the settings file itself ends the earlier authority and sharing opens again`, async t => {
    const { h, host } = await supplied(t);
    const earlier = await granted(h);
    host.silently(() => { trip.away(host); trip.back(host); });
    await earlier.refused();
    await waitFor(earlier.ended, 'the earlier turn to end');
    earlier.release();
    await h.ready();
    await earlier.refused();
    const next = await h.begin(FIRST, 'after');
    await next.answer('back');
    await next.finish();
  });
}

for (const [name, trip] of Object.entries(TRIPS)) {
  test(`after ${name}, every earlier grant is refused although nobody looked in between`, async t => {
    const { h, host } = await supplied(t);
    const earlier = await granted(h);
    const before = counts(h);
    const generation = h.command.lifecycle.runtimeKey();
    trip.away(host);
    trip.back(host);
    await earlier.refused();
    await waitFor(earlier.ended, 'the earlier turn to end without being asked');
    await h.p.advance(RENEW_MS);
    assert.deepEqual(counts(h), before);
    earlier.release();
    await h.ready();
    assert.notEqual(h.command.lifecycle.runtimeKey(), generation);
    await earlier.refused();
    const next = await h.begin(FIRST, 'after');
    assert.equal(next.allocated, true);
    await next.answer('back');
    await next.finish();
  });
}

test('refreshing the sign-in or renaming the account leaves a shared turn running', async t => {
  const { h, host } = await supplied(t);
  const earlier = await granted(h);
  const generation = h.command.lifecycle.runtimeKey();
  host.authChanged();
  host.authChanged({ user: { name: 'Renamed' } });
  host.desktopCommitted(host.write({ keepAwake: true }));
  host.link().changed.emit('disabledControlDeviceIds');
  await h.p.settle();
  earlier.passes();
  assert.equal(h.command.lifecycle.runtimeKey(), generation);
  await earlier.live.answer('still here');
  assert.equal(earlier.ended(), false);
  earlier.release();
});

test('closing the supply ends sharing and leaves no subscription behind', async t => {
  const { h, host } = await supplied(t);
  const earlier = await granted(h);
  assert.equal(host.listeners(), 7);
  host.boundary.close();
  assert.equal(host.listeners(), 0);
  await earlier.refused();
  await waitFor(earlier.ended, 'the earlier turn to end');
  earlier.release();
  host.connect(true);
  host.login(true);
  await h.p.settle();
  assert.equal(h.command.lifecycle.live(), null);
  assert.throws(() => host.boundary.lifecycle.onBoundary(() => {}), /closed/);
});

test('account switches, a second hold, another region or device and a late device link are each announced with the new state', t => {
  const host = shareBoundaryHost(t);
  configureUserDataDir(host.services.profileDir);
  commitVolatileAppSession('cloud', 'share-boundary-owner', true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const { lifecycle, relay } = host.boundary;
  t.after(() => host.boundary.close());
  const seen: unknown[] = [];
  const watch = (read: () => unknown) => lifecycle.onBoundary(() => { seen.push(read()); });
  const take = () => seen.splice(0);

  let off = watch(() => lifecycle.lists.isBoundaryPending());
  const release = beginAppSessionBoundary();
  assert.deepEqual(take(), [true]);
  release();
  assert.deepEqual(take(), [false]);
  off();

  off = watch(() => [lifecycle.lists.ownerPushStamp().dataOwnerId, lifecycle.lists.isBoundaryPending()]);
  const settle = beginAppSessionBoundary();
  commitVolatileAppSession('cloud', 'share-boundary-owner-in-transit', true);
  assert.deepEqual(take().at(-1), ['share-boundary-owner-in-transit', true]);
  settle();
  off();

  off = watch(() => lifecycle.lists.ownerPushStamp().dataOwnerId);
  const lifetime = lifecycle.lists.ownerLifetime(), key = lifecycle.lists.authorityOwnerKey();
  commitVolatileAppSession('cloud', 'another-share-boundary-owner', true);
  commitVolatileAppSession('cloud', 'share-boundary-owner', true);
  assert.equal(take().at(-1), getActiveDataOwnerPushStamp().dataOwnerId);
  assert.notEqual(lifecycle.lists.ownerLifetime(), lifetime);
  assert.notEqual(lifecycle.lists.authorityOwnerKey(), key);
  off();

  off = watch(() => [lifecycle.lists.isProfileHeld(), lifecycle.owned.profileHoldGeneration()]);
  host.hold();
  host.release();
  host.hold();
  host.release();
  assert.deepEqual(take(), [[true, 1], [false, 1], [true, 2], [false, 2]]);
  off();

  off = watch(() => [lifecycle.lists.authRealm(), lifecycle.owned.selfDeviceId(), lifecycle.lists.isAuthenticated()]);
  const endpoint = lifecycle.lists.endpoint();
  host.account.realm = 'cn';
  host.authChanged();
  assert.notEqual(lifecycle.lists.endpoint(), endpoint);
  host.services.currentDeviceId = 'another-mac';
  host.authChanged();
  host.account.realm = null;
  host.authChanged();
  assert.deepEqual(take(), [['cn', 'this-mac', true], ['cn', 'another-mac', true], ['global', 'another-mac', false]]);
  assert.equal(lifecycle.lists.endpoint(), '');
  off();

  off = watch(() => [lifecycle.connected(), relay.online(), lifecycle.lists.encryptedSharing()]);
  host.replaceLink(null);
  host.replaceLink(host.newLink());
  host.encrypt(true);
  host.write({ agentNetEnabled: false });
  assert.equal(lifecycle.lists.encryptedSharing(), false);
  fs.writeFileSync(host.file, '{ damaged');
  assert.equal(lifecycle.lists.encryptedSharing(), true);
  fs.rmSync(host.file);
  assert.equal(lifecycle.lists.encryptedSharing(), false);
  assert.deepEqual(take(), [[false, false, true], [true, true, false], [true, true, true]]);
  off();
});

test('a real device link announces losing and regaining the connection, and real settings writes by either process announce each encryption change', async t => {
  const guest = await shareOutboundLinkHarness(t, async () => null);
  const host = shareBoundaryHost(t);
  const store = () => ({ getUserDataDir: () => host.services.profileDir, ...createAvailabilityPolicy(async () => {}), preserveUnreadable: false });
  const own = createDeviceLinkSettingsStore(store()), desktop = createDesktopDeviceLinkSettingsStore(store());
  host.replaceLink({ ...host.newLink(), link: { relay: guest.host.relay, settings: own } });
  const { lifecycle } = host.boundary;
  t.after(() => host.boundary.close());
  assert.equal(lifecycle.connected(), true);
  const seen: unknown[] = [];
  const off = lifecycle.onBoundary(() => { seen.push(lifecycle.connected()); });
  guest.dropGuestSocket();
  await until(() => seen.includes(false), 'the lost connection to be announced');
  await until(() => seen.at(-1) === true, 'the restored connection to be announced');
  off();

  const policies: unknown[] = [];
  const take = () => policies.splice(0);
  lifecycle.onBoundary(() => { policies.push([lifecycle.lists.encryptedSharing(), lifecycle.lists.sharingPolicyGeneration()]); });
  host.desktopCommitted(controlFileVersion(host.file));
  await own.writeDeviceLinkSetting('disabledControlDeviceIds', ['another-mac']);
  await own.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
  await own.writeDeviceLinkSetting('agentNetOnlyEncrypted', false);
  assert.deepEqual(take(), [[true, 1], [false, 2]]);

  const observed = observeDesktopControlSettings(desktop, host.services.profileDir);
  t.after(() => observed.dispose());
  const late: Array<string | undefined> = [];
  let hold = false;
  observed.subscribe(commit => { if (hold) late.push(commit?.version); else host.desktopCommitted(commit?.version); });
  await desktop.writeDeviceLinkSetting('disabledControlDeviceIds', []);
  assert.deepEqual(take(), []);
  await desktop.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
  await desktop.writeDeviceLinkSetting('agentNetOnlyEncrypted', false);
  assert.deepEqual(take(), [[true, 3], [false, 4]]);
  hold = true;
  await desktop.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
  await desktop.writeDeviceLinkSetting('agentNetOnlyEncrypted', false);
  assert.equal(late.length, 2);
  for (const version of late) host.desktopCommitted(version);
  assert.deepEqual(take(), [[false, 5]]);

  hold = false;
  observed.dispose();
  const unobserved = async () => {
    await desktop.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
    await desktop.writeDeviceLinkSetting('agentNetOnlyEncrypted', false);
  };
  await unobserved();
  assert.deepEqual(take(), []);
  assert.equal(lifecycle.lists.sharingPolicyGeneration(), 6);
  await until(() => policies.length === 1, 'the unobserved change to be announced');
  assert.deepEqual(take(), [[false, 6]]);
  await unobserved();
  await own.writeDeviceLinkSetting('disabledControlDeviceIds', ['another-mac']);
  assert.deepEqual(take(), [[false, 7]]);
  await unobserved();
  const again = observeDesktopControlSettings(desktop, host.services.profileDir);
  t.after(() => again.dispose());
  again.subscribe(commit => { host.desktopCommitted(commit?.version); });
  host.desktopCommitted(undefined);
  assert.deepEqual(take(), [[false, 8]]);
  await desktop.writeDeviceLinkSetting('disabledControlDeviceIds', []);
  host.desktopCommitted(undefined);
  assert.deepEqual(take(), []);
});
