import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION } from '@cindy/device-link';
import { startHostEventBridge } from '../../../desktop/src/main/host-delegation.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.js';
import { createCompanionCloudState } from '../../../desktop/src/main/companion-cloud/state.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import type { CompanionCloudSnapshot, CompanionRestoreReport, CompanionTranscriptPage } from '../../../desktop/src/shared/companionCloud.js';
import type { DeviceLinkDeviceView } from '../../../desktop/src/shared/deviceLinkIpc.js';
import { readHostCompanionDirectory } from '../agent/companion-directory.js';
import { createHostServerApi } from '../server-api.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createCompanionAttachmentStage, createHostCompanionMedia } from '../agent/companion-media.js';
import { createHostCompanionAuthority, startHostCompanionRuntime } from '../agent/companion-runtime.js';
import { holdError } from '../agent/profile-hold.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { createEventHub } from '../events.mjs';
import { createHostServer } from '../server.mjs';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import { createHostCompanionCloudReadPort } from './companion-cloud.js';

const instanceId = 'companion-read-fixture';
const token = 'loopback-fake-token';
const owner = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
const knownRoom = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const newRoom = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb';
const media = 'aaaaaaaa-bbbb-4aaa-abbb-aaaaaaaaaaaa';
const clearPreferenceKey = 'companion.session-clear.v1';
const clearPreferenceRequest = `GET /preferences?key=${clearPreferenceKey}`;
const messageCreatedAt = '2026-01-01T00:00:00Z';
const newestMessageCreatedAt = '2026-01-02T00:00:00Z';
const known = { id: 'known-actor', externalId: 'known', name: 'Known', kind: 'bot', homeDeviceId: 'remote-home' };
const cold = { id: 'cold-actor', externalId: 'cold', name: 'Cold', kind: 'bot', homeDeviceId: 'remote-home' };

function latch(t: TestContext) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  return { entered: entered.promise, release: release.resolve, async wait() { entered.resolve(); await release.promise; } };
}

