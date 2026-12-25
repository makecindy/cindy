import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer, type ProviderShareApi } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import type { ProviderShareAliasPorts } from '../../../desktop/src/main/device-link/providerShareAliasApiCore.ts';
import { configureProviderShareApprovalWindows, readProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.ts';
import { providerShareMemberNotes } from '../../../desktop/src/main/device-link/providerShareMemberNotes.ts';
import { decideProviderShareReshare } from '../../../desktop/src/main/device-link/providerShareReshareStore.ts';
import { captureProviderManagementScope } from '../../../desktop/src/main/provider-group/managementScope.ts';
import { createShareEvents } from '../agent/wave4/providerShareEventsCore.ts';
import { composeHostShareLocal, pinShareLocal } from '../agent/wave4/providerShareCommandRoutesCore.ts';
import type { ShareOwnerHandle, ShareUsageReader } from '../agent/wave4/providerShareLifecycleCore.ts';
import type { ShareGateLocal, ShareGateView, ShareReshareDecide } from '../agent/wave4/providerShareOwnerGateCore.ts';
import { createHostProviderShareOwnerWriteApi, hostProviderShareOwnerRuntime } from '../agent/wave4/providerShareOwnerWriteHostCore.ts';
import { createProviderShareOwnerWriteLocal } from '../agent/wave4/providerShareOwnerWriteLocalCore.ts';
import { createProviderShareReshareLocal } from '../agent/wave4/providerShareReshareLocalCore.ts';
import { createShareWriteAuthority } from '../agent/wave4/providerShareWriteAuthorityCore.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostShareLifecycle, type HostShareLifecycleSources } from './provider-share-lifecycle.ts';
import { createHostProviderShareOwnerGate } from './provider-share-owner-gate.ts';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.ts';
import type { DocumentRegistration, RequestDocumentScope } from './request-document.ts';

const deviceId = 'host-fixture-device';
const CONTROLLER = 'own-laptop-device';
const joined = '2026-12-01T00:00:00.000Z';
const rejoined = '2026-12-03T00:00:00.000Z';
const later = '2026-12-02T00:00:00.000Z';
const OLD_LINK = 'b'.repeat(64);
const NEW_LINK = 'c'.repeat(64);
const RECORD = '00000000-0000-4000-8000-000000000001';
const PENDING = '00000000-0000-4000-8000-000000000002';
const peer = providerShareGuestPeer('share-a', 'member-a', 'guest-device');
const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };
const SHARES = PARITY_ENDPOINT + '/api/device-link/provider-shares';
const provider = { id: 'anthropic', name: 'Anthropic', connected: true, agents: ['claude'], auth: { method: 'oauth', native: 'claude' } } as unknown as ProviderView;
type Status = 'active' | 'paused' | 'removed';

interface Server {
  status: Status;
  joinedAt: string;
  requests: boolean;
  listFails: boolean;
  reply?: Status;
  fail?: string;
  linkId: boolean;
  hold?: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };
  holdPath?: string;
  onWrite?(): void;
  beforePost?(): void | Promise<void>;
  afterPost?(): void | Promise<void>;
}

const code = (expected: string, message?: RegExp) => (error: { code?: string; message?: string }) =>
  error.code === expected && (!message || message.test(error.message ?? ''));
const manage = (command: Record<string, unknown>) => ({ action: 'manage-share', command });
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const posting = async (server: Server) => {
  const trigger = server.beforePost;
  server.beforePost = undefined;
  await trigger?.();
};

function gate() {
  const opened = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  return { open: () => opened.resolve(), opened: opened.promise, enter: () => entered.resolve(), entered: entered.promise };
}

function hold(server: Server, call: string) {
  server.hold = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  server.holdPath = call;
  return server.hold;
}

