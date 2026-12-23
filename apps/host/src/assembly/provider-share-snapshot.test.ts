import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { PARITY_ENDPOINT, parityRow } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostShareSnapshot } from './provider-share-snapshot.ts';

const SELF = 'host-fixture-device';
const OWNED_URL = PARITY_ENDPOINT + '/api/device-link/provider-shares';
const RECEIVED_URL = OWNED_URL + '/received';
const JOINED = '2026-12-01T00:00:00.000Z';

type Reply = { shares: string[] } | { status: number } | { entered(): void; gate: Promise<void>; shares: string[] };

const ownedRow = (shareId: string, memberStatus = 'active') => ({
  shareId, providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: SELF, createdAt: JOINED,
  members: [{ memberId: 'member-' + shareId, displayName: 'Guest', avatarUrl: null, region: 'global', status: memberStatus, joinedAt: JOINED }],
  requests: [],
});

let owners = 0;

function setup(t: TestContext) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-share-snapshot-'));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'snapshot-owner-' + ++owners, true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const queues = new Map<string, Reply[]>([[OWNED_URL, []], [RECEIVED_URL, []]]);
  const requests: string[] = [];
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, beforeDispatch?: () => void) => {
    beforeDispatch?.();
    const method = request?.method ?? 'GET';
    requests.push(method + ' ' + url);
    const queue = queues.get(url);
    if (!queue || method !== 'GET') throw new Error('UNEXPECTED_REQUEST ' + method + ' ' + url);
    const reply = queue.shift();
    if (!reply) throw new Error('REPLY_MISSING ' + url);
    if ('gate' in reply) { reply.entered(); await reply.gate; }
    if ('status' in reply) return Response.json({ error: { code: 'HTTP_' + reply.status, message: 'fixture' } }, { status: reply.status });
    return Response.json({ shares: reply.shares.map(id => url === OWNED_URL ? ownedRow(id) : parityRow(id)) });
  });
  const state = { held: false, holdGeneration: 0, remoteControl: true, self: SELF as string | null, ready: true };
  const snapshot = createHostShareSnapshot({
    lists: {
      serverApi: createHostServerApi({ token: () => 'synthetic-snapshot-token', refresh: async () => false, invalidate: async () => {},
        locale: () => 'en' }),
      endpoint: () => PARITY_ENDPOINT,
      authorityOwnerKey: () => JSON.stringify([getDataOwnerLifetime(), getActiveAppSession().dataOwnerId, 'global', PARITY_ENDPOINT, SELF]),
      ownerScopeKey: activeOwnerScopeKey,
      ownerLifetime: getDataOwnerLifetime,
      ownerPushStamp: getActiveDataOwnerPushStamp,
      shareOwnerKey: () => `${getActiveAppSession().mode}:${getActiveAppSession().dataOwnerId ?? 'none'}`,
      isAuthenticated: () => true,
      isBoundaryPending: isAppSessionBoundaryPending,
      isProfileHeld: () => state.held,
      authRealm: () => 'global',
      encryptedSharing: () => false,
      sharingPolicyGeneration: () => 0,
    },
    owned: {
      profileHoldGeneration: () => state.holdGeneration,
      selfDeviceId: () => state.self,
      remoteControlEnabled: () => state.remoteControl,
      providerRemote: () => true,
      memberReady: () => state.ready,
    },
    directory: { revocation: () => null, read: async () => { throw new Error('DIRECTORY_READ_NOT_EXPECTED'); } },
  });
  t.after(snapshot.stop);
  const reply = (url: string, ...replies: Reply[]) => queues.get(url)!.push(...replies);
  return { snapshot, state, requests, reply };
}

function held(shares: string[]) {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  return { reply: { entered: entered.resolve, gate: release.promise, shares }, entered: entered.promise, release: release.resolve };
}

function noTimerRequests(t: TestContext, requests: readonly string[], expected: number) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  t.mock.timers.tick(30 * 60_000);
  assert.equal(requests.length, expected);
}

const guest = (shareId: string) => providerShareGuestPeer(shareId, 'member-' + shareId, 'guest-device-' + shareId);

test('assembling the share snapshot sends no request and starts no polling until a read asks for it', async t => {
  const { snapshot, requests } = setup(t);
  noTimerRequests(t, requests, 0);
  assert.equal(snapshot.owned.loaded(), null);
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'host-not-running' });
  assert.deepEqual(snapshot.receivedShares.list(), []);
});

