import '../../../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';
import { assertRevocationCurrent, captureRevocation, closeControlSettingTarget, DEVICE_LINK_REVOCATION_COUNTS_V1, DeviceLinkRevocationError, type DeviceLinkReadTarget } from '@cindy/maker-shared/device-link-revocation';
import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, beginAppSessionBoundary, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { readProviderShareApprovalWindows } from '../../../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../../desktop/src/main/localDb/schema.js';
import { createProviderGroupDirectory } from '../../../../../desktop/src/main/provider-group/directory.js';
import { createProviderGroupRouter } from '../../../../../desktop/src/main/provider-group/router.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import type { ProviderGroupConfig, ProviderGroupView } from '../../../../../desktop/src/shared/providerGroup.js';
import { createRequestDocumentRegistry } from '../../../assembly/request-document.js';
import { SLOW_FS_MARK } from '../../../loaders/test-slow-fs.js';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { createHostShareDirectory } from '../../provider-share-directory.js';
import { createProviderGroupRemoteManage, type ProviderGroupRemoteCaller } from './remoteManage.js';

const LINK_ID = 'a'.repeat(64);
const ARGS = [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }];
const claude = (id = 'anthropic') => ({ id, name: 'Claude', source: 'builtin', auth: { method: 'oauth', native: 'claude' }, agents: ['claude-code'], connected: true, remoteInvocationEnabled: true, models: { 'claude-code': [{ id: 'claude-fable-5-2', name: 'Fable', contextWindow: 200_000, efforts: [], defaultEffort: null }] }, routing: { 'claude-code': {} } }) as unknown as ProviderView;
const shareRow = (shareId: string, status: ProviderShareReceived['status'] = 'active'): ProviderShareReceived => ({ shareId, memberId: `m-${shareId}`, providerId: 'anthropic', providerLabel: 'Claude', hostDeviceId: 'desk', hostOnline: true, hostCapable: true, status, joinedAt: '2026-12-01T00:00:00.000Z', owner: { userId: 'u-owner', displayName: 'Alice', region: 'global' } }) as unknown as ProviderShareReceived;
const remoteGroupView = (members: ProviderGroupConfig['members']): ProviderGroupView => ({ providerId: 'anthropic', config: { strategy: 'rotate', autoSwitch: true, members }, members: members.map(m => ({ key: m.key, kind: m.kind, label: m.label ?? m.key, state: 'available', running: 1, limit: m.limit, weight: m.weight, paused: false })) });
const SHARE_MEMBER = { key: 'share:s1:anthropic', kind: 'share' as const, agentDeviceId: 'share:s1', providerId: 'anthropic', label: 'Alice', limit: 4, weight: 1, paused: false };
const MINI_MEMBER = { key: 'device:mini:anthropic', kind: 'device' as const, agentDeviceId: 'mini', providerId: 'anthropic', label: 'Mini', limit: 4, weight: 1, paused: false };
const LOCAL_MEMBER = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-group-remote-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion()), importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true }); fs.mkdirSync(importSource);
  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  t.after(() => { if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData; });
  let held = false, holdGen = 0, clock = Date.now() - 60_000, closeEpoch = 0, remoteAllowed = true, shareReadCalls = 0, refreshCalls = 0, guestState: 'confirmed' | 'unavailable' = 'confirmed';
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource, assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement(root) { return { profile: root, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] }; },
  }, () => held);
  t.after(() => occupancy.release());
  const lease = occupancy.admission!; let activeLease: typeof lease | null = lease;
  configureUserDataDir(profile); configureAppDataDir(tmp); configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const dbHandle = new Database(path.join(profile, 'owner-a.sqlite'));
  const dbClient = createDbClientForHandle({ db: dbHandle, drizzle: drizzle(dbHandle, { schema }) });
  setCurrentDbClient(dbClient, 'owner-a'); t.after(() => { clearCurrentDbClient(dbClient); dbHandle.close(); });
  const registry = createRequestDocumentRegistry(), lifetime = new AbortController(); t.after(() => lifetime.abort());
  const approvalFile = path.join(profile, 'approval-windows.json'), shares = new Map<string, ProviderShareReceived>([['s1', shareRow('s1')]]), epochs = new Map<string, number>();
  let disabledControlDeviceIds: string[] = []; const revocationCounts: Record<string, number> = {};
  const revSettings = () => ({ status: 'ready' as const, ownerId: 'owner-a', profileKey: profile, disabledControlDeviceIds, evidence: { format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: { ...revocationCounts } } });
  const revScope = () => ({ ownerId: getActiveDataOwnerPushStamp().dataOwnerId ?? '', profileKey: profile });
  const revocation = { capture: (target: DeviceLinkReadTarget) => captureRevocation(target, revSettings(), revScope()), assertCurrent: (cap: ReturnType<typeof captureRevocation>) => assertRevocationCurrent(cap, revSettings(), revScope()) };
  let shareReadHook: (() => Promise<void> | void) | undefined, refreshHook: (() => Promise<void> | void) | undefined, catalogHook: ((id: string) => Promise<void> | void) | undefined;
  const crossRestores: string[][] = [], remoteCalls: Array<{ deviceId: string; args: unknown[] }> = [], deviceCatalogFail = new Set<string>(), invalidated: string[] = [], forgotten: string[] = [];
  const clipboard: Array<{ text: string; expiresAt: string }> = [], watches: Array<{ hostDeviceId: string; providerId: string; linkId?: string; readShares: () => Promise<unknown> }> = [];
  const shareDirectory = createHostShareDirectory({
    ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending, holdGeneration: () => holdGen,
    shares: { list: () => [...shares.values()], accessEpoch: id => epochs.get(id) ?? 0, refreshAfterAccessFailure: () => {} },
    revocation: () => revocation,
    read: async read => { read.assertCurrent(); await shareReadHook?.(); read.assertCurrent(); shareReadCalls++; return { ok: true, result: { providers: [claude()] } }; },
  });
  const shareGuest = { list: () => [...shares.values()], accessEpoch: (id: string) => epochs.get(id) ?? 0, state: () => guestState, async refresh() { refreshCalls++; await refreshHook?.(); }, async restoreCrossRegion(ids: readonly string[]) { crossRestores.push([...ids]); } };
  let remoteHandler: (deviceId: string, args: unknown[]) => Promise<InvokeResultPayload> = async () => ({ ok: true, result: { result: { ok: true }, respondedAt: clock } });
  const invoke = async (deviceId: string, _channel: string, args: unknown[], options?: { preSend?: () => void }) => { options?.preSend?.(); remoteCalls.push({ deviceId, args }); return remoteHandler(deviceId, args); };
  let linkObj = { getRemoteLinkCloseEpoch: () => closeEpoch, invokeRemote: invoke, invokeBackground: invoke };
  let port!: ReturnType<typeof createProviderGroupRemoteManage>;
  const directory = createProviderGroupDirectory({
    listLocalProviders: async () => [claude()],
    readDeviceProviders: async id => {
      await catalogHook?.(id);
      if (id.startsWith('share:')) {
        const res = await shareDirectory.readCatalog(id.slice(6), ARGS, { signal: lifetime.signal, assertCurrent: () => port.captureShareMemberAccess(id)?.() });
        if (!res.ok) throw new Error(res.error.message);
        return (res.result as { providers: ProviderView[] }).providers;
      }
      if (deviceCatalogFail.has(id)) throw new Error('unreachable');
      return [claude()];
    },
    captureCatalogAccess: id => port.captureShareMemberAccess(id),
    listReceivedShares: () => shareGuest.list(), isMobilePlatform: () => false, localDeviceName: () => 'Host Mac', listDevices: async () => [], now: () => clock,
  });
  port = createProviderGroupRemoteManage({
    sessionControl: { profile: lease.profile, current: () => activeLease }, lifetime: lifetime.signal, readOwner: getActiveDataOwnerPushStamp,
    isProfileHeld: () => held, holdGeneration: () => holdGen, localDeviceId: () => 'self-mac',
    captureDocument: (ctx, readOwner, delivery) => registry.capture(ctx as never, readOwner, delivery),
    deviceLink: () => linkObj, captureRemoteAccess: () => () => remoteAllowed, revocation: () => revocation,
    readDeviceCatalog: id => directory.readDeviceCatalog(id), shareGuest, shareDirectory,
    invalidateCatalog: id => { invalidated.push(id); directory.invalidate(id); }, approvalWindowsFile: () => approvalFile,
    onApprovalWatchRegistered: w => watches.push(w), forgetWatchedRequest: id => forgotten.push(id),
    rememberClipboardText: (text, expiresAt) => clipboard.push({ text, expiresAt }), now: () => clock,
  });
  function caller(docId = 'doc-1') {
    const docAbort = new AbortController(), reqAbort = new AbortController(), checks: Array<() => boolean> = [], owner = getActiveDataOwnerPushStamp();
    const ctx: ProviderGroupRemoteCaller = { caller: 'local', callerDocument: docId, owner, signal: reqAbort.signal, assertCallerAuthorized() {}, registerReplyCheck(fn) { checks.push(fn); }, onReplyFinished() {} };
    registry.bindAuthenticatedRequest(ctx as never, { connection: Symbol('conn'), document: docId, owner, signal: docAbort.signal });
    return { ctx, docAbort, replyValid: () => checks.length > 0 && checks.every(fn => fn()) };
  }
  const closeTarget = (target: readonly ['device', string] | readonly ['share', string]) => {
    const next = closeControlSettingTarget({ disabledControlDeviceIds, revocationCounts }, target);
    if (next.control) disabledControlDeviceIds = [...next.control.disabledControlDeviceIds];
    revocationCounts[next.count.key] = next.count.value;
  };
  return {
    t, profile, approvalFile, port, directory, shares, epochs, remoteCalls, invalidated, forgotten, clipboard, watches, deviceCatalogFail, crossRestores, caller, closeTarget, occupancy, now: () => clock,
    hold: () => { held = true; holdGen++; }, releaseHold: () => { held = false; }, setClock: (v: number) => { clock = v; }, bumpCloseEpoch: () => { closeEpoch++; }, setRemoteAllowed: (v: boolean) => { remoteAllowed = v; },
    replaceLink: () => { linkObj = { ...linkObj }; }, replaceLease: (next: typeof lease | null) => { activeLease = next; }, setRemoteHandler: (fn: typeof remoteHandler) => { remoteHandler = fn; },
    setShareReadHook: (fn: typeof shareReadHook) => { shareReadHook = fn; }, setRefreshHook: (fn: typeof refreshHook) => { refreshHook = fn; }, setCatalogHook: (fn: typeof catalogHook) => { catalogHook = fn; },
    setGuestState: (s: 'confirmed' | 'unavailable') => { guestState = s; }, shareReadCalls: () => shareReadCalls, refreshCalls: () => refreshCalls,
  };
}

