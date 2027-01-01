import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once, EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';

import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkClient, DeviceLinkError, type WsWireGuard,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  parseProviderSharePeer, parseTransportPayload,
  providerShareHostPeer,
  type Envelope,
  type LinkOpenPayload,
  PROVIDER_SHARE_NEUTRAL_DEVICE_NAME,
  type InvokePayload,
  type InvokeResultPayload,
} from '@cindy/device-link';
import WebSocket, { WebSocketServer } from 'ws';

import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDeviceLinkSettingsStore, getRemoteControlAccountForSession } from '../../../desktop/src/main/device-link/settings-store.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { RECEIVED_CATALOG_SHARE_CHANNEL } from '../device-link/receivedCatalogTransportCore.js';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createEventHub } from '../events.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWave4WindowRegistrar, receiveHostWindowKey } from '../agent/wave4/runtimeOwners.js';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { providerDirectoryFamily } from './provider-directory.js';

import { readHostRemoteContextWindowCatalog, wireProviderDirectory, type ProviderDirectoryServices } from './wiring/provider-directory.js';
import { createHostServerApi } from '../server-api.js';
import { hostOutbound } from '../outbound.mjs';
import { parityRow, PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { CONTROLLED_MODEL_CATALOG_CHANGED, CONTROLLED_MODEL_CATALOG_CHANNEL } from '../../../desktop/src/shared/controlledModelCatalog.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostSharedModelSource } from './shared-model-source.js';

const OWNER = 'synthetic-catalog-transport-owner';
const SHARE_A_PEER = providerShareHostPeer('share-a', 'owner-mac-share-a');
const IDENTITIES: Record<string, string> = { host: 'host', desk: 'desk', 'share-a': SHARE_A_PEER };
async function until(read: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!read()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for loopback state');
    await nextTurn();
  }
}

function scopedFrame(src: string, frame: Envelope): Envelope {
  const peer = parseProviderSharePeer(src)!;
  return {
    ...frame,
    src: peer.deviceId,
    providerShare: {
      shareId: peer.shareId,
      target: { role: 'guest', memberId: 'member-1' },
      source: peer.role === 'host' ? { role: 'host' } : { role: 'guest', memberId: peer.memberId },
    },
  };
}

async function startRelay(t: TestContext) {
  const sockets = new Map<string, WebSocket>();
  const retries: Array<{ seq: number; data: string }> = [];

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (socket, request) => {
    const id = IDENTITIES[/^Bearer synthetic-(.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? ''];
    if (!id) {
      socket.close(1008);
      return;
    }
    sockets.set(id, socket);
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as Envelope;
      if (frame.kind === 'hello') {
        socket.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: {
              serverProtocolVersion: PROTOCOL_VERSION,
              deviceId: id,
              userId: 'synthetic-user',
              capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
            },
          }),
        );
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst) {
        if (frame.kind === 'invoke-result' && frame.id === 'drop-first' && id === 'host') {
          const transport = parseTransportPayload(frame.payload);
          assert.ok(transport);
          retries.push({ seq: transport.meta.seq, data: transport.data });
          if (retries.length === 1) return;
        }
        const scope = frame.providerShare as { shareId: string } | undefined;
        const scoped = parseProviderSharePeer(id);
        if (scope) {
          sockets
            .get(providerShareHostPeer(scope.shareId, frame.dst))
            ?.send(JSON.stringify({ ...frame, providerShare: undefined, src: id }));
        } else if (scoped) {
          sockets.get(frame.dst)?.send(JSON.stringify(scopedFrame(id, frame)));
        } else {
          sockets.get(frame.dst)?.send(JSON.stringify({ ...frame, src: id }));
        }
      }
    });
  });
  await once(wss, 'listening');
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise((resolve) => wss.close(resolve));
  });
  return {
    retries,
    socketFor: (id: string) => sockets.get(id),
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
  };
}