let counter = 0;
function setup(t: TestContext, options: { notes?: { set: typeof providerShareMemberNotes.set }; decide?: ShareReshareDecide } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-owner-gate-')));
  const owner = 'share-gate-' + ++counter;
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', owner, true);
  const state = { owner, held: false, hold: 0, remote: true, allowed: new Set([CONTROLLER]), epoch: 0 };
  const server: Server = { status: 'active', joinedAt: joined, requests: true, listFails: false, linkId: true };
  const calls: string[] = [];
  const aborts: string[] = [];
  const guestAborts: string[][] = [];
  const notices: string[] = [];
  const boundaries = new Set<() => void>();
  const controllers = [peer, 'ordinary-device'];
  const listed = () => ({ shares: [{
    shareId: 'share-a', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: deviceId, createdAt: joined,
    members: server.status === 'removed' ? [] : [{ ...person, memberId: 'member-a', status: server.status, joinedAt: server.joinedAt }],
    requests: server.requests ? [{ ...person, requestId: 'request-a', pairingCode: '1234', createdAt: joined, expiresAt: later }] : [],
  }] });
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    if (request.method === 'POST') await posting(server);
    dispatch?.();
    const call = (request.method ?? 'GET') + ' ' + url.replace(PARITY_ENDPOINT, '');
    calls.push(call);
    if (server.hold && server.holdPath === call) {
      server.hold.entered.resolve();
      await server.hold.release.promise;
    }
    if (server.fail === call) return Response.json({ error: { code: 'CONFLICT', message: 'synthetic conflict' } }, { status: 409 });
    if (url === SHARES) {
      if (server.listFails) return Response.json({ error: { code: 'UNAVAILABLE', message: 'synthetic outage' } }, { status: 409 });
      return Response.json(listed());
    }
    const member = /\/members\/member-a\/(pause|resume|remove)$/.exec(url);
    if (member) {
      server.status = server.reply ?? ({ pause: 'paused', resume: 'active', remove: 'removed' } as const)[member[1] as 'pause'];
      server.onWrite?.();
      return Response.json({ memberId: 'member-a', status: server.status });
    }
    if (url === SHARES + '/requests/request-a/approve') { server.requests = false; server.onWrite?.(); return Response.json({ shareId: 'share-a', memberId: 'member-b' }); }
    if (url === SHARES + '/requests/request-a/reject') { server.requests = false; server.onWrite?.(); return Response.json({}); }
    if (url === SHARES + '/links/' + OLD_LINK + '/revoke') { server.onWrite?.(); return Response.json({ linkId: OLD_LINK, status: 'withdrawn' }); }
    throw new Error('Unexpected request ' + call);
  });
  const lists: HostShareLifecycleSources['lists'] = {
    serverApi: createHostServerApi({ token: () => 'synthetic-share-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
    endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => state.owner, ownerLifetime: getDataOwnerLifetime,
    ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey: () => 'cloud:' + state.owner, authRealm: () => 'global',
    isAuthenticated: () => true, isBoundaryPending: () => false,
    isProfileHeld: () => state.held, encryptedSharing: () => false, sharingPolicyGeneration: () => 0,
  };
  const lifecycle = createHostShareLifecycle({
    userDataDir: root, connected: () => true,
    effects: {
      activeControllers: () => controllers,
      async forgetDirect(_target, check) { check(); return false; },
      async abortControllers(match) { guestAborts.push(controllers.filter(match)); },
      async purgeControllers(_match, _strict, check) { check(); },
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
  const lease = { profile: root, assertCurrent() {}, assertDeliveryCurrent() {} };
  const authority = createShareWriteAuthority({
    lease: () => lease, leaseProfile: () => root,
    ownerStamp: getActiveDataOwnerPushStamp, shareScope: lifecycle.runtimeKey, holdGeneration: () => state.hold, policyGeneration: () => 0,
    isAuthenticated: () => true, isBoundaryPending: () => false, isProfileHeld: () => state.held,
    deliveryScope: shareDeliveryScope(lists, { selfDeviceId: () => deviceId }),
  });
  const admission = { profile: root, assertCurrent() {} };
  const writer = createHostShareWriter({ authority, admission: () => admission, userDataDir: root });
  const b10 = createHostProviderShareOwnerGate({ writer, abortRuns: async (_match, key) => { aborts.push(`${key}:${reshareState(RECORD)}`); }, ...options });
  const gated = b10.gate.lifecycle(lifecycle);
  const captureOwner = () => {
    const management = captureProviderManagementScope(lists.ownerScopeKey);
    const grant = authority.capture();
    return () => { management(); grant.check(); };
  };
  const assertCurrent = () => authority.assertCurrent();
  const vault = (check: () => void): ProviderShareAliasPorts => ({
    legacy: { createLink: async () => {
      await posting(server);
      check();
      calls.push('POST create-link');
      const after = server.afterPost;
      server.afterPost = undefined;
      await after?.();
      return { shareId: 'share-a', invitation: 'A'.repeat(43), expiresAt: later, ...(server.linkId ? { linkId: NEW_LINK } : {}) };
    } } as Partial<ProviderShareApi> as ProviderShareApi,
    scoped: () => { throw new Error('No Agent-Net route in this fixture'); },
    active: () => false, allowsLegacy: () => true, selectedRoute: () => null, alias: () => null, route: () => null,
    rememberService() {}, rememberHost() {}, rememberAliases() {}, retireGuest() {}, forgetMember() {},
    rememberGuest: () => { throw new Error('No Agent-Net guest in this fixture'); },
    captureMemberCommit: () => { throw new Error('No Agent-Net member in this fixture'); },
    identityCard: async () => { check(); return 'synthetic-identity-card'; },
    deviceId: () => deviceId, sha256Hex: sha, captureScope: () => ({ isCurrent: () => true }),
  });
  const ownerWrite = createProviderShareOwnerWriteLocal({
    owner() {
      const handle = gated.owner();
      return handle && hostProviderShareOwnerRuntime(handle);
    },
    api: createHostProviderShareOwnerWriteApi({
      serverApi: lists.serverApi, endpoint: lists.endpoint, authEndpoint: () => PARITY_ENDPOINT, deviceId: () => deviceId,
      ownerScopeKey: lists.ownerScopeKey, profileHoldGeneration: () => state.hold, isAuthenticated: lists.isAuthenticated,
      isBoundaryPending: lists.isBoundaryPending, isProfileHeld: lists.isProfileHeld, allowsLegacy: () => true, owner: () => gated.owner(),
    }),
    agentNet: { active: () => false, allowsLegacy: () => true, selectedRoute: () => null, alias: () => null, route: () => null },
    link: {
      remoteControlEnabled: () => true, remoteInvocationAllowed: () => true, pluginEngineOffered: () => false, pluginEngineView: () => undefined,
      listProviders: async () => [provider], deviceId: () => deviceId, linkFor: invitation => `https://share.example/${invitation}`,
    },
    ownerLinks: { aliasPorts: vault, linkFor: () => { throw new Error('No Agent-Net route in this fixture'); } },
    approvalWindows: b10.gate.approvalWindows,
    memberNotes: b10.gate.memberNotes,
    listSource: shareId => lifecycle.listSource(shareId),
    captureOwner, assertCurrent,
  });
  const reshare = createProviderShareReshareLocal({ reshares: b10.gate.reshares, abortRuns: b10.gate.abortRuns, now: () => 42, assertCurrent });
  const ownerView: ShareGateLocal = (registration, action) => action !== 'owned' ? undefined : {
    registration, assertCurrent,
    prepare: async () => ({ result: {
      ready: true, includeUsage: false, shares: [], quietRequestIds: ['request-a'],
      watchedRequests: [{ hostDeviceId: 'host-b', requestId: 'request-b' }],
    } }),
  };
  const local = pinShareLocal(b10.gate.local(composeHostShareLocal({ 'owner-write': ownerWrite, reshare, 'owner-view': ownerView })), () => authority.capture());
  const inbound = b10.inbound({
    local,
    peers: { remoteControlEnabled: () => state.remote, controllerAllowed: id => state.allowed.has(id), linkEpoch: () => state.epoch },
    owner: () => lifecycle.owner(),
    ownerStamp: getActiveDataOwnerPushStamp,
    changed: (_owner, action) => { notices.push(action); },
  });
  const documents: AbortController[] = [];
  function document(name: string) {
    const controller = new AbortController();
    documents.push(controller);
    const registration: DocumentRegistration = { connection: Symbol(name), document: name, owner: getActiveDataOwnerPushStamp(), signal: controller.signal };
    const scope: RequestDocumentScope = { registration, signal: controller.signal, assertCurrent() {} };
    return { registration, scope, close: () => controller.abort() };
  }
  const main = document('doc-main');
  async function run(raw: Record<string, unknown>, doc = main) {
    const port = local(doc.registration, String(raw.action));
    assert.ok(port);
    const prepared = await port.prepare(raw, doc.scope);
    assert.ok('commit' in prepared);
    return prepared.commit(() => undefined);
  }
  const reshareFile = () => ownerScopedUserDataPath('provider-share-reshare.json');
  function reshareState(id: string) {
    if (!fs.existsSync(reshareFile())) return 'missing';
    const records = (JSON.parse(fs.readFileSync(reshareFile(), 'utf8')) as { records: Array<{ id: string; state: string }> }).records;
    return records.find(record => record.id === id)?.state ?? 'missing';
  }
  function seedReshares(states: Record<string, string>) {
    fs.mkdirSync(path.dirname(reshareFile()), { recursive: true });
    fs.writeFileSync(reshareFile(), JSON.stringify({ records: Object.entries(states).map(([id, value], index) => ({
      id, shareId: 'share-a', memberId: `member-${index}`, deviceId: 'guest-device', key: `synthetic-relay-key-000${index}`,
      name: 'Friend', avatar: null, state: value, requestedAt: 1,
    })) }));
  }
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
  t.after(async () => {
    server.hold?.release.resolve();
    for (const controller of documents) controller.abort();
    await lifecycle.stop();
    configureProviderShareApprovalWindows(null);
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, state, server, calls, aborts, guestAborts, notices, lifecycle, local, inbound, b10, writer, run, document, settle,
    reshareFile, reshareState, seedReshares,
    posts: () => calls.filter(call => call.startsWith('POST')),
    statuses: () => (lifecycle.loaded()?.[0]?.members ?? []).map(member => [member.memberId, member.status]),
    hold() { state.held = true; state.hold++; },
    releaseHold() { state.held = false; },
    switchOwner() {
      state.owner = 'next-' + state.owner;
      commitVolatileAppSession('cloud', state.owner, true);
      for (const listener of boundaries) listener();
    },
  };
}

test('the owner gate package is dormant: only its own files load it and no host IPC entry exists', () => {
  const root = path.join(import.meta.dirname, '..');
  const localPorts = path.join('assembly', 'provider-share-local-ports.ts');
  const localPortsUse = [
    "import type { ShareGateWriter } from '../agent/wave4/providerShareOwnerGateCore.js';\n",
    "import { createHostProviderShareOwnerGate } from './provider-share-owner-gate.js';\n",
    '    const { gate } = createHostProviderShareOwnerGate({\n',
  ];
  const users = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-share-owner-gate|providerShare(?:OwnerGate|ApprovalWindows|InboundManage)Core|createHostProviderShareOwnerGate/
      .test((file === localPorts ? localPortsUse : []).reduce((text, use) => text.replace(use, ''), fs.readFileSync(path.join(root, file), 'utf8'))));
  assert.deepEqual(users.sort(), [
    path.join('agent', 'wave4', 'providerShareApprovalWindowsCore.ts'),
    path.join('agent', 'wave4', 'providerShareInboundManageCore.ts'),
    path.join('agent', 'wave4', 'providerShareOwnerGateCore.ts'),
    path.join('assembly', 'provider-share-owner-gate.ts'),
  ]);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('an inbound removal that the server settles as a pause applies the returned status before the follow-up read and notifies once', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  f.guestAborts.length = 0;
  f.server.reply = 'paused';
  let followUp: ReturnType<typeof hold> | undefined;
  f.server.onWrite = () => { followUp = hold(f.server, 'GET /api/device-link/provider-shares'); };
  const reply = await f.inbound.handle(CONTROLLER, manage({ action: 'set-member', memberId: 'member-a', status: 'remove' }));
  assert.deepEqual(reply?.result, { ok: true });
  assert.equal(typeof reply?.respondedAt, 'number');
  await followUp!.entered.promise;
  await f.settle();
  assert.deepEqual(f.statuses(), [['member-a', 'paused']]);
  assert.deepEqual(f.lifecycle.guestAccess(peer), { denied: 'member-not-active' });
  assert.ok(f.guestAborts.some(list => list.includes(peer)));
  assert.deepEqual(f.notices, ['set-member']);
  assert.deepEqual(f.posts(), ['POST /api/device-link/provider-shares/members/member-a/remove']);
  followUp!.release.resolve();
});

test('a server error on an inbound member change settles nothing and sends no notification', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  f.guestAborts.length = 0;
  f.server.fail = 'POST /api/device-link/provider-shares/members/member-a/pause';
  await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action: 'set-member', memberId: 'member-a', status: 'pause' }))!);
  assert.deepEqual(f.statuses(), [['member-a', 'active']]);
  assert.ok('access' in f.lifecycle.guestAccess(peer));
  assert.deepEqual(f.guestAborts.flat(), []);
  assert.deepEqual(f.notices, []);
  assert.equal(f.posts().length, 1);
});

