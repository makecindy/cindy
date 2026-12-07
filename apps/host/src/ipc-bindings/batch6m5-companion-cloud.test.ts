/*
 * Production entry: Desktop IPC proxy → Host HTTP → assembled companion reads →
 * shared runtime/mirror and a loopback Chat Server. Regression gap: cold reads
 * can create room state, and an asynchronous successful read can outlive its
 * owner or database. Minimal inputs: two bots, one known room, one cold room.
 * Tier: in-process integration, isolated profile and explicit request latches.
 */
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
import type { DeviceLinkDeviceView } from '../../../desktop/src/shared/deviceLinkIpc.js';
import { createHostCompanionMedia } from '../agent/companion-media.js';
import { startHostCompanionRuntime } from '../agent/companion-runtime.js';
import { holdError } from '../agent/profile-hold.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { createEventHub } from '../events.mjs';
import { createHostServer } from '../server.mjs';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostCompanionCloudReadPort } from './companion-cloud.js';

const instanceId = 'companion-read-fixture';
const token = 'loopback-fake-token';
const owner = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
const knownRoom = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const newRoom = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb';
const media = 'aaaaaaaa-bbbb-4aaa-abbb-aaaaaaaaaaaa';
const known = { id: 'known-actor', externalId: 'known', name: 'Known', kind: 'bot', homeDeviceId: 'remote-home' };
const cold = { id: 'cold-actor', externalId: 'cold', name: 'Cold', kind: 'bot', homeDeviceId: 'remote-home' };

