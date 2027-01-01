import '../../../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { hostIpcFingerprint, type HostIpcEntry, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { readProviderGroupAutoRebalance, readProviderGroupRebalanceDisabled } from '../../../../../desktop/src/main/provider-group/sessionPrefs.js';
import { apiKeyPoolMembers } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { defaultPool, updatePool } from '../../../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderGroupConfig, ProviderGroupView } from '../../../../../desktop/src/shared/providerGroup.js';
import { createEventHub } from '../../../events.mjs';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { createHostIpcRoute } from '../../../ipc-route.mjs';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { createHostServer } from '../../../server.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { assertRevocationCurrent, captureRevocation, DEVICE_LINK_REVOCATION_COUNTS_V1, type DeviceLinkReadTarget } from '@cindy/maker-shared/device-link-revocation';
import { createProviderGroupBindings } from '../../../../../desktop/src/main/provider-group/bindings.js';
import { createProviderGroupStore } from '../../../../../desktop/src/main/provider-group/storeCore.js';
import { PROVIDER_GROUP_COMMAND_IPC, PROVIDER_GROUP_HOST_READ_ACTIONS } from '../../../ipc-bindings/provider-group.js';
import { createHostShareDirectory } from '../../provider-share-directory.js';
import { createHostProviderGroupRuntime } from '../../provider-group-runtime.js';
import { createProviderGroupCommandCore, providerGroupActions, type ProviderGroupCommandPorts } from './commandCore.js';
import type { ProviderGroupRemoteLinkPort } from './remoteManage.js';

