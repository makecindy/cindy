import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { DeviceLinkError, providerShareGuestPeer } from '@cindy/device-link';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { createRemoteProviderAccessStore } from '../../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.js';
import type { HostProviderShareCommand } from './provider-share-command.js';
import { cutoverHost } from '../test-support/provider-share-cutover-host.js';
import { GUEST_DEVICE } from '../test-support/provider-share-device-link-owner.js';
import { until } from '../test-support/provider-share-relay.js';
import { DEVICE, LINK, MEMBER, PROVIDER, request, SHARE } from '../test-support/provider-share-world.js';

const SHARES = '/api/device-link/provider-shares';
const WITHDRAWN = [`/links/${LINK}/revoke`, '/requests/request-1/reject', `/members/${MEMBER}/remove`];
const JOINED = '2026-12-01T00:00:00.000Z';
const openStore = () => createRemoteProviderAccessStore({ withAvailabilityPolicyMutation: async (_providerId, work) => work() });
const OLD_GUEST = providerShareGuestPeer(SHARE, MEMBER, GUEST_DEVICE);

async function deletionHost(t: TestContext) {
  const member = { memberId: MEMBER, displayName: 'Guest', avatarUrl: null, region: 'global', status: 'active', joinedAt: JOINED };
  const server = { online: true, members: [member], requests: [request('request-1')], links: [{ linkId: LINK, createdAt: JOINED, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }], posts: [] as string[], beforePost() {} };
  function answer(route: string) {
    if (!route.startsWith(SHARES)) return undefined;
    const path = route.slice(SHARES.length);
    if (path === '') {
      return { shares: [{ shareId: SHARE, providerId: PROVIDER, providerLabel: 'Anthropic', hostDeviceId: DEVICE, createdAt: JOINED,
        requests: server.requests, members: server.members, links: server.links }] };
    }
    if (path.startsWith('/availability/')) return {};
    if (!/^\/(links|requests|members)\b/.test(path)) return undefined;
    server.beforePost();
    if (!server.online) return Promise.reject(new DeviceLinkError('NOT_CONNECTED', 'offline'));
    server.posts.push(path);
    if (path === WITHDRAWN[0]) { server.links = []; return { linkId: LINK, status: 'withdrawn' }; }
    if (path === WITHDRAWN[1]) { server.requests = []; return {}; }
    if (path === WITHDRAWN[2]) { server.members = []; return { memberId: MEMBER, status: 'removed' }; }
    return undefined;
  }
  let access = openStore();
  const command = () => h.cutover.sharing()!.session as unknown as HostProviderShareCommand;
  const h = await cutoverHost(t, {
    change: {
      remoteInvocationAllowed: id => access.isRemoteProviderInvocationAllowed(id), remoteProviderEpoch: id => access.remoteProviderAccessEpoch(id),
      shareAccess: () => access,
    },
    server: answer,
  });
  await access.setRemoteProviderInvocationEnabled(PROVIDER, true);
  return Object.assign(h, {
    server,
    get access() { return access; },
    restartStore() { access = openStore(); },
    async deleteAndAddBack() {
      access.stageRemoteProviderAccessClear(PROVIDER);
      await access.setRemoteProviderInvocationEnabled(PROVIDER, true);
    },
    guestAccess: () => command().lifecycle.guestAccess(OLD_GUEST),
    async createLink() {
      const finished = new AbortController();
      const registration = { connection: Symbol('window'), document: 'window', owner: getActiveDataOwnerPushStamp(), signal: finished.signal };
      const wanted = { action: 'create-link', providerId: PROVIDER };
      const port = command().local(registration, 'create-link')!;
      const prepared = await port.prepare(wanted, { registration, signal: finished.signal, assertCurrent() {} });
      assert.ok('commit' in prepared);
      return prepared.commit(() => {});
    },
    withdrawn: () => until(() => server.posts.length >= WITHDRAWN.length && access.blockedProviderShareSources(() => ['["legacy","global"]']).length === 0,
      'earlier sharing to be withdrawn', 8_000),
  });
}