async function fixture(context: TestContext, options: { empty?: boolean; directory?: boolean; extraRooms?: number; messageCount?: number; laterMessage?: boolean;
  lastRestore?: { home: 'local' | 'remote-home'; report: CompanionRestoreReport };
} = {}, writes?: 'take-over' | 'repair' | 'remote') {
  const t = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-read-test-'));
  const stateFile = path.join(profile, 'state.json');
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const state = createCompanionCloudState({ filePath: stateFile });
  let localRepairWrites = 0;
  let remoteWrites = 0;
  let peerAllowed = true;
  let pauseLocalWrite: (() => Promise<void>) | undefined;
  let dropRemoteReply = false;
  const remoteActor = { ...known, homeDeviceId: options.lastRestore?.home ?? (writes === 'repair' ? 'local' : known.homeDeviceId) };
  state.update(known.externalId, known.id, entry => {
    entry.roomId = knownRoom;
    entry.arrivalNotices = ['permissions'];
    if (options.lastRestore) entry.restoreReport = options.lastRestore.report;
  });
  const extra = Array.from({ length: options.extraRooms ?? 0 }, (_, index) => ({
    ...cold, id: 'extra-actor-' + index, externalId: 'extra-bot-' + index,
    roomId: index.toString(16).padStart(32, '0'),
  }));
  if (extra.length) {
    const initial = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    for (const actor of extra) initial.bots[actor.externalId] = { actorId: actor.id, roomId: actor.roomId, prefs: {} };
    fs.writeFileSync(stateFile, JSON.stringify(initial));
  }
  let activeOwner = owner;
  let db = { client: {} as DbClient, clientEpoch: 1, userId: owner.dataOwnerId };
  let held = false;
  let enabled = true;
  let proofFresh = true;
  let actors: Array<typeof remoteActor & { disabled?: boolean }> = [remoteActor, { ...cold }];
  let messageStatus = 200;
  let clearPreferenceStatus = 200;
  let clearedAtMs: number | undefined;
  let mediaStatus = 200;
  let deviceError: string | undefined;
  let renewals = 0;
  let invalidations = 0;
  let holdGeneration = 0;
  let pauseDispatch: { method?: string; wait(): Promise<void> } | undefined;
  let pauseRoomReply: (() => Promise<void>) | undefined;
  let pauseMessageReply: (() => Promise<void>) | undefined;
  let pauseFinalReply: (() => Promise<void>) | undefined;
  let roomCount = 0;
  const cloudTraffic: string[] = [];
  const probes: string[] = [];
  const messageCount = options.messageCount ?? 1;
  const messages = Array.from({ length: messageCount }, (_, index) => ({
    id: index === 0 ? 'message' : `message-${index + 1}`, seq: String(index + 1), authorId: known.id,
    createdAt: options.laterMessage && index === messageCount - 1 ? newestMessageCreatedAt : messageCreatedAt,
    content: [{ type: 'text', text: 'earlier message' }],
  })).reverse();
  const cloud = createServer(async (req, res) => {
    const lane = `${req.method} ${req.url}`;
    cloudTraffic.push(lane);
    let status = 200;
    let body: unknown;
    if (req.url === '/api/device-link/devices') {
      status = deviceError ? 401 : 200;
      body = deviceError ? { error: { code: deviceError } } : { devices: [] };
    } else if (req.method === 'POST' && req.url === '/conversations') {
      for await (const _chunk of req) { }
      roomCount++;
      const release = pauseRoomReply;
      pauseRoomReply = undefined;
      await release?.();
      body = { id: newRoom };
    } else if (req.method === 'PATCH' && req.url === `/actors/${known.id}`) {
      for await (const _chunk of req) { }
      if (dropRemoteReply) { res.destroy(); return; }
      body = {};
    } else if (req.url === '/signed-file') {
      res.end('cloud file');
      return;
    } else if (req.url === `/conversations/${knownRoom}/media/${media}`) {
      status = mediaStatus;
      body = status === 200
        ? { url: 'https://fixture.invalid/signed-file', size: 10, type: 'text/plain', name: '../note.txt' } : {};
    } else if (req.url?.includes('/messages?')) {
      status = messageStatus;
      const release = pauseMessageReply;
      pauseMessageReply = undefined;
      await release?.();
      const query = new URL(req.url, 'http://127.0.0.1').searchParams;
      const before = Number(query.get('before') ?? Infinity);
      body = status === 200 ? messages.filter(message => Number(message.seq) < before).slice(0, Number(query.get('limit') ?? 100)) : {};
    } else if (lane === clearPreferenceRequest) {
      status = clearPreferenceStatus;
      body = req.headers['x-chat-actor'] === known.id && clearedAtMs !== undefined
        ? [{ key: clearPreferenceKey, revision: 1, value: { clearedAtMs } }]
        : [];
    } else if (req.url?.startsWith('/preferences?')) {
      const key = new URL(req.url, 'http://127.0.0.1').searchParams.get('key');
      body = req.headers['x-chat-actor'] === known.id ? [{ key, revision: 1, value: writes
        ? { name: 'Known', description: '', soul: writes === 'repair' ? 'x'.repeat(12001) : '', systemPrompt: '', user: '' }
        : { templateId: 'cindy' } }] : [];
    } else {
      status = 404;
      body = {};
    }
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  cloud.listen(0, '127.0.0.1');
  await once(cloud, 'listening');
  t.after(() => { cloud.close(); cloud.closeAllConnections(); });
  const cloudBase = 'http://127.0.0.1:' + (cloud.address() as AddressInfo).port;
  const homes = createCompanionHomeRegistry();
  configureUserDataDir(profile);
  const serverApi = createHostServerApi({ token: () => token, locale: () => 'zh-CN',
    refresh: async () => { renewals++; return false; }, invalidate: async () => { invalidations++; } });
  const attachmentStage = createCompanionAttachmentStage();
  t.after(attachmentStage.dispose);
  const devices = [{ deviceId: 'remote-home', name: 'Office', online: true, remoteControlEnabled: true }, {
    deviceId: 'local', name: 'Laptop', online: true, remoteControlEnabled: true, isSelf: true,
  }] as DeviceLinkDeviceView[];
  const access = {
    assertWrite: () => runtime.assertActionAccess(),
    trackReply: (check: () => void) => runtime.trackActionReply(check),
  };
  const authority = createHostCompanionAuthority();
  const runtime: ReturnType<typeof startHostCompanionRuntime> = startHostCompanionRuntime({
    entry: {
      async readRegistry() {
        return { enabled, companionStore: false, directRoomClaim: false, humanActorId: 'human',
          registeredActors: enabled && !options.empty ? [...actors, ...extra] : [], actors: new Map(), assertCurrent() {}, ageMs: () => 0, isFresh: () => proofFresh };
      },
      invalidate() {}, setIdentityBlocked() {},
      collection: { id: 'teammates', resourceKind: 'bot', title: 'Teammates', placement: 'home-scope' },
      list: async () => ({ collectionId: 'teammates', revision: '', items: [] }),
      verifyLocalHome: async () => null,
      invokeSettingsAction: async () => assert.fail('read invoked settings action'),
      dispose() {},
    },
    endpoint: cloudBase, selfDeviceId: 'local', readAuthority: authority, current: () => activeOwner === owner,
    async request<T>(route: string, signal: AbortSignal, method = 'GET', body?: unknown, _actor?: string,
      assertCurrent?: () => void, readOnly?: boolean, _prepare?: () => Promise<void> | void, beforeDispatch?: () => void) {
      assertCurrent?.();
      assert.equal(readOnly, true, 'explicit reads must not refresh account credentials');
      const pause = pauseDispatch;
      if (pause && (pause.method === undefined || pause.method === method)) {
        pauseDispatch = undefined;
        await pause.wait();
      }
      beforeDispatch?.();
      const result = await fetch(cloudBase + route, {
        method, signal, headers: { 'content-type': 'application/json', ...(_actor && { 'x-chat-actor': _actor }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      if (!result.ok) throw new ChatResponseError('NOT_FOUND', result.status);
      return await result.json() as T;
    },
    token: () => null, refreshToken: async () => assert.fail('read refreshed authentication'),
    openSocket: async () => assert.fail('read opened a cloud socket'),
    readProfiles: async () => writes === 'repair' ? [{ id: known.externalId, status: 'active' }] : [],
    host: {
      homes, openState: (_endpoint, _actor, current) => createCompanionCloudState({ filePath: stateFile, current, repairOnRead: false }),
      listDevices: async () => options.directory
        ? (await readHostCompanionDirectory(serverApi, cloudBase)).map(device => ({ ...device, controlEnabled: true }))
        : devices,
      ...(writes && { materializer: {
        async readProfile() { return writes === 'repair' ? { status: 'active' as const, displayName: 'Known', description: '' } : null; },
        async backupProfileSource() {},
        createProfile: async () => assert.fail('fixture unexpectedly creates a profile'),
        updateProfile: async () => assert.fail('fixture unexpectedly replaces a profile'),
        writeSystemPrompt: async () => assert.fail('fixture unexpectedly writes a prompt'),
        readMemory: async () => null,
        restoreMemory: async () => assert.fail('fixture unexpectedly restores a memory'),
        removeMemory: async () => assert.fail('fixture unexpectedly removes a memory'),
        readSkill: async () => null,
        saveSkill: async () => assert.fail('fixture unexpectedly writes a skill'),
        removeSkill: async () => assert.fail('fixture unexpectedly removes a skill'),
        ensureCanonicalSession: async () => assert.fail('fixture unexpectedly creates a task'),
        insertHistory: async () => assert.fail('fixture unexpectedly inserts history'),
        localMessageTimes: async () => [],
        rebuildContext: async () => assert.fail('fixture unexpectedly rebuilds context'),
      } }),
      ...(writes === 'repair' && {
        async repairProfileSources(_botId: string, _fields: unknown, _values: unknown, fence: { assertCurrent(): void }) {
          await pauseLocalWrite?.();
          fence.assertCurrent();
          localRepairWrites++;
        },
      }),
      canonicalSession: async () => null, rowsAfter: async () => [], latestRows: async () => [],
      readValues: async () => [], deliverToCanonical: async () => assert.fail('read delivered a message'),
      homeLink: {
        async version(id) { probes.push(`version:${id}`); return COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION; },
        async targets(id, botId) {
          probes.push(`targets:${id}:${botId}`);
          return [{ deviceId: 'local', name: 'Laptop', online: true }];
        },
        ...(writes === 'remote' && {
          async handOver() {
            const check = () => { if (!peerAllowed) throw new Error('authorization expired'); };
            access.trackReply(check);
            access.assertWrite();
            remoteWrites++;
            check();
            return dropRemoteReply ? { ok: false as const, code: 'REMOTE_RESULT_UNKNOWN' as const } : { ok: true as const };
          },
        }),
      },
    },
    media: (api, current) => createHostCompanionMedia(api, current, cloudBase, (url, init) => {
      assert.equal(url, 'https://fixture.invalid/signed-file');
      return fetch(cloudBase + '/signed-file', init);
    }, attachmentStage),
    deliverClaimed: async () => assert.fail('read claimed room work'), readDelivery: async () => false,
    changed() {}, accountPreferenceChanged() {}, peerInboxChanged() {}, accountChangesResumed() {}, log: { warn() {} },
  });
  t.after(() => runtime.dispose(true));
  await runtime.refresh();
  let source: import('../agent/companion-runtime.js').HostCompanionReadSource | null = runtime;
  const assertWritable = () => { if (held) throw holdError('Fixture profile held'); };
  const port = createHostCompanionCloudReadPort({
    runtime: () => source, readAuthority: () => authority, captureWriteReplyScope: () => captureReplyIdentity(() => authority.capabilityRevision),
    readOwner: () => activeOwner, readDb: () => db, holdGeneration: () => holdGeneration, assertWritable,
  });
  const assembly = testAssemblyContext({ profileDir: profile, assertWritable, companionCloudReads: () => port });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)['companion-cloud'];
  assert.ok(bindings);
  const route = createSkillhubHostIpcRoute({
    instanceId, entries: HOST_IPC_FAMILIES['companion-cloud'], bindings,
    readOwnerStamp: () => activeOwner, captureReplyScope: createHostReplyScopes(assembly), assertWritable,
  });
  const auth = () => ({ ...activeOwner, canEnterApp: true });
  const events = createEventHub();
  const server = createHostServer({
    token, instanceId, isOwnerReady: () => true, events, getAuthState: auth, readSessionOwnerStamp: () => activeOwner,
    ipcRoute: {
      ...route,
      async handle(request: Parameters<typeof route.handle>[0]) {
        const result = await route.handle(request);
        const pause = pauseFinalReply;
        pauseFinalReply = undefined;
        await pause?.();
        return result;
      },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const replies: number[] = [];
  const proxy = createHostIpcProxy({
    baseUrl, instanceId, token, readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {},
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (String(url).startsWith(baseUrl + hostIpcPath('maker:companion-cloud:'))) replies.push(response.status);
      return response;
    },
  });
  return {
    cloudTraffic, probes, replies, events, baseUrl, auth,
    fillAttachmentStage() {
      for (let index = 0; index < 64; index++) {
        attachmentStage.persistForegroundFile(knownRoom, 'filler-' + index, 'filler.txt', 'text/plain', Buffer.from('x'), () => {});
      }
    },
    request: (suffix: string, ...args: unknown[]) => proxy.invoke(findHostIpcEntry('maker:companion-cloud:' + suffix)!, args),
    bytes: () => fs.readFileSync(stateFile, 'utf8'),
    fingerprint: () => fs.readdirSync(profile, { recursive: true, encoding: 'utf8' }).sort().map(file =>
      [file, fs.readFileSync(path.join(profile, file)).toString('base64')]),
    expireProof() { proofFresh = false; },
    async changeActor(change: 'disable' | 'replace' | 'remove' | 'unrelated') {
      switch (change) {
        case 'disable': actors = [{ ...remoteActor, disabled: true }, { ...cold }]; break;
        case 'replace': actors = [{ ...remoteActor, id: 'replacement-actor' }, { ...cold }]; break;
        case 'remove': actors = [{ ...cold }]; break;
        case 'unrelated': actors = [remoteActor, { ...cold, id: 'new-unrelated-actor' }]; break;
      }
      await runtime.refresh();
    },
    hold() { held = true; holdGeneration++; },
    holdAndDispose() {
      held = true;
      const generation = ++holdGeneration;
      source = runtime.captureHeldCloudReads(() => held && holdGeneration === generation && activeOwner === owner);
      runtime.dispose(true);
    },
    async disableCloud() { enabled = false; await runtime.refresh(); },
    refresh: runtime.refresh,
    async moveOther() { actors = [remoteActor, { ...cold, homeDeviceId: 'other-home' }]; await runtime.refresh(); },
    setMessageStatus(status: number) { messageStatus = status; },
    setClearPreferenceStatus(status: number) { clearPreferenceStatus = status; },
    setClearedAt(value: number) { clearedAtMs = value; },
    setMediaStatus(status: number) { mediaStatus = status; },
    pendingProofs: () => authority.rooms.size,
    setDeviceError(code?: string) { deviceError = code; },
    directoryEffects: () => [renewals, invalidations],
    clearNotice() {
      createCompanionCloudState({ filePath: stateFile }).update(known.externalId, known.id, entry => { delete entry.arrivalNotices; });
    },
    changeOwnerGeneration() { activeOwner = { ...owner, ownerGeneration: 2 }; },
    changeDb() { db = { ...db, clientEpoch: db.clientEpoch + 1 }; },
    changeOwner() { activeOwner = { dataOwnerId: 'fixture-other', ownerGeneration: 2 }; },
    roomCount: () => roomCount,
    localRepairWrites: () => localRepairWrites,
    remoteWrites: () => remoteWrites,
    revokePeer() { peerAllowed = false; },
    dropReply() { dropRemoteReply = true; },
    beforeLocalWrite() { const gate = latch(t); pauseLocalWrite = gate.wait; return gate; },
    beforeDispatch(method?: string) { const gate = latch(t); pauseDispatch = { method, wait: gate.wait }; return gate; },
    beforeRoomReply() { const gate = latch(t); pauseRoomReply = gate.wait; return gate; },
    beforeMessageReply() { const gate = latch(t); pauseMessageReply = gate.wait; return gate; },
    beforeFinalReply() { const gate = latch(t); pauseFinalReply = gate.wait; return gate; },
  };
}

test('state and home choices read Host actors, notices and the actual remote home targets', async t => {
  const f = await fixture(t);
  const bytes = f.bytes();
  const state = await f.request('state') as { actors: Array<{ externalId: string; arrivalNotices?: string[]; homeDevice?: { name: string } }> };
  const actor = state.actors.find(candidate => candidate.externalId === 'known');
  assert.deepEqual(actor?.arrivalNotices, ['permissions']);
  assert.equal(actor?.homeDevice?.name, 'Office');
  const choices = await f.request('home-choices', 'known') as { mode: string; targets: { isSelf: boolean }[] };
  assert.equal(choices.mode, 'remote');
  assert.equal(choices.targets[0]?.isSelf, true);
  assert.deepEqual(f.probes, ['version:remote-home', 'targets:remote-home:known']);
  const copy = [{ botId: 'known', name: 'Known', homeDeviceId: 'remote-home' }];
  assert.deepEqual(await f.request('cindy-copies'), copy);
  assert.deepEqual(await f.request('cindy-copies'), copy);
  assert.equal(f.cloudTraffic.length, 2);
  assert.equal(f.bytes(), bytes);
  assert.equal(f.roomCount(), 0);
});

for (const home of ['local', 'remote-home'] as const) {
  test(`state exposes the last local restore only on its active home, including held reads (${home})`, async t => {
    const report: CompanionRestoreReport = {
      completedAt: 1234, profile: true, memories: 1, restoredMemories: 1, skills: 3, restoredSkills: 3,
      inserted: 0, hasMoreOlder: false, missingAttachments: 0, missingModelAtArrival: true, incomplete: false,
    };
    const f = await fixture(t, { lastRestore: { home, report } });
    const read = async (channel = 'migration-state') => (await f.request(channel) as CompanionCloudSnapshot)
      .actors.find(a => a.externalId === known.externalId)?.restoreReport;
    assert.equal(await read('state'), undefined);
    const bytes = f.bytes();
    assert.deepEqual(await read(), home === 'local' ? report : undefined);
    f.holdAndDispose();
    assert.deepEqual(await read(), home === 'local' ? report : undefined);
    assert.equal(f.bytes(), bytes);
  });
}

test('known transcript is GET-only during hold, while a cold transcript refuses instead of returning empty', async t => {
  const f = await fixture(t);
  const fingerprint = f.fingerprint();
  f.holdAndDispose();
  const result = await f.request('transcript', 'known') as { messages: { text: string }[] };
  assert.equal(result.messages[0]?.text, 'earlier message');
  await assert.rejects(f.request('transcript', 'cold'), /PRECONDITION_FAILED/);
  assert.deepEqual(f.cloudTraffic, [`GET /conversations/${knownRoom}/messages?limit=100`, clearPreferenceRequest]);
  assert.deepEqual(f.fingerprint(), fingerprint);
});

test('a transcript cursor keeps its page boundary when the profile becomes held', async t => {
  const f = await fixture(t, { messageCount: 102 });
  const latest = await f.request('transcript', 'known') as CompanionTranscriptPage;
  assert.equal(latest.messages.length, 100);
  assert.equal(latest.nextBefore, '3');
  f.holdAndDispose();
  const older = await f.request('transcript', 'known', latest.nextBefore) as CompanionTranscriptPage;
  assert.deepEqual(older.messages.map(message => message.seq), ['1', '2']);
  assert.equal(older.nextBefore, undefined);
  const messages = `GET /conversations/${knownRoom}/messages?limit=100`;
  assert.deepEqual(f.cloudTraffic, [messages, clearPreferenceRequest, `${messages}&before=3`, clearPreferenceRequest]);
});

test('a clear recorded during hold filters latest and older transcript pages', async t => {
  const f = await fixture(t, { messageCount: 102, laterMessage: true });
  const latest = await f.request('transcript', 'known') as CompanionTranscriptPage;
  assert.equal(latest.nextBefore, '3');
  f.holdAndDispose();
  const fingerprint = f.fingerprint();
  f.setClearedAt(Date.parse(messageCreatedAt));
  assert.deepEqual(await f.request('transcript', 'known', latest.nextBefore), { messages: [] });
  assert.deepEqual(await f.request('transcript', 'known'), { messages: latest.messages.slice(-1) });
  assert.deepEqual(f.fingerprint(), fingerprint);
});

test('a held transcript refuses to return messages while the clear preference is unavailable', async t => {
  const f = await fixture(t);
  f.holdAndDispose();
  f.setClearPreferenceStatus(503);
  await assert.rejects(f.request('transcript', 'known'), /Cloud companion data is not available/);
  assert.deepEqual(f.cloudTraffic, [`GET /conversations/${knownRoom}/messages?limit=100`, clearPreferenceRequest]);
});

test('a held known-room GET does not dispatch after the current DB changes during request preparation', async t => {
  const f = await fixture(t);
  f.holdAndDispose();
  const gate = f.beforeDispatch();
  const denied = assert.rejects(f.request('transcript', 'known'), /OWNER_CHANGED/);
  await gate.entered;
  f.changeDb();
  gate.release();
  await denied;
  assert.deepEqual(f.cloudTraffic, []);
});

test('a held known-room read reports a service failure without a false profile hold error', async t => {
  const f = await fixture(t);
  f.holdAndDispose();
  f.setMessageStatus(500);
  await assert.rejects(f.request('transcript', 'known'), /Cloud companion data is not available/);
  await assert.rejects(f.request('transcript', 'cold'), /Fixture profile held/);
  assert.deepEqual(f.cloudTraffic, [`GET /conversations/${knownRoom}/messages?limit=100`]);
});

for (const status of [401, 429]) {
  test('a held known-room read preserves the service error during ' + status + ' backoff', async t => {
    const f = await fixture(t);
    f.holdAndDispose();
    f.setMessageStatus(status);
    const serviceUnavailable = /Cloud companion data is not available$/;
    await assert.rejects(f.request('transcript', 'known'), serviceUnavailable);
    await assert.rejects(f.request('transcript', 'known'), serviceUnavailable);
    assert.deepEqual(f.cloudTraffic, ['GET /conversations/' + knownRoom + '/messages?limit=100']);
  });
}

test('writable cold read uses original ensureRoom once and later reads reuse the known room', async t => {
  const f = await fixture(t);
  await f.request('transcript', 'cold');
  await f.request('transcript', 'cold');
  assert.equal(f.roomCount(), 1);
  assert.equal(JSON.parse(f.bytes()).bots.cold.roomId, newRoom);
  const messages = `GET /conversations/${newRoom}/messages?limit=100`;
  assert.deepEqual(f.cloudTraffic, ['POST /conversations', messages, clearPreferenceRequest, messages, clearPreferenceRequest]);
});

test('hold acquired while preparing the cold request prevents dispatch and local room writes', async t => {
  const f = await fixture(t);
  const bytes = f.bytes();
  const gate = f.beforeDispatch();
  const pending = f.request('transcript', 'cold');
  const denied = assert.rejects(pending, /PRECONDITION_FAILED/);
  await gate.entered;
  f.hold();
  gate.release();
  await denied;
  assert.equal(f.replies.at(-1), 409);
  assert.equal(f.roomCount(), 0);
  assert.equal(f.bytes(), bytes);
});

test('hold acquired after a committed room response stops the pending local state write', async t => {
  const f = await fixture(t);
  const bytes = f.bytes();
  const gate = f.beforeRoomReply();
  const pending = f.request('transcript', 'cold');
  const denied = assert.rejects(pending, /PRECONDITION_FAILED/);
  await gate.entered;
  f.hold();
  gate.release();
  await denied;
  assert.equal(f.replies.at(-1), 409);
  assert.deepEqual(f.cloudTraffic, ['POST /conversations']);
  assert.equal(f.bytes(), bytes);
});

for (const transition of ['changeOwner', 'changeDb'] as const) {
  test(`finalizeReply drops a successful transcript crossing ${transition}`, async t => {
    const f = await fixture(t);
    const gate = f.beforeFinalReply();
    const pending = f.request('transcript', 'known');
    const denied = assert.rejects(pending, /OWNER_CHANGED/);
    await gate.entered;
    f[transition]();
    gate.release();
    await denied;
    assert.equal(f.replies.at(-1), 409);
  });
}

test('attachment stage evicts externally removed files and maintains the quota', async t => {
  const stage = createCompanionAttachmentStage();
  t.after(async () => { await stage.dispose(); });
  const persist = (index: number) => stage.persistForegroundFile(knownRoom, String(index), 'fixture.txt', 'text/plain', Buffer.from('x'), () => {});
  const originals = Array.from({ length: 64 }, (_, index) => persist(index));
  fs.unlinkSync(originals[0]!.path!);

  const added = [persist(64), persist(65)];
  assert.deepEqual(added.map(item => fs.readFileSync(item.path!, 'utf8')), ['x', 'x']);
  assert.equal(stage.findForegroundFile(knownRoom, '0', 1), undefined);
  assert.equal(stage.findForegroundFile(knownRoom, '1', 1), undefined);
  assert.equal(fs.readdirSync(path.dirname(added[1]!.path!)).length, 64);
});

test('attachment uses room-scoped authorization and does not return the signed URL or write the profile', async t => {
  const f = await fixture(t);
  const fingerprint = f.fingerprint();
  const value = await f.request('attachment', 'known', media) as { path: string; url: string | null };
  assert.equal(value.url, null);
  assert.equal(fs.readFileSync(value.path, 'utf8'), 'cloud file');
  assert.deepEqual(f.cloudTraffic, [`GET /conversations/${knownRoom}/media/${media}`, 'GET /signed-file']);
  assert.deepEqual(f.fingerprint(), fingerprint);
  await assert.rejects(f.request('attachment', 'unknown', media), /PERMISSION_DENIED/);
  await assert.rejects(f.request('attachment', 'known', '../escape'), /INVALID_PARAMS/);
  assert.equal(f.cloudTraffic.length, 2);
});

for (const revoke of [false, true]) {
  test('an evicted attachment must reauthorize before downloading (revoke=' + revoke + ')', async t => {
    const f = await fixture(t);
    const original = await f.request('attachment', 'known', media) as { path: string };
    f.fillAttachmentStage();
    assert.equal(fs.existsSync(original.path), false);
    const before = f.cloudTraffic.length;
    if (revoke) {
      await f.disableCloud();
      await assert.rejects(f.request('attachment', 'known', media), /PRECONDITION_FAILED/);
      assert.equal(fs.existsSync(original.path), false);
      assert.deepEqual(f.cloudTraffic.slice(before), []);
    } else {
      const replacement = await f.request('attachment', 'known', media) as { path: string };
      assert.equal(fs.readFileSync(replacement.path, 'utf8'), 'cloud file');
      assert.deepEqual(f.cloudTraffic.slice(before), [
        'GET /conversations/' + knownRoom + '/media/' + media, 'GET /signed-file',
      ]);
    }
  });
}

test('companion invalidation reaches only a native subscription for the active owner', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const channel = 'maker:companion-cloud:changed';
  const connected = Promise.withResolvers<void>();
  const fence = Promise.withResolvers<void>();
  const visible: unknown[] = [];
  const stop = startHostEventBridge({
    baseUrl: f.baseUrl, token, instanceId, owner: f.auth,
    onConnectionState: state => { if (state.status === 'connected') connected.resolve(); },
    onError: error => { connected.reject(error); fence.reject(error); },
    onPluginPush(name, payload, stamp) {
      if (name === channel) {
        assert.equal(payload, null);
        visible.push(stamp);
      }
    },
    broadcast(event) {
      if ((event as { type?: string } | null)?.type === 'fixture_fence') fence.resolve();
    },
  });
  t.after(stop);
  await connected.promise;
  f.events.publish({ type: 'plugin_push', channel, payload: null, ownerStamp: { ...owner, ownerGeneration: 0 } });
  f.events.publish({ type: 'plugin_push', channel, payload: null, ownerStamp: owner });
  f.events.publish({ type: 'fixture_fence' });
  await fence.promise;
  assert.deepEqual(visible, [owner]);

  const abort = new AbortController();
  t.after(() => abort.abort());
  const browser = await fetch(`${f.baseUrl}/events?since=0`, {
    headers: { authorization: `Bearer ${token}`, origin: f.baseUrl,
      'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': '1' },
    signal: abort.signal,
  });
  assert.equal(browser.status, 200);
  const reader = browser.body!.getReader();
  const decoder = new TextDecoder();
  let log = '';
  while (!log.includes('"type":"fixture_fence"')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    log += decoder.decode(chunk.value, { stream: true });
  }
  assert.doesNotMatch(log, /companion-cloud:changed|fixture-owner/);
  assert.equal([...log.matchAll(/"type":"host_event_hidden"/g)].length, 2);
});

for (const [channel, ...args] of [
  ['state'], ['home-choices', 'known'], ['cindy-copies'], ['transcript', 'known'], ['attachment', 'known', media],
] as const) {
  test(`late hold delivers a completed ${channel}`, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    const prior = channel === 'attachment'
      ? await f.request('attachment', 'known', media) as { path: string } : undefined;
    let removal: Promise<void> | undefined;
    if (prior) {
      const rm = fs.promises.rm.bind(fs.promises);
      t.mock.method(fs.promises, 'rm', (...options: Parameters<typeof rm>) => {
        const result = rm(...options);
        if (options[0] === path.dirname(prior.path)) removal = result;
        return result;
      });
    }
    const gate = f.beforeFinalReply();
    const pending = f.request(channel, ...args);
    await gate.entered;
    f.holdAndDispose();
    if (prior) {
      await removal;
      assert.equal(fs.readFileSync(prior.path, 'utf8'), 'cloud file');
    }
    gate.release();
    const result = await pending;
    assert.equal(f.replies.at(-1), 200);
    if (prior) assert.equal(fs.readFileSync((result as { path: string }).path, 'utf8'), 'cloud file');
  });
}

test('a capabilities-only state refuses an old success after disabling companion cloud', { timeout: 10_000 }, async t => {
  const f = await fixture(t, { empty: true });
  const gate = f.beforeFinalReply();
  const pending = f.request('state');
  const rejected = assert.rejects(pending, /OWNER_CHANGED/);
  await gate.entered;
  await f.disableCloud();
  assert.equal((await f.request('state') as { enabled: boolean }).enabled, false);
  gate.release();
  await rejected;
  assert.equal(f.replies.at(-1), 409);
});

test('ordinary registry refresh preserves an already completed state read', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const gate = f.beforeFinalReply();
  const pending = f.request('state');
  await gate.entered;
  await f.refresh();
  gate.release();
  assert.equal((await pending as { enabled: boolean }).enabled, true);
});

test('a business error rechecks the same account owner generation at HTTP write', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.request('transcript', 'absent'), /PERMISSION_DENIED/);
  const gate = f.beforeFinalReply();
  const pending = f.request('transcript', 'absent');
  const rejected = assert.rejects(pending, /OWNER_CHANGED/);
  await gate.entered;
  f.changeOwnerGeneration();
  gate.release();
  await rejected;
  assert.equal(f.replies.at(-1), 409);
});

test('an error with a registered companion reply check is fenced after authorization changes', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.request('transcript', 'absent'), /PERMISSION_DENIED/);
  const gate = f.beforeFinalReply();
  const pending = f.request('transcript', 'absent');
  const rejected = assert.rejects(pending, /OWNER_CHANGED/);
  await gate.entered;
  await f.disableCloud();
  gate.release();
  await rejected;
  assert.equal(f.replies.at(-1), 409);
});