const entry: HostIpcEntry = { ...PROVIDER_GROUP_COMMAND_IPC, nativeOnly: true, documentScope: 'connection' };
const apiView = (id: string): ProviderView => ({
  id, name: id, source: 'user', auth: { method: 'apiKey' }, agents: ['codex', 'pi'], connected: true,
  models: { codex: [{ id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null }] },
  routing: { codex: { upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' } },
}) as unknown as ProviderView;
const subView = (id: string): ProviderView => ({
  id, name: id, source: 'builtin', auth: { method: 'oauth' }, subscriptionPool: 'openai', connected: true, models: {}, routing: {},
}) as unknown as ProviderView;
const claude = (id = 'anthropic') => ({ id, name: 'Claude', source: 'builtin', auth: { method: 'oauth', native: 'claude' }, agents: ['claude-code'], connected: true, remoteInvocationEnabled: true, models: { 'claude-code': [{ id: 'claude-fable-5-2', name: 'Fable', contextWindow: 200_000, efforts: [], defaultEffort: null }] }, routing: { 'claude-code': {} } }) as unknown as ProviderView;
const remoteGroupView = (members: ProviderGroupConfig['members']): ProviderGroupView => ({ providerId: 'anthropic', config: { strategy: 'rotate', autoSwitch: true, members }, members: members.map(m => ({ key: m.key, kind: m.kind, label: m.label ?? m.key, state: 'available', running: 1, limit: m.limit, weight: m.weight, paused: false })) });
const LOCAL_MEMBER = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const save = { action: 'save', providerId: 'anthropic', config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL_MEMBER] } };
const manage = { action: 'remote-manage', deviceId: 'desk', request: { action: 'manage-share', command: { action: 'approve', requestId: 'r1' } } };

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t), tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-command-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion()), importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  cleanup.after(() => { if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData; });

  let held = false, holdGen = 0;
  const currentOwner = 'owner-a';
  const hold = () => { held = true; holdGen++; }, unhold = () => { held = false; holdGen++; };
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource, assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement(root) {
      assert.equal(root, profile); assert.deepEqual(fs.readdirSync(importSource), []);
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held);
  cleanup.after(() => occupancy.release());
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: currentOwner });

  const openDb = (ownerId: string, name: string) => {
    const handle = new Database(path.join(profile, name)), client = createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }) });
    setCurrentDbClient(client, ownerId);
    cleanup.after(() => { clearCurrentDbClient(client); handle.close(); });
    return client;
  };
  openDb(currentOwner, 'owner-a.sqlite');
  cleanup.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  await updatePool('openai', () => defaultPool());
  const views = [claude(), subView('openai'), apiView('work-key'), apiView('lab-key')];
  const file = ownerScopedUserDataPath('provider-group-prefs.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ groups: { 'work-key': {
    members: [{ ...LOCAL_MEMBER, providerId: 'work-key' }], localAccountIds: ['lab-key'],
  } } }));
  const withAvailabilityPolicyMutation = async <T>(_id: string | undefined, work: () => Promise<T>) => work();
  const groups = createProviderGroupStore({ withAvailabilityPolicyMutation });
  const bindings = createProviderGroupBindings(groups);
  const disabledControlDeviceIds: string[] = []; const revocationCounts: Record<string, number> = {};
  const revSettings = () => ({ status: 'ready' as const, ownerId: 'owner-a', profileKey: profile, disabledControlDeviceIds, evidence: { format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: { ...revocationCounts } } });
  const revScope = () => ({ ownerId: getActiveDataOwnerPushStamp().dataOwnerId ?? '', profileKey: profile });
  const revocation = { capture: (target: DeviceLinkReadTarget) => captureRevocation(target, revSettings(), revScope()), assertCurrent: (cap: ReturnType<typeof captureRevocation>) => assertRevocationCurrent(cap, revSettings(), revScope()) };
  const shareGuest = { list: () => [], accessEpoch: () => 0, state: () => 'confirmed' as const };
  const shareDirectory = createHostShareDirectory({
    ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending, holdGeneration: () => holdGen,
    shares: { ...shareGuest, refreshAfterAccessFailure: () => {} }, revocation: () => revocation,
    read: async () => { throw new Error('unexpected guest read'); },
  });
  const runtime = createHostProviderGroupRuntime({
    pluginGroups: null, receivedShares: shareGuest, shareDirectory, ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending,
    deviceLink: () => null, listLocalProviders: async () => views, localDeviceName: () => 'Here',
    localAppVersion: () => '1', deviceLinkEndpoint: () => undefined, groups, listBindings: bindings.listProviderGroupBindings,
    readSubscriptionPoolUsage: async () => undefined,
  });
  const owner = getActiveDataOwnerPushStamp, controllers = createHostConfirmations({ current: () => owner().dataOwnerId === currentOwner });
  cleanup.after(() => controllers.close());
  const state = {
    epoch: 0, allowed: true, sent: 0, writable: true, remoteCaller: false, calls: 0,
    beforeSend: () => {}, remoteWait: async () => {}, afterHandler: () => {}, afterWrite: () => {}, entered: () => {},
    preference: async () => {}, afterCommit: () => {}, effects: [] as string[],
  };
  const link: ProviderGroupRemoteLinkPort = {
    getRemoteLinkCloseEpoch: () => state.epoch,
    invokeRemote: async (_id, _channel, args, options) => {
      state.beforeSend();
      options?.preSend?.();
      state.sent++;
      await state.remoteWait();
      return { ok: true, result: (args[0] as { action: string }).action === 'view'
        ? remoteGroupView([LOCAL_MEMBER]) : { respondedAt: Date.now(), result: { approved: true } } };
    },
  };
  const writer = {
    assertCurrent() { if (!state.writable) throwIpcError('PRECONDITION_FAILED', 'Writer retired'); },
    assertDeliveryCurrent() { if (!state.allowed) throwIpcError('PRECONDITION_FAILED', 'Authority retired'); },
  };
  const ports: ProviderGroupCommandPorts = {
    writer: () => writer, captureDocument: controllers.captureDocument,
    reads: { router: runtime.router, directory: runtime.directory,
      sessionGroup: async id => ({ providerId: id, groupDeviceId: null }),
      rebalanceSuggestion: async id => ({ kind: 'plugin-switch', memberKey: 'local', label: id }),
      accountResult: () => ({ checks: [{ agent: 'codex' }] }) },
    keyChecks: () => [{ providerId: 'work-key', checks: [{ agent: 'pi' }] }],
    fastPolicy: {
      eligible: () => true, readGroup: id => groups.readProviderGroup(id), selfDeviceId: () => 'here',
      store: {
        prepare: async (_group, allowFast, _devices, check) => { check(); return { revision: 1, allowFast }; },
        receive: async (_origin, command, _self, check) => { check(); state.effects.push('bound ' + command.binding?.sessionId); return command; },
        acknowledge: async (_group, device, _revision, check) => { check(); state.effects.push('ack ' + device); },
      },
      send: async (_device, _command, check) => { check(); return true; },
      peerCachesPolicy: async () => false,
      notify: async () => {},
    },
    config: {
      groups, bindings, profileDir: profile, withAvailabilityPolicyMutation, admission: () => occupancy.admission,
      listLocalAccounts: async () => views, profileHoldGeneration: () => holdGen, isHeldForDesktop: () => held,
      assertWritable: () => occupancy.admission!.assertCurrent(),
      broadcast(channel) { state.effects.push(channel); state.afterWrite(); },
      tapBroadcast: channel => state.effects.push(channel), notifyShareCatalogChanged: id => state.effects.push(id),
      syncFastPolicy: async (id, check) => { check(); state.effects.push(id); }, fastPolicyPending: () => false,
      reshare: { summary: () => null, refreshIfStale: () => {}, kick: reason => state.effects.push(reason) },
    },
    accounts: {
      changed: id => state.effects.push(id),
      probeAccount: async (_id, _agent, control) => { control!.assertWritable(); return { ok: true }; },
      refreshAccountQuota: async () => ({ accounts: [{ id: 'default', usage: { pct: 12 }, internal: 'private' }] }),
      async rebalanceDecision(_s, _key, remember, _c, control) {
        if (remember) await control.writeAutoRebalance(); else control.markCommitted();
        return true;
      },
      async rebalancePreference(_s, _e, control) {
        state.calls++;
        await state.preference();
        await control.writeEnabled();
        state.afterCommit();
        return true;
      },
    },
    remote: {
      shareGuest, shareDirectory, lifetime: new AbortController().signal, deviceLink: () => link, revocation: () => revocation,
      localDeviceId: () => 'here', captureRemoteAccess: () => () => state.allowed,
      readDeviceCatalog: async () => [claude()], onApprovalWatchRegistered: watch => state.effects.push(watch.hostDeviceId),
      forgetWatchedRequest: id => state.effects.push(id),
    },
  };
  const core = createProviderGroupCommandCore(ports);
  cleanup.after(() => core.close());
  const route = createHostIpcRoute({
    instanceId: 'host', entries: [entry], readOwnerStamp: owner,
    assertWritable: () => { if (held) throwIpcError('PRECONDITION_FAILED', 'Profile held'); },
    bindings: {
      [entry.channel]: async ([raw], ctx: HostIpcHandlerContext) => {
        const run = () => core.command(ctx, raw);
        const pending = state.remoteCaller ? runDeviceLinkInvokeContext({ channel: entry.channel, controllerDeviceId: 'peer' }, run) : run();
        state.entered();
        const result = await pending;
        state.afterHandler();
        return result;
      },
    },
  });
  const secret = randomUUID();
  const server = createHostServer({
    instanceId: 'host', token: secret, ipcRoute: route, events: createEventHub(), readSessionOwnerStamp: owner, isOwnerReady: () => !!owner().dataOwnerId,
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), { registerDocument: (doc: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) => disconnect.registerDocument(doc, owner(), deliver) });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const host = 'http://127.0.0.1:' + address.port;
  cleanup.after(() => { server.closeAllConnections(); return new Promise<void>(r => server.close(() => r())); });

  async function open() {
    const stream = new AbortController(), stamp = owner(), doc = randomUUID();
    const headers = {
      authorization: 'Bearer ' + secret, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': stamp.dataOwnerId!, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const events = await fetch(host + '/events?protocol=2&confirmations=1', { headers, signal: stream.signal });
    assert.equal(events.status, 200);
    const reading = events.text().catch(err => { if (!stream.signal.aborted) throw err; });
    cleanup.after(async () => { stream.abort(); await reading; });
    async function post(channel: string, input: object) {
      const res = await fetch(host + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': doc, 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
        body: JSON.stringify({ owner: stamp, ...input }),
      });
      const body = await res.json() as { result?: unknown; error?: { code?: string; message?: string } };
      if (!res.ok) throw Object.assign(new Error(`${res.status} ${body.error?.code}: ${body.error?.message}`), { status: res.status, code: body.error?.code });
      return body.result;
    }
    const ticket = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(typeof ticket, 'string');
    return { ticket, invoke: (command: object, documentTicket = ticket) => post(entry.channel, { args: [command], documentTicket }), navigate: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }) };
  }
  return { open, core, ports, file, state, hold, unhold, groups,
    replaceDb: () => openDb(currentOwner, randomUUID() + '.sqlite'),
    switchOwner: () => configureHostOwner({ userDataDir: profile, ownerId: 'owner-b' }) };
}