test('inbound approve needs the request on a complete roster before any server write', async t => {
  const f = setup(t);
  f.server.requests = false;
  await f.lifecycle.start();
  await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action: 'approve', requestId: 'request-a' }))!, code('NOT_FOUND'));
  f.server.requests = true;
  f.server.listFails = true;
  await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action: 'approve', requestId: 'request-a' }))!, code('DEVICE_LINK_NOT_CONNECTED'));
  assert.deepEqual(f.posts(), []);
  assert.deepEqual(f.notices, []);
  f.server.listFails = false;
  const reply = await f.inbound.handle(CONTROLLER, manage({ action: 'approve', requestId: 'request-a' }));
  assert.deepEqual(reply?.result, { ok: true });
  assert.equal(f.lifecycle.loaded()?.[0]?.requests.length, 0);
  assert.deepEqual(f.notices, ['approve']);
});

test('a hold that lands before the server write sends nothing from either entry', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  for (const send of [
    () => f.run({ action: 'set-member', memberId: 'member-a', status: 'pause' }),
    () => f.inbound.handle(CONTROLLER, manage({ action: 'set-member', memberId: 'member-a', status: 'pause' }))!,
  ]) {
    const reading = hold(f.server, 'GET /api/device-link/provider-shares');
    const pending = send();
    await reading.entered.promise;
    f.hold();
    reading.release.resolve();
    await assert.rejects(pending);
    f.server.hold = undefined;
    f.releaseHold();
    await f.lifecycle.refresh('boundary');
  }
  assert.deepEqual(f.posts(), []);
  assert.deepEqual(f.statuses(), [['member-a', 'active']]);
  assert.deepEqual(f.notices, []);
});