async function startSharePeer(t: TestContext, url: string, name: string) {
  const invoked: InvokePayload[] = [];
  const held: Envelope[] = [];
  const opened: LinkOpenPayload[] = [];
  const state: {
    accept: boolean;
    hold: boolean;
    reply: InvokeResultPayload;
  } = {
    accept: true,
    hold: false,
    reply: {
      ok: true,
      result: {
        providers: [
          {
            id: 'anthropic',
            name: 'Claude',
            connected: true,
            subscriptionAccount: { email: `private@${name}.invalid` },
          },
        ],
      },
    },
  };
  const peer = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-' + name,
    getHello: () => ({ deviceName: name, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  peer.onFrame((frame) => {
    if (frame.kind === 'link-open' && state.accept) {
      const open = frame.payload as LinkOpenPayload;
      opened.push(open);
      if (!open.capabilities?.includes(PROVIDER_SHARE_RELAY_CAPABILITY)) {
        peer.closeLink('host', 'revoked', 'inbound');
        return;
      }
      peer.sendLinkAccept('host', frame.id!, {
        appVersion: 'fixture',
        allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      });
    }
    if (frame.kind === 'invoke') {
      invoked.push(frame.payload as InvokePayload);
      if (state.hold) held.push(frame);
      else peer.sendInvokeResult('host', frame.id!, state.reply);
    }
  });
  t.after(() => peer.stop());
  peer.start();
  await peer.waitUntilOnline(4_000);
  return {
    state,
    invoked,
    held, opened,
    finish(reply: InvokeResultPayload = state.reply) {
      const frame = held.shift()!;
      peer.sendInvokeResult('host', frame.id!, reply);
    },
  };
}

async function startController(t: TestContext, url: string, name: string) {
  const controller = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-' + name,
    getHello: () => ({ deviceName: name, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: false, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  t.after(() => controller.stop());
  controller.start();
  await controller.waitUntilOnline(4_000);
  await controller.openLink('host', { controllerName: name, protocolVersion: PROTOCOL_VERSION, appVersion: 'fixture' });
  return controller;
}

async function fixture(context: TestContext, alias = false, handover = true) {
  const t = lifoCleanup(context);
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  t.after(() => {
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
  });
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd5-d7-catalog-')));
  process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion()),
    importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const occupancy = await admitHostProfile(
    profile,
    tmp,
    {
      target: profile,
      importSource,
      assertCurrent() {
        assert.equal(fs.realpathSync(profile), profile);
      },
      async verifyRetirement() {
        return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
      },
    },
    () => false,
  );
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  const prefs = ownerScopedUserDataPath('provider-share-guest-prefs.json');
  const saved = JSON.stringify({ version: 1, shares: { 'share-a': { region: 'global', skipCredentialConsent: true } } });
  fs.mkdirSync(path.dirname(prefs), { recursive: true });
  fs.writeFileSync(prefs, saved);
  const db = new Database(path.join(profile, 'd5.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });

  const peer = await peerRelay(t);
  const endpoint = process.env.CINDY_HOST_ENDPOINT_DIR;
  t.after(() => {
    if (endpoint === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = endpoint;
  });
  process.env.CINDY_HOST_ENDPOINT_DIR = profile;
  for (const [file, api] of [
    ['endpoint.global.json', PARITY_ENDPOINT],
    ['endpoint.json', 'https://peer.invalid'],
  ]) {
    fs.writeFileSync(
      path.join(profile, file),
      JSON.stringify({ authApiBaseUrl: 'https://account.invalid', deviceLinkApiBaseUrl: api }),
    );
  }
  let home = true,
    away = true,
    fault = false,
    revoked = false,
    missing = false;
  let extra = false;
  let localMember = 'member-1';
  let calls = 0;
  const upstream = createHostServerApi({
    token: () => 'synthetic',
    refresh: async () => false,
    invalidate: async () => assert.fail(),
    locale: () => 'en',
  });
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, _init: RequestInit, check: () => void) => {
    check();
    calls++;
    const end = new URL(url).pathname.split('/').at(-1);
    if (end === 'received') return Response.json(missing ? {} : { shares: home ? [parityRow('share-a', localMember), ...(extra ? [parityRow('share-b', 'member-2')] : [])] : [] });
    if (end === 'identity-card') return Response.json({ card: 'synthetic' });
    assert.ok(['session', 'directory'].includes(end ?? ''));
    if (fault) return Response.json({});
    const member = parityRow('away', revoked ? 'replaced' : 'member-away');
    member.owner.region = 'cn';
    return Response.json({
      shares: away ? [member] : [],
      credential: away ? 's'.repeat(43) : null,
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      directoryReadSupported: true,
    });
  });
  const desktopSettings = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    getRemoteControlAccount: getRemoteControlAccountForSession,
    ...createAvailabilityPolicy(async () => {}),
    preserveUnreadable: false,
  });
  await desktopSettings.writeDeviceLinkSetting('agentNetEnabled', false);
  await desktopSettings.writeDeviceLinkSetting('remoteControlEnabled', true);

  const relay = await startRelay(t);
  const sharePeer = await startSharePeer(t, relay.url, 'share-a');
  let holdGen = 0;
  const noWrite = () => {
    assert.fail('Read-only received-catalog flow must never write');
  };
  const hostRef: { current: ReturnType<typeof createHostDeviceLink> | null } = { current: null };
  const confirmations = createHostConfirmations({
    current: () => getActiveDataOwnerPushStamp().dataOwnerId === OWNER,
    onRegistered: createWave4WindowRegistrar((reg, binding) => {
      assert.equal(reg.owner.dataOwnerId, OWNER);
      assert.ok(binding.role === 'main' || binding.role === 'secondary');
    }),
  });
  t.after(confirmations.close);
  const requested = alias ? path.join(tmp, 'alias') : profile;
  if (alias) fs.symlinkSync(profile, requested, 'junction');
  let region: 'cn' | 'global' = 'global';
  let blocked = '';
  const backlog: Array<{ id: string; guard: WsWireGuard; allowed: boolean; detail: boolean }> = [];
  let scrubbed = 0;
  let onQueue: (() => unknown) | undefined;
  let changed: unknown;
  const captured: typeof backlog = [];
  const services: ProviderDirectoryServices = {
    profileDir: requested,
    sessionControlAdmission: handover ? { profile, current: () => lease } : undefined,
    taskWriteAdmission: { profileHoldGeneration: () => holdGen },
    account: { authenticated: true, get realm() { return region; } },
    accountUser: { id: OWNER, passportId: 'guest-passport' },
    currentDeviceId: 'host',
    serverApi: upstream,
    hostWriteRefusal: () => null,
    captureDocument: (ctx) => confirmations.captureDocument(ctx, getActiveDataOwnerPushStamp, lease),
  };
  const bindings = providerDirectoryFamily.bind(wireProviderDirectory(services));
  const sharedModelSource = createHostSharedModelSource({
    serverApi: upstream, account: () => services.account, deviceId: () => 'host', deviceLink: () => hostRef.current,
    passportId: () => 'guest-passport', holdGeneration: () => holdGen, isProfileHeld: () => false, onProfileHold: () => () => {},
    warn: code => assert.fail(code),
  });
  t.after(() => sharedModelSource.close());
  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'fixture',
    providerDirectory: {
      services, link: () => hostRef.current, realm: 'global',
      peerSocket: (_, headers) => new WebSocket(peer.url, { headers }),
      shareSession: () => sharedModelSource.directorySession,
    },
    modelCatalog: sharedModelSource.modelCatalog,
    profileHoldGeneration: () => holdGen,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    createWebSocket(target, headers) {
      const socket = new WebSocket(target, { headers });
      return Object.assign(socket, {
        sendGuarded(data: string, guard: WsWireGuard) {
          const frame = JSON.parse(data) as Envelope;
          if (frame.kind === 'invoke-result' && frame.id === blocked) {
            backlog.push({ id: blocked, guard, allowed: guard.isAuthorized?.() === true, detail: data.includes('anthropic') });
            captured.push(backlog[0]);
            changed = onQueue?.();
          } else socket.send(data);
        },
        scrubUnauthorizedPending() {
          for (const entry of backlog.splice(0)) {
            if (entry.guard.isAuthorized?.() || !entry.guard.replacement) continue;
            scrubbed++;
            socket.send(entry.guard.replacement);
          }
        },
      });
    },
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    disableShareAvailability: noWrite,
    send: noWrite,
    preparePiSkillRuntime: noWrite,
    createRuntimeSession: noWrite,
    publish: noWrite,
    closeRuntimeSession: noWrite,
    atContext: noWrite,
    abortRuntimeSession: noWrite,
    onProjectTaskStatus: noWrite,
    assertRemoteInputControlBoundary: noWrite,
    setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  hostRef.current = host;
  setCurrentDbClient(client, OWNER);
  t.after(async () => {
    await host.stop();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await until(() => host.state().status === 'online');
  assert.equal(typeof host.captureLocalSshAccess, 'function');
  assert.equal(typeof host.sshDeviceControlDisabled, 'function');
  assert.equal(typeof host.sshAccess, 'function');
  assert.equal(typeof host.sshAccessSignedOut, 'function');
  assert.equal(typeof host.invokeGuardedDeviceRead, 'function');
  assert.equal(typeof host.createReceivedCatalogInvoke, 'function');
  assert.equal(typeof host.adaptReceivedPeerCatalog, 'function');

  const controller = await startController(t, relay.url, 'desk');

  const instance = 'fixture',
    token = randomUUID();
  const entries = HOST_IPC_FAMILIES['provider-directory']!;
  const lifetime = 'internal:document-lifetime';
  const readOwner = getActiveDataOwnerPushStamp;
  const ipcRoute = createHostIpcRoute({
    entries,
    bindings,
    instanceId: instance,
    readOwnerStamp: readOwner,
    assertWritable: lease.assertCurrent,
  });
  const server = createHostServer({
    instanceId: instance,
    token,
    ipcRoute,
    events: createEventHub(),
    nativeWindowPublicKey: await pairedKey(instance),
    readSessionOwnerStamp: readOwner,
    probe: async () => ({ pid: process.pid, runtime: { state: 'ready' } }),
    connectController(caller: string, send: () => boolean) {
      const disconnect = confirmations.connect(caller, send),
        register = disconnect.registerDocument;
      return Object.assign(disconnect, {
        registerDocument: (id: string, deliver: () => boolean) => {
          const stamp = readOwner();
          return stamp.dataOwnerId ? register(id, stamp, deliver) : null;
        },
      });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;

  async function window(role: 'main' | 'secondary' | 'tool') {
    const owner = readOwner();
    const stream = { instance, owner, id: randomUUID(), signal: new AbortController().signal };
    const headers = {
      authorization: 'Bearer ' + token,
      'x-cindy-host-instance': instance,
      'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const frame = {
      parent: null,
      isDestroyed: () => false,
      send() {},
      url: 'file:///index.html' + (role === 'secondary' ? '?secondaryWindow=1' : role === 'tool' ? '?tool=1' : ''),
    };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({
      main: () => (role === 'main' ? win : null),
      fromSender: () => win,
      secondary: () => role === 'secondary',
      trusted: (candidate) => candidate === win,
      shell: (address) => address === 'file:///index.html',
    });
    const ready = Promise.withResolvers<void>();
    const live = startHostEventStream({
      confirmations: true,
      onEvent() {},
      onError: ready.reject,
      wallpaperProgress: { owner: readOwner, connection: () => stream, onReady: (port) => roles.ready(port) },
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState: (value) => {
        if (value.status === 'connected') ready.resolve();
      },
    });
    t.after(() => live.stop());
    await ready.promise;
    const born = Date.now(),
      ts = born.toString(16).padStart(12, '0');
    const doc = { id: ts.slice(0, 8) + '-' + ts.slice(8) + '-7' + randomUUID().slice(15), abort: new AbortController() };
    roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, doc);
    const proof = roles.open(doc.id, doc.abort.signal, stream, { ...owner, canEnterApp: true }, born, () => true);
    async function post(channel: string, body: object): Promise<{ status: number; body: { result?: unknown } }> {
      const entry = entries.find((item) => item.channel === channel);
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST',
        headers: {
          ...headers,
          'x-cindy-ipc-document': doc.id,
          'content-type': 'application/json',
          ...(entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : {}),
        },
        body: JSON.stringify({ ...body, owner }),
      });
      return { status: response.status, body: await response.json() };
    }
    const opened = await post(lifetime, { operation: 'open', born, windowBinding: proof?.metadata });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result;
    return {
      read: (input: object) => post(PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, { args: [input], documentTicket: ticket }),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
    };
  }
  function raw(id: string, includeCatalog = true) {
    return new Promise<InvokeResultPayload>(resolve => {
      const off = controller.onFrame(env => {
        if (env.kind === 'invoke-result' && env.id === id) {
          off();
          resolve(env.payload as InvokeResultPayload);
        }
      });
      relay.socketFor('host')!.send(JSON.stringify({
        v: PROTOCOL_VERSION, kind: 'invoke', id, src: 'desk', dst: 'host',
        payload: { channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, args: [{ includeCatalog }] },
      }));
    });
  }
  function closeShare() {
    relay.socketFor('host')!.send(JSON.stringify(scopedFrame(SHARE_A_PEER, {
      v: PROTOCOL_VERSION, kind: 'link-close', dst: 'host', payload: { reason: 'peer-closed' },
    })));
  }
  const pick = (request: object) => controller.invoke('host', { channel: CONTROLLED_MODEL_CATALOG_CHANNEL, args: [request] });
  return { controller, raw, pick, closeShare, retries: relay.retries, backlog, captured,
    set onQueue(cb: () => unknown) { onQueue = cb; },
    get changed() { return changed; },
    get scrubbed() { return scrubbed; },
    set blocked(id: string) { blocked = id; },
    set realm(v: typeof region) { region = v; },
    desktopSettings, sharePeer, sharedModelSource, host, services, peer, window, prefs, saved, requested, tmp,
    get calls() { return calls; }, set away(v: boolean) { away = v; }, set home(v: boolean) { home = v; },
    set extra(v: boolean) { extra = v; }, set fault(v: boolean) { fault = v; }, set missing(v: boolean) { missing = v; },
    set revoked(v: boolean) { revoked = v; }, set localMember(v: string) { localMember = v; },
    hold() { holdGen++; }, detach() { hostRef.current = null; }, resume() { hostRef.current = host; },
  };
}

test('Host context window catalog reads the received share through the scoped link', async t => {
  const { desktopSettings, host, services, sharePeer, peer } = await fixture(t);
  sharePeer.state.reply = { ok: true, result: { providers: [{
    id: 'anthropic', name: 'Claude', connected: true, remoteInvocationEnabled: true,
    agents: ['claude-code'],
    models: { 'claude-code': [{
      id: 'shared-claude', contextWindow: 400_000, contextWindowMax: 1_000_000,
      contextWindowVerified: true,
    }] },
  }] } };
  const catalog = await readHostRemoteContextWindowCatalog(services, host, 'share:share-a');
  assert.equal(catalog.views[0]?.models['claude-code']?.[0]?.contextWindowMax, 1_000_000);
  assert.equal(sharePeer.invoked.length, 1);
  assert.equal(peer.invoked.length, 0);

  await assert.rejects(readHostRemoteContextWindowCatalog(services, host, 'share:missing'));
  await desktopSettings.setDeviceControlEnabled('share:share-a', false);
  await assert.rejects(readHostRemoteContextWindowCatalog(services, host, 'share:share-a'));
  assert.equal(sharePeer.invoked.length, 1);
  assert.equal(peer.invoked.length, 0);
});

test('choosing a model on a Host offers a received share, reads its models from the sharer and hears when the share ends', async t => {
  const received = await fixture(t);
  const { controller, pick, sharedModelSource, sharePeer } = received;
  const notices: unknown[] = [];
  controller.onFrame(frame => {
    if (frame.kind === 'push' && (frame.payload as { channel: string }).channel === CONTROLLED_MODEL_CATALOG_CHANGED) notices.push(frame.payload);
  });
  assert.ok((await controller.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] })).ok);

  assert.deepEqual(await pick({ op: 'locations' }), { ok: true, result: { status: 'complete', locations: [{
    agentDeviceId: 'share:share-a', name: 'Anthropic · Owner',
    favoriteSource: { shareId: 'share-a', memberId: 'member-1', providerId: 'anthropic', owner: { region: 'global' } },
  }] } });

  const models = await pick({ op: 'read', agentDeviceId: 'share:share-a', channel: 'maker:provider:list', args: [] });
  assert.ok(models.ok, JSON.stringify(models));
  assert.match(JSON.stringify(models.result), /"id":"anthropic"/);
  assert.doesNotMatch(JSON.stringify(models.result), /private@/);
  sharePeer.state.reply = { ok: true, result: ['claude-code'] };
  assert.deepEqual(await pick({ op: 'read', agentDeviceId: 'share:share-a', channel: 'maker:list-available-agents', args: [] }), sharePeer.state.reply);
  assert.deepEqual(sharePeer.invoked.map(({ channel, args }) => [channel, args]), [['maker:provider:list', []], ['maker:list-available-agents', []]]);

  received.home = false;
  await sharedModelSource.recheckAccess('share:share-a');
  await until(() => notices.length > 0);
  assert.deepEqual(await pick({ op: 'locations' }), { ok: true, result: { status: 'complete', locations: [] } });
  const ended = await pick({ op: 'read', agentDeviceId: 'share:share-a', channel: 'maker:provider:list', args: [] });
  assert.ok(!ended.ok);
  assert.equal(sharePeer.invoked.length, 2);
  assert.equal(notices.length, 1);
});

test('a Host that may not read received shares offers none in the picker, without asking the server, until it may again', async t => {
  const f = await fixture(t);
  const relay = ownerScopedUserDataPath('device-link-relay');
  const ownRelay = path.join(relay, 'config.json');
  const encryptedShares = path.join(relay, 'agent-net', 'sharing-v2.enc');
  fs.mkdirSync(path.dirname(encryptedShares), { recursive: true });
  const rules: Array<[string, () => unknown, () => unknown]> = [
    ['own relay', () => fs.writeFileSync(ownRelay, '{}'), () => fs.unlinkSync(ownRelay)],
    ['encrypted sharing', () => fs.writeFileSync(encryptedShares, ''), () => fs.unlinkSync(encryptedShares)],
    ['encrypted connections only', () => f.desktopSettings.writeDeviceLinkSetting('agentNetOnlyEncrypted', true),
      () => f.desktopSettings.writeDeviceLinkSetting('agentNetOnlyEncrypted', false)],
  ];
  const read = () => f.pick({ op: 'read', agentDeviceId: 'share:share-a', channel: 'maker:provider:list', args: [] });
  for (const [name, start, end] of rules) {
    await start();
    const calls = f.calls;
    assert.deepEqual(await f.pick({ op: 'locations' }), { ok: true, result: { status: 'complete', locations: [] } }, name);
    assert.equal(f.calls, calls, name);
    assert.equal((await read()).ok, false, name);
    await end();
    assert.match(JSON.stringify(await f.pick({ op: 'locations' })), /"share:share-a"/, name);
    assert.equal((await read()).ok, true, name);
  }
});

test('the share host admits only anonymous provider relay link opens', async t => {
  const { raw, sharePeer } = await fixture(t);
  const result = await raw('share-open');
  assert.ok(result.ok);
  assert.equal(sharePeer.invoked.length, 1, JSON.stringify(sharePeer.opened.map(frame => frame.capabilities)));
  assert.equal(sharePeer.opened[0]?.controllerName, PROVIDER_SHARE_NEUTRAL_DEVICE_NAME);
  assert.equal(sharePeer.opened[0]?.capabilities?.includes('orca-catalog-invalidations-v1'), false);
  assert.match(JSON.stringify(result.result), /"id":"anthropic"/);
});

test('reusing a controller request id cannot replay removed shares', async t => {
  const f = await fixture(t);
  const id = 'req-catalog-replay-1';
  const first = await f.raw(id);
  assert.ok(first.ok);
  assert.match(JSON.stringify(first.result), /"id":"anthropic"/);
  assert.match(JSON.stringify(first.result), /share-a/);
  f.home = false;
  for (const request of ['fresh', id]) {
    const reply = await f.raw(request);
    assert.ok(reply.ok);
    assert.doesNotMatch(JSON.stringify(reply.result), /share-a|"id":"anthropic"/);
  }
});

test('a lost reliable frame gets a denial on the same sequence, then new reads progress', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const result = await f.raw('drop-first');
  assert.equal(result.ok, false);
  assert.ok(f.retries.length > 1);
  assert.match(f.retries[0].data, /share-a/);
  for (const frame of f.retries.slice(1)) {
    assert.equal(frame.seq, f.retries[0].seq);
    assert.match(frame.data, /PERMISSION_DENIED/);
    assert.doesNotMatch(frame.data, /share-a|anthropic/);
  }
  assert.match(JSON.stringify(await f.raw('new-frame')), /"id":"anthropic"/);
});