test('one native command serves the complete desktop action set including pool reads after a merge', async t => {
  const f = await fixture(t), w = await f.open();
  const actions = new Set<string>();
  const call = (cmd: { action: string; [key: string]: unknown }) => { actions.add(cmd.action); return w.invoke(cmd); };
  const providerId = 'anthropic', sessionId = 's1';
  const prefs = await call({ action: 'list', includeKeyChecks: true }) as { keyChecks: unknown[] };
  assert.deepEqual(prefs.keyChecks, f.ports.keyChecks());
  assert.deepEqual(await call({ action: 'session-group', sessionId }), { providerId: sessionId, groupDeviceId: null });
  assert.deepEqual(await call({ action: 'rebalance-suggestion', sessionId }), { kind: 'plugin-switch', memberKey: 'local', label: sessionId });
  assert.ok(Array.isArray(await call({ action: 'candidates', providerId })));
  const saved = await call(save) as ProviderGroupView;
  assert.deepEqual((await call({ action: 'get', providerId }) as ProviderGroupView).config, saved.config);
  const updated = await call({ ...save, action: 'save-if-current', expectedConfig: saved.config,
    config: { ...save.config, autoSwitch: false } }) as ProviderGroupView;
  assert.equal(updated.config?.autoSwitch, false);
  await assert.rejects(call({ action: 'delete-if-current', providerId, expectedConfig: saved.config }));
  await call({ action: 'delete-if-current', providerId, expectedConfig: updated.config });
  assert.equal(f.groups.readProviderGroup(providerId), null);
  await call(save);
  await call({ action: 'delete', providerId });
  assert.equal(f.groups.readProviderGroup(providerId), null);
  const expectedConfig = f.groups.readProviderGroup('work-key');
  await call({ action: 'account-allocation', providerId: 'work-key', expectedConfig, edit: { accountId: 'lab-key', weight: 3 } });
  assert.notDeepEqual(f.groups.readProviderGroup('work-key'), expectedConfig);
  assert.deepEqual(await call({ action: 'account-remove', providerId: 'work-key', accountId: 'lab-key' }), { ok: true });
  assert.deepEqual(await call({ action: 'account-merge', providerId: 'work-key', targetProviderId: 'openai' }), { ok: true });
  assert.equal(apiKeyPoolMembers('openai').some(m => m.connectionId === 'work-key'), true);
  const accounts = await call({ action: 'account-list', providerId: 'openai' }) as { id: string; included: boolean }[];
  assert.equal(accounts.find(a => a.id === 'work-key')?.included, true);
  assert.deepEqual((await call({ action: 'account-detail', providerId: 'openai' }) as { accounts: unknown }).accounts, accounts);
  assert.deepEqual(await call({ action: 'account-test', providerId: 'openai', accountId: 'work-key', agent: 'pi' }), { ok: true });
  assert.deepEqual(await call({ action: 'account-quota', providerId: 'openai', accountId: 'openai' }), [{ id: 'default', usage: { pct: 12 } }]);
  assert.deepEqual(await call({ action: 'rebalance-decision', sessionId, memberKey: 'local', remember: true }), { ok: true });
  assert.equal(readProviderGroupAutoRebalance(sessionId), true);
  assert.deepEqual(await call({ action: 'rebalance-preference', sessionId, enabled: false }), { ok: true });
  assert.equal((await call({ action: 'remote-view', providerId, deviceId: 'desk' }) as ProviderGroupView).providerId, providerId);
  assert.deepEqual(await call(manage), { approved: true });
  assert.ok(f.state.effects.includes('r1'));
  assert.deepEqual([...actions].sort(), Object.keys(providerGroupActions).sort());
  assert.deepEqual(Object.entries(providerGroupActions).filter(([, k]) => k === 'read' || k === 'view').map(([a]) => a).sort(),
    [...PROVIDER_GROUP_HOST_READ_ACTIONS].sort());
});