test('rejects device-link, non-local, plugin-group and maps outdated remote errors', async t => {
  const f = await fixture(t);
  const req = { action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-share', command: { action: 'owned', range: '7d' } } };
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: 'provider-group:command' }, () => f.port.remoteManage(req, f.caller().ctx)), /PERMISSION_DENIED/);
  await assert.rejects(f.port.remoteManage(req, { ...f.caller().ctx, callerDocument: undefined }), /PERMISSION_DENIED/);
  await assert.rejects(f.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-group', command: { action: 'get', providerId: 'acp-plugin:demo-plugin:codex' } } }, f.caller().ctx), /UNSUPPORTED_CAPABILITY/);
  for (const err of [{ code: 'CHANNEL_NOT_ALLOWED' as const, message: 'blocked' }, { code: 'IPC_ERROR' as const, message: '[INVALID_PARAMS] unknown provider group action' }, { code: 'IPC_ERROR' as const, message: '[INVALID_PARAMS] Unknown command' }]) {
    f.setRemoteHandler(async () => ({ ok: false, error: err }));
    await assert.rejects(f.port.remoteManage(req, f.caller().ctx), /UNSUPPORTED_CAPABILITY/);
  }
  f.setRemoteHandler(async () => ({ ok: false, error: { code: 'IPC_ERROR', message: '[PROVIDER_GROUP_CHANGED] stale' } }));
  await assert.rejects(f.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-group', command: { action: 'delete-if-current', providerId: 'anthropic', expectedConfig: null } } }, f.caller().ctx), /\[PROVIDER_GROUP_CHANGED\]/);
  assert.equal(f.remoteCalls.length, 4);
});