test('a pressured outbox never retries the previous catalog body after hold', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const send = DeviceLinkClient.prototype.sendInvokeResult;
  const attempts: boolean[] = [];
  t.mock.method(DeviceLinkClient.prototype, 'sendInvokeResult', function (this: DeviceLinkClient, ...args: Parameters<typeof send>) {
    if (args[1] === 'pressure') {
      attempts.push(args[2].ok);
      if (attempts.length === 1) {
        f.hold();
        throw new DeviceLinkError('BACKPRESSURE', 'fixture');
      }
    }
    return send.apply(this, args);
  });
  const denied = await f.raw('pressure');
  assert.equal(denied.ok, false);
  assert.doesNotMatch(JSON.stringify(denied), /share-a|"id":"anthropic"/);
  assert.deepEqual(attempts, [true, false]);
  assert.match(JSON.stringify(await f.raw('new-request')), /"id":"anthropic"/);
});

test('queued wire data expires before retry and same-id requests recheck each source independently', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const relay = ownerScopedUserDataPath('device-link-relay');
  fs.mkdirSync(relay, { recursive: true });
  const config = path.join(relay, 'config.json');
  const changes: Array<[string, () => unknown, () => unknown]> = [
    ['removed', () => f.home = false, () => f.home = true],
    ['disabled', () => f.desktopSettings.setDeviceControlEnabled('share:share-a', false),
      () => f.desktopSettings.setDeviceControlEnabled('share:share-a', true)],
    ['region', () => f.realm = 'cn', () => f.realm = 'global'],
    ['hold', () => f.hold(), () => undefined],
    ['private', () => fs.writeFileSync(config, '{}'), () => fs.unlinkSync(config)],
    ['connection', () => f.detach(), () => f.resume()],
  ];
  for (const [id, change, restore] of changes) {
    const before = f.scrubbed;
    f.blocked = id;
    f.onQueue = change;
    const expired = await f.raw(id);
    await f.changed;
    const item = f.captured.pop();
    assert.ok(item?.allowed && item.detail, id);
    assert.equal(expired.ok, false, id);
    assert.equal(item.guard.isAuthorized?.(), false);
    assert.equal(f.scrubbed, before + 1);
    assert.equal(f.backlog.length, 0);
    f.blocked = '';
    if (id !== 'hold') assert.doesNotMatch(JSON.stringify(await f.raw(id)), /share-a|"id":"anthropic"/, id);
    await restore();
    assert.match(JSON.stringify(await f.raw(id)), /"id":"anthropic"/, id);
    assert.equal(item.guard.isAuthorized?.(), false);
  }
});