for (const held of [false, true]) {
  test(`latest and older transcript pages recheck room access (held=${held})`, async t => {
    const f = await fixture(t);
    if (held) f.holdAndDispose();
    await f.request('transcript', 'known');
    const older = await f.request('transcript', 'known', '2') as CompanionTranscriptPage;
    assert.deepEqual(older.messages.map(message => message.seq), ['1']);
    f.setMessageStatus(403);
    await assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
    await assert.rejects(f.request('transcript', 'known', '2'), /PERMISSION_DENIED/);
    f.setMessageStatus(200);
    assert.deepEqual(await f.request('transcript', 'known', '2'), older);
    const latestRequest = `GET /conversations/${knownRoom}/messages?limit=100`;
    const olderRequest = `${latestRequest}&before=2`;
    assert.deepEqual(f.cloudTraffic, held
      ? [latestRequest, clearPreferenceRequest, olderRequest, clearPreferenceRequest, latestRequest, olderRequest, olderRequest, clearPreferenceRequest]
      : [latestRequest, clearPreferenceRequest, olderRequest, latestRequest, olderRequest, olderRequest]);
  });
}

test('held state reads the production device directory without renewing or invalidating login', async t => {
  const f = await fixture(t, { directory: true });
  f.holdAndDispose();
  const fingerprint = f.fingerprint();
  for (const code of [undefined, 'TOKEN_EXPIRED', 'ACCOUNT_UNAVAILABLE']) {
    f.setDeviceError(code);
    assert.equal((await f.request('state') as { enabled: boolean }).enabled, true);
  }
  assert.deepEqual(f.directoryEffects(), [0, 0]);
  assert.equal(f.cloudTraffic.filter(call => call === 'GET /api/device-link/devices').length, 3);
  assert.deepEqual(f.fingerprint(), fingerprint);
});