test('a note for a member who left and rejoined under the same id is refused and the notes file is untouched', async t => {
  let rejoin = async () => {};
  const f = setup(t, { notes: { set: async (memberId, note, check) => { await rejoin(); return providerShareMemberNotes.set(memberId, note, check); } } });
  await f.lifecycle.start();
  const notesFile = ownerScopedUserDataPath('provider-share-member-notes.json');
  rejoin = async () => {
    f.server.joinedAt = rejoined;
    await f.lifecycle.refresh('member');
  };
  await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action: 'set-member-note', memberId: 'member-a', note: 'Weekend laptop' }))!,
    code('PRECONDITION_FAILED', /membership changed/));
  assert.equal(fs.existsSync(notesFile), false);
  assert.deepEqual(f.notices, []);
  rejoin = async () => {};
  assert.deepEqual(await f.run({ action: 'set-member-note', memberId: 'member-a', note: 'Weekend laptop' }), { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(notesFile, 'utf8')).notes, { 'member-a': 'Weekend laptop' });
  f.server.listFails = true;
  await f.lifecycle.refresh('member').catch(() => undefined);
  await assert.rejects(f.run({ action: 'set-member-note', memberId: 'member-a', note: 'Office desktop' }), code('NOT_FOUND'));
  assert.deepEqual(JSON.parse(fs.readFileSync(notesFile, 'utf8')).notes, { 'member-a': 'Weekend laptop' });
});

test('withdrawing an approved reshare stops its runs only after the decision is saved', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  f.seedReshares({ [RECORD]: 'approved', [PENDING]: 'pending' });
  assert.deepEqual(await f.run({ action: 'reshare-decide', id: PENDING, decision: 'reject' }), { ok: true });
  assert.deepEqual(f.aborts, []);
  assert.deepEqual(await f.run({ action: 'reshare-decide', id: RECORD, decision: 'approve' }), { ok: true });
  assert.deepEqual(f.aborts, []);
  assert.deepEqual(await f.run({ action: 'reshare-decide', id: RECORD, decision: 'reject' }), { ok: true });
  await f.settle();
  assert.deepEqual(f.aborts, ['synthetic-relay-key-0000:rejected']);
  assert.equal(f.reshareState(PENDING), 'rejected');
});

test('a reshare decision that fails before it is saved stops nothing', async t => {
  let gone = false;
  const f = setup(t, { decide: async (id, decision, now, check) => {
    gone = true;
    return decideProviderShareReshare(id, decision, now, () => {
      if (gone) throw Object.assign(new Error('Active account changed'), { code: 'OWNER_CHANGED' });
      check();
    });
  } });
  await f.lifecycle.start();
  f.seedReshares({ [RECORD]: 'approved' });
  await assert.rejects(f.run({ action: 'reshare-decide', id: RECORD, decision: 'reject' }), code('OWNER_CHANGED'));
  await f.settle();
  assert.deepEqual(f.aborts, []);
  assert.equal(f.reshareState(RECORD), 'approved');
});

test('a reshare withdrawal saved just before a hold is delivered once, its runs stop, and it is not redone', async t => {
  let decided = 0;
  let holdAfter = false;
  const holder: { hold?: () => void } = {};
  const f = setup(t, { decide: async (...args) => {
    decided++;
    const result = await decideProviderShareReshare(...args);
    if (holdAfter) holder.hold?.();
    return result;
  } });
  holder.hold = () => f.hold();
  await f.lifecycle.start();
  f.seedReshares({ [RECORD]: 'approved' });
  holdAfter = true;
  assert.deepEqual(await f.run({ action: 'reshare-decide', id: RECORD, decision: 'reject' }), { ok: true });
  assert.equal(f.state.held, true);
  await f.settle();
  assert.deepEqual(f.aborts, ['synthetic-relay-key-0000:rejected']);
  assert.equal(decided, 1);
  f.releaseHold();
  assert.equal(f.reshareState(RECORD), 'rejected');
  assert.equal(decided, 1);
});

test('an inbound reshare withdrawal whose account switches after the save is refused, not redone, and still stops its runs', async t => {
  let decided = 0;
  const holder: { switch?: () => void; file?: string } = {};
  const f = setup(t, { decide: async (...args) => {
    decided++;
    const result = await decideProviderShareReshare(...args);
    holder.file = ownerScopedUserDataPath('provider-share-reshare.json');
    holder.switch?.();
    return result;
  } });
  await f.lifecycle.start();
  f.seedReshares({ [RECORD]: 'approved' });
  holder.switch = () => f.switchOwner();
  await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action: 'reshare-decide', id: RECORD, decision: 'reject' }))!,
    (error: { code?: string }) => error.code === 'PRECONDITION_FAILED' || error.code === 'OWNER_CHANGED');
  await f.settle();
  assert.equal(decided, 1);
  assert.equal(f.aborts.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(holder.file!, 'utf8')).records[0].state, 'rejected');
  assert.deepEqual(f.notices, []);
});

test('inbound create-link quiets only the new link while a local create-link clears the provider quiet window', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const until = Date.now() + 60_000;
  const windowsFile = ownerScopedUserDataPath('provider-share-approval-windows.json');
  fs.mkdirSync(path.dirname(windowsFile), { recursive: true });
  fs.writeFileSync(windowsFile, JSON.stringify({ quietUntil: { anthropic: until }, quietLinks: [{ providerId: 'anthropic', linkId: OLD_LINK, until }], watches: [] }));
  const reply = await f.inbound.handle(CONTROLLER, manage({ action: 'create-link', providerId: 'anthropic' }));
  assert.deepEqual(reply?.result, { link: 'https://share.example/' + 'A'.repeat(43), expiresAt: later, linkId: NEW_LINK });
  let saved = readProviderShareApprovalWindows();
  assert.deepEqual(saved?.quietUntil, { anthropic: until });
  assert.deepEqual(saved?.quietLinks?.map(item => item.linkId).sort(), [OLD_LINK, NEW_LINK]);
  assert.deepEqual(f.notices, ['create-link']);
  const created = await f.run({ action: 'create-link', providerId: 'anthropic' });
  assert.deepEqual(created, { link: 'https://share.example/' + 'A'.repeat(43), expiresAt: later, linkId: NEW_LINK });
  saved = readProviderShareApprovalWindows();
  assert.deepEqual(saved?.quietUntil, {});
  assert.deepEqual(saved?.quietLinks?.map(item => item.linkId).sort(), [OLD_LINK, NEW_LINK]);
  assert.deepEqual(f.posts(), ['POST create-link', 'POST create-link']);
});

test('inbound create-link without a server link id is refused and quiets nothing', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  f.server.linkId = false;
  await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action: 'create-link', providerId: 'anthropic' }))!, code('UNSUPPORTED_CAPABILITY'));
  assert.equal(fs.existsSync(ownerScopedUserDataPath('provider-share-approval-windows.json')), false);
  assert.deepEqual(f.notices, []);
});

