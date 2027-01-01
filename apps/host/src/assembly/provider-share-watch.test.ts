import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { InvokeResultPayload, ProviderShareOwned, ProviderShareRequestItem } from '@cindy/device-link';
import {
  assertRevocationCurrent,
  captureRevocation,
  closeControlSettingTarget,
  DEVICE_LINK_REVOCATION_COUNTS_V1,
  type DeviceLinkReadTarget,
} from '@cindy/maker-shared/device-link-revocation';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createProviderShareWindowPush } from '../../../desktop/src/main/host-window-adapters/providerShareWindowPushCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { PROVIDER_SHARE_IPC } from '../../../desktop/src/shared/providerShare.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostShareAccess, type ScopedShareRuntime } from '../agent/wave4/providerShareAccessCore.js';
import { createProviderGroupRemoteManage, type ProviderGroupRemoteCaller } from '../agent/wave4/providerGroup/remoteManage.js';
import { SLOW_FS_MARK } from '../loaders/test-slow-fs.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostProviderShareEvents } from './provider-share-events.js';
import { createHostProviderShareWatch } from './provider-share-watch.js';
import { createRequestDocumentRegistry } from './request-document.js';

const LINK_1 = 'a'.repeat(64);
const LINK_2 = 'b'.repeat(64);
const LINK_3 = 'c'.repeat(64);
const person = (displayName: string) => ({ displayName, avatarUrl: null, region: 'global' as const });

function requestItem(requestId: string, linkId: string): ProviderShareRequestItem {
  return {
    ...person(`Guest ${requestId}`),
    requestId,
    pairingCode: '5678',
    createdAt: '2026-12-25T10:00:00.000Z',
    expiresAt: '2026-12-25T11:00:00.000Z',
    linkId,
  };
}

function ownedShare(shareId: string, providerId: string, hostDeviceId: string, requests: ProviderShareRequestItem[]): ProviderShareOwned {
  return {
    shareId,
    providerId,
    providerLabel: providerId === 'anthropic' ? 'Claude' : 'OpenAI',
    hostDeviceId,
    createdAt: '2026-12-01T00:00:00.000Z',
    members: [],
    requests,
  };
}