test('profile aliases bind the admitted physical root, including during replacement', async t => {
  const f = await fixture(t, true);
  assert.ok((await f.raw('alias', false)).ok);
  f.sharePeer.state.hold = true;
  const late = f.raw('alias-in-flight');
  await until(() => f.sharePeer.held.length === 1);
  fs.unlinkSync(f.requested);
  fs.mkdirSync(f.requested);
  f.sharePeer.finish();
  assert.equal((await late).ok, false);
  assert.equal((await f.raw('changed', false)).ok, false);
});

test('the assembled directory retires an accepted share before its delayed catalog arrives', { timeout: 9000 }, async t => {
  const f = await fixture(t);
  f.sharePeer.state.hold = true;
  const pending = f.raw('closed-share');
  await until(() => f.sharePeer.held.length === 1);
  f.closeShare();
  const closed = await pending;
  assert.equal(closed.ok, true);
  const { shares } = closed.result as { shares: Array<{ shareId: string; catalog: unknown }> };
  assert.deepEqual(shares.find(row => row.shareId === 'share-a')?.catalog, {
    providers: [], providerContinuity: { stale: true, remainingMs: 0 },
  });
  assert.equal(f.sharePeer.held.length, 1);
  f.sharePeer.finish();
  await f.host.drainGuardedDeviceReads();
});