test('held state observes a notice cleared by a separate embedded profile writer', async t => {
  const f = await fixture(t);
  f.holdAndDispose();
  const notices = async () => (await f.request('state') as { actors: Array<{ externalId: string; arrivalNotices?: string[] }> })
    .actors.find(actor => actor.externalId === 'known')?.arrivalNotices;
  assert.deepEqual(await notices(), ['permissions']);
  f.clearNotice();
  const bytes = f.fingerprint();
  assert.equal(await notices(), undefined);
  assert.deepEqual(f.fingerprint(), bytes);
});


test('an already disabled state read survives only a profile hold', async t => {
  const f = await fixture(t, { empty: true });
  await f.disableCloud();
  const gate = f.beforeFinalReply();
  const pending = f.request('state');
  await gate.entered;
  f.holdAndDispose();
  gate.release();
  assert.equal((await pending as { enabled: boolean }).enabled, false);
  assert.equal(f.replies.at(-1), 200);
  assert.deepEqual(f.cloudTraffic, []);
});

test('moving a different companion preserves the selected home choices reply', async t => {
  const f = await fixture(t);
  const expected = await f.request('home-choices', 'known');
  const gate = f.beforeFinalReply();
  const pending = f.request('home-choices', 'known');
  await gate.entered;
  await f.moveOther();
  assert.deepEqual(await f.request('home-choices', 'known'), expected);
  gate.release();
  assert.deepEqual(await pending, expected);
});