test('remote-manage recovers missing shares, marks unreachable members, persists approval watch and forgets requests', async t => {
  const f = await fixture(t);
  f.shares.clear();
  f.deviceCatalogFail.add('mini');
  f.setRefreshHook(async () => { await Promise.resolve(); await Promise.resolve(); f.shares.set('s1', shareRow('s1')); });
  const sourceView = remoteGroupView([LOCAL_MEMBER, SHARE_MEMBER, MINI_MEMBER]);
  f.setRemoteHandler(async () => ({ ok: true, result: { result: sourceView, respondedAt: f.now() } }));
  const c1 = f.caller();
  const managed = await f.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-group', command: { action: 'save-if-current', providerId: 'anthropic', config: sourceView.config!, expectedConfig: null } } }, c1.ctx) as ProviderGroupView;
  assert.equal(f.refreshCalls(), 1);
  assert.equal(managed.members.find(m => m.key === SHARE_MEMBER.key)?.unreachableHere, undefined);
  assert.equal(managed.members.find(m => m.key === MINI_MEMBER.key)?.unreachableHere, true);
  assert.equal(sourceView.members[2].unreachableHere, undefined);
  assert.equal(c1.replyValid(), true);
  await f.port.captureShareRecovery()(['share:s-cross']);
  assert.equal(f.refreshCalls(), 1);
  assert.deepEqual(f.crossRestores, [['s-cross']]);
  const t0 = f.now();
  f.setRemoteHandler(async (_d, args) => {
    const req = args[0] as { command?: { action?: string } };
    if (req.command?.action === 'owned') return { ok: true, result: { result: { ready: true, shares: [{ shareId: 's1' }] }, respondedAt: t0 } };
    f.setClock(t0 + 20_000);
    return { ok: true, result: { result: { link: 'https://cindy.app/s#tok', linkId: LINK_ID, expiresAt: new Date(t0 + 300_000).toISOString() }, respondedAt: t0 } };
  });
  const created = await f.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } } }, f.caller().ctx) as { link: string; linkId: string; expiresAt: string };
  assert.equal(created.link, 'https://cindy.app/s#tok');
  assert.equal(created.expiresAt, new Date(t0 + 320_000).toISOString());
  assert.equal(f.clipboard[0]?.text, created.link);
  assert.equal(readProviderShareApprovalWindows()?.watches.some(w => w.linkId === LINK_ID && w.hostDeviceId === 'group-host'), true);
  assert.deepEqual(await f.watches[0].readShares(), [{ shareId: 's1' }]);
  f.setRemoteHandler(async () => ({ ok: true, result: { result: { ok: true }, respondedAt: f.now() } }));
  await f.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-share', command: { action: 'approve', requestId: 'req-1' } } }, f.caller().ctx);
  assert.deepEqual(f.forgotten, ['req-1']);
  f.bumpCloseEpoch();
  await assert.rejects(f.watches[0].readShares(), /ACCESS_REVOKED/);
});