test('inbound management takes only owner operations from a permitted same-account controller', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  assert.equal(f.inbound.handle(CONTROLLER, { action: 'manage-group', command: { action: 'list' } }), undefined);
  assert.equal(f.inbound.handle(CONTROLLER, { action: 'receive-share' }), undefined);
  for (const action of ['preview', 'send-request', 'withdraw', 'leave', 'insights', 'received', 'set-credential-consent']) {
    await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action }))!, code('PERMISSION_DENIED', /Only owner operations/));
  }
  await assert.rejects(f.inbound.handle(peer, manage({ action: 'owned' }))!, code('PERMISSION_DENIED'));
  f.state.remote = false;
  await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action: 'owned' }))!, code('PERMISSION_DENIED', /Remote control is off/));
  f.state.remote = true;
  await assert.rejects(f.inbound.handle('revoked-laptop-device', manage({ action: 'owned' }))!, code('PERMISSION_DENIED'));
  const reading = hold(f.server, 'GET /api/device-link/provider-shares');
  const pending = f.inbound.handle(CONTROLLER, manage({ action: 'set-member', memberId: 'member-a', status: 'pause' }))!;
  await reading.entered.promise;
  f.state.epoch++;
  reading.release.resolve();
  await assert.rejects(pending, code('PRECONDITION_FAILED', /ACCESS_REVOKED/));
  assert.deepEqual(f.posts(), []);
  assert.deepEqual(f.statuses(), [['member-a', 'active']]);
  assert.deepEqual(f.notices, []);
});

test('an inbound pause whose controller link drops after the server write is settled once and only the reply fails', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const writing = hold(f.server, 'POST /api/device-link/provider-shares/members/member-a/pause');
  const pending = f.inbound.handle(CONTROLLER, manage({ action: 'set-member', memberId: 'member-a', status: 'pause' }))!;
  await writing.entered.promise;
  f.state.epoch++;
  writing.release.resolve();
  await assert.rejects(pending, code('PRECONDITION_FAILED', /ACCESS_REVOKED/));
  await f.settle();
  assert.deepEqual(f.statuses(), [['member-a', 'paused']]);
  assert.deepEqual(f.lifecycle.guestAccess(peer), { denied: 'member-not-active' });
  assert.deepEqual(f.posts(), ['POST /api/device-link/provider-shares/members/member-a/pause']);
  assert.deepEqual(f.notices, ['set-member']);
});

test('the owned view sent to a remote controller is trimmed to ready, shares and the usage flag', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const reply = await f.inbound.handle(CONTROLLER, manage({ action: 'owned' }));
  assert.deepEqual(reply?.result, { ready: true, shares: [], includeUsage: false });
  assert.deepEqual(f.notices, []);
});

test('closing a local window cancels only its own note write while an inbound reshare decision completes', async t => {
  const blocker = gate();
  let block = false;
  const f = setup(t, { notes: { set: async (memberId, note, check) => {
    if (block) { blocker.enter(); await blocker.opened; }
    return providerShareMemberNotes.set(memberId, note, check);
  } } });
  await f.lifecycle.start();
  f.seedReshares({ [RECORD]: 'approved' });
  const doc = f.document('doc-closing');
  block = true;
  const pending = f.run({ action: 'set-member-note', memberId: 'member-a', note: 'Weekend laptop' }, doc);
  await blocker.entered;
  const reply = await f.inbound.handle(CONTROLLER, manage({ action: 'reshare-decide', id: RECORD, decision: 'reject' }));
  assert.deepEqual(reply?.result, { ok: true });
  assert.equal(f.reshareState(RECORD), 'rejected');
  doc.close();
  blocker.open();
  await assert.rejects(pending, code('PRECONDITION_FAILED'));
  assert.equal(fs.existsSync(ownerScopedUserDataPath('provider-share-member-notes.json')), false);
  assert.deepEqual(f.notices, ['reshare-decide']);
});

test('an inbound request that ends leaves a local write in flight untouched, and its reshare leaves provider group files alone', async t => {
  const blocker = gate();
  let block = false;
  const f = setup(t, { decide: async (...args) => {
    if (block) { blocker.enter(); await blocker.opened; }
    return decideProviderShareReshare(...args);
  } });
  await f.lifecycle.start();
  f.seedReshares({ [RECORD]: 'approved', [PENDING]: 'approved' });
  const prefs = ownerScopedUserDataPath('provider-group-prefs.json');
  const prefsBytes = JSON.stringify({ groups: [{ id: 'group-fixture', reshare: { cleanup: ['member-1'] } }] });
  fs.writeFileSync(prefs, prefsBytes);
  const before = fs.readdirSync(path.dirname(prefs)).sort();
  block = true;
  const pending = f.run({ action: 'reshare-decide', id: RECORD, decision: 'reject' });
  await blocker.entered;
  block = false;
  const reply = await f.inbound.handle(CONTROLLER, manage({ action: 'set-member-note', memberId: 'member-a', note: 'Office desktop' }));
  assert.deepEqual(reply?.result, { ok: true });
  blocker.open();
  assert.deepEqual(await pending, { ok: true });
  assert.equal(f.reshareState(RECORD), 'rejected');
  const inboundReply = await f.inbound.handle(CONTROLLER, manage({ action: 'reshare-decide', id: PENDING, decision: 'reject' }));
  assert.deepEqual(inboundReply?.result, { ok: true });
  await f.settle();
  assert.equal(fs.readFileSync(prefs, 'utf8'), prefsBytes);
  assert.deepEqual(fs.readdirSync(path.dirname(prefs)).sort(), [...new Set([...before, 'provider-share-member-notes.json'])].sort());
  assert.equal(f.aborts.length, 2);
  assert.deepEqual(f.notices, ['set-member-note', 'reshare-decide']);
});

const SERVER_WRITES: ReadonlyArray<Record<string, unknown>> = [
  { action: 'revoke-link', linkId: OLD_LINK },
  { action: 'approve', requestId: 'request-a' },
  { action: 'reject', requestId: 'request-a' },
  { action: 'set-member', memberId: 'member-a', status: 'pause' },
  { action: 'create-link', providerId: 'anthropic' },
];

