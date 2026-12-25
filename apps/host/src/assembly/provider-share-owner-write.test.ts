import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import type { DocumentRegistration, RequestDocumentScope } from './request-document.ts';
import { createHostShareLifecycle, type HostShareLifecycleSources } from './provider-share-lifecycle.ts';
import { createHostProviderShareOwnerWrite } from './provider-share-owner-write.ts';

const deviceId = 'host-fixture-device';
const joined = '2026-12-01T00:00:00.000Z';
const later = '2026-12-02T00:00:00.000Z';
const peer = providerShareGuestPeer('share-a', 'member-a', 'guest-device');
const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };
const SHARES = PARITY_ENDPOINT + '/api/device-link/provider-shares';
const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };

interface Server {
  status: 'active' | 'paused';
  requests: boolean;
  link: boolean;
  hold?: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };
  holdPath?: string;
  onPause?(): void;
}

let counter = 0;
function setup(t: TestContext, options: { agentNet?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-owner-write-'));
  const owner = 'share-writer-' + ++counter;
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', owner, true);
  const state = { owner, connected: true, authenticated: true, held: false, hold: 0, boundary: false, legacy: true };
  const server: Server = { status: 'active', requests: true, link: true };
  const calls: string[] = [];
  const aborts: string[][] = [];
  const boundaries = new Set<() => void>();
  const controllers = [peer, 'ordinary-device'];
  const listed = () => ({ shares: [{
    shareId: 'share-a', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: deviceId, createdAt: joined,
    members: [{ ...person, memberId: 'member-a', status: server.status, joinedAt: joined }],
    requests: server.requests ? [{ ...person, requestId: 'request-a', pairingCode: '1234', createdAt: joined, expiresAt: later }] : [],
    ...(server.link ? { links: [{ linkId: 'b'.repeat(64), createdAt: joined, expiresAt: later }] } : {}),
  }] });
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    const call = (request.method ?? 'GET') + ' ' + url.replace(PARITY_ENDPOINT, '');
    calls.push(call);
    if (server.hold && server.holdPath === call) {
      server.hold.entered.resolve();
      await server.hold.release.promise;
    }
    if (url === SHARES) return Response.json(listed());
    if (url === SHARES + '/members/member-a/pause') { server.status = 'paused'; server.onPause?.(); return Response.json({ memberId: 'member-a', status: 'paused' }); }
    if (url === SHARES + '/members/member-a/resume') { server.status = 'active'; return Response.json({ memberId: 'member-a', status: 'active' }); }
    if (url === SHARES + '/requests/request-a/approve') { server.requests = false; return Response.json({ shareId: 'share-a', memberId: 'member-b' }); }
    if (url === SHARES + '/links/' + 'b'.repeat(64) + '/revoke') { server.link = false; return Response.json({ linkId: 'b'.repeat(64), status: 'withdrawn' }); }
    throw new Error('Unexpected request ' + call);
  });
  const lists: HostShareLifecycleSources['lists'] = {
    serverApi: createHostServerApi({ token: () => 'synthetic-share-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
    endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => state.owner, ownerLifetime: getDataOwnerLifetime,
    ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey: () => 'cloud:' + state.owner, authRealm: () => 'global',
    isAuthenticated: () => state.authenticated, isBoundaryPending: () => state.boundary,
    isProfileHeld: () => state.held, encryptedSharing: () => false, sharingPolicyGeneration: () => 0,
  };
  const lifecycle = createHostShareLifecycle({
    userDataDir: root, connected: () => state.connected,
    effects: {
      activeControllers: () => controllers,
      async forgetDirect(_target, check) { check(); return false; },
      async abortControllers(match) { aborts.push(controllers.filter(match)); },
      async purgeControllers(match, _strict, check) { check(); },
      async pruneReshares(_match, check) { check(); },
      async reconcileLinked(_roster, check) { check(); },
      async withWriter(work) { await work(() => undefined); },
    },
    onBoundary(listener) { boundaries.add(listener); return () => boundaries.delete(listener); },
    onMembershipChange() { return () => undefined; },
    lists,
    owned: { selfDeviceId: () => deviceId, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold },
    directory: { revocation: () => null, read: async () => { throw new Error('Unexpected directory read'); } },
  });
  const local = createHostProviderShareOwnerWrite({
    lifecycle, lists, authEndpoint: () => PARITY_ENDPOINT, deviceId: () => deviceId, profileHoldGeneration: () => state.hold,
    ...(options.agentNet === false ? {} : { agentNet: {
      active: () => false, allowsLegacy: () => state.legacy, selectedRoute: () => null, alias: () => null, route: () => null,
    } }),
    assertCurrent() {},
  });
  const commit = async (raw: Record<string, unknown>, check: () => void = () => undefined) => {
    const prepared = await local(registration, String(raw.action))!.prepare(raw, scope);
    assert.ok('commit' in prepared);
    return prepared.commit(check);
  };
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  const notify = () => { for (const listener of boundaries) listener(); };
  t.after(async () => {
    server.hold?.release.resolve();
    await lifecycle.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { lifecycle, state, server, calls, aborts, commit, settle, notify, local };
}

function hold(server: Server, call: string) {
  server.hold = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  server.holdPath = call;
  return server.hold;
}

test('the owner write assembly is dormant: no production importer and no host IPC entry', () => {
  const root = path.join(import.meta.dirname, '..');
  const users = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-share-owner-write|providerShareOwnerWriteHostCore|createHostProviderShareOwnerWrite\b/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(users.sort(), [path.join('assembly', 'provider-share-command.ts'), path.join('assembly', 'provider-share-owner-write.ts')]);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('pausing a member revokes the guest at once, before the follow-up read returns', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  assert.ok('access' in f.lifecycle.guestAccess(peer));
  f.aborts.length = 0;
  let followUp: ReturnType<typeof hold> | undefined;
  f.server.onPause = () => { followUp = hold(f.server, 'GET /api/device-link/provider-shares'); };
  assert.deepEqual(await f.commit({ action: 'set-member', memberId: 'member-a', status: 'pause' }), { ok: true });
  await followUp!.entered.promise;
  await f.settle();
  assert.deepEqual(f.lifecycle.guestAccess(peer), { denied: 'member-not-active' });
  assert.ok(f.aborts.some(list => list.includes(peer)));
  assert.equal(f.lifecycle.owner()?.complete(), null);
  assert.equal(f.lifecycle.loaded()?.[0]?.members[0]?.status, 'paused');
  followUp!.release.resolve();
});

test('when the caller goes away during a committed pause the reply fails but the guest is still revoked at once', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  f.aborts.length = 0;
  let callerGone = false;
  let followUp: ReturnType<typeof hold> | undefined;
  f.server.onPause = () => { callerGone = true; followUp = hold(f.server, 'GET /api/device-link/provider-shares'); };
  await assert.rejects(f.commit({ action: 'set-member', memberId: 'member-a', status: 'pause' }, () => {
    if (callerGone) throw Object.assign(new Error('caller closed'), { code: 'PRECONDITION_FAILED' });
  }), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  await followUp!.entered.promise;
  await f.settle();
  assert.deepEqual(f.lifecycle.guestAccess(peer), { denied: 'member-not-active' });
  assert.ok(f.aborts.some(list => list.includes(peer)));
  followUp!.release.resolve();
});

test('a caller that is gone before the server write sends nothing', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const writes = () => f.calls.filter(call => call.startsWith('POST')).length;
  let gone = false;
  const prepared = await f.local(registration, 'set-member')!.prepare({ action: 'set-member', memberId: 'member-a', status: 'pause' }, scope);
  assert.ok('commit' in prepared);
  const pending = prepared.commit(() => { if (gone) throw Object.assign(new Error('caller closed'), { code: 'PRECONDITION_FAILED' }); });
  gone = true;
  await assert.rejects(pending);
  assert.equal(writes(), 0);
  assert.ok('access' in f.lifecycle.guestAccess(peer));
});

test('a write that finishes after an account switch is refused and never touches the new account', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const writing = hold(f.server, 'POST /api/device-link/provider-shares/members/member-a/pause');
  const written = f.commit({ action: 'set-member', memberId: 'member-a', status: 'pause' });
  await writing.entered.promise;
  const before = f.lifecycle.owner();
  commitVolatileAppSession('cloud', 'other-' + f.state.owner, true);
  f.state.owner = 'other-' + f.state.owner;
  f.notify();
  writing.release.resolve();
  await assert.rejects(written);
  assert.notEqual(f.lifecycle.owner(), before);
});

test('an owner handle from the previous account cannot change the new account snapshot', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const previous = f.lifecycle.owner()!;
  commitVolatileAppSession('cloud', 'next-' + f.state.owner, true);
  f.state.owner = 'next-' + f.state.owner;
  f.notify();
  await f.lifecycle.refresh();
  assert.equal(previous.running(), false);
  previous.applyMemberChange('member-a', 'paused');
  previous.applyRequestDecision('request-a');
  previous.markActive();
  assert.equal(f.lifecycle.loaded()?.[0]?.members[0]?.status, 'active');
  assert.equal(f.lifecycle.loaded()?.[0]?.requests.length, 1);
  assert.notEqual(f.lifecycle.owner(), previous);
});

test('a profile hold that starts during the server write stops the local change', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const writing = hold(f.server, 'POST /api/device-link/provider-shares/members/member-a/pause');
  const written = f.commit({ action: 'set-member', memberId: 'member-a', status: 'pause' });
  await writing.entered.promise;
  f.state.held = true;
  f.state.hold++;
  writing.release.resolve();
  await assert.rejects(written);
  assert.equal(f.lifecycle.owner(), null);
  assert.deepEqual(f.lifecycle.guestAccess(peer), { denied: 'host-not-running' });
});