function latch(t: TestContext) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  return { entered: entered.promise, release: release.resolve, async wait() { entered.resolve(); await release.promise; } };
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-read-test-'));
  const stateFile = path.join(profile, 'state.json');
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const state = createCompanionCloudState({ filePath: stateFile });
  state.update(known.externalId, known.id, entry => {
    entry.roomId = knownRoom;
    entry.arrivalNotices = ['permissions'];
  });
  let activeOwner = owner;
  let db = { client: {} as DbClient, clientEpoch: 1, userId: owner.dataOwnerId };
  let held = false;
  let holdGeneration = 0;
  let pauseDispatch: (() => Promise<void>) | undefined;
  let pauseRoomReply: (() => Promise<void>) | undefined;
  let pauseFinalReply: (() => Promise<void>) | undefined;
  let roomCount = 0;
  const cloudTraffic: string[] = [];
  const probes: string[] = [];
  const cloud = createServer(async (req, res) => {
    const lane = `${req.method} ${req.url}`;
    cloudTraffic.push(lane);
    let status = 200;
    let body: unknown;
    if (req.method === 'POST' && req.url === '/conversations') {
      for await (const _chunk of req) { /* Drain the request. */ }
      roomCount++;
      const release = pauseRoomReply;
      pauseRoomReply = undefined;
      await release?.();
      body = { id: newRoom };
    } else if (req.url === '/signed-file') {
      res.end('cloud file');
      return;
    } else if (req.url === `/conversations/${knownRoom}/media/${media}`) {
      body = { url: 'https://fixture.invalid/signed-file', size: 10, type: 'text/plain', name: '../note.txt' };
    } else if (req.url?.includes('/messages?')) {
      body = [{ id: 'message', seq: '1', authorId: known.id, createdAt: '2026-01-01T00:00:00Z',
        content: [{ type: 'text', text: 'earlier message' }] }];
    } else if (req.url?.startsWith('/preferences?')) {
      const key = new URL(req.url, 'http://127.0.0.1').searchParams.get('key');
      body = req.headers['x-chat-actor'] === known.id ? [{ key, value: { templateId: 'cindy' } }] : [];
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
  const devices = [{ deviceId: 'remote-home', name: 'Office', online: true, remoteControlEnabled: true }, {
    deviceId: 'local', name: 'Laptop', online: true, remoteControlEnabled: true, isSelf: true,
  }] as DeviceLinkDeviceView[];
  const runtime = startHostCompanionRuntime({
    entry: {
      async readRegistry() {
        return { enabled: true, companionStore: false, directRoomClaim: false, humanActorId: 'human',
          registeredActors: [known, cold], actors: new Map(), assertCurrent() {}, ageMs: () => 0, isFresh: () => true };
      },
      invalidate() {}, setIdentityBlocked() {},
      collection: { id: 'teammates', resourceKind: 'bot', title: 'Teammates', placement: 'home-scope' },
      list: async () => ({ collectionId: 'teammates', revision: '', items: [] }),
      verifyLocalHome: async () => null,
      invokeSettingsAction: async () => assert.fail('read invoked settings action'),
      dispose() {},
    },
    endpoint: cloudBase, selfDeviceId: 'local', current: () => activeOwner === owner,
    async request<T>(route: string, signal: AbortSignal, method = 'GET', body?: unknown, _actor?: string,
      assertCurrent?: () => void, readOnly?: boolean, _prepare?: () => Promise<void> | void, beforeDispatch?: () => void) {
      assertCurrent?.();
      assert.equal(readOnly, true, 'explicit reads must not refresh account credentials');
      const pause = pauseDispatch;
      pauseDispatch = undefined;
      await pause?.();
      beforeDispatch?.();
      const result = await fetch(cloudBase + route, {
        method, signal, headers: { 'content-type': 'application/json', ...(_actor && { 'x-chat-actor': _actor }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      if (!result.ok) throw new ChatResponseError('NOT_FOUND', result.status);
      return await result.json() as T;
    },
    token: () => null, refreshToken: async () => assert.fail('read refreshed authentication'),
    openSocket: async () => assert.fail('read opened a cloud socket'), readProfiles: async () => [],
    host: {
      homes, openState: () => state, listDevices: async () => devices,
      canonicalSession: async () => null, rowsAfter: async () => [], latestRows: async () => [],
      readValues: async () => [], deliverToCanonical: async () => assert.fail('read delivered a message'),
      homeLink: {
        async version(id) { probes.push(`version:${id}`); return COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION; },
        async targets(id, botId) {
          probes.push(`targets:${id}:${botId}`);
          return [{ deviceId: 'local', name: 'Laptop', online: true }];
        },
      },
    },
    media: (api, current) => createHostCompanionMedia(api, current, cloudBase, (url, init) => {
      assert.equal(url, 'https://fixture.invalid/signed-file');
      return fetch(cloudBase + '/signed-file', init);
    }),
    deliverClaimed: async () => assert.fail('read claimed room work'), readDelivery: async () => false,
    changed() {}, log: { warn() {} },
  });
  t.after(runtime.dispose);
  await runtime.refresh();
  let source: import('../agent/companion-runtime.js').HostCompanionReadSource | null = runtime;
  const assertWritable = () => { if (held) throw holdError('Fixture profile held'); };
  const port = createHostCompanionCloudReadPort({
    runtime: () => source, readOwner: () => activeOwner, readDb: () => db, holdGeneration: () => holdGeneration, assertWritable,
  });
  const assembly = testAssemblyContext({ profileDir: profile, assertWritable, companionCloudReads: () => port });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)['companion-cloud'];
  assert.ok(bindings);
  const route = createSkillhubHostIpcRoute({
    instanceId, entries: HOST_IPC_FAMILIES['companion-cloud'], bindings,
    readOwnerStamp: () => activeOwner, captureReplyScope: port.captureReplyScope, assertWritable,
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
    request: (suffix: string, ...args: unknown[]) => proxy.invoke(findHostIpcEntry('maker:companion-cloud:' + suffix)!, args),
    bytes: () => fs.readFileSync(stateFile, 'utf8'),
    fingerprint: () => fs.readdirSync(profile, { recursive: true, encoding: 'utf8' }).sort().map(file =>
      [file, fs.readFileSync(path.join(profile, file)).toString('base64')]),
    hold() { held = true; holdGeneration++; },
    holdAndDispose() {
      held = true;
      const generation = ++holdGeneration;
      source = runtime.captureHeldCloudReads(() => held && holdGeneration === generation && activeOwner === owner);
      runtime.dispose();
    },
    changeDb() { db = { ...db, clientEpoch: db.clientEpoch + 1 }; },
    changeOwner() { activeOwner = { dataOwnerId: 'fixture-other', ownerGeneration: 2 }; },
    roomCount: () => roomCount,
    beforeDispatch() { const gate = latch(t); pauseDispatch = gate.wait; return gate; },
    beforeRoomReply() { const gate = latch(t); pauseRoomReply = gate.wait; return gate; },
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

test('known transcript is GET-only during hold, while a cold transcript refuses instead of returning empty', async t => {
  const f = await fixture(t);
  const fingerprint = f.fingerprint();
  f.holdAndDispose();
  const result = await f.request('transcript', 'known') as { messages: { text: string }[] };
  assert.equal(result.messages[0]?.text, 'earlier message');
  await assert.rejects(f.request('transcript', 'cold'), /PRECONDITION_FAILED/);
  assert.deepEqual(f.cloudTraffic, [`GET /conversations/${knownRoom}/messages?limit=100`]);
  assert.deepEqual(f.fingerprint(), fingerprint);
});

test('writable cold read uses original ensureRoom once and later reads reuse the known room', async t => {
  const f = await fixture(t);
  await f.request('transcript', 'cold');
  await f.request('transcript', 'cold');
  assert.equal(f.roomCount(), 1);
  assert.equal(JSON.parse(f.bytes()).bots.cold.roomId, newRoom);
  assert.deepEqual(f.cloudTraffic, ['POST /conversations', ...Array(2).fill(`GET /conversations/${newRoom}/messages?limit=100`)]);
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

for (const transition of ['changeOwner', 'changeDb', 'hold'] as const) {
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