for (const held of [false, true]) {
  test(`a denied room fences an older HTTP transcript reply (held=${held})`, async t => {
    const f = await fixture(t);
    if (held) f.holdAndDispose();
    const gate = f.beforeFinalReply();
    const pending = Promise.allSettled([f.request('transcript', 'known')]);
    await gate.entered;
    f.setMessageStatus(403);
    await assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
    assert.equal(f.replies.at(-1), 403);
    gate.release();
    const [settled] = await pending;
    assert.equal(f.replies.at(-1), 409);
    assert.equal(settled?.status, 'rejected');
    assert.match(String(settled.reason), /OWNER_CHANGED/);
  });
}

test('a repeated denial fences a successful reply started after the first denial', async t => {
  const f = await fixture(t);
  const hold = f.beforeMessageReply();
  const held = Promise.allSettled([f.request('transcript', 'known')]);
  await hold.entered;

  f.setMessageStatus(403);
  await assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);

  f.setMessageStatus(200);
  const gate = f.beforeMessageReply();
  const pending = Promise.allSettled([f.request('transcript', 'known')]);
  await gate.entered;

  f.setMessageStatus(403);
  await assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
  assert.equal(f.replies.at(-1), 403);

  gate.release();
  const [settled] = await pending;
  assert.equal(settled?.status, 'rejected');
  assert.match(String(settled?.reason), /OWNER_CHANGED/);
  assert.equal(f.replies.at(-1), 409);

  hold.release();
  await held;
});