const preference = { action: 'rebalance-preference', sessionId: 's1', enabled: false };

test('native tickets, device context, hold and delivery use the original account and document', async t => {
  const f = await fixture(t), a = await f.open(), b = await f.open();
  const before = fs.readFileSync(f.file);
  await assert.rejects(a.invoke(save, b.ticket));
  f.state.remoteCaller = true;
  await assert.rejects(b.invoke({ action: 'list' }));
  f.state.remoteCaller = false;
  f.hold();
  for (const command of [save, preference, manage]) await assert.rejects(a.invoke(command));
  assert.ok(Object.hasOwn(await b.invoke({ action: 'list' }) as object, 'work-key'));
  for (const action of PROVIDER_GROUP_HOST_READ_ACTIONS) {
    const result = await b.invoke({ action, providerId: 'work-key', sessionId: 's1', includeKeyChecks: true,
      ...(action === 'remote-view' ? { providerId: 'anthropic', deviceId: 'desk' } : {}) });
    assert.notEqual(result, undefined, action);
  }
  assert.equal(f.state.sent, 1);
  assert.equal(f.state.calls + f.state.effects.length, 0);
  assert.deepEqual(fs.readFileSync(f.file), before);
  f.unhold();
  f.state.afterCommit = f.hold;
  assert.deepEqual(await a.invoke(preference), { ok: true });
  assert.equal(readProviderGroupRebalanceDisabled('s1'), true);
  assert.equal(f.state.calls, 1);
  f.unhold();
  f.state.afterWrite = f.hold;
  assert.ok((await b.invoke(save) as ProviderGroupView).config);
  assert.ok(f.groups.readProviderGroup('anthropic'));
  f.unhold();
  f.state.afterHandler = f.switchOwner;
  await assert.rejects(b.invoke({ action: 'list' }));
});