test('refuses delivery when account switches, teardown starts, pairing revokes, DB swaps, lease drops or doc retires in flight', async t => {
  const cases = [
    ['account switch', (f: Awaited<ReturnType<typeof fixture>>) => configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-b' })],
    ['boundary pending', (f: Awaited<ReturnType<typeof fixture>>) => { f.t.after(beginAppSessionBoundary()); }],
    ['link closed', (f: Awaited<ReturnType<typeof fixture>>) => f.bumpCloseEpoch()],
    ['remote access revoked', (f: Awaited<ReturnType<typeof fixture>>) => f.setRemoteAllowed(false)],
    ['device setting closed', (f: Awaited<ReturnType<typeof fixture>>) => f.closeTarget(['device', 'group-host'])],
    ['device link replaced', (f: Awaited<ReturnType<typeof fixture>>) => f.replaceLink()],
    ['db swapped', (f: Awaited<ReturnType<typeof fixture>>) => { const alt = new Database(path.join(f.profile, 'alt.sqlite')); f.t.after(() => alt.close()); setCurrentDbClient(createDbClientForHandle({ db: alt, drizzle: drizzle(alt, { schema }) }), 'owner-a'); }],
    ['lease lost', (f: Awaited<ReturnType<typeof fixture>>) => f.replaceLease(null)],
    ['lease released', (f: Awaited<ReturnType<typeof fixture>>) => f.occupancy.release()],
    ['document retired', (_f: Awaited<ReturnType<typeof fixture>>, c: ReturnType<Awaited<ReturnType<typeof fixture>>['caller']>) => c.docAbort.abort()],
  ] as const;
  for (const [label, mutate] of cases) {
    await t.test(label, async st => {
      const f = await fixture(st), c = f.caller(), gate = Promise.withResolvers<void>();
      f.setRemoteHandler(async () => { await gate.promise; return { ok: true, result: { result: { link: 'https://cindy.app/s#cut', linkId: LINK_ID, expiresAt: new Date(f.now() + 120_000).toISOString() }, respondedAt: f.now() } }; });
      const pending = f.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } } }, c.ctx);
      mutate(f, c);
      gate.resolve();
      await assert.rejects(pending, error => label === 'account switch' ? /OWNER_CHANGED/.test(String(error)) : error instanceof DeviceLinkRevocationError || /OWNER_CHANGED|PRECONDITION_FAILED/.test(String(error)));
      assert.deepEqual([c.replyValid(), fs.existsSync(f.approvalFile), f.clipboard.length, f.watches.length], [false, false, 0, 0]);
    });
  }
});