test('a stale denial does not fence a newer granted reply', async t => {
  const f = await fixture(t);
  f.setMessageStatus(403);
  const denial = f.beforeMessageReply();
  const old = assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
  await denial.entered;

  await assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
  f.replies.length = 0;

  f.setMessageStatus(200);
  const final = f.beforeFinalReply();
  const newer = f.request('transcript', 'known');
  await final.entered;

  denial.release();
  await old;

  final.release();
  assert.equal(((await newer) as { messages: Array<{ text: string }> }).messages[0]?.text, 'earlier message');
  assert.deepEqual([...f.replies].sort(), [200, 403]);
});

for (const change of ['changeDb', 'disableCloud'] as const) {
  test(`a business error rechecks companion scope at HTTP write (${change})`, async t => {
    const f = await fixture(t);
    const gate = f.beforeFinalReply();
    const pending = Promise.allSettled([f.request('transcript', 'absent')]);
    await gate.entered;
    await f[change]();
    gate.release();
    const [settled] = await pending;
    assert.equal(f.replies.at(-1), 409);
    assert.equal(settled?.status, 'rejected');
    assert.match(String(settled.reason), /OWNER_CHANGED/);
  });
}

test('a missing attachment preserves the earlier transcript reply from its room', async t => {
  const f = await fixture(t);
  const expected = await f.request('transcript', 'known');
  const gate = f.beforeFinalReply();
  const pending = Promise.allSettled([f.request('transcript', 'known')]);
  await gate.entered;
  await assert.rejects(f.request('attachment', 'known', 'dddddddd-dddd-4ddd-addd-dddddddddddd'), /PERMISSION_DENIED/);
  assert.equal(f.replies.at(-1), 403);
  gate.release();
  assert.deepEqual(await pending, [{ status: 'fulfilled', value: expected }]);
});

test('a missing attachment still fences an earlier reply for that attachment', async t => {
  const f = await fixture(t);
  const gate = f.beforeFinalReply();
  const pending = assert.rejects(f.request('attachment', 'known', media), /OWNER_CHANGED/);
  await gate.entered;
  f.setMediaStatus(404);
  await assert.rejects(f.request('attachment', 'known', media), /PERMISSION_DENIED/);
  gate.release();
  await pending;
  assert.equal(f.replies.at(-1), 409);
  assert.equal(f.pendingProofs(), 0);
});