async function setupTwoPortFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-watch-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource, { recursive: true });
  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  t.after(() => {
    if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData;
  });

  const state = {
    clock: Date.now(),
    held: false,
    holdGen: 0,
    online: true,
    closeEpochs: new Map<string, number>(),
    remoteAllowed: new Set<string>(['desk-1', 'desk-2']),
    disabledControlDeviceIds: [] as string[],
    revocationCounts: {} as Record<string, number>,
    desktopOwner: null as ReturnType<typeof getActiveDataOwnerPushStamp> | null,
    activeMarked: [] as number[],
  };

  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile,
    importSource,
    assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement(root) {
      return { profile: root, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const lease = occupancy.admission!;

  configureUserDataDir(profile);
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  state.desktopOwner = { ...getActiveDataOwnerPushStamp() };

  const openDb = (ownerId: string) => {
    const dbHandle = new Database(path.join(profile, `${ownerId}.sqlite`));
    const dbClient = createDbClientForHandle({ db: dbHandle, drizzle: drizzle(dbHandle, { schema }) });
    setCurrentDbClient(dbClient, ownerId);
    t.after(() => {
      clearCurrentDbClient(dbClient);
      dbHandle.close();
    });
  };
  openDb('owner-a');

  const registry = createRequestDocumentRegistry();
  const revSettings = () => ({
    status: 'ready' as const,
    ownerId: getActiveDataOwnerPushStamp().dataOwnerId ?? '',
    profileKey: profile,
    disabledControlDeviceIds: state.disabledControlDeviceIds,
    evidence: { format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: { ...state.revocationCounts } },
  });
  const revScope = () => ({ ownerId: getActiveDataOwnerPushStamp().dataOwnerId ?? '', profileKey: profile });
  const revocation = {
    capture: (target: DeviceLinkReadTarget) => captureRevocation(target, revSettings(), revScope()),
    assertCurrent: (cap: ReturnType<typeof captureRevocation>) => assertRevocationCurrent(cap, revSettings(), revScope()),
  };

  const sent: Record<'main' | 'side', unknown[][]> = { main: [], side: [] };
  const notices: Array<{ title: string; body: string }> = [];
  const desktop = createProviderShareWindowPush({
    windows: () => (['main', 'side'] as const).map(name => ({ name, webContents: { send: (...args: unknown[]) => { sent[name].push(args); } } })),
    role: win => (win.name === 'main' ? 'app' : 'sidebar'),
    currentOwner: () => state.desktopOwner,
    focusMain: () => ({ name: 'main' as const, webContents: { send: (...args: unknown[]) => { sent.main.push(args); } } }),
    notify: (title, body) => { notices.push({ title, body }); },
    translate: (key, params) => (Object.keys(params).length ? `${key}:${Object.values(params).join('|')}` : key),
    notesChanged: () => true,
    rememberIssued: () => {},
    now: () => state.clock,
  });

  const runtimeListeners = new Set<() => void>();
  const boundaryListeners = new Set<() => void>();
  const onlineListeners = new Set<() => void>();
  let liveRuntime: {
    key: string;
    current: boolean;
    owned: ProviderShareOwned[] | null;
    ownedListeners: Set<() => void>;
    scoped: ScopedShareRuntime;
  } | null = null;

  const makeRuntime = (key: string) => {
    const ownedListeners = new Set<() => void>();
    const entry = {
      key,
      current: true,
      owned: [] as ProviderShareOwned[] | null,
      ownedListeners,
      scoped: null as unknown as ScopedShareRuntime,
    };
    entry.scoped = {
      current: () => entry.current,
      owned: {
        loaded: () => entry.owned,
        onChanged(listener: () => void) {
          ownedListeners.add(listener);
          return () => { ownedListeners.delete(listener); };
        },
      },
      receivedShares: {
        list: () => [],
        snapshot: () => ({ invitations: [] }),
        state: () => 'confirmed',
        reads: { changeSequence: () => 0 },
        onChanged: () => () => {},
      },
    } as unknown as ScopedShareRuntime;
    return entry;
  };

  const swapRuntime = (next: ReturnType<typeof makeRuntime> | null) => {
    if (liveRuntime) liveRuntime.current = false;
    liveRuntime = next;
    for (const listener of [...runtimeListeners]) listener();
  };

  const access = createHostShareAccess({
    live: () => liveRuntime?.scoped ?? null,
    onRuntimeChanged(listener) {
      runtimeListeners.add(listener);
      return () => { runtimeListeners.delete(listener); };
    },
  });

  const events = createHostProviderShareEvents({
    publish(event) {
      desktop.receive(event.channel, event.payload, event.ownerStamp);
    },
    ownerStamp: () => getActiveDataOwnerPushStamp(),
    selfDeviceId: () => 'self-mac',
    now: () => state.clock,
  });
  const detachEvents = events.attach({
    access,
    lifecycle: {
      runtimeKey: () => liveRuntime?.key ?? null,
      owner: () => null,
    },
    owner: { capture: () => () => {} },
  });
  t.after(() => detachEvents());

  const remoteCalls: Array<{ deviceId: string; command: unknown }> = [];
  let remoteHandler: (deviceId: string, request: unknown) => Promise<InvokeResultPayload> = async () => ({
    ok: true,
    result: { result: { ok: true }, respondedAt: state.clock },
  });
  const invoke = async (deviceId: string, _channel: string, args: unknown[], opts?: { preSend?: () => void }) => {
    opts?.preSend?.();
    remoteCalls.push({ deviceId, command: args[0] });
    return remoteHandler(deviceId, args[0]);
  };
  const linkObj = {
    getRemoteLinkCloseEpoch: (deviceId: string) => state.closeEpochs.get(deviceId) ?? 0,
    invokeRemote: invoke,
    invokeBackground: invoke,
  };

  const approvalFileFor = () => path.join(profile, `${getActiveDataOwnerPushStamp().dataOwnerId ?? 'none'}-approval-windows.json`);
  const readViaPeer = async (hostDeviceId: string) => {
    const closeEpoch = linkObj.getRemoteLinkCloseEpoch(hostDeviceId);
    const revCap = revocation.capture(['device', hostDeviceId] as const);
    const check = () => {
      if (!state.remoteAllowed.has(hostDeviceId)) throw new Error('ACCESS_REVOKED');
      if (linkObj.getRemoteLinkCloseEpoch(hostDeviceId) !== closeEpoch) throw new Error('ACCESS_REVOKED');
      revocation.assertCurrent(revCap);
    };
    check();
    const res = await invoke(hostDeviceId, 'provider-group:remote', [{ action: 'manage-share', command: { action: 'owned', range: '7d' } }], { preSend: check });
    check();
    if (!res.ok) throw new Error(res.error?.message ?? 'remote read failed');
    const payload = (res.result as { result?: { ready?: boolean; shares?: ProviderShareOwned[] } } | null)?.result;
    if (!payload?.ready || !Array.isArray(payload.shares)) throw new Error('snapshot unavailable');
    return payload.shares;
  };

  const warnings: Array<{ message: string; details?: Record<string, unknown> }> = [];
  const watch = createHostProviderShareWatch({
    events,
    lifecycle: {
      runtimeKey: () => liveRuntime?.key ?? null,
      onRuntimeChanged(listener) {
        runtimeListeners.add(listener);
        return () => { runtimeListeners.delete(listener); };
      },
      onOwnedChanged: listener => access.onOwnedChanged(listener),
      markActive: ms => state.activeMarked.push(ms),
    },
    ownerStamp: () => getActiveDataOwnerPushStamp(),
    isProfileHeld: () => state.held,
    holdGeneration: () => state.holdGen,
    online: () => state.online,
    onBoundary(listener) {
      boundaryListeners.add(listener);
      return () => { boundaryListeners.delete(listener); };
    },
    onOnlineChanged(listener) {
      onlineListeners.add(listener);
      return () => { onlineListeners.delete(listener); };
    },
    capturePeerAccess(hostDeviceId) {
      const closeEpoch = linkObj.getRemoteLinkCloseEpoch(hostDeviceId);
      const revCap = revocation.capture(['device', hostDeviceId] as const);
      if (revCap.state !== 'current' || !state.remoteAllowed.has(hostDeviceId)) return null;
      return () => {
        if (!state.remoteAllowed.has(hostDeviceId)) throw new Error('ACCESS_REVOKED');
        if (linkObj.getRemoteLinkCloseEpoch(hostDeviceId) !== closeEpoch) throw new Error('ACCESS_REVOKED');
        revocation.assertCurrent(revCap);
      };
    },
    readWatchedShares: readViaPeer,
    now: () => state.clock,
    warn(message, details) { warnings.push({ message, details }); },
  });
  watch.start();
  t.after(() => watch.stop());

  const openRemoteManage = () => {
    const lifetime = new AbortController();
    t.after(() => lifetime.abort());
    return createProviderGroupRemoteManage({
      sessionControl: { profile: lease.profile, current: () => lease },
      lifetime: lifetime.signal,
      readOwner: getActiveDataOwnerPushStamp,
      isBoundaryPending: isAppSessionBoundaryPending,
      isProfileHeld: () => state.held,
      holdGeneration: () => state.holdGen,
      localDeviceId: () => 'self-mac',
      captureDocument: (ctx, readOwner, delivery) => registry.capture(ctx as never, readOwner, delivery),
      deviceLink: () => linkObj,
      captureRemoteAccess: deviceId => () => state.remoteAllowed.has(deviceId),
      revocation: () => revocation,
      readDeviceCatalog: async () => [],
      approvalWindowsFile: approvalFileFor,
      onApprovalWatchRegistered: watch.remoteManage.onApprovalWatchRegistered,
      forgetWatchedRequest: watch.remoteManage.forgetWatchedRequest,
      rememberClipboardText: () => {},
      now: () => state.clock,
    });
  };

  let remoteManage = openRemoteManage();
  const first = makeRuntime('share-runtime:1');
  swapRuntime(first);

  function caller(docId = 'doc-1') {
    const docAbort = new AbortController();
    const reqAbort = new AbortController();
    const owner = getActiveDataOwnerPushStamp();
    const ctx: ProviderGroupRemoteCaller = {
      caller: 'local',
      callerDocument: docId,
      owner,
      signal: reqAbort.signal,
      assertCallerAuthorized() {},
      registerReplyCheck() {},
      onReplyFinished() {},
    };
    registry.bindAuthenticatedRequest(ctx as never, { connection: Symbol('conn'), document: docId, owner, signal: docAbort.signal });
    return ctx;
  }

  return {
    profile,
    state,
    events,
    watch,
    remoteCalls,
    warnings,
    notices,
    sent,
    makeRuntime,
    swapRuntime,
    openDb,
    openRemoteManage,
    caller,
    get remoteManage() { return remoteManage; },
    setRemoteManage(next: ReturnType<typeof createProviderGroupRemoteManage>) { remoteManage = next; },
    setRemoteHandler(fn: typeof remoteHandler) { remoteHandler = fn; },
    emitLifecycleRefresh() {
      if (!liveRuntime) return;
      for (const listener of [...liveRuntime.ownedListeners]) listener();
    },
    fireBoundary() { for (const listener of [...boundaryListeners]) listener(); },
    setOnline(next: boolean) {
      state.online = next;
      for (const listener of [...onlineListeners]) listener();
    },
    bumpCloseEpoch(deviceId: string) {
      state.closeEpochs.set(deviceId, (state.closeEpochs.get(deviceId) ?? 0) + 1);
    },
    revokeDevice(deviceId: string) {
      const next = closeControlSettingTarget({
        disabledControlDeviceIds: state.disabledControlDeviceIds,
        revocationCounts: state.revocationCounts,
      }, ['device', deviceId]);
      if (next.control) state.disabledControlDeviceIds = [...next.control.disabledControlDeviceIds];
      state.revocationCounts[next.count.key] = next.count.value;
    },
    takeMainWatched() {
      return sent.main.splice(0)
        .filter(([channel]) => channel === PROVIDER_SHARE_IPC.REQUESTED)
        .map(([, payload]) => payload as { hostDeviceId: string; request: { requestId: string } });
    },
  };
}

test('two-port integration: remoteManage create-link feeds the same ShareEvents instance via coalesced lifecycle refresh, then forgets on approve/vanish', async t => {
  const f = await setupTwoPortFixture(t);
  let ownedByDevice: Record<string, ProviderShareOwned[]> = {
    'desk-1': [
      ownedShare('s-1', 'anthropic', 'desk-1', [requestItem('r-1', LINK_1)]),
      ownedShare('s-2', 'openai', 'desk-1', [requestItem('r-2', LINK_2)]),
    ],
  };
  let ownedReadCount = 0;

  f.setRemoteHandler(async (deviceId, raw) => {
    const req = raw as { action: string; command: { action: string; providerId?: string } };
    if (req.action === 'manage-share' && req.command.action === 'create-link') {
      const linkId = req.command.providerId === 'anthropic' ? LINK_1 : LINK_2;
      return {
        ok: true,
        result: {
          result: { link: `https://cindy.app/s#${linkId.slice(0, 6)}`, linkId, expiresAt: new Date(f.state.clock + 300_000).toISOString() },
          respondedAt: f.state.clock,
        },
      };
    }
    if (req.action === 'manage-share' && req.command.action === 'owned') {
      ownedReadCount++;
      return { ok: true, result: { result: { ready: true, shares: ownedByDevice[deviceId] ?? [] }, respondedAt: f.state.clock } };
    }
    return { ok: true, result: { result: { ok: true }, respondedAt: f.state.clock } };
  });

  await f.remoteManage.remoteManage({
    action: 'remote-manage',
    deviceId: 'desk-1',
    request: { action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } },
  }, f.caller('doc-1'));
  await f.remoteManage.remoteManage({
    action: 'remote-manage',
    deviceId: 'desk-1',
    request: { action: 'manage-share', command: { action: 'create-link', providerId: 'openai' } },
  }, f.caller('doc-2'));

  assert.equal(f.watch.watchingCount(), 2);
  assert.deepEqual(f.watch.activeHosts(), ['desk-1']);
  assert.equal(ownedReadCount, 0, 'create-link marks existing lifecycle active without firing eager duplicate polls');
  assert.ok(f.state.activeMarked.length >= 2);

  f.emitLifecycleRefresh();
  await f.watch.refresh('join-in-flight');
  assert.equal(ownedReadCount, 1, 'two links on the same hostDeviceId coalesce into one remote owned read');
  assert.deepEqual(f.takeMainWatched().map(item => [item.hostDeviceId, item.request.requestId]), [
    ['desk-1', 'r-1'],
    ['desk-1', 'r-2'],
  ]);
  assert.deepEqual(f.events.watchedRequests().map(item => item.request.requestId).sort(), ['r-1', 'r-2']);

  await f.remoteManage.remoteManage({
    action: 'remote-manage',
    deviceId: 'desk-1',
    request: { action: 'manage-share', command: { action: 'approve', requestId: 'r-1' } },
  }, f.caller('doc-3'));
  assert.deepEqual(f.events.watchedRequests().map(item => item.request.requestId), ['r-2'], 'remote approve forgets watched request on the same ShareEvents instance');

  ownedByDevice = { 'desk-1': [ownedShare('s-1', 'anthropic', 'desk-1', []), ownedShare('s-2', 'openai', 'desk-1', [])] };
  await f.watch.refresh('vanished');
  assert.equal(ownedReadCount, 2);
  assert.deepEqual(f.events.watchedRequests(), [], 'disappeared request clears on next remote read');

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const rec = (globalThis as Record<symbol, { seed: number; first: number[] } | undefined>)[SLOW_FS_MARK];
    assert.ok(rec && rec.first.length > 0 && rec.first.every(ms => ms > 0));
  }
});