test('the share list still names this region when the other region cannot be read, and asks to be read again', async t => {
  const f = await fixture(t);
  f.fault = true;
  const partial = await f.raw('peer-region-down', false);
  assert.ok(partial.ok);
  const { ready, shares } = partial.result as { ready: boolean; shares: Array<{ shareId: string; status: string }> };
  assert.equal(ready, false);
  assert.deepEqual(shares.map(row => [row.shareId, row.status]), [['share-a', 'active']]);
  assert.equal(f.host.peerRegionShare('away'), null);
  f.fault = false;
  const complete = await f.raw('peer-region-back', false);
  assert.ok(complete.ok);
  const full = complete.result as { ready: boolean; shares: Array<{ shareId: string }> };
  assert.equal(full.ready, true);
  assert.deepEqual(full.shares.map(row => row.shareId).sort(), ['away', 'share-a']);
  assert.deepEqual(['away', 'share-a'].map(id => f.host.peerRegionShare(id)), [true, false]);
});

test('a Host started on its own, with no profile handed over from Desktop, still lists received shares and their models', async t => {
  const f = await fixture(t, false, false);
  const reply = await f.raw('standalone');
  assert.ok(reply.ok, JSON.stringify(reply));
  const { ready, shares } = reply.result as { ready: boolean; shares: Array<{ shareId: string; catalog?: { providers: unknown[] } }> };
  assert.equal(ready, true);
  assert.deepEqual(shares.map(row => row.shareId).sort(), ['away', 'share-a']);
  assert.equal(shares.find(row => row.shareId === 'share-a')?.catalog?.providers.length, 1, JSON.stringify(shares));
  await assert.doesNotReject(readHostRemoteContextWindowCatalog(f.services, f.host, 'share:share-a'));
  f.hold();
  f.detach();
  assert.equal((await f.raw('standalone-detached')).ok, false);
});