test('approve and revoke-link update the local snapshot immediately', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  assert.deepEqual(await f.commit({ action: 'approve', requestId: 'request-a' }), { ok: true });
  assert.equal(f.lifecycle.loaded()?.[0]?.requests.length, 0);
  assert.deepEqual(await f.commit({ action: 'revoke-link', linkId: 'b'.repeat(64) }), { ok: true });
  assert.deepEqual(f.lifecycle.loaded()?.[0]?.links ?? [], []);
});

test('without the Agent-Net port every server write refuses before any request', async t => {
  const f = setup(t, { agentNet: false });
  await f.lifecycle.start();
  const reads = f.calls.length;
  for (const raw of [
    { action: 'set-member', memberId: 'member-a', status: 'pause' },
    { action: 'approve', requestId: 'request-a' },
    { action: 'revoke-link', linkId: 'b'.repeat(64) },
    { action: 'create-link', providerId: 'anthropic' },
  ]) {
    await assert.rejects(f.local(registration, raw.action)!.prepare(raw, scope), (error: { code?: string }) =>
      error.code === 'UNSUPPORTED_CAPABILITY' || error.code === 'PRECONDITION_FAILED');
  }
  assert.equal(f.calls.length, reads);
  assert.ok('access' in f.lifecycle.guestAccess(peer));
});

test('member notes are saved only for a member of the complete snapshot', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  assert.deepEqual(await f.commit({ action: 'set-member-note', memberId: 'member-a', note: ' friend ' }), { ok: true });
  await assert.rejects(f.commit({ action: 'set-member-note', memberId: 'member-x', note: 'x' }), (error: { code?: string }) => error.code === 'NOT_FOUND');
});