test('someone who could use a connection before it was deleted stays out after it is added back and opened again, while the share server cannot be told', async t => {
  const h = await deletionHost(t);
  await h.begin();
  const guest = await h.guest(GUEST_DEVICE);
  await guest('before');
  const running = await guest.talk('running');
  h.server.online = false;
  await h.deleteAndAddBack();
  await assert.rejects(running(/reply:1/));
  await assert.rejects(guest('after'));
  assert.equal(h.maker.runs.some(run => run.sends.length > 0 && run !== h.maker.runs[0]), false);
  assert.deepEqual(h.guestAccess(), { denied: 'provider-not-remote' });
  await assert.rejects(h.createLink(), { code: 'DEVICE_LINK_NOT_CONNECTED' });
  assert.deepEqual(h.server.posts, []);
});

test('turning a connection off and on again without deleting it lets the same guest back in', async t => {
  const h = await deletionHost(t);
  await h.begin();
  await (await h.guest(GUEST_DEVICE))('before');
  await h.access.setRemoteProviderInvocationEnabled(PROVIDER, false);
  await h.access.setRemoteProviderInvocationEnabled(PROVIDER, true);
  await (await h.guest(GUEST_DEVICE))('after');
  assert.deepEqual(h.server.posts, []);
});

test('deleting a connection withdraws its links, requests and members once, and a new link works again afterwards', async t => {
  const h = await deletionHost(t);
  await h.begin();
  await (await h.guest(GUEST_DEVICE))('before');
  await h.deleteAndAddBack();
  await h.withdrawn();
  assert.deepEqual(h.server.posts, WITHDRAWN);
  assert.ok(await h.createLink());
  assert.deepEqual(h.server.posts, [...WITHDRAWN, '/links']);
});

test('a new link asked for as soon as the share server is reachable withdraws the earlier sharing first, then opens', async t => {
  const h = await deletionHost(t);
  await h.begin();
  await (await h.guest(GUEST_DEVICE))('before');
  h.server.online = false;
  await h.deleteAndAddBack();
  await assert.rejects(h.createLink(), { code: 'DEVICE_LINK_NOT_CONNECTED' });
  h.server.online = true;
  assert.ok(await h.createLink());
  assert.deepEqual(h.server.posts, [...WITHDRAWN, '/links']);
});

test('a deletion made while the share server is unreachable is finished after this computer restarts', async t => {
  const h = await deletionHost(t);
  await h.begin();
  await (await h.guest(GUEST_DEVICE))('before');
  h.server.online = false;
  await h.deleteAndAddBack();
  await assert.rejects(h.createLink(), { code: 'DEVICE_LINK_NOT_CONNECTED' });
  await h.cutover.retire();
  h.restartStore();
  h.server.online = true;
  await h.begin();
  await h.withdrawn();
  assert.deepEqual(h.server.posts, WITHDRAWN);
});

test('while the desktop holds the profile nothing is withdrawn; it is finished once the hold ends', async t => {
  const h = await deletionHost(t);
  await h.begin();
  await (await h.guest(GUEST_DEVICE))('before');
  const asked: boolean[] = [];
  h.server.beforePost = () => { asked.push(h.f.state.held); };
  h.hold();
  await h.deleteAndAddBack();
  await assert.rejects(h.createLink(), { code: 'WRITER_STILL_RUNNING' });
  assert.deepEqual(h.server.posts, []);
  await h.release();
  await h.withdrawn();
  assert.deepEqual(h.server.posts, WITHDRAWN);
  assert.equal(asked.includes(true), false);
});

test('a deletion stays with its account: another account is asked nothing, and the first one finishes it when it signs back in', async t => {
  const h = await deletionHost(t);
  const first = h.f.state.owner;
  await h.begin();
  await (await h.guest(GUEST_DEVICE))('before');
  h.server.online = false;
  await h.deleteAndAddBack();
  await assert.rejects(h.createLink(), { code: 'DEVICE_LINK_NOT_CONNECTED' });
  await h.cutover.retire();
  h.server.online = true;
  for (const owner of ['share-second-owner', first]) {
    assert.deepEqual(h.server.posts, []);
    h.f.changeAccount(owner);
    h.f.openDatabase();
    if (owner !== first) await h.access.setRemoteProviderInvocationEnabled(PROVIDER, true);
    await h.begin();
    if (owner === first) break;
    await (await h.guest(GUEST_DEVICE))('second-account');
    await h.cutover.retire();
  }
  await h.withdrawn();
  assert.deepEqual(h.server.posts, WITHDRAWN);
});