test('pre-write hold has zero side effects while post-commit delivery survives same-account hold', async t => {
  const f = await fixture(t);
  f.hold();
  await assert.rejects(f.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-share', command: { action: 'approve', requestId: 'r-held' } } }, f.caller().ctx), /PRECONDITION_FAILED/);
  assert.equal(f.remoteCalls.length, 0);
  f.setRemoteHandler(async () => ({ ok: true, result: remoteGroupView([LOCAL_MEMBER, SHARE_MEMBER]) }));
  const readView = await f.port.remoteView({ action: 'remote-view', deviceId: 'group-host', providerId: 'anthropic' }, f.caller().ctx);
  assert.equal(readView.members.find(m => m.key === SHARE_MEMBER.key)?.unreachableHere, undefined);
  assert.equal((await f.port.readSharedMember('share:s1', ARGS, f.caller().ctx)).ok, true);
  assert.equal(fs.existsSync(f.approvalFile), false);
  f.releaseHold();
  f.setRemoteHandler(async () => { f.hold(); f.releaseHold(); return { ok: true, result: { result: { link: 'https://cindy.app/s#hold', linkId: LINK_ID, expiresAt: new Date(f.now() + 120_000).toISOString() }, respondedAt: f.now() } }; });
  await assert.rejects(f.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } } }, f.caller().ctx), /PRECONDITION_FAILED/);
  assert.deepEqual([fs.existsSync(f.approvalFile), f.clipboard.length], [false, 0]);
  const f2 = await fixture(t), originalRename = fs.renameSync;
  const renameMock = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => { originalRename(...args); if (args[1] === f2.approvalFile) f2.hold(); });
  try {
    f2.setRemoteHandler(async () => ({ ok: true, result: { result: { link: 'https://cindy.app/s#post-disk', linkId: LINK_ID, expiresAt: new Date(f2.now() + 120_000).toISOString() }, respondedAt: f2.now() } }));
    const c2 = f2.caller();
    let res: { link: string } | undefined;
    await assert.doesNotReject(async () => { res = await f2.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } } }, c2.ctx) as { link: string }; });
    assert.deepEqual([res?.link, c2.replyValid(), fs.existsSync(f2.approvalFile)], ['https://cindy.app/s#post-disk', true, true]);
  } finally { renameMock.mock.restore(); }
  const f3 = await fixture(t);
  const renameSwitch = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => { originalRename(...args); if (args[1] === f3.approvalFile) configureHostOwner({ userDataDir: f3.profile, ownerId: 'owner-b' }); });
  try {
    f3.setRemoteHandler(async () => ({ ok: true, result: { result: { link: 'https://cindy.app/s#post-switch', linkId: LINK_ID, expiresAt: new Date(f3.now() + 120_000).toISOString() }, respondedAt: f3.now() } }));
    await assert.rejects(f3.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } } }, f3.caller().ctx), /OWNER_CHANGED/);
    assert.deepEqual([f3.clipboard.length, f3.watches.length], [0, 0]);
  } finally { renameSwitch.mock.restore(); }
  const f4 = await fixture(t);
  f4.setRemoteHandler(async () => ({ ok: true, result: { result: remoteGroupView([LOCAL_MEMBER, MINI_MEMBER]), respondedAt: f4.now() } }));
  f4.setCatalogHook(() => { configureHostOwner({ userDataDir: f4.profile, ownerId: 'owner-b' }); });
  await assert.rejects(f4.port.remoteManage({ action: 'remote-manage', deviceId: 'group-host', request: { action: 'manage-group', command: { action: 'get', providerId: 'anthropic' } } }, f4.caller().ctx), /OWNER_CHANGED/);
});