test('four overlapping share list reads all get the list', async t => {
  const f = await fixture(t);
  f.sharePeer.state.hold = true;
  const replies = [f.raw('burst-1')];
  await until(() => f.sharePeer.held.length === 1);
  replies.push(...[2, 3, 4].map(index => f.raw(`burst-${index}`, false)));
  f.sharePeer.finish();
  for (const reply of await Promise.all(replies)) {
    assert.ok(reply.ok);
    const { ready, shares } = reply.result as { ready: boolean; shares: Array<{ shareId: string }> };
    assert.equal(ready, true);
    assert.deepEqual(shares.map(row => row.shareId).sort(), ['away', 'share-a']);
  }
});

test('two overlapping share list reads both get the list', async t => {
  const f = await fixture(t);
  f.sharePeer.state.hold = true;
  const first = f.raw('overlap-1');
  await until(() => f.sharePeer.held.length === 1);
  const second = f.raw('overlap-2', false);
  f.sharePeer.finish();
  for (const reply of await Promise.all([first, second])) {
    assert.ok(reply.ok);
    const { ready, shares } = reply.result as { ready: boolean; shares: Array<{ shareId: string }> };
    assert.equal(ready, true);
    assert.deepEqual(shares.map(row => row.shareId).sort(), ['away', 'share-a']);
  }
});