for (const restoreRoom of [true, false]) {
  const title = restoreRoom ? 'a missing attachment keeps its business error across a transcript grant'
    : 'a newer room denial fences a missing attachment reply';
  test(title, async t => {
    const f = await fixture(t);
    f.setMessageStatus(403);
    const denialReply = f.beforeFinalReply();
    const denied = Promise.allSettled([f.request('transcript', 'known')]);
    await denialReply.entered;

    f.setMediaStatus(404);
    const missingReply = f.beforeFinalReply();
    const missing = Promise.allSettled([f.request('attachment', 'known', media)]);
    await missingReply.entered;

    if (restoreRoom) {
      f.setMessageStatus(200);
      await f.request('transcript', 'known');
    } else {
      await assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
    }

    missingReply.release();
    const [attachment] = await missing;
    denialReply.release();
    const [transcript] = await denied;

    assert.equal(attachment?.status, 'rejected');
    assert.match(String(attachment.reason), restoreRoom ? /PERMISSION_DENIED/ : /OWNER_CHANGED/);
    assert.equal(transcript?.status, 'rejected');
    assert.match(String(transcript.reason), restoreRoom ? /OWNER_CHANGED/ : /PERMISSION_DENIED/);
    assert.deepEqual(f.replies, restoreRoom ? [200, 403, 409] : [403, 409, 403]);
    assert.equal(f.pendingProofs(), 0);
  });
}

for (const repeatDenial of [false, true]) {
  const title = repeatDenial ? 'a repeated transcript denial still fences an attachment reply'
    : 'an attachment success does not clear a transcript denial';
  test(title, async t => {
    const f = await fixture(t);
    f.setMessageStatus(403);
    const denialReply = f.beforeFinalReply();
    const denied = Promise.allSettled([f.request('transcript', 'known')]);
    await denialReply.entered;

    const anotherDenial = repeatDenial ? f.beforeMessageReply() : undefined;
    const repeated = anotherDenial && assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
    await anotherDenial?.entered;

    const attachmentReply = f.beforeFinalReply();
    const attachment = Promise.allSettled([f.request('attachment', 'known', media)]);
    await attachmentReply.entered;
    anotherDenial?.release();
    await repeated;
    attachmentReply.release();
    const [file] = await attachment;
    denialReply.release();
    const [transcript] = await denied;

    if (repeatDenial) {
      assert.equal(file?.status, 'rejected');
      assert.match(String(file.reason), /OWNER_CHANGED/);
    } else {
      assert.equal(file?.status, 'fulfilled');
    }
    assert.equal(transcript?.status, 'rejected');
    assert.match(String(transcript.reason), /PERMISSION_DENIED/);
    assert.deepEqual(f.replies, repeatDenial ? [403, 409, 403] : [200, 403]);
    assert.equal(f.pendingProofs(), 0);
  });
}

test('a transcript grant preserves an authorized attachment reply', async t => {
  const f = await fixture(t);
  f.setMessageStatus(403);
  const denialReply = f.beforeFinalReply();
  const denied = Promise.allSettled([f.request('transcript', 'known')]);
  await denialReply.entered;

  const attachmentReply = f.beforeFinalReply();
  const attachment = Promise.allSettled([f.request('attachment', 'known', media)]);
  await attachmentReply.entered;
  f.setMessageStatus(200);
  await f.request('transcript', 'known');
  attachmentReply.release();
  const [file] = await attachment;
  denialReply.release();
  const [transcript] = await denied;

  assert.equal(file?.status, 'fulfilled');
  assert.equal(transcript?.status, 'rejected');
  assert.match(String(transcript.reason), /OWNER_CHANGED/);
  assert.deepEqual(f.replies, [200, 200, 409]);
  assert.equal(f.pendingProofs(), 0);
});

for (const held of [false, true]) {
  test(`repeat denials keep overlapping HTTP business errors (held=${held})`, async t => {
    const f = await fixture(t);
    if (held) f.holdAndDispose();
    f.setMessageStatus(403);
    await assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
    const gate = f.beforeFinalReply();
    const pending = assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
    await gate.entered;
    await assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
    gate.release();
    await pending;
    assert.equal(f.replies.at(-1), 403);
  });
}

test('a pending transcript proof survives 1024 other successful room reads', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { extraRooms: 1024 });
  f.holdAndDispose();
  const expected = await f.request('transcript', 'known');
  const gate = f.beforeFinalReply();
  const pending = Promise.allSettled([f.request('transcript', 'known')]);
  await gate.entered;
  for (let i = 0; i < 1024; i++) await f.request('transcript', 'extra-bot-' + i);
  assert.equal(f.pendingProofs(), 1);
  gate.release();
  assert.deepEqual(await pending, [{ status: 'fulfilled', value: expected }]);
  assert.equal(f.pendingProofs(), 0);
  assert.equal(new Set(f.cloudTraffic.filter(line => line.startsWith('GET /conversations/'))).size, 1025);
  assert.equal(f.cloudTraffic.filter(line => line === clearPreferenceRequest).length, 1026);
  assert.ok(f.cloudTraffic.every(line => line.startsWith('GET ')));
});

test('both concurrent reads after a grant return their transcript', async t => {
  const f = await fixture(t);
  f.holdAndDispose();
  f.setMessageStatus(403);
  const denial = f.beforeFinalReply();
  const old = Promise.allSettled([f.request('transcript', 'known')]);
  await denial.entered;

  f.setMessageStatus(200);
  const dispatch = f.beforeDispatch();
  const lagging = Promise.allSettled([f.request('transcript', 'known')]);
  await dispatch.entered;
  const first = await f.request('transcript', 'known');
  dispatch.release();
  const late = await lagging;
  const codes = [...f.replies];
  denial.release();
  const [denied] = await old;
  assert.equal(denied?.status, 'rejected');
  assert.equal(f.replies.at(-1), 409);
  assert.deepEqual(codes, [200, 200]);
  assert.deepEqual(late, [{ status: 'fulfilled', value: first }]);
  assert.equal(f.pendingProofs(), 0);
});

test('a later grant cannot revive a read started before a denial', async t => {
  const f = await fixture(t);
  const dispatch = f.beforeDispatch();
  const pending = assert.rejects(f.request('transcript', 'known'), /OWNER_CHANGED/);
  await dispatch.entered;
  f.setMessageStatus(403);
  await assert.rejects(f.request('transcript', 'known'), /PERMISSION_DENIED/);
  f.setMessageStatus(200);
  await f.request('transcript', 'known');
  dispatch.release();
  await pending;
  assert.deepEqual(f.replies, [403, 200, 409]);
  assert.equal(f.pendingProofs(), 0);
});

test('fixture teardown drains the real attachment directory removal', async t => {
  const f = await fixture(t);
  const item = await f.request('attachment', 'known', media) as { path: string };
  const directory = path.dirname(item.path);
  const rm = fs.promises.rm.bind(fs.promises);
  const gate = Promise.withResolvers<void>();
  let removal: Promise<void> | undefined;
  t.mock.method(fs.promises, 'rm', (...args: Parameters<typeof rm>) => {
    if (args[0] !== directory) return rm(...args);
    removal = gate.promise.then(() => rm(...args));
    setImmediate(gate.resolve);
    return removal;
  });
  t.after(async () => {
    const directoryStillPresent = fs.existsSync(directory);
    gate.resolve();
    assert.ok(removal, 'fixture must dispose the attachment stage');
    await removal;
    assert.equal(directoryStillPresent, false, 'fixture must wait for removal before the next hook');
    assert.equal(fs.existsSync(directory), false);
  });
});