test('shared member reads work when active and stop routing immediately after revocation', async t => {
  const f = await fixture(t);
  const config: ProviderGroupConfig = { strategy: 'rotate', autoSwitch: true, members: [SHARE_MEMBER, LOCAL_MEMBER] };
  const router = createProviderGroupRouter({ directory: f.directory, readGroup: id => (id === 'anthropic' ? config : null), listBindings: () => ({}), isTurnRunning: () => false, now: () => f.now() });
  const onlyShare = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: 'claude-fable-5-2', exclude: new Set([LOCAL_MEMBER.key]) };
  assert.equal((await f.port.readSharedMember('share:s1', ARGS, f.caller().ctx)).ok, true);
  const firstPick = await router.pick(onlyShare);
  assert.equal(firstPick.kind === 'member' ? firstPick.member.key : '', SHARE_MEMBER.key);
  const readsBeforeRevoke = f.shareReadCalls();
  f.closeTarget(['share', 's1']);
  const afterClosePick = await router.pick(onlyShare);
  assert.equal(afterClosePick.kind, 'unavailable');
  await assert.rejects(f.port.readSharedMember('share:s1', ARGS, f.caller().ctx), DeviceLinkRevocationError);
  assert.equal(f.shareReadCalls(), readsBeforeRevoke);
  assert.equal(f.invalidated.includes('share:s1'), true);
  f.setRemoteHandler(async () => ({ ok: true, result: remoteGroupView([LOCAL_MEMBER, SHARE_MEMBER]) }));
  const remote = await f.port.remoteView({ action: 'remote-view', deviceId: 'group-host', providerId: 'anthropic' }, f.caller().ctx);
  assert.equal(remote.members.find(m => m.key === SHARE_MEMBER.key)?.unreachableHere, true);
  assert.equal(f.shareReadCalls(), readsBeforeRevoke);
  const f2 = await fixture(t);
  const r2 = createProviderGroupRouter({ directory: f2.directory, readGroup: id => (id === 'anthropic' ? config : null), listBindings: () => ({}), isTurnRunning: () => false, now: () => f2.now() });
  assert.equal((await r2.pick(onlyShare)).kind, 'member');
  f2.epochs.set('s1', 1);
  f2.shares.set('s1', shareRow('s1', 'paused'));
  assert.equal((await r2.pick(onlyShare)).kind, 'unavailable');
  const f3 = await fixture(t), entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  f3.setShareReadHook(async () => { entered.resolve(); await gate.promise; });
  const inFlight = f3.port.readSharedMember('share:s1', ARGS, f3.caller().ctx);
  await entered.promise;
  f3.setGuestState('unavailable');
  gate.resolve();
  await assert.rejects(inFlight, /ACCESS_REVOKED|REMOTE_AGENT_SHARE_UNAVAILABLE/);
  assert.deepEqual([f3.shareReadCalls(), f3.invalidated.includes('share:s1')], [0, true]);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const rec = (globalThis as Record<symbol, { seed: number; first: number[] } | undefined>)[SLOW_FS_MARK];
    assert.ok(rec && rec.first.length > 0 && rec.first.every(ms => ms > 0), `expected positive slow-fs delays, got ${JSON.stringify(rec?.first)}`);
    t.diagnostic(`SLOW_FS seed=${rec.seed} n=${rec.first.length} min=${Math.min(...rec.first)} max=${Math.max(...rec.first)}`);
  }
});