for (const write of SERVER_WRITES) {
  test(`a handover that begins after prepare stops ${write.action} before its POST from both entries`, async t => {
    const f = setup(t);
    await f.lifecycle.start();
    for (const entry of ['local', 'inbound'] as const) {
      for (const timing of ['in progress', 'completed', 'refused'] as const) {
        const confirm = Promise.withResolvers<boolean>();
        let round: Promise<'handed' | 'refused'> | undefined;
        f.server.beforePost = async () => {
          if (timing === 'in progress') round = f.writer.handover({ confirmRetired: () => confirm.promise });
          else assert.equal(await f.writer.handover({ confirmRetired: () => timing === 'completed' }), timing === 'completed' ? 'handed' : 'refused');
        };
        const sent = entry === 'local' ? f.run(write) : f.inbound.handle(CONTROLLER, manage(write))!;
        await assert.rejects(sent, code('PRECONDITION_FAILED', /scope changed/), `${entry} ${timing}`);
        assert.equal(f.server.beforePost, undefined);
        if (round) {
          confirm.resolve(true);
          assert.equal(await round, 'handed');
        }
        if (timing === 'refused') assert.equal(await f.writer.handover({ confirmRetired: () => true }), 'handed');
      }
    }
    assert.equal(f.writer.state().phase, 'open');
    assert.deepEqual(f.posts(), []);
    assert.deepEqual(f.statuses(), [['member-a', 'active']]);
    assert.equal(f.lifecycle.loaded()?.[0]?.requests.length, 1);
    assert.equal(fs.existsSync(ownerScopedUserDataPath('provider-share-approval-windows.json')), false);
    assert.deepEqual(f.notices, []);
  });
}

test('a request that arrives while a handover is still blocked is refused before any POST and goes through once it completes', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const confirm = Promise.withResolvers<boolean>();
  const round = f.writer.handover({ confirmRetired: () => confirm.promise });
  assert.equal(f.writer.state().phase, 'blocked');
  await assert.rejects(f.run({ action: 'set-member', memberId: 'member-a', status: 'pause' }), code('PRECONDITION_FAILED', /scope changed/));
  await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action: 'approve', requestId: 'request-a' }))!, code('PRECONDITION_FAILED', /scope changed/));
  assert.deepEqual(f.posts(), []);
  confirm.resolve(true);
  assert.equal(await round, 'handed');
  assert.deepEqual(await f.run({ action: 'set-member', memberId: 'member-a', status: 'pause' }), { ok: true });
  assert.deepEqual((await f.inbound.handle(CONTROLLER, manage({ action: 'approve', requestId: 'request-a' })))?.result, { ok: true });
  assert.deepEqual(f.posts(), [
    'POST /api/device-link/provider-shares/members/member-a/pause',
    'POST /api/device-link/provider-shares/requests/request-a/approve',
  ]);
  assert.deepEqual(f.statuses(), [['member-a', 'paused']]);
  assert.deepEqual(f.notices, ['approve']);
});

test('a refused handover leaves the writer blocked and neither entry sends anything', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  assert.equal(await f.writer.handover({ confirmRetired: () => false }), 'refused');
  assert.equal(f.writer.state().phase, 'blocked');
  await assert.rejects(f.run({ action: 'revoke-link', linkId: OLD_LINK }), code('PRECONDITION_FAILED', /scope changed/));
  await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action: 'set-member', memberId: 'member-a', status: 'remove' }))!,
    code('PRECONDITION_FAILED', /scope changed/));
  await assert.rejects(f.inbound.handle(CONTROLLER, manage({ action: 'create-link', providerId: 'anthropic' }))!, code('PRECONDITION_FAILED', /scope changed/));
  assert.deepEqual(f.posts(), []);
  assert.deepEqual(f.statuses(), [['member-a', 'active']]);
  assert.deepEqual(f.notices, []);
});

test('a handover that lands after the POST went out is not redone: the server reply is settled and the receipt is refused', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  f.guestAborts.length = 0;
  f.server.reply = 'paused';
  const removing = hold(f.server, 'POST /api/device-link/provider-shares/members/member-a/remove');
  const local = f.run({ action: 'set-member', memberId: 'member-a', status: 'remove' });
  await removing.entered.promise;
  assert.equal(await f.writer.handover({ confirmRetired: () => true }), 'handed');
  removing.release.resolve();
  await assert.rejects(local, code('PRECONDITION_FAILED', /scope changed/));
  await f.settle();
  assert.deepEqual(f.statuses(), [['member-a', 'paused']]);
  assert.ok(f.guestAborts.some(list => list.includes(peer)));
  f.server.hold = undefined;
  const approving = hold(f.server, 'POST /api/device-link/provider-shares/requests/request-a/approve');
  const inbound = f.inbound.handle(CONTROLLER, manage({ action: 'approve', requestId: 'request-a' }))!;
  await approving.entered.promise;
  assert.equal(await f.writer.handover({ confirmRetired: () => true }), 'handed');
  approving.release.resolve();
  await assert.rejects(inbound, code('PRECONDITION_FAILED', /scope changed/));
  await f.settle();
  assert.equal(f.lifecycle.loaded()?.[0]?.requests.length, 0);
  assert.deepEqual(f.posts(), [
    'POST /api/device-link/provider-shares/members/member-a/remove',
    'POST /api/device-link/provider-shares/requests/request-a/approve',
  ]);
  assert.deepEqual(f.notices, []);
});

test('an inbound create-link with a padded provider id quiets the new link under the id it was created for', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const reply = await f.inbound.handle(CONTROLLER, manage({ action: 'create-link', providerId: '  anthropic  ' }));
  assert.equal((reply?.result as { linkId?: string }).linkId, NEW_LINK);
  assert.deepEqual(readProviderShareApprovalWindows()?.quietLinks?.map(item => [item.providerId, item.linkId]), [['anthropic', NEW_LINK]]);
  const request = (requestId: string, linkId?: string) => ({
    ...person, requestId, pairingCode: '1234', createdAt: joined, expiresAt: later, ...(linkId ? { linkId } : {}),
  });
  const events = createShareEvents({
    generation: () => 'generation-1', ownerStamp: getActiveDataOwnerPushStamp,
    owned: () => [{ shareId: 'share-a', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: deviceId, createdAt: joined,
      members: [], requests: [request('request-link', NEW_LINK), request('request-plain')] }],
    received: () => null, onOwnedChanged: () => () => undefined, onReceivedChanged: () => () => undefined,
    windows: readProviderShareApprovalWindows, publish() {}, now: Date.now, epoch: 'epoch-1',
  });
  events.start();
  t.after(() => events.stop());
  assert.deepEqual(events.quietRequestIds(), ['request-link']);
  assert.deepEqual(f.notices, ['create-link']);
});

