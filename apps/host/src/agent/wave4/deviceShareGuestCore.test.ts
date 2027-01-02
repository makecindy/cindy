import { it } from 'node:test';
import assert from 'node:assert/strict';
import { DEVICE_SHARE_CHANNEL, DEVICE_SHARE_RELAY_CAPABILITY, deviceShareHostPeer } from '@cindy/device-link';
import { createDeviceShareGuest } from './deviceShareGuestCore.js';

const route = { v: 3, networkId: 'net', guest: true, memberId: 'member', hostDeviceId: 'host',
  kind: 'device-share', resourceId: 'share', seed: 'local' };
const row = { shareId: 'share', memberId: 'member', hostDeviceId: 'host', memberVersion: 3,
  guestSubject: 'guest:account', deviceName: 'Studio' };
const policy = { directories: ['/repo'], worktree: 'optional', maxPermissionMode: 'ask' };

function fixture(fresh = false) {
  const membership = fresh ? { ...row, guestSubject: 'user' } : row;
  const state = {
    failNext: false, sockets: 0, stops: 0, valid: true, supported: true, changed: false, switchDuringInvoke: false,
    epoch: 1, generation: 1, routes: fresh ? [] as typeof route[] : [route],
    reply: { shares: [membership] } as unknown, calls: [] as unknown[][], saved: [] as unknown[][],
    retired: [] as unknown[][], sent: [] as unknown[][], services: [] as unknown[], latest: undefined as typeof route | undefined,
    retireConflict: undefined as (() => void) | undefined,
  };
  const check = () => { if (state.changed) throw Error('account changed'); };
  const ports = {
    syncAgentNetSharingOrigins: async () => [{ networkId: 'account:provider', region: 'cn' }],
    createHostAgentNetShareRoutes: () => ({
      services: () => state.services, rememberService: (source: unknown) => state.services.push(source),
      route: () => fresh ? state.routes[0] : state.latest ?? route, routes: () => state.routes, identity: () => ({ signingKey: 'account' }),
      invitationRoute: () => ({ route, invitation: 'ticket' }),
      request: async (...args: unknown[]) => {
        state.calls.push(args);
        if ((args[0] as typeof route).networkId === 'unavailable') throw Error('offline');
        return state.reply;
      },
      rememberGuest: (...args: unknown[]) => {
        state.saved.push(args);
        if (fresh) state.routes.push({ ...route, ...args[0] as typeof route, guest: true });
        return state.routes[0];
      },
      retireGuest: (...args: unknown[]) => {
        const conflict = state.retireConflict;
        state.retireConflict = undefined;
        if (conflict) { conflict(); throw Error('AGENT_NET_SHARING_VAULT_CHANGED'); }
        state.retired.push(args);
      },
    }),
    captureSharedTaskNetwork: () => ({ check, prefetch: async () => ({ realm: 'cn', member: () => ({ identity: {} }), service: () => fresh ? { v: 2, networkId: 'account:guest', region: 'cn', hostDeviceId: 'local' } : null, encryptedActive: () => true }) }),
    verifyDelegation: () => state.valid,
    openHostGuestClient: async () => ({
      identity: { deviceId: 'local', signingKey: 'sign', transportKey: 'transport' },
      delegation: { scope: membership, resourceId: 'share', kind: 'device-share', networkId: fresh ? 'account:provider' : 'net', hostDeviceId: 'host',
        guestDeviceId: 'local', guestSigningKey: 'sign', guestTransportKey: 'transport', expiresAt: Date.now() + 60_000 },
    }),
    DeviceLinkClient: class {
      constructor(private readonly options: { createWebSocket(): unknown }) {}
      start() { this.options.createWebSocket(); }
      stop() { state.stops++; }
      waitUntilOnline = async () => {};
      getConnectionEpoch = () => state.epoch;
      getSelfDeviceId = () => 'local';
      getStatus = () => 'online';
      hasServerCapability = () => state.supported;
      openLink = async () => ({ capabilities: [DEVICE_SHARE_RELAY_CAPABILITY] });
      getPeerLinkGeneration = () => state.generation;
      isLinkReady = () => true;
      async invoke(...args: unknown[]) {
        state.sent.push(args);
        if (state.failNext) { state.failNext = false; return { ok: false }; }
        if (state.switchDuringInvoke) state.changed = true;
        return { ok: true, result: { policy, platform: 'linux' } };
      }
    },
  };
  const guest = createDeviceShareGuest({
    profile: 'profile', check, getHello: () => ({}),
    node: { active: () => true, currentMember: () => ({}), openScopedSocket: () => state.sockets++ },
    recover: () => ({ owner: 'user', assertOwner: check, direct: { deviceId: () => 'local', credentials: () => ({}) } }),
  } as unknown as Parameters<typeof createDeviceShareGuest>[0], ports as unknown as Parameters<typeof createDeviceShareGuest>[1]);
  return { guest, check, state };
}