test('two-port integration: reconnect recovers persisted watch, revocation and hold block reads, and account switch never leaks late results', async t => {
  const f = await setupTwoPortFixture(t);
  let ownedHook: (() => Promise<void>) | undefined;
  let desk1Shares: ProviderShareOwned[] = [ownedShare('s-1', 'anthropic', 'desk-1', [requestItem('r-reconn', LINK_1)])];
  let desk2Shares: ProviderShareOwned[] = [ownedShare('s-2', 'openai', 'desk-2', [requestItem('r-desk2', LINK_2)])];
  let failDesk1 = false;

  f.setRemoteHandler(async (deviceId, raw) => {
    const req = raw as { action: string; command: { action: string; providerId?: string } };
    if (req.action === 'manage-share' && req.command.action === 'create-link') {
      const linkId = deviceId === 'desk-1' ? LINK_1 : deviceId === 'desk-2' ? LINK_2 : LINK_3;
      return {
        ok: true,
        result: {
          result: { link: `https://cindy.app/s#${linkId.slice(0, 6)}`, linkId, expiresAt: new Date(f.state.clock + 300_000).toISOString() },
          respondedAt: f.state.clock,
        },
      };
    }
    if (req.action === 'manage-share' && req.command.action === 'owned') {
      await ownedHook?.();
      if (deviceId === 'desk-1' && failDesk1) {
        return { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_AGENT_UNAVAILABLE] desk-1 offline' } };
      }
      const shares = deviceId === 'desk-1' ? desk1Shares : desk2Shares;
      return { ok: true, result: { result: { ready: true, shares }, respondedAt: f.state.clock } };
    }
    return { ok: true, result: { result: { ok: true }, respondedAt: f.state.clock } };
  });

  await f.remoteManage.remoteManage({
    action: 'remote-manage',
    deviceId: 'desk-1',
    request: { action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } },
  }, f.caller('doc-1'));
  await f.remoteManage.remoteManage({
    action: 'remote-manage',
    deviceId: 'desk-2',
    request: { action: 'manage-share', command: { action: 'create-link', providerId: 'openai' } },
  }, f.caller('doc-2'));

  failDesk1 = true;
  await f.watch.refresh('isolated-failure');
  assert.deepEqual(f.takeMainWatched().map(item => [item.hostDeviceId, item.request.requestId]), [['desk-2', 'r-desk2']]);
  assert.deepEqual(f.events.watchedRequests().map(item => [item.hostDeviceId, item.request.requestId]), [['desk-2', 'r-desk2']]);
  failDesk1 = false;

  f.bumpCloseEpoch('desk-1');
  f.setOnline(false);
  f.swapRuntime(null);
  f.setOnline(true);
  f.swapRuntime(f.makeRuntime('share-runtime:2'));
  await f.watch.refresh('post-reconnect');
  assert.deepEqual(f.takeMainWatched().map(item => [item.hostDeviceId, item.request.requestId]), [['desk-1', 'r-reconn']]);

  f.state.held = true;
  f.state.holdGen++;
  f.fireBoundary();
  const callsWhileHeld = f.remoteCalls.length;
  await f.watch.refresh('while-held');
  assert.equal(f.remoteCalls.length, callsWhileHeld);
  f.state.held = false;
  f.fireBoundary();

  f.revokeDevice('desk-2');
  const callsBeforeRevoked = f.remoteCalls.length;
  desk2Shares = [ownedShare('s-2', 'openai', 'desk-2', [requestItem('r-revoked', LINK_2)])];
  await f.watch.refresh('desk-2-revoked');
  assert.equal(f.remoteCalls.slice(callsBeforeRevoked).some(call => call.deviceId === 'desk-2'), false);
  assert.deepEqual(f.takeMainWatched(), []);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  desk1Shares = [ownedShare('s-1', 'anthropic', 'desk-1', [requestItem('r-late-owner-a', LINK_1)])];
  ownedHook = async () => {
    ownedHook = undefined;
    entered.resolve();
    await release.promise;
  };
  const inflight = f.watch.refresh('before-owner-switch');
  await entered.promise;

  configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-b' });
  f.openDb('owner-b');
  f.state.desktopOwner = { ...getActiveDataOwnerPushStamp() };
  f.swapRuntime(f.makeRuntime('share-runtime:3'));
  f.fireBoundary();

  release.resolve();
  await inflight;
  assert.deepEqual(f.takeMainWatched(), [], 'late owner-a watch read never reaches owner-b window');
  assert.deepEqual(f.events.watchedRequests(), []);
  assert.equal(f.watch.watchingCount(), 0);
});