test('disabled peers do not disclose metadata or suppress another region or share', async t => {
  const f = await fixture(t);
  f.extra = true;
  await f.desktopSettings.setDeviceControlEnabled('share:share-b', false);
  await f.desktopSettings.setDeviceControlEnabled('owner-mac-away', false);
  const result = await f.raw('mixed', false);
  assert.ok(result.ok);
  assert.match(JSON.stringify(result.result), /share-a/);
  assert.doesNotMatch(JSON.stringify(result.result), /share-b|away/);
  assert.equal(f.sharePeer.invoked.length + f.peer.invoked.length, 0);
});

test('received directory binds native and Device Link calls to the same checked region pair', { timeout: 30_000 }, async (context) => {
  const f = await fixture(context);
  const { controller, desktopSettings, sharePeer, host, peer, window, prefs, saved } = f;
  const positive = await controller.invoke('host', {
    channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
    args: [{ includeCatalog: true }],
  });
  assert.equal(positive.ok, true, JSON.stringify(positive));

  const payload = positive.result as {
    ready: boolean;
    shares: Array<{ shareId: string; catalog: { providers: Array<Record<string, unknown>> } }>;
  };
  assert.equal(payload.ready, true);
  assert.equal(payload.shares.length, 2);
  assert.equal(payload.shares[1].catalog.providers[0].id, 'openai');
  assert.equal(peer.invoked.length, 1);
  assert.equal(payload.shares[0]!.shareId, 'share-a');
  assert.equal(payload.shares[0]!.catalog.providers[0]!.id, 'anthropic');
  assert.equal('subscriptionAccount' in payload.shares[0]!.catalog.providers[0]!, false);
  assert.equal(sharePeer.invoked.length, 1);
  assert.equal(sharePeer.invoked[0]!.channel, RECEIVED_CATALOG_SHARE_CHANNEL);

  const a = await window('main'),
    b = await window('secondary');
  const unsigned = await window('tool');
  assert.equal((await unsigned.read({})).status, 403);
  const requests = f.calls;
  const privateDirectory = ownerScopedUserDataPath('device-link-relay');
  fs.mkdirSync(privateDirectory, { recursive: true });
  const config = path.join(privateDirectory, 'config.json');
  fs.writeFileSync(config, '{}');
  assert.equal((await a.read({})).status, 403);
  fs.unlinkSync(config);
  await desktopSettings.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
  assert.equal((await b.read({})).status, 403);
  await desktopSettings.writeDeviceLinkSetting('agentNetOnlyEncrypted', false);
  assert.equal(f.calls, requests);
  const brief = await a.read({ includeCatalog: false });
  assert.equal(brief.status, 200, JSON.stringify(brief.body));
  const preview = brief.body.result as typeof payload;
  assert.equal(preview.ready, true);
  assert.deepEqual(
    preview.shares.map((row) => [row.shareId, row.catalog]),
    [
      ['share-a', null],
      ['away', null],
    ],
  );
  assert.equal(sharePeer.invoked.length, 1);
  assert.equal(peer.invoked.length, 1);
  const detail = await b.read({ capabilities: ['provider-logo-kinds-v2'] });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.deepEqual(sharePeer.invoked.at(-1)?.args, [{ capabilities: ['provider-logo-kinds-v2'] }]);
  const get = async () => {
    const response = await controller.invoke('host', { channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, args: [] });
    assert.ok(response.ok);
    return response.result as typeof payload;
  };
  f.away = false;
  assert.equal((await get()).shares.length, 1);
  f.home = false;
  assert.deepEqual(await get(), { ready: true, shares: [] });
  f.fault = true;
  assert.deepEqual(await get(), { ready: false, shares: [] });
  f.fault = false;
  f.missing = true;
  assert.deepEqual(await get(), { ready: false, shares: [] });
  f.missing = false;
  f.away = true;
  assert.equal((await get()).shares[0]?.shareId, 'away');
  f.home = true;
  sharePeer.state.hold = true;
  const closing = a.read({});
  await until(() => sharePeer.held.length === 1);
  assert.deepEqual((await b.read({ includeCatalog: false })).body.result, { ready: false, shares: [] });
  assert.equal((await a.retire()).status, 200);
  sharePeer.finish();
  assert.notEqual((await closing).status, 200);
  const duringHold = b.read({});
  await until(() => sharePeer.held.length === 1);
  f.hold();
  sharePeer.finish();
  assert.notEqual((await duringHold).status, 200);
  const pending = controller.invoke('host', { channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, args: [] });
  await until(() => sharePeer.held.length === 1);
  f.revoked = true;
  sharePeer.finish();
  assert.equal((await pending).ok, false);
  f.revoked = false;
  const swapped = b.read({});
  await until(() => sharePeer.held.length === 1);
  f.localMember = 'member-2';
  sharePeer.finish();
  assert.notEqual((await swapped).status, 200);
  f.localMember = 'member-1';
  const lost = controller.invoke('host', { channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, args: [] });
  await until(() => sharePeer.held.length === 1);
  await desktopSettings.setDeviceControlEnabled('share:share-a', false);
  sharePeer.finish();
  assert.equal((await lost).ok, false);
  await desktopSettings.setDeviceControlEnabled('share:share-a', true);
  assert.equal(fs.readFileSync(prefs, 'utf8'), saved);
  await until(() => host.guardedReadPartitions().length === 0);
  const changed = b.read({});
  await until(() => sharePeer.held.length === 1);
  commitVolatileAppSession('cloud', 'another-synthetic-owner', true);
  sharePeer.finish();
  assert.notEqual((await changed).status, 200);
  assert.equal(fs.readFileSync(prefs, 'utf8'), saved);
});