it('discovers an account membership with an empty vault and reuses its verified connection on prepare', async () => {
  const { guest, state, check } = fixture(true);
  assert.equal((await guest.received(check)).shares[0].online, true);
  assert.equal(state.routes[0].networkId, 'account:provider');
  assert.equal(state.saved.length, 1);
  assert.equal(state.saved[0][1], 'member');
  await guest.invoke('share', { op: 'prepare' });
  assert.equal(state.calls.length, 1);
  assert.equal(state.sockets, 1);
  guest.close();
});

it('persists the matching guest membership only after validating the account and host', async () => {
  const { guest, check, state } = fixture();
  state.reply = { ...row, guestSubject: 'guest:other' };
  await assert.rejects(guest.join('link', check), /DEVICE_SHARE_UNAVAILABLE/);
  assert.deepEqual(state.saved, []);
  state.reply = row;
  await guest.join('link', check);
  assert.deepEqual(state.calls[1], [route, '/api/device-link/device-shares/join',
    { method: 'POST', body: { invitation: 'ticket' } }, check]);
  assert.deepEqual(state.saved, [[route, 'member']]);
});

it('keeps the same connection after an individual operation fails', async () => {
  const { guest, state } = fixture();
  await guest.invoke('share', { op: 'prepare' });
  state.failNext = true;
  await assert.rejects(guest.invoke('share', { op: 'execute' }));
  await guest.invoke('share', { op: 'execute' });
  assert.equal(state.calls.length, 1);
  assert.equal(state.sockets, 1);
  assert.equal(state.stops, 0);
  guest.close();
});

it('discards an invalid link without replaying a command and checks membership before reconnecting', async () => {
  const { guest, state } = fixture();
  await guest.invoke('share', { op: 'prepare' });
  state.switchDuringInvoke = true;
  await assert.rejects(guest.invoke('share', { op: 'execute' }), /account changed/);
  assert.equal(state.sent.length, 2);
  assert.equal(state.stops, 1);
  state.changed = false;
  state.switchDuringInvoke = false;
  state.reply = { shares: [] };
  await assert.rejects(guest.invoke('share', { op: 'execute' }), /DEVICE_SHARE_UNAVAILABLE/);
  assert.equal(state.calls.length, 2);
  assert.equal(state.sent.length, 2);
  guest.close();
});

it('reuses the scoped connection and drops it when membership disappears', async () => {
  const { guest, check, state } = fixture();
  const peerId = deviceShareHostPeer('share', 'host');
  assert.deepEqual(await guest.received(check), { shares: [{ ...row, peerId, online: true, policy, platform: 'linux' }] });
  for (const op of ['prepare', 'execute', 'result', 'cancel']) {
    await guest.invoke('share', { op });
    assert.deepEqual(state.sent.at(-1)?.slice(0, 3), [peerId, { channel: DEVICE_SHARE_CHANNEL, args: [{ op }] }, op === 'execute' ? 16 * 60_000 : 120_000]);
  }
  assert.equal(state.sockets, 1);
  assert.equal(state.calls.length, 1);
  state.supported = false;
  state.reply = { shares: [] };
  await assert.rejects(guest.invoke('share', { op: 'execute' }), /DEVICE_SHARE_UNAVAILABLE/);
  assert.equal(state.stops, 1);
  assert.deepEqual(await guest.received(check), { shares: [] });
  assert.deepEqual(state.retired, [['device-share', 'share']]);
  assert.equal(state.sent.length, 5);
});