test('two-port integration: expiry stops new announcements and polling once drained, and explicit unwatch stops immediately', async t => {
  const f = await setupTwoPortFixture(t);
  let desk1Requests: ProviderShareRequestItem[] = [requestItem('r-exp-1', LINK_1)];
  let desk1Reads = 0;

  f.setRemoteHandler(async (_deviceId, raw) => {
    const req = raw as { action: string; command: { action: string; providerId?: string } };
    if (req.action === 'manage-share' && req.command.action === 'create-link') {
      const linkId = req.command.providerId === 'anthropic' ? LINK_1 : LINK_3;
      return {
        ok: true,
        result: {
          result: { link: `https://cindy.app/s#${linkId.slice(0, 6)}`, linkId, expiresAt: new Date(f.state.clock + 300_000).toISOString() },
          respondedAt: f.state.clock,
        },
      };
    }
    if (req.action === 'manage-share' && req.command.action === 'owned') {
      desk1Reads++;
      return {
        ok: true,
        result: {
          result: { ready: true, shares: [ownedShare('s-1', 'anthropic', 'desk-1', desk1Requests)] },
          respondedAt: f.state.clock,
        },
      };
    }
    return { ok: true, result: { result: { ok: true }, respondedAt: f.state.clock } };
  });

  await f.remoteManage.remoteManage({
    action: 'remote-manage',
    deviceId: 'desk-1',
    request: { action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } },
  }, f.caller('doc-1'));

  await f.watch.refresh('initial');
  assert.equal(desk1Reads, 1);
  assert.deepEqual(f.takeMainWatched().map(item => item.request.requestId), ['r-exp-1']);
  assert.deepEqual(f.events.watchedRequests().map(item => item.request.requestId), ['r-exp-1']);

  f.state.clock += 8 * 60_000;
  desk1Requests = [requestItem('r-exp-1', LINK_1), requestItem('r-after-expiry', LINK_1)];
  await f.watch.refresh('after-expiry-still-pending');
  assert.equal(desk1Reads, 2);
  assert.deepEqual(f.takeMainWatched(), [], 'expired watch does not announce r-after-expiry');

  desk1Requests = [];
  await f.watch.refresh('after-expiry-drained');
  assert.equal(desk1Reads, 3);
  assert.deepEqual(f.events.watchedRequests(), []);
  await f.watch.refresh('after-expiry-stopped');
  assert.equal(desk1Reads, 3, 'stops remote reads once expired and drained');

  await f.remoteManage.remoteManage({
    action: 'remote-manage',
    deviceId: 'desk-1',
    request: { action: 'manage-share', command: { action: 'create-link', providerId: 'openai' } },
  }, f.caller('doc-2'));
  assert.equal(f.watch.watchingCount(), 1);
  f.watch.unwatch({ hostDeviceId: 'desk-1', providerId: 'openai', linkId: LINK_3 });
  assert.equal(f.watch.watchingCount(), 0);
  assert.deepEqual(f.watch.activeHosts(), []);
  await f.watch.refresh('after-unwatch');
  assert.equal(desk1Reads, 3, 'unwatch stops remote reads immediately');
});