test('a handover that lands after a create-link POST refuses the reply, quiets nothing, and a later create-link works', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const until = Date.now() + 60_000;
  const windowsFile = ownerScopedUserDataPath('provider-share-approval-windows.json');
  fs.mkdirSync(path.dirname(windowsFile), { recursive: true });
  fs.writeFileSync(windowsFile, JSON.stringify({ quietUntil: { anthropic: until }, watches: [] }));
  const original = fs.readFileSync(windowsFile, 'utf8');
  for (const send of [
    () => f.run({ action: 'create-link', providerId: 'anthropic' }),
    () => f.inbound.handle(CONTROLLER, manage({ action: 'create-link', providerId: 'anthropic' }))!,
  ]) {
    f.server.afterPost = async () => { assert.equal(await f.writer.handover({ confirmRetired: () => true }), 'handed'); };
    await assert.rejects(send(), code('PRECONDITION_FAILED', /scope changed/));
    assert.equal(f.server.afterPost, undefined);
  }
  assert.equal(fs.readFileSync(windowsFile, 'utf8'), original);
  assert.deepEqual(f.posts(), ['POST create-link', 'POST create-link']);
  assert.deepEqual(f.notices, []);
  assert.deepEqual((await f.inbound.handle(CONTROLLER, manage({ action: 'create-link', providerId: 'anthropic' })))?.result,
    { link: 'https://share.example/' + 'A'.repeat(43), expiresAt: later, linkId: NEW_LINK });
  assert.deepEqual(readProviderShareApprovalWindows()?.quietLinks?.map(item => item.linkId), [NEW_LINK]);
  assert.deepEqual(f.notices, ['create-link']);
});

function recordViews(t: TestContext, f: ReturnType<typeof setup>) {
  const opened: ShareGateView[] = [];
  const used = new Map<string, ShareGateView[]>();
  const openView = f.writer.openView;
  const transact = f.writer.transact;
  t.mock.method(f.writer, 'openView', () => {
    const view = openView.call(f.writer);
    opened.push(view);
    return view;
  });
  t.mock.method(f.writer, 'transact', ((file, work, options) => {
    if (options?.view) used.set(file, [...used.get(file) ?? [], options.view]);
    return transact.call(f.writer, file, work, options);
  }) as typeof transact);
  return { opened, used };
}

test('a gated command reads the view its own document opened and transacts with, and two documents in flight each read their own', async t => {
  const both = Promise.withResolvers<void>();
  let inside = 0;
  const read: Record<string, ShareGateView> = {};
  const arrive = async (key: string) => {
    read[key] = f.b10.gate.requestView();
    if (++inside === 2) both.resolve();
    await both.promise;
    assert.equal(f.b10.gate.requestView(), read[key]);
  };
  const f = setup(t, {
    notes: { set: async (memberId, note, check) => { await arrive('note'); return providerShareMemberNotes.set(memberId, note, check); } },
    decide: async (id, decision, now, assertCurrent) => { await arrive('reshare'); return decideProviderShareReshare(id, decision, now, assertCurrent); },
  });
  await f.lifecycle.start();
  f.seedReshares({ [PENDING]: 'pending' });
  const views = recordViews(t, f);
  const first = f.document('doc-first');
  const second = f.document('doc-second');
  assert.deepEqual(await Promise.all([
    f.run({ action: 'set-member-note', memberId: 'member-a', note: 'Weekend laptop' }, first),
    f.run({ action: 'reshare-decide', id: PENDING, decision: 'reject' }, second),
  ]), [{ ok: true }, { ok: true }]);
  assert.equal(views.opened.length, 2);
  assert.notEqual(read.note, read.reshare);
  assert.equal(read.note, views.opened[0]);
  assert.equal(read.reshare, views.opened[1]);
  assert.deepEqual(views.used.get(ownerScopedUserDataPath('provider-share-member-notes.json')), [read.note]);
  assert.deepEqual(views.used.get(f.reshareFile()), [read.reshare]);
  assert.equal(f.reshareState(PENDING), 'rejected');
  assert.equal(read.note!.isOpen() && read.reshare!.isOpen(), true);
});

test('requestView is refused outside a gated command, after its document closes and after the writer hands over', async t => {
  let during: (() => Promise<void>) | undefined;
  const f = setup(t, { notes: { set: async (memberId, note, check) => { await during?.(); return providerShareMemberNotes.set(memberId, note, check); } } });
  await f.lifecycle.start();
  const refused = code('PRECONDITION_FAILED');
  assert.throws(() => f.b10.gate.requestView(), code('PRECONDITION_FAILED', /owner write gate/));
  const notesFile = ownerScopedUserDataPath('provider-share-member-notes.json');
  const closing = f.document('doc-closing');
  during = async () => {
    const view = f.b10.gate.requestView();
    closing.close();
    assert.equal(view.isOpen(), false);
    assert.throws(() => f.b10.gate.requestView(), refused);
    await assert.rejects(f.writer.transact<void>(f.reshareFile(), async tx => { tx.check(); tx.committed(undefined); }, { view }), refused);
  };
  await assert.rejects(f.run({ action: 'set-member-note', memberId: 'member-a', note: 'Weekend laptop' }, closing), refused);
  assert.equal(fs.existsSync(notesFile), false);
  assert.equal(fs.existsSync(f.reshareFile()), false);
  during = undefined;
  let before: ShareGateView | undefined;
  f.server.beforePost = async () => {
    before = f.b10.gate.requestView();
    assert.equal(await f.writer.handover({ confirmRetired: () => true }), 'handed');
    assert.equal(before.isOpen(), true);
    assert.throws(() => f.b10.gate.requestView(), refused);
  };
  await assert.rejects(f.run({ action: 'set-member', memberId: 'member-a', status: 'pause' }), code('PRECONDITION_FAILED', /scope changed/));
  assert.equal(f.server.beforePost, undefined);
  assert.deepEqual(f.posts(), []);
  assert.throws(() => f.b10.gate.requestView(), refused);
  let after: ShareGateView | undefined;
  during = async () => { after = f.b10.gate.requestView(); };
  assert.deepEqual(await f.run({ action: 'set-member-note', memberId: 'member-a', note: 'Weekend laptop' }), { ok: true });
  assert.equal(after, before);
  assert.deepEqual(JSON.parse(fs.readFileSync(notesFile, 'utf8')).notes, { 'member-a': 'Weekend laptop' });
});

