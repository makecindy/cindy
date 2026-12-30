import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { buildProviderShareLink, PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import { PROVIDER_SHARE_IPC } from '../../../desktop/src/shared/providerShare.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { createProviderGroupInbound } from '../agent/wave4/providerGroup/inboundCore.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.ts';
import { createHostProviderShareCommand, type HostProviderShareCommandDeps } from './provider-share-command.ts';
import { createHostProviderShareEvents } from './provider-share-events.ts';
import { createHostProviderShareGuestCrossRegion } from './provider-share-guest-cross-region.ts';
import { createGuestReceiptNetwork } from './provider-share-guest-receive.ts';
import { createHostShareRemoteRouting } from './provider-share-remote-routing.ts';

const device = 'wire-device';
const controller = 'phone';
const link = buildProviderShareLink('B'.repeat(43), PARITY_ENDPOINT);
const peer = 'https://link.cn.invalid';
const accept = { action: 'receive-share', operation: 'accept', link };
const crossAccept = { ...accept, link: buildProviderShareLink('C'.repeat(43), peer) };
const status = { action: 'receive-share', operation: 'status', requestId: 'r1' };
const pending = { requestId: 'r1', status: 'pending', pairingCode: '4712', expiresAt: '2030-01-01T00:00:00.000Z' };
let sequence = 0;

async function joint(t: TestContext, enabled = true, pollMs = 60_000) {
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'joint-remote-')));
  const owner = 'joint-' + ++sequence;
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', owner, true);
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement(dir) { assert.equal(dir, profile); },
    async fenceDatabases(dir) { assert.equal(dir, profile); },
  }, true);
  const lease = occupancy.admission;
  assert.ok(lease);
  const lifetime = new AbortController();
  const boundaries = new Set<() => void>();
  const settled = Promise.withResolvers<void>();
  const state = {
    held: false, hold: 0, epoch: 0, allowed: true, access: 0, posts: 0, polls: 0, groups: 0, writes: 0,
    attempts: 0, offline: false, invalid: false, before(): void | Promise<void> {}, after(): void | Promise<void> {},
  };
  const hold = () => {
    state.held = true;
    state.hold++;
    for (const cb of [...boundaries]) cb();
  };
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    const sending = request.method === 'POST' && url.endsWith('/requests');
    if (sending) { state.attempts++; await state.before(); }
    dispatch?.();
    if (sending) {
      state.posts++;
      await state.after();
      if (state.offline) throw new Error('private-invitation-secret');
      if (url.endsWith('/x/requests')) return Response.json({ ...pending, requestToken: state.invalid ? 'bad' : 'X'.repeat(43) });
      return Response.json(state.invalid ? { ...pending, requestId: null } : { ...pending, privateField: true });
    }
    if (url.endsWith('/requests/r1')) {
      state.polls++;
      return Response.json({ ...pending, status: 'approved', memberId: 'm1', shareId: 's1' });
    }
    if (url.endsWith('/preview')) return Response.json({
      shareId: 's1', providerId: 'openai', providerLabel: 'P', deviceName: 'Desk', state: 'unused',
      owner: { displayName: 'O', avatarUrl: null, region: 'global' }, expiresAt: pending.expiresAt,
    });
    if (url.endsWith('/identity-card')) return Response.json({ card: 'synthetic' });
    if (request.method && request.method !== 'GET') throw new Error('unexpected outbound');
    return Response.json({ shares: [] });
  });
  const serverApi = createHostServerApi({ token: () => 'synthetic', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' });
  const guestNetwork = createGuestReceiptNetwork(serverApi);
  const lists = {
    serverApi,
    endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => owner, ownerLifetime: getDataOwnerLifetime,
    ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey: () => 'cloud:' + owner, authRealm: () => 'global' as const,
    isAuthenticated: () => true, isBoundaryPending: () => false,
    isProfileHeld: () => state.held, encryptedSharing: () => false, sharingPolicyGeneration: () => 0,
  };
  const owned = { selfDeviceId: () => device, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold };
  const onBoundary = (listener: () => void) => { boundaries.add(listener); return () => boundaries.delete(listener); };
  let command!: ReturnType<typeof createHostProviderShareCommand>;
  let writer!: ReturnType<typeof createHostShareWriter>;
  const cross = createHostProviderShareGuestCrossRegion({
    serverApi: guestNetwork.serverApi, userDataDir: profile, onScopeChange: onBoundary, holdGeneration: owned.profileHoldGeneration,
    writable: () => command.authority.assertCurrent(),
    epoch: () => state.held ? null : JSON.stringify([
      lists.shareOwnerKey(), device, lists.ownerLifetime(), lists.ownerScopeKey(), lists.authorityOwnerKey(),
      lists.endpoint(), lists.authRealm(), lists.encryptedSharing(), lists.sharingPolicyGeneration(), owned.profileHoldGeneration(),
    ]),
    userId: () => owner, authRealm: () => 'global',
    device: () => ({ id: device, name: 'Desk', platform: 'linux' }), changed() {},
    endpoints: region => ({ authApiBaseUrl: 'https://auth.' + region + '.invalid', deviceLinkApiBaseUrl: region === 'cn' ? peer : PARITY_ENDPOINT }),
  });
  const events = createHostProviderShareEvents({
    publish(event) { if (event.channel === PROVIDER_SHARE_IPC.SETTLED) settled.resolve(); },
    ownerStamp: getActiveDataOwnerPushStamp, selfDeviceId: () => device,
  });
  const deps: HostProviderShareCommandDeps = {
    lifecycle: {
      userDataDir: profile, connected: () => true,
      effects: {
        activeControllers: () => [], async forgetDirect(_target, check) { check(); return false; },
        async abortControllers() {}, async purgeControllers(_match, _strict, check) { check(); },
        async pruneReshares(_match, check) { check(); },
        async reconcileLinked() {},
        withWriter: work => writer.usageWriter()(work),
      },
      onBoundary,
      onMembershipChange: () => () => undefined,
      lists: { ...lists, crossRegion: cross.guestCrossRegion, guestEvents: events.guestEventsFor(() => command.lifecycle.runtimeKey() !== null) },
      owned,
      directory: { revocation: () => null, read: async () => { throw new Error('unexpected directory'); } },
    },
    authority: { lease: () => lease, leaseProfile: () => profile, deliveryScope: shareDeliveryScope(lists, owned) },
    guestNetwork,
    guestRequest: enabled ? { authApiBaseUrl: () => PARITY_ENDPOINT, crossRegion: () => cross.local, pollMs } : undefined,
    ownerWrite: { authEndpoint: () => PARITY_ENDPOINT, deviceId: () => device },
    relay: { online: () => true, onChanged: () => () => {} },
  };
  command = createHostProviderShareCommand(deps);
  writer = createHostShareWriter({ authority: command.authority, admission: () => lease, userDataDir: profile });
  const detachEvents = events.attach(command);
  const service = {
    authority: command.authority,
    writer,
    handover: (step: { confirmRetired(): boolean }) => writer.handover({
      stopOld: () => command.stop(),
      confirmRetired: () => step.confirmRetired(),
    }),
  };
  const sameAccount = () => true;
  const captureController = () => {
    const access = state.access;
    return () => access === state.access;
  };
  const inbound = createProviderGroupInbound({ readLocalReservePercent: () => 0, 
    lifetime: lifetime.signal, localDeviceId: () => device, sameAccount, captureController,
    readOwner: getActiveDataOwnerPushStamp, ownerKey: () => owner, isBoundaryPending: () => false,
    isProfileHeld: () => state.held, holdGeneration: () => state.hold, assertWritable: () => command.authority.capture().check(),
    isRemoteAllowed: () => true, readGroup: () => null, scope: () => null, now: Date.now,
    acceptReportedUsage: async () => true, async sessionGroup() { throw new Error('unexpected'); },
    management: { async read() { return ['candidate']; }, async write() { throw new Error('unexpected write'); } },
  });
  t.after(async () => {
    lifetime.abort();
    await inbound.close();
    detachEvents();
    await command.stop();
    await writer.close();
    commitVolatileAppSession('signed-out', null, true);
    occupancy.release();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await command.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(command.authority.receiptScoped, true);
  assert.equal(command.ownerStamp, deps.lifecycle.lists.ownerPushStamp);
  const handler = createHostShareRemoteRouting({
    lifetime: lifetime.signal, localDeviceId: () => device, sameAccount, captureController,
    controllerAllowed: () => state.allowed, remoteControlEnabled: () => true, linkEpoch: () => state.epoch,
    writer, command, changed() {},
    group: { ...inbound.handler, handle(id, raw) { state.groups++; return inbound.handler.handle(id, raw); } },
  });
  const send = (raw: unknown, id = controller) => runDeviceLinkInvokeContext(
    { channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: id }, () => handler.handle(id, raw),
  );
  const files = () => fs.readdirSync(profile, { recursive: true }).map(String)
    .filter(name => /\.(json|enc)$/.test(name)).sort().map(name => [name, fs.readFileSync(path.join(profile, name))]);
  return { state, send, hold, service, owner, command, files, settled: settled.promise };
}

test('a pure hold after accept preserves the pairing code and request id', async t => {
  const f = await joint(t);
  f.state.after = f.hold;
  assert.deepEqual(await f.send(accept), pending);
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.groups, 0);
});

test('polling outlives the call and delivers approval only to the initiating computer', { timeout: 15000 }, async t => {
  const f = await joint(t, true, 80);
  assert.deepEqual(await f.send({ ...accept, operation: 'preview' }), { status: 'preview', owner: 'O', provider: 'P' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    assert.deepEqual(await f.send(accept), pending);
    assert.deepEqual(await f.send(status, 'other'), { status: 'unknown' });
    t.mock.timers.tick(79);
    assert.equal(f.state.polls, 0);
    t.mock.timers.tick(1);
  } finally {
    t.mock.timers.reset();
  }
  await f.settled;
  assert.deepEqual(await f.send(status), { status: 'approved' });
  assert.deepEqual(await f.send(status, 'other'), { status: 'unknown' });
  assert.deepEqual([f.state.posts, f.state.polls, f.state.groups], [1, 1, 0]);
});

function cropped(code: string) {
  return { code, message: '[' + code + '] Remote provider share request failed' };
}

test('no guest port or management gate fails closed while D8 retains its original commands', async t => {
  const f = await joint(t, false);
  assert.equal(f.command.guestReceive, null);
  await assert.rejects(f.send(accept), cropped('SHARE_UNAVAILABLE'));
  await assert.rejects(f.send({ action: 'manage-share', command: { action: 'accept' } }), cropped('PRECONDITION_FAILED'));
  assert.deepEqual([f.state.posts, f.state.groups], [0, 0]);
  const read = await f.send({ action: 'manage-group', command: { action: 'candidates', providerId: 'openai' } }) as { result: unknown };
  assert.deepEqual(read.result, ['candidate']);
  assert.equal(f.state.groups, 1);
});

test('a rejected invitation preserves D1 error codes but not private details', async t => {
  const f = await joint(t);
  await assert.rejects(f.send({ ...status, requestId: '' }), cropped('INVALID_PARAMS'));
  f.state.offline = true;
  await assert.rejects(f.send(accept), cropped('SHARE_UNAVAILABLE'));
  assert.deepEqual([f.state.posts, f.state.groups], [1, 0]);
});

test('a hold cannot turn an invalid server reply into a receipt', async t => {
  const f = await joint(t);
  f.state.invalid = true;
  f.state.after = f.hold;
  await assert.rejects(f.send(accept));
  assert.deepEqual([f.state.posts, f.state.groups], [1, 0]);
});

type Joint = Awaited<ReturnType<typeof joint>>;
const changes = {
  revoke(f: Joint) { f.state.allowed = false; },
  regrant(f: Joint) { f.state.allowed = false; f.state.access++; f.state.allowed = true; },
  relink(f: Joint) { f.state.epoch++; },
  account() { commitVolatileAppSession('cloud', 'someone-else', true); },
  aba(f: Joint) { commitVolatileAppSession('cloud', 'another', true); commitVolatileAppSession('cloud', f.owner, true); },
  hold(f: Joint) { f.hold(); },
  invalidated(f: Joint) { f.service.authority.invalidate(); },
};

for (const stage of ['before', 'after'] as const) {
  for (const [reason, change] of Object.entries(changes)) {
    if (stage === 'after' && reason === 'hold') continue;
    test('accept refuses ' + reason + ' ' + stage + ' dispatch without replay', async t => {
      const f = await joint(t);
      const files = f.files();
      f.state[stage] = () => change(f);
      const rejection = f.send(accept);
      if (reason === 'account' || reason === 'aba') await assert.rejects(rejection, cropped('OWNER_CHANGED'));
      else await assert.rejects(rejection);
      assert.deepEqual([f.state.attempts, f.state.posts, f.state.groups, f.state.writes], [1, stage === 'before' ? 0 : 1, 0, 0]);
      if (stage === 'before') assert.deepEqual(f.files(), files);
    });
  }

  test('handover ' + stage + ' accept dispatch rejects delivery without replay', async t => {
    const f = await joint(t);
    const files = f.files();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.state[stage] = () => { entered.resolve(); return resume.promise; };
    const rejected = assert.rejects(f.send(accept));
    await entered.promise;
    const transferred = f.service.handover({ confirmRetired: () => true });
    resume.resolve();
    await rejected;
    assert.ok(await transferred);
    assert.deepEqual([f.state.attempts, f.state.posts, f.state.groups, f.state.writes], [1, stage === 'before' ? 0 : 1, 0, 0]);
    if (stage === 'before') assert.deepEqual(f.files(), files);
  });
}

for (const reason of ['revoke', 'regrant', 'relink', 'account', 'invalidated'] as const) {
  test('a held receipt still rejects ' + reason, async t => {
    const f = await joint(t);
    f.state.after = () => { f.hold(); changes[reason](f); };
    await assert.rejects(f.send(accept));
    assert.deepEqual([f.state.posts, f.state.groups], [1, 0]);
  });
}

test('regrant during accept cannot expose the dropped request to a later call', async t => {
  const f = await joint(t);
  f.state.after = () => changes.regrant(f);
  await assert.rejects(f.send(accept), cropped('PRECONDITION_FAILED'));
  assert.deepEqual(await f.send(status), { status: 'unknown' });
  assert.deepEqual([f.state.posts, f.state.groups], [1, 0]);
});

test('cross-region accept preserves a validated receipt during hold without exposing its token', async t => {
  const f = await joint(t);
  f.state.after = f.hold;
  assert.deepEqual(await f.send(crossAccept), pending);
  assert.deepEqual([f.state.posts, f.state.groups, f.state.writes], [1, 0, 0]);
});

test('cross-region accept cannot deliver a malformed credential during hold', async t => {
  const f = await joint(t);
  f.state.invalid = true;
  f.state.after = f.hold;
  await assert.rejects(f.send(crossAccept), cropped('SHARE_UNAVAILABLE'));
  assert.deepEqual([f.state.posts, f.state.groups], [1, 0]);
});

test('hold ending before the reply still permits delivery of the committed accept only', async t => {
  const f = await joint(t);
  f.state.after = () => { f.hold(); f.state.held = false; f.state.hold++; };
  assert.deepEqual(await f.send(accept), pending);
  assert.deepEqual([f.state.posts, f.state.groups, f.state.writes], [1, 0, 0]);
});

for (const stage of ['before', 'after'] as const) {
  test('cross-region accept rejects regrant ' + stage + ' dispatch', async t => {
    const f = await joint(t);
    const files = f.files();
    f.state[stage] = () => changes.regrant(f);
    await assert.rejects(f.send(crossAccept), cropped('PRECONDITION_FAILED'));
    assert.deepEqual(await f.send(status), { status: 'unknown' });
    assert.deepEqual([f.state.attempts, f.state.posts, f.state.groups], [1, stage === 'before' ? 0 : 1, 0]);
    if (stage === 'before') assert.deepEqual(f.files(), files);
  });
}