test('the owned snapshot reads the same list as the desktop and grants only active members of shares on this device', async t => {
  const { snapshot, requests, reply, state } = setup(t);
  reply(OWNED_URL, { shares: ['share-a'] });
  await snapshot.owned.refresh();
  assert.deepEqual(requests, ['GET ' + OWNED_URL]);
  assert.deepEqual(snapshot.owned.complete()?.map(share => share.shareId), ['share-a']);
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')),
    { access: { shareId: 'share-a', memberId: 'member-share-a', providerId: 'anthropic' } });
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-z')), { denied: 'share-unknown' });
  state.ready = false;
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'member-cleanup-pending' });
  state.ready = true;
  state.self = null;
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'snapshot-not-loaded' });
  state.self = SELF;
  state.remoteControl = false;
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'remote-control-off' });
  noTimerRequests(t, requests, 1);
});

test('a failed owned read leaves the snapshot incomplete and refuses guests instead of granting from nothing', async t => {
  const { snapshot, reply } = setup(t);
  reply(OWNED_URL, { status: 503 });
  await snapshot.owned.refresh();
  assert.equal(snapshot.owned.complete(), null);
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'snapshot-not-loaded' });
});

test('an account switch retires the owned snapshot and the received list; the next read belongs to the new account only', async t => {
  const { snapshot, reply, requests } = setup(t);
  reply(OWNED_URL, { shares: ['share-a'] });
  reply(RECEIVED_URL, { shares: ['share-r'] });
  await snapshot.owned.refresh();
  snapshot.receivedShares.start();
  await snapshot.receivedShares.refresh('first account');
  assert.deepEqual(snapshot.receivedShares.list().map(share => share.shareId), ['share-r']);
  commitVolatileAppSession('cloud', 'snapshot-switched-' + ++owners, true);
  assert.equal(snapshot.owned.loaded(), null);
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'host-not-running' });
  assert.deepEqual(snapshot.receivedShares.list(), []);
  assert.equal(snapshot.receivedShares.state(), 'unavailable');
  reply(OWNED_URL, { shares: ['share-b'] });
  await snapshot.owned.refresh();
  assert.deepEqual(snapshot.owned.complete()?.map(share => share.shareId), ['share-b']);
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'share-unknown' });
  assert.equal(requests.filter(request => request.endsWith(OWNED_URL)).length, 2);
});

test('an owned read still in flight when the account switches is dropped, not applied to the new account', async t => {
  const { snapshot, reply } = setup(t);
  const read = held(['share-a']);
  reply(OWNED_URL, read.reply);
  const reading = snapshot.owned.refresh();
  await read.entered;
  commitVolatileAppSession('cloud', 'snapshot-midread-' + ++owners, true);
  read.release();
  await reading;
  assert.equal(snapshot.owned.loaded(), null);
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'host-not-running' });
});

test('a profile hold refuses guests and reads nothing; a changed hold generation keeps the old snapshot retired', async t => {
  const { snapshot, reply, requests, state } = setup(t);
  reply(OWNED_URL, { shares: ['share-a'] });
  await snapshot.owned.refresh();
  state.held = true;
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'host-scope-stale' });
  assert.equal(snapshot.owned.complete(), null);
  await snapshot.owned.refresh();
  assert.equal(requests.length, 1);
  state.held = false;
  state.holdGeneration++;
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'host-not-running' });
  reply(OWNED_URL, { shares: ['share-a'] });
  await snapshot.owned.refresh();
  assert.equal(requests.length, 2);
  assert.ok('access' in snapshot.owned.guestAccess(guest('share-a')));
});

test('a hold that starts while an owned read is in flight drops the answer', async t => {
  const { snapshot, reply, state } = setup(t);
  const read = held(['share-a']);
  reply(OWNED_URL, read.reply);
  const reading = snapshot.owned.refresh();
  await read.entered;
  state.held = true;
  state.holdGeneration++;
  read.release();
  await reading;
  state.held = false;
  assert.equal(snapshot.owned.loaded(), null);
  assert.deepEqual(snapshot.owned.guestAccess(guest('share-a')), { denied: 'host-not-running' });
});