test('authority changes at preSend and between handler and HTTP reply cannot leak results', async t => {
  const f = await fixture(t), w = await f.open();
  f.state.beforeSend = () => { f.state.writable = false; };
  await assert.rejects(w.invoke(manage));
  assert.equal(f.state.sent, 0);
  f.state.writable = true;
  f.state.beforeSend = () => {};
  f.state.afterHandler = () => { f.state.epoch++; };
  await assert.rejects(w.invoke(manage));
  assert.equal(f.state.sent, 1);
  f.state.afterHandler = f.replaceDb;
  await assert.rejects(w.invoke(preference));
  assert.equal(readProviderGroupRebalanceDisabled('s1'), true);
  assert.equal(f.state.calls, 1);
});

async function blockWriter(f: Awaited<ReturnType<typeof fixture>>, w: Awaited<ReturnType<typeof f.open>>) {
  const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.state.preference = () => { started.resolve(); return gate.promise; };
  const result = w.invoke(preference);
  await started.promise;
  return { release: gate.resolve, result };
}

test('two windows share one writer and queued actions retain the incoming connection, document and hold generation', async t => {
  const f = await fixture(t), a = await f.open(), b = await f.open();
  const before = fs.readFileSync(f.file);
  const blocked = await blockWriter(f, a);
  async function queue(command: object, window = a) {
    const entered = Promise.withResolvers<void>();
    f.state.entered = entered.resolve;
    const rejected = assert.rejects(window.invoke(command));
    await entered.promise;
    return { rejected };
  }
  const remote = await queue(manage);
  f.state.epoch++;
  const retired = await queue(save, b);
  await b.navigate();
  assert.equal(f.state.sent, 0);
  assert.deepEqual(fs.readFileSync(f.file), before);
  blocked.release();
  await Promise.all([blocked.result, remote.rejected, retired.rejected]);
  const next = await blockWriter(f, a);
  const cycled = await queue(save);
  f.hold();
  f.unhold();
  next.release();
  await Promise.all([assert.rejects(next.result), cycled.rejected]);
  assert.equal(f.state.sent, 0);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.ok((await a.invoke(save) as ProviderGroupView).config);
});

test('replacement is exclusive until the last operation drains, missing permissions fail closed', async t => {
  const f = await fixture(t), w = await f.open();
  const make = () => createProviderGroupCommandCore(f.ports);
  assert.throws(make);
  const blocked = await blockWriter(f, w);
  const closing = f.core.close();
  await assert.rejects(w.invoke({ action: 'list' }));
  assert.throws(make);
  blocked.release();
  await assert.rejects(blocked.result);
  await closing;
  assert.equal(readProviderGroupRebalanceDisabled('s1'), false);
  assert.throws(() => createProviderGroupCommandCore({ ...f.ports, writer: () => null }));
  assert.throws(() => createProviderGroupCommandCore({ ...f.ports, keyChecks: undefined! }));
  assert.throws(() => createProviderGroupCommandCore({ ...f.ports, remote: { ...f.ports.remote, shareGuest: undefined! } }));
  await make().close();
});

test('a read loses authority on writer replacement or a new DB epoch before final delivery', async t => {
  const f = await fixture(t), w = await f.open();
  const writer = f.ports.writer;
  const replacement = { ...writer()! };
  f.state.afterHandler = () => { f.ports.writer = () => replacement; };
  await assert.rejects(w.invoke({ action: 'list' }));
  f.ports.writer = writer;
  f.state.afterHandler = f.replaceDb;
  await assert.rejects(w.invoke({ action: 'list' }));
  f.state.afterHandler = () => {};
  await assert.rejects(w.invoke(save));
  assert.equal(f.groups.readProviderGroup('anthropic'), null);
});