test('a held profile refuses notice dismissal, while a committed dismissal keeps its reply across hold', async t => {
  const held = await fixture(t);
  const before = held.fingerprint();
  held.hold();
  await assert.rejects(held.request('dismiss-notices', 'known'), /PRECONDITION_FAILED/);
  assert.equal(held.replies.at(-1), 409);
  assert.deepEqual(held.fingerprint(), before);

  const active = await fixture(t);
  const reply = active.beforeFinalReply();
  const dismissed = active.request('dismiss-notices', 'known');
  await reply.entered;
  const persisted = JSON.parse(active.bytes());
  assert.equal(persisted.bots.known.arrivalNotices, undefined);
  assert.equal(persisted.bots.known.roomId, knownRoom);
  assert.equal(persisted.bots.known.actorId, known.id);
  active.hold();
  reply.release();
  assert.equal(await dismissed, undefined);
  assert.equal(active.replies.at(-1), 200);
});

test('take-over refuses a hold after its profile read and before its compare-and-set dispatch', async t => {
  const f = await fixture(t, {}, 'take-over');
  const pause = f.beforeDispatch('PATCH');
  const move = f.request('take-over', 'known');
  const denied = assert.rejects(move, /PRECONDITION_FAILED/);
  await pause.entered;
  f.hold();
  pause.release();
  await denied;
  assert.equal(f.cloudTraffic.some(request => request.startsWith('PATCH ')), false);
  assert.equal(f.replies.at(-1), 409);
});

test('a lost take-over compare-and-set reply settles as unknown after one dispatch', async t => {
  const f = await fixture(t, {}, 'take-over');
  f.dropReply();
  assert.deepEqual(await f.request('take-over', 'known'), { ok: false, code: 'REMOTE_RESULT_UNKNOWN' });
  assert.equal(f.cloudTraffic.filter(call => call === `PATCH /actors/${known.id}`).length, 1);
  assert.equal(JSON.parse(f.bytes()).bots.known.roomId, knownRoom);
});

test('repair draft can read old profile source while a held save cannot apply it', async t => {
  const f = await fixture(t, {}, 'repair');
  const value = await f.request('repair-profile', 'known', { action: 'read' }) as { ok: boolean; draft: { token: string } };
  assert.ok(value.ok && value.draft?.token);
  const pause = f.beforeLocalWrite();
  const save = f.request('repair-profile', 'known', { action: 'save', token: value.draft.token, values: { identitySource: 'shorter' } });
  await Promise.race([pause.entered, save.then(value => assert.fail(`repair exited before the write latch: ${JSON.stringify(value)}`))]);
  const denied = assert.rejects(save, /PRECONDITION_FAILED/);
  f.hold();
  pause.release();
  await denied;
  assert.equal(f.localRepairWrites(), 0);
});

test('resuming a pending local restore never hands a remote buddy over', async t => {
  const f = await fixture(t, {}, 'remote');
  const result = await f.request('resume-local', 'known', 'local', known.id);
  assert.deepEqual(result, { ok: false, code: 'HOME_CONFLICT' });
  assert.equal(f.remoteWrites(), 0);
});

test('switch-home returns the peer receipt across hold but discards it after peer access revocation', async t => {
  for (const transition of ['hold', 'revokePeer'] as const) {
    const f = await fixture(t, {}, 'remote');
    const reply = f.beforeFinalReply();
    const switched = f.request('switch-home', 'known', 'local');
    const result = transition === 'hold' ? switched.then(value => assert.deepEqual(value, { ok: true }))
      : assert.rejects(switched, /OWNER_CHANGED/);
    await reply.entered;
    f[transition]();
    reply.release();
    await result;
    assert.equal(f.remoteWrites(), 1);
  }
});

test('a committed notice reply is scoped to the real companion cloud capability', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const gate = f.beforeFinalReply();
  const done = assert.rejects(f.request('dismiss-notices', 'known'), /OWNER_CHANGED/);
  await gate.entered;
  assert.equal(JSON.parse(f.bytes()).bots.known.arrivalNotices, undefined);
  await f.disableCloud();
  gate.release();
  await done;
  assert.equal(f.replies.at(-1), 409);
});

test('a completed repair draft is delivered through a same-owner hold', { timeout: 10_000 }, async t => {
  const f = await fixture(t, {}, 'repair');
  const gate = f.beforeFinalReply();
  const pending = f.request('repair-profile', 'known', { action: 'read' });
  await gate.entered;
  f.holdAndDispose();
  gate.release();
  assert.ok((await pending as { ok: boolean }).ok);
  assert.equal(f.replies.at(-1), 200);
  assert.equal(f.localRepairWrites(), 0);
});


for (const hold of [false, true]) {
  test(`committed dismissal keeps its reply after registry expiry (hold=${hold})`, async t => {
    const f = await fixture(t);
    const gate = f.beforeFinalReply();
    const dismissed = f.request('dismiss-notices', 'known');
    const result = Promise.allSettled([dismissed]);
    await gate.entered;
    assert.equal(JSON.parse(f.bytes()).bots.known.arrivalNotices, undefined);
    f.expireProof();
    if (hold) f.holdAndDispose();
    gate.release();
    const settled = await result;
    assert.equal(f.replies.at(-1), 200, JSON.stringify(settled));
    assert.deepEqual(settled, [{ status: 'fulfilled', value: undefined }]);
  });
}

for (const change of ['disable', 'replace', 'remove', 'unrelated'] as const) {
  test(`repair draft is fenced to its target actor at HTTP reply (${change})`, async t => {
    const f = await fixture(t, {}, 'repair');
    const bytes = f.fingerprint();
    const gate = f.beforeFinalReply();
    const pending = f.request('repair-profile', 'known', { action: 'read' });
    const result = Promise.allSettled([pending]);
    await gate.entered;
    assert.deepEqual(f.fingerprint(), bytes, 'draft generation does not persist data');
    await f.changeActor(change);
    const afterRefresh = f.fingerprint();
    gate.release();
    const [reply] = await result;
    if (change === 'unrelated') {
      assert.equal(f.replies.at(-1), 200);
      assert.equal(reply?.status, 'fulfilled');
      assert.ok((reply.value as { ok: boolean }).ok);
    } else {
      assert.equal(f.replies.at(-1), 409);
      assert.equal(reply?.status, 'rejected');
      assert.match(String(reply.reason), /OWNER_CHANGED/);
    }
    assert.deepEqual(f.fingerprint(), afterRefresh, 'finalizing the draft does not persist data');
    assert.equal(f.localRepairWrites(), 0);
    assert.ok(f.cloudTraffic.every(call => call.startsWith('GET ')));
  });
}