it('reconnects a stale directory link before describing the device and keeps healthy sockets', async () => {
  const { guest, check, state } = fixture();
  assert.equal((await guest.received(check)).shares[0].online, true);
  state.epoch++;
  assert.equal((await guest.received(check)).shares[0].online, true);
  state.generation++;
  assert.equal((await guest.received(check)).shares[0].online, true);
  state.failNext = true;
  assert.equal((await guest.received(check)).shares[0].online, false);
  assert.equal((await guest.received(check)).shares[0].online, true);
  assert.equal(state.sockets, 3);
  assert.equal(state.stops, 2);
  assert.equal(state.sent.length, 5);
  guest.close();
});

it('keeps healthy origins visible and does not retire memberships on a failed directory read', async () => {
  const { guest, check, state } = fixture();
  state.routes.push({ ...route, networkId: 'unavailable', resourceId: 'other' });
  state.routes.push({ ...route, networkId: 'unavailable', resourceId: 'another' });
  const partial = await guest.received(check);
  assert.deepEqual(partial.shares.map(view => view.shareId), ['share']);
  assert.deepEqual(partial.unread?.sort(), ['another', 'other']);
  assert.equal(state.calls.length, 2);
  assert.deepEqual(state.retired, []);
  state.routes.shift();
  await assert.rejects(guest.received(check), /DEVICE_SHARE_UNAVAILABLE/);
  assert.deepEqual(state.retired, []);
  guest.close();
});

it('counts an account source that answers with no shares as read when another source fails', async () => {
  const { guest, check, state } = fixture();
  state.services.push({ v: 2, networkId: 'account:read', region: 'cn', hostDeviceId: 'local' });
  state.routes = [{ ...route, networkId: 'unavailable', resourceId: 'other' }];
  state.reply = { shares: [] };
  assert.deepEqual(await guest.received(check), { shares: [], unread: ['other'] });
  guest.close();
});

it('still reports a revoked share as gone when an overlapping read already saved the change', async () => {
  const { guest, check, state } = fixture();
  state.reply = { shares: [] };
  state.retireConflict = () => {};
  assert.deepEqual(await guest.received(check), { shares: [] });
  assert.deepEqual(state.retired, [['device-share', 'share']]);
  state.retired = [];
  state.retireConflict = () => { state.latest = { ...route, seed: 'joined-again' }; };
  assert.deepEqual(await guest.received(check), { shares: [] });
  assert.deepEqual(state.retired, []);
  guest.close();
});

it('rejects stale versions, invalid signatures, unsupported links and unrelated commands', async () => {
  const { guest, state } = fixture();
  state.reply = { shares: [{ ...row, memberVersion: 4 }] };
  await assert.rejects(guest.invoke('share', { op: 'prepare' }), /DEVICE_SHARE_UNAVAILABLE/);
  state.reply = { shares: [row] };
  state.valid = false;
  await assert.rejects(guest.invoke('share', { op: 'prepare' }), /DEVICE_SHARE_UNAVAILABLE/);
  state.valid = true;
  state.supported = false;
  await assert.rejects(guest.invoke('share', { op: 'prepare' }), /DEVICE_SHARE_UNAVAILABLE/);
  await assert.rejects(guest.invoke('share', { op: 'execute', shareId: 'other' }), /DEVICE_SHARE_UNAVAILABLE/);
  await assert.rejects(guest.invoke('share', { op: 'revoke' }));
  assert.deepEqual(state.sent, []);
});

it('discards results if the active account changed during dispatch', async () => {
  const { guest, state } = fixture();
  state.switchDuringInvoke = true;
  await assert.rejects(guest.invoke('share', { op: 'result' }), /account changed/);
  guest.close();
  assert.equal(state.stops, 1);
});