test('a share watch check ends with its connection, with the access it was given, and with the group that gave it', async t => {
  const f = await fixture(t);
  const take = () => f.core.captureShareWatchConnection('desk');
  let check = take();
  check();
  f.state.epoch++;
  assert.throws(check, /connection changed/);
  check = take();
  f.state.allowed = false;
  assert.throws(check);
  assert.throws(take);
  f.state.allowed = true;
  check();
  await f.core.close();
  assert.throws(check);
  assert.throws(take);
});

const peer = <T>(run: () => Promise<T>) => runDeviceLinkInvokeContext({ channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: 'peer' }, run);
function linkedSource(assertCurrent = () => {}) {
  const owner = getActiveDataOwnerPushStamp();
  return { controller: 'peer', owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration },
    signal: new AbortController().signal, assertCurrent, assertBeforeCommit: assertCurrent };
}
const within = <T>(work: Promise<T>, ms = 5_000) => Promise.race([work,
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error('linked request waited on the window queue')), ms).unref())]);

test('a linked conditional write and pick complete while a local remote-manage still waits for the other computer', async t => {
  const f = await fixture(t), w = await f.open();
  const saved = await w.invoke(save) as ProviderGroupView;
  const reached = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
  f.state.remoteWait = () => { reached.resolve(); return reply.promise; };
  const managing = w.invoke(manage);
  await reached.promise;
  const updated = await within(peer(() => f.core.inbound.conditionalWrite(linkedSource(),
    { action: 'save-if-current', providerId: 'anthropic', expectedConfig: saved.config, config: { ...save.config, autoSwitch: false } }))) as ProviderGroupView;
  assert.equal(updated.config?.autoSwitch, false);
  assert.equal(f.groups.readProviderGroup('anthropic')?.autoSwitch, false);
  assert.deepEqual(await within(peer(() => f.core.inbound.read(null, { action: 'session-group', sessionId: 's1' }))), { providerId: 's1', groupDeviceId: null });
  await within(peer(() => f.core.inbound.bindFastPolicy(linkedSource(), { group: 'anthropic', sessionId: 'picked' })));
  await within(peer(() => f.core.inbound.bindFastPolicy(linkedSource(), { group: 'anthropic', deviceId: 'lab', sessionId: 'sent' })));
  assert.deepEqual(f.state.effects.filter(effect => /^(bound|ack) /.test(effect)), ['bound picked', 'ack lab']);
  await assert.rejects(peer(() => f.core.inbound.conditionalWrite(linkedSource(),
    { action: 'save-if-current', providerId: 'anthropic', expectedConfig: saved.config, config: save.config })));
  reply.resolve();
  assert.deepEqual(await managing, { approved: true });
});

test('linked requests are narrowed, need a device link, count as pending on close and are refused once closing', async t => {
  const f = await fixture(t);
  await assert.rejects(f.core.inbound.read(null, { action: 'get', providerId: 'work-key' }), /PERMISSION_DENIED/);
  await assert.rejects(peer(() => f.core.inbound.read(null, { action: 'list' })), /UNSUPPORTED_CAPABILITY/);
  await assert.rejects(peer(() => f.core.inbound.conditionalWrite(linkedSource(), save)), /UNSUPPORTED_CAPABILITY/);
  await assert.rejects(peer(() => f.core.inbound.rebalance(linkedSource(), { action: 'account-test', providerId: 'openai', accountId: 'x', agent: 'pi' })),
    /UNSUPPORTED_CAPABILITY/);
  assert.equal((await peer(() => f.core.inbound.read(null, { action: 'get', providerId: 'work-key' })) as ProviderGroupView).providerId, 'work-key');
  await assert.rejects(peer(() => f.core.inbound.read({ assertCurrent() { throw new Error('peer left'); } }, { action: 'get', providerId: 'work-key' })), /peer left/);
  const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  f.state.preference = () => { started.resolve(); return gate.promise; };
  const choosing = peer(() => f.core.inbound.rebalance(linkedSource(), preference));
  await started.promise;
  let closed = false;
  const closing = f.core.close().then(() => { closed = true; });
  for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  await assert.rejects(peer(() => f.core.inbound.read(null, { action: 'get', providerId: 'work-key' })), /PRECONDITION_FAILED/);
  gate.resolve();
  await assert.rejects(choosing);
  await closing;
  assert.equal(closed, true);
  assert.equal(readProviderGroupRebalanceDisabled('s1'), false);
});