async function peerRelay(t: TestContext) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const invoked: string[] = [];
  let remote: WebSocket;
  let guest: WebSocket;
  server.on('connection', (socket, request) => {
    const host = request.headers.authorization === 'Bearer synthetic';
    if (host) remote = socket;
    else {
      assert.ok(request.headers.authorization?.startsWith('ProviderShareGuest '));
      guest = socket;
    }
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString());
      const src = host ? 'owner-mac-away' : 'host';
      if (frame.kind === 'hello') {
        socket.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: {
              serverProtocolVersion: PROTOCOL_VERSION,
              deviceId: src,
              userId: 'synthetic',
              capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
            },
          }),
        );
      } else if (frame.dst && host) {
        guest.send(
          JSON.stringify({
            ...frame,
            src,
            providerShare: {
              shareId: 'away',
              target: { role: 'guest', memberId: 'member-away' },
              source: { role: 'host' },
            },
          }),
        );
      } else if (frame.dst) {
        assert.equal(frame.providerShare.shareId, 'away');
        assert.equal(frame.dst, 'owner-mac-away');
        remote.send(JSON.stringify({ ...frame, providerShare: undefined, src }));
      }
    });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'ws://127.0.0.1:' + address.port;
  const source = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic',
    getHello: () => ({
      deviceName: 'peer',
      platform: process.platform,
      appVersion: 'fixture',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }),
  });
  source.onFrame((frame) => {
    if (frame.kind === 'link-open')
      source.sendLinkAccept('host', frame.id!, {
        appVersion: 'fixture',
        allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      });
    if (frame.kind === 'invoke') {
      invoked.push((frame.payload as { channel: string }).channel);
      source.sendInvokeResult('host', frame.id!, {
        ok: true,
        result: { providers: [{ id: 'openai', name: 'Test', connected: true }] },
      });
    }
  });
  t.after(async () => {
    source.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  source.start();
  await source.waitUntilOnline(4000);
  return { url, invoked };
}

function launchPair() {
  const parent = Object.assign(new EventEmitter(), {
    connected: true,
    env: { CINDY_HOST_WINDOW_IPC: '1' },
    send(packet: object) {
      parent.emit('packet', packet);
    },
  });
  return parent as unknown as NodeJS.Process;
}

async function pairedKey(instanceId: string) {
  const host = launchPair(),
    desktop = launchPair();
  desktop.once('packet', (packet) => host.emit('message', packet));
  host.once('packet', () => announceHostWindowKey({ instanceId, baseUrl: 'http://127.0.0.1', token: randomUUID() }, desktop));
  return receiveHostWindowKey(instanceId, host);
}