test('an inbound request reads the same view inbound() opened for it, separate from local documents and released when it ends', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const attached: ShareGateView[] = [];
  const inbound = f.b10.gate.inbound;
  t.mock.method(f.b10.gate, 'inbound', (registration: DocumentRegistration) => {
    const doc = inbound(registration);
    attached.push(doc.view);
    return doc;
  });
  const read: ShareGateView[] = [];
  const capture = () => { f.server.beforePost = () => { read.push(f.b10.gate.requestView()); }; };
  capture();
  assert.deepEqual((await f.inbound.handle(CONTROLLER, manage({ action: 'set-member', memberId: 'member-a', status: 'pause' })))?.result, { ok: true });
  capture();
  assert.deepEqual((await f.inbound.handle(CONTROLLER, manage({ action: 'set-member', memberId: 'member-a', status: 'resume' })))?.result, { ok: true });
  capture();
  assert.deepEqual(await f.run({ action: 'set-member', memberId: 'member-a', status: 'pause' }), { ok: true });
  assert.equal(attached.length, 2);
  assert.equal(read.length, 3);
  assert.equal(read[0], attached[0]);
  assert.equal(read[1], attached[1]);
  assert.notEqual(read[0], read[1]);
  assert.ok(!attached.includes(read[2]!));
  assert.deepEqual(attached.map(view => view.isOpen()), [false, false]);
  assert.equal(read[2]!.isOpen(), true);
});

test('the gated owner handle passes every method and argument through, including the active duration and the usage reader', async t => {
  const calls: unknown[][] = [];
  const reader = { preload: async () => undefined } as unknown as ShareUsageReader;
  const writeCheck = () => undefined;
  const commit = () => ({ memberId: 'member-a' }) as unknown as ReturnType<ReturnType<ShareOwnerHandle['captureMemberCommit']>>;
  const live: ShareOwnerHandle = {
    running: () => { calls.push(['running']); return true; },
    refresh: async reason => { calls.push(['refresh', reason]); },
    complete: () => { calls.push(['complete']); return null; },
    captureMemberWrite: (memberId, providerId) => { calls.push(['captureMemberWrite', memberId, providerId]); return writeCheck; },
    captureMemberCommit: (memberId, route) => { calls.push(['captureMemberCommit', memberId, route]); return commit; },
    markActive: durationMs => { calls.push(['markActive', durationMs]); },
    usage: () => { calls.push(['usage']); return reader; },
    applyLinkRevocation: linkId => { calls.push(['applyLinkRevocation', linkId]); },
    applyRequestDecision: requestId => { calls.push(['applyRequestDecision', requestId]); },
    applyMemberChange: (memberId, status, proof) => { calls.push(['applyMemberChange', memberId, status, proof]); },
  };
  let wrapped: ShareOwnerHandle | null = null;
  const proof = commit();
  const f = setup(t, { notes: { set: async (memberId, note, check) => {
    wrapped = f.b10.gate.lifecycle({ owner: () => live }).owner();
    assert.ok(wrapped && wrapped !== live);
    assert.equal(wrapped.running(), true);
    await wrapped.refresh('member');
    assert.equal(wrapped.complete(), null);
    assert.equal(wrapped.captureMemberWrite('member-a', 'anthropic'), writeCheck);
    assert.equal(wrapped.captureMemberCommit('member-a', null), commit);
    wrapped.markActive(90_000);
    wrapped.markActive();
    assert.equal(wrapped.usage(), reader);
    await assert.rejects(f.b10.gate.abortRuns!(() => false, 'before-settlement'), code('PRECONDITION_FAILED', /after the decision is saved/));
    wrapped.applyLinkRevocation(OLD_LINK);
    await f.b10.gate.abortRuns!(() => false, 'after-settlement');
    wrapped.applyRequestDecision('request-a');
    wrapped.applyMemberChange('member-a', 'paused', proof);
    return providerShareMemberNotes.set(memberId, note, check);
  } } });
  await f.lifecycle.start();
  assert.equal(f.b10.gate.lifecycle({ owner: () => live }).owner(), live);
  assert.deepEqual(await f.run({ action: 'set-member-note', memberId: 'member-a', note: 'Weekend laptop' }), { ok: true });
  assert.ok(wrapped);
  assert.deepEqual(calls, [
    ['running'], ['refresh', 'member'], ['complete'], ['captureMemberWrite', 'member-a', 'anthropic'], ['captureMemberCommit', 'member-a', null],
    ['markActive', 90_000], ['markActive', undefined], ['usage'],
    ['applyLinkRevocation', OLD_LINK], ['applyRequestDecision', 'request-a'], ['applyMemberChange', 'member-a', 'paused', proof],
  ]);
  assert.deepEqual(f.aborts, ['after-settlement:missing']);
});

test('work a gated command leaves running after it ends cannot read its view, write through it or get a wrapped owner handle', async t => {
  const finished = Promise.withResolvers<void>();
  const late = Promise.withResolvers<{ view: unknown; note: unknown; owner: unknown; abort: unknown }>();
  const live = { running: () => true } as unknown as ShareOwnerHandle;
  const caught = async (run: () => unknown) => { try { return await run(); } catch (error) { return error; } };
  const f = setup(t, { notes: { set: async (memberId, note, check) => {
    setTimeout(async () => {
      await finished.promise;
      late.resolve({
        view: await caught(() => f.b10.gate.requestView()),
        note: await caught(() => f.b10.gate.memberNotes.set('member-a', 'Late note', () => undefined)),
        owner: f.b10.gate.lifecycle({ owner: () => live }).owner(),
        abort: await caught(() => f.b10.gate.abortRuns!(() => true, 'late')),
      });
    }, 0);
    return providerShareMemberNotes.set(memberId, note, check);
  } } });
  await f.lifecycle.start();
  assert.deepEqual(await f.run({ action: 'set-member-note', memberId: 'member-a', note: 'Weekend laptop' }), { ok: true });
  finished.resolve();
  const after = await late.promise;
  assert.ok(code('PRECONDITION_FAILED', /owner write gate/)(after.view as { code?: string }));
  assert.ok(code('PRECONDITION_FAILED', /owner write gate/)(after.note as { code?: string }));
  assert.ok(code('PRECONDITION_FAILED', /after the decision is saved/)(after.abort as { code?: string }));
  assert.equal(after.owner, live);
  assert.deepEqual(f.aborts, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(ownerScopedUserDataPath('provider-share-member-notes.json'), 'utf8')).notes, { 'member-a': 'Weekend laptop' });
});
