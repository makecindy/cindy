import '../boot-settings.ts';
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
import { REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { defaultPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderGroupView } from '../../../desktop/src/shared/providerGroup.js';
import { SUBSCRIPTION_ACCOUNTS_CHANGED } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostSubscriptionFastPolicies } from '../agent/codex-runtime.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createProviderGroupWriterSlot } from '../agent/wave4/providerGroup/hostRuntimeCore.js';
import { hostProviderGroupOpenAiAccounts } from '../agent/wave4/providerGroup/openAiAccountSourcesCore.js';
import { createHostShareAccess, type ScopedShareRuntime } from '../agent/wave4/providerShareAccessCore.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { PROVIDER_GROUP_COMMAND_IPC } from '../ipc-bindings/provider-group.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { hostProviderGroupInputs, type ProviderGroupInputServices } from './provider-group-inputs.js';
import { createHostGroupStorage } from './provider-group-storage.js';
import { wireProviderGroupServices, type ProviderGroupWiringServices, type ProviderGroupWiringSources } from './provider-group-wiring.js';
import { quietFastPolicies } from '../test-support/quiet-fast-policies.js';

const entry: HostIpcEntry = { ...PROVIDER_GROUP_COMMAND_IPC, nativeOnly: true, documentScope: 'connection' };
const claude = (): ProviderView => ({
  id: 'anthropic', name: 'Claude', source: 'builtin', auth: { method: 'oauth', native: 'claude' }, agents: ['claude-code'], connected: true,
  remoteInvocationEnabled: true, models: { 'claude-code': [{ id: 'claude-fable-5-2', name: 'Fable', contextWindow: 200_000, efforts: [], defaultEffort: null }] },
  routing: { 'claude-code': {} },
}) as unknown as ProviderView;
const chatGpt = (): ProviderView => ({
  id: 'openai', name: 'ChatGPT', source: 'builtin', auth: { method: 'oauth' }, subscriptionPool: 'openai', connected: true, agents: [], models: {}, routing: {},
}) as unknown as ProviderView;
const LOCAL_MEMBER = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const config = { strategy: 'expiring', autoSwitch: true, members: [LOCAL_MEMBER] };
const save = { action: 'save', providerId: 'anthropic', config };
const saveOff = { ...save, config: { ...config, autoSwitch: false } };
const refused = (op: string): never => throwIpcError('UNSUPPORTED_CAPABILITY', op + ' belongs to the cutover package');
type Cutover = ReturnType<ProviderGroupWiringSources['cutover']>;
const refreshQuota = { action: 'account-quota', providerId: 'openai', accountId: 'openai' };
type QuotaRow = { id: string; usage?: { codex?: { buckets: Record<string, { primary: { usedPercent: number } | null }> } } };
const quotaOf = (rows: unknown) => Object.fromEntries((rows as QuotaRow[]).map(row => [row.id, row.usage?.codex?.buckets.codex?.primary?.usedPercent ?? null]));

function usageService(usedPercent: number) {
  const reads: string[] = [], reached = Promise.withResolvers<void>();
  let gate: Promise<void> | null = null;
  return {
    reads, reached: reached.promise,
    hold(next: Promise<void>) { gate = next; },
    readClaudeSubscription: async () => null,
    readAccount: async () => null,
    async readCodexRateLimits(providerId?: unknown) {
      reads.push(String(providerId));
      reached.resolve();
      await gate;
      return { rateLimits: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent, windowMinutes: 300, resetsAt: 1_900_000_000 }, secondary: null, planType: 'plus' } };
    },
  };
}

function fakeLink() {
  const closed = new Set<(deviceId: string) => void>(), pushes = new Set<(...event: unknown[]) => void>(), agent: string[] = [];
  const hostRunning: string[] = [];
  return {
    closed, pushes, agent, hostRunning,
    getSelfDeviceId: () => 'here',
    remoteAgentTurnRunningProviders: () => hostRunning,
    async invokeRemoteAgent(peer: string, channel: string, [request]: unknown[]) {
      const { op, revision, allowFast } = request as { op: string; revision?: number; allowFast?: boolean };
      agent.push(`${peer} ${channel} ${op}`);
      if (channel !== REMOTE_AGENT_CHANNEL) return refused('channel');
      return op === 'caps' ? { ok: true, result: { subscriptionFastPolicy: true } } : { ok: true, result: { revision, allowFast } };
    },
    invokeRemoteWorker: async () => refused('remote'),
    listAccountDevices: async () => ({ devices: [] }),
    getRemoteLinkCloseEpoch: () => 0,
    onRemoteLinkClosed(listener: (deviceId: string) => void) { closed.add(listener); return () => { closed.delete(listener); }; },
    onRemotePushChannel(listener: (...event: unknown[]) => void) { pushes.add(listener); return () => { pushes.delete(listener); }; },
  };
}

async function fixture(t: TestContext, options: Pick<ProviderGroupWiringSources, 'execution'> = {}) {
  const cleanup = lifoCleanup(t), tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-runtime-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion()), importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  cleanup.after(() => { if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData; });

  let held = false, holdGen = 0;
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource, assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement(root) {
      assert.equal(root, profile); assert.deepEqual(fs.readdirSync(importSource), []);
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held);
  cleanup.after(() => occupancy.release());
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a', mode: 'cloud' });
  cleanup.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  let db: Database.Database | null = null;
  function useDb(ownerId: string) {
    const handle = new Database(path.join(profile, `${ownerId}-${randomUUID()}.sqlite`));
    db = handle;
    handle.exec('CREATE TABLE account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    const client = createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }) });
    setCurrentDbClient(client, ownerId);
    cleanup.after(() => { clearCurrentDbClient(client); handle.close(); });
  }
  useDb('owner-a');

  type Lease = { profile: string; assertCurrent(): void };
  let issued: { key: string; lease: Lease } | null = null, admissionGeneration = 0, revoked = false;
  const sessionControlAdmission = {
    profile,
    current() {
      const stamp = getActiveDataOwnerPushStamp();
      if (revoked || !stamp.dataOwnerId || isAppSessionBoundaryPending()) return null;
      const key = `${admissionGeneration}:${stamp.ownerGeneration}:${stamp.dataOwnerId}`;
      if (issued?.key !== key) {
        const lease: Lease = {
          profile,
          assertCurrent() {
            if (issued?.lease !== lease) throwIpcError('PRECONDITION_FAILED', 'Session writer lease retired');
            occupancy.admission!.assertCurrent();
          },
        };
        issued = { key, lease };
      }
      return issued.lease;
    },
  };

  const views = [claude(), chatGpt()];
  const state = {
    beforeMutation: async () => {},
    cutoverFails: false,
    shareRuntime: null as ScopedShareRuntime | null,
    shareRuntimeListeners: new Set<() => void>(),
    receivedListeners: new Set<(changed: boolean) => void>(),
    shareChanged: [] as (string | undefined)[],
    effects: [] as string[],
    warnings: [] as string[],
    accountListeners: new Set<unknown>(),
  };
  const link = fakeLink();
  const writer = createProviderGroupWriterSlot();
  const storage = createHostGroupStorage(writer.policy);
  const holds = createProfileHoldNotifier();
  const owner = getActiveDataOwnerPushStamp;
  const controllers = createHostConfirmations({ current: () => !!owner().dataOwnerId });
  const fastPolicies = (n: number) => ({ notifySubscriptionFastPolicyChanged: async () => { state.effects.push('fast policy ' + n); } });
  const hosts = {
    usage: null as ReturnType<typeof usageService> | null, fast: fastPolicies(1),
    config: { readKey: () => null } as ProviderGroupWiringServices['providerConfig'],
    graph: null as ProviderGroupWiringServices['agentGraph'], queued: new Set<string>(),
  };
  cleanup.after(() => controllers.close());
  function shareRuntime(generation: number): ScopedShareRuntime {
    const runtime: ScopedShareRuntime = {
      current: () => state.shareRuntime === runtime,
      receivedShares: {
        list: () => [], accessEpoch: () => generation, state: () => 'confirmed', removed: () => false,
        onChanged(listener) {
          state.receivedListeners.add(listener);
          return () => { state.receivedListeners.delete(listener); };
        },
        requests: { refresh: async () => {} } as unknown as ScopedShareRuntime['receivedShares']['requests'],
        snapshot: () => refused('snapshot'),
        reads: { changeSequence: () => generation, resolveWhenReady: async () => refused('resolve') },
      },
      shareDirectory: {
        captureShareGuestAccess: () => refused('share'), readCatalog: async () => refused('share'), readModelSource: async () => refused('share'),
      },
      owned: { loaded: () => [], onChanged: () => () => {} },
    };
    return runtime;
  }
  function swapShareRuntime(next: ScopedShareRuntime | null) {
    state.shareRuntime = next;
    for (const listener of [...state.shareRuntimeListeners]) listener();
  }
  state.shareRuntime = shareRuntime(1);
  const access = createHostShareAccess({
    live: () => state.shareRuntime,
    onRuntimeChanged(listener) {
      state.shareRuntimeListeners.add(listener);
      return () => { state.shareRuntimeListeners.delete(listener); };
    },
  });
  const share: ProviderGroupWiringSources['share'] = {
    ...access,
    shareChanged: providerId => { state.shareChanged.push(providerId); },
  };
  const cutover = (): Cutover => {
    if (state.cutoverFails) throw new Error('cutover ports unavailable');
    return {
      reshare: { summary: () => null, refreshIfStale: () => {}, kick: reason => state.effects.push('reshare ' + reason) },
      notifyShareCatalogChanged: id => state.effects.push('catalog ' + id),
      remote: {
        deviceLink: () => null, revocation: () => null,
        readDeviceCatalog: async () => refused('remote'), onApprovalWatchRegistered: () => refused('remote'), forgetWatchedRequest: () => {},
      } as unknown as Cutover['remote'],
    };
  };
  const services: ProviderGroupWiringServices = {
    profileDir: profile,
    sessionControlAdmission,
    taskWriteAdmission: {
      readOwnerStamp: owner, isOwnerBoundaryPending: isAppSessionBoundaryPending, profileHoldGeneration: () => holdGen,
      assertWritable() { if (held) throwIpcError('PRECONDITION_FAILED', 'Profile held'); },
    },
    profileHolds: holds,
    hostLog: { warn: (_message: string, data?: { code?: string }) => { state.warnings.push(String(data?.code)); } } as unknown as ProviderGroupWiringServices['hostLog'],
    inputQueue: {
      isHeldForDesktop: () => held, isTurnRunning: (id: string) => hosts.queued.has(id), isTurnRecovering: () => false, orcaCoordinator: () => null,
    },
    eventHub: {
      publish(event: { type: string; channel?: string }) {
        state.effects.push(event.channel ?? event.type);
        for (const listener of [...state.accountListeners]) (listener as (published: unknown) => void)(event);
      },
      subscribe(listener: unknown) {
        state.accountListeners.add(listener);
        return () => { state.accountListeners.delete(listener); };
      },
    } as unknown as ProviderGroupWiringServices['eventHub'],
    get agentGraph() { return hosts.graph; },
    account: { authenticated: true, realm: null },
    ownerConfirmations: controllers,
    captureOwnerCredentials: () => null,
    listProviders: (async () => ({ providers: views })) as unknown as ProviderGroupWiringServices['listProviders'],
    currentGateway: () => null as never,
    runtime: { owner: 'owner-a' } as unknown as ProviderGroupWiringServices['runtime'],
    layout: { version: '1' },
    currentDeviceId: 'here',
    get providerConfig() { return hosts.config; },
  };
  const group: ProviderGroupWiringSources = {
    storage, writer,
    deviceLink: () => link as never,
    withAvailabilityPolicyMutation: async (_providerId, work) => {
      await state.beforeMutation();
      return work();
    },
    share,
    cutover,
    hostUsageService: () => hosts.usage as unknown as ReturnType<ProviderGroupWiringSources['hostUsageService']>,
    fastPolicies: () => hosts.fast,
    ...options,
  };
  const wired = wireProviderGroupServices(services, group);
  cleanup.after(() => wired.close());

  const route = createHostIpcRoute({
    instanceId: 'host', entries: [entry], readOwnerStamp: owner,
    assertWritable: () => { if (held) throwIpcError('PRECONDITION_FAILED', 'Profile held'); },
    bindings: {
      [entry.channel]: async ([raw], ctx: HostIpcHandlerContext) =>
        (wired.providerGroupCommand() ?? throwIpcError('PRECONDITION_FAILED', 'Provider group command owner unavailable')).command(ctx, raw),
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
  cleanup.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });

  async function open() {
    const stream = new AbortController(), stamp = owner(), doc = randomUUID();
    const headers = {
      authorization: 'Bearer ' + secret, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': stamp.dataOwnerId!, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const events = await fetch(host + '/events?protocol=2&confirmations=1', { headers, signal: stream.signal });
    assert.equal(events.status, 200);
    const reading = events.text().catch(error => { if (!stream.signal.aborted) throw error; });
    cleanup.after(async () => { stream.abort(); await reading; });
    async function post(channel: string, input: object) {
      const res = await fetch(host + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': doc, 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
        body: JSON.stringify({ owner: stamp, ...input }),
      });
      const body = await res.json() as { result?: unknown; error?: { code?: string; message?: string } };
      if (!res.ok) throw Object.assign(new Error(`${res.status} ${body.error?.code}: ${body.error?.message}`), { code: body.error?.code });
      return body.result;
    }
    const ticket = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    return { invoke: (command: object) => post(entry.channel, { args: [command], documentTicket: ticket }) };
  }
  const groupsFile = () => ownerScopedUserDataPath('provider-group-prefs.json');
  const files = [groupsFile(), ownerScopedUserDataPath('provider-group-fast-policy.json'), ownerScopedUserDataPath('provider-group-bindings.json')];
  return {
    open, state, link, writer, storage, wired, holds, useDb, shareRuntime, swapShareRuntime, hosts, fastPolicies, services,
    exec: (sql: string) => db!.exec(sql),
    clearDb: () => clearCurrentDbClient(),
    snapshot: () => files.map(file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)),
    drained: async () => assert.equal(await holds.mayRelease(), true),
    renewAdmission: () => { admissionGeneration++; issued = null; },
    revokeAdmission: (value: boolean) => { revoked = value; if (value) issued = null; },
    hold: () => { held = true; holdGen++; holds.notify(); },
    unhold: () => { held = false; holdGen++; },
    switchOwner: (ownerId: string) => configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' }),
  };
}

test('one owner per account, DB and admission answers reads and writes and holds the only Host group writer', async t => {
  const f = await fixture(t), w = await f.open();
  assert.equal(f.writer.policy(), null);
  const saved = await w.invoke(save) as ProviderGroupView;
  assert.deepEqual(saved.config?.members.map(member => member.key), ['local']);
  assert.ok(f.state.effects.includes('fast policy 1'), String(f.state.effects));
  assert.deepEqual(f.state.shareChanged, ['anthropic']);
  const first = f.wired.providerGroupCommand();
  assert.ok(first);
  assert.equal(f.wired.providerGroupCommand(), first);
  assert.ok(f.writer.policy());
  assert.equal((await w.invoke({ action: 'get', providerId: 'anthropic' }) as ProviderGroupView).config?.autoSwitch, true);
  assert.equal(f.link.pushes.size, 1);
  assert.equal(f.link.closed.size, 1);
  assert.equal(f.wired.providerGroupCommand(), first);
});

test('a new DB client or admission generation retires the owner, releasing its writer, link and subscriptions before the next one opens', async t => {
  const f = await fixture(t), w = await f.open();
  await w.invoke(save);
  await w.invoke({ action: 'get', providerId: 'anthropic' });
  const first = f.wired.providerGroupCommand(), firstPolicy = f.writer.policy()!, firstRuntime = f.wired.providerGroup()!;
  const listeners = f.state.accountListeners.size;

  f.useDb('owner-a');
  await f.drained();
  assert.equal(f.writer.policy(), null);
  assert.equal(f.link.pushes.size + f.link.closed.size, 0);
  assert.equal(f.state.accountListeners.size, 0);
  assert.equal(firstRuntime.receivedShareState(), 'unavailable');
  assert.throws(() => firstPolicy.check(), /PRECONDITION_FAILED/);

  await w.invoke(saveOff);
  const second = f.wired.providerGroupCommand();
  assert.ok(second && second !== first);
  assert.equal(f.storage.groups.readProviderGroup('anthropic')?.autoSwitch, false);
  assert.equal(f.link.pushes.size, 1);

  f.renewAdmission();
  assert.equal(f.wired.providerGroupCommand(), null);
  await f.drained();
  await w.invoke({ action: 'get', providerId: 'anthropic' });
  assert.ok(f.wired.providerGroupCommand() !== second);
  assert.equal(f.state.accountListeners.size, listeners);

  f.revokeAdmission(true);
  const before = f.snapshot();
  await assert.rejects(w.invoke(save), /PRECONDITION_FAILED: Provider group command owner unavailable/);
  assert.deepEqual(f.snapshot(), before);
  f.revokeAdmission(false);
  await f.drained();
  await w.invoke(save);
  assert.equal(f.storage.groups.readProviderGroup('anthropic')?.autoSwitch, true);
});

test('clearing the DB sends no event, so the owner retires the first time anything captured under it is touched', async t => {
  const f = await fixture(t), w = await f.open();
  await w.invoke(save);
  const access = f.wired.providerGroup()!.captureRemoteAccess('peer-device');
  const policy = f.writer.policy()!;
  const listeners = f.state.accountListeners.size;
  assert.equal(access(), true);
  assert.ok(listeners > 0);

  f.clearDb();
  assert.equal(access(), false);
  await f.drained();
  assert.equal(f.writer.policy(), null);
  assert.equal(f.link.pushes.size + f.link.closed.size, 0);
  assert.equal(f.state.accountListeners.size, 0);
  assert.throws(() => policy.check(), /PRECONDITION_FAILED/);

  f.useDb('owner-a');
  await w.invoke(save);
  assert.equal(f.state.accountListeners.size, listeners);
  f.clearDb();
  const accountChange = { type: 'plugin_push', channel: SUBSCRIPTION_ACCOUNTS_CHANGED, payload: { providerId: 'openai' } };
  for (const listener of [...f.state.accountListeners]) (listener as (event: unknown) => void)(accountChange);
  await f.drained();
  assert.equal(f.writer.policy(), null);
  assert.equal(f.link.pushes.size + f.link.closed.size, 0);
  assert.equal(f.state.accountListeners.size, 0);
});

test('an account switch in the middle of a write refuses it in the original window, and the next account gets its own owner and file', async t => {
  const f = await fixture(t), w = await f.open();
  await w.invoke(save);
  const before = f.snapshot();
  let switched = 0;
  f.state.beforeMutation = async () => { if (!switched++) f.switchOwner('owner-b'); };
  await assert.rejects(w.invoke(saveOff), /PRECONDITION_FAILED|OWNER_CHANGED|owner_scope_changed/);
  assert.equal(switched, 1);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.wired.providerGroupCommand(), null);

  f.useDb('owner-b');
  await f.drained();
  const wb = await f.open();
  await assert.rejects(w.invoke({ action: 'list' }), /OWNER_CHANGED|owner/i);
  assert.equal(f.storage.groups.readProviderGroup('anthropic'), null);
  await wb.invoke(saveOff);
  assert.equal(f.storage.groups.readProviderGroup('anthropic')?.autoSwitch, false);
  assert.deepEqual(f.snapshot(), before);
});

test('a profile hold retires the owner at once, ends member access captured under it, and the release waits for the old owner to close', async t => {
  const f = await fixture(t), w = await f.open();
  await w.invoke(save);
  const runtime = f.wired.providerGroup()!;
  const access = runtime.captureRemoteAccess('peer-device');
  assert.equal(access(), true);
  assert.equal(runtime.receivedShareState(), 'confirmed');

  f.hold();
  assert.equal(access(), false);
  assert.equal(runtime.receivedShareState(), 'unavailable');
  assert.equal(f.wired.providerGroupCommand(), null);
  const before = f.snapshot();
  await assert.rejects(w.invoke({ action: 'list' }), /PRECONDITION_FAILED: Provider group command owner unavailable/);
  await assert.rejects(w.invoke(saveOff), /PRECONDITION_FAILED/);
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.state.warnings, []);

  f.unhold();
  await f.drained();
  assert.equal(f.writer.policy(), null);
  assert.equal(f.link.pushes.size, 0);
  await w.invoke(saveOff);
  assert.notEqual(f.wired.providerGroup(), runtime);
  assert.equal(f.storage.groups.readProviderGroup('anthropic')?.autoSwitch, false);
});

test('a write still running when its owner retires keeps the writer until it is refused, and only then does the next owner open', async t => {
  const f = await fixture(t), w = await f.open();
  await w.invoke({ action: 'list' });
  const gate = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
  f.state.beforeMutation = async () => { reached.resolve(); await gate.promise; };
  const before = f.snapshot();
  const writing = w.invoke(save);
  writing.catch(() => {});
  await reached.promise;
  const firstPolicy = f.writer.policy();
  assert.ok(firstPolicy);

  f.useDb('owner-a');
  assert.equal(f.wired.providerGroupCommand(), null);
  assert.equal(f.wired.providerGroupCommand(), null);
  assert.equal(f.writer.policy(), firstPolicy);
  const released = f.drained();
  gate.resolve();
  await assert.rejects(writing, /PRECONDITION_FAILED|owner_scope_changed/);
  await released;
  assert.equal(f.writer.policy(), null);
  assert.deepEqual(f.snapshot(), before);

  f.state.beforeMutation = async () => {};
  await w.invoke(save);
  assert.notEqual(f.writer.policy(), firstPolicy);
  assert.ok(f.storage.groups.readProviderGroup('anthropic'));
});

test('closing the wiring keeps a profile hold release waiting until a write still running under the old owner is refused', async t => {
  const f = await fixture(t), w = await f.open();
  await w.invoke({ action: 'list' });
  const gate = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
  f.state.beforeMutation = async () => { reached.resolve(); await gate.promise; };
  const before = f.snapshot();
  const writing = w.invoke(save);
  writing.catch(() => {});
  await reached.promise;

  const closing = f.wired.close();
  let released: boolean | undefined;
  const releasing = f.holds.mayRelease().then(value => { released = value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, undefined);
  assert.ok(f.writer.policy());
  gate.resolve();
  await assert.rejects(writing, /PRECONDITION_FAILED|owner_scope_changed/);
  await closing;
  await releasing;
  assert.equal(released, true);
  assert.equal(f.writer.policy(), null);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.wired.providerGroupCommand(), null);
});

test('the real share access feeds the group: a new share generation is read in place, and the share runtime stopping or starting hands the writer to a new owner', async t => {
  const f = await fixture(t), w = await f.open();
  const candidates = () => w.invoke({ action: 'candidates', providerId: 'anthropic' });
  assert.ok(Array.isArray(await candidates()));
  const first = f.wired.providerGroupCommand(), firstWriter = f.writer.policy();
  assert.ok(first && firstWriter);
  assert.equal(f.state.shareRuntimeListeners.size, 1);
  assert.equal(f.state.receivedListeners.size, 1);

  f.swapShareRuntime(f.shareRuntime(2));
  assert.equal(f.wired.providerGroupCommand(), first);
  assert.equal(f.writer.policy(), firstWriter);
  assert.equal(f.wired.providerGroup()!.receivedShareState(), 'confirmed');
  assert.ok(Array.isArray(await candidates()));
  assert.equal(f.state.receivedListeners.size, 1);

  f.swapShareRuntime(null);
  assert.equal(f.wired.providerGroupCommand(), null);
  assert.throws(() => firstWriter.check(), /PRECONDITION_FAILED/);
  await f.drained();
  assert.equal(f.writer.policy(), null);
  await assert.rejects(candidates(), /UNSUPPORTED_CAPABILITY: Host shared computer list is unavailable/);
  const second = f.wired.providerGroupCommand(), secondWriter = f.writer.policy();
  assert.ok(second && second !== first && secondWriter && secondWriter !== firstWriter);

  f.swapShareRuntime(f.shareRuntime(3));
  assert.equal(f.wired.providerGroupCommand(), null);
  assert.throws(() => secondWriter.check(), /PRECONDITION_FAILED/);
  await f.drained();
  assert.ok(Array.isArray(await candidates()));
  assert.ok(f.wired.providerGroupCommand() !== second);

  await f.wired.close();
  assert.equal(f.state.shareRuntimeListeners.size, 0);
  assert.equal(f.state.receivedListeners.size, 0);
});

test('an owner that cannot open leaves the writer free, reports it, and the next command opens normally', async t => {
  const f = await fixture(t), w = await f.open();
  f.state.cutoverFails = true;
  await assert.rejects(w.invoke({ action: 'list' }), /PRECONDITION_FAILED: Provider group command owner unavailable/);
  assert.equal(f.writer.policy(), null);
  assert.equal(f.link.pushes.size, 0);
  assert.deepEqual(f.state.warnings, ['PROVIDER_GROUP_OWNER_OPEN_FAILED']);
  f.state.cutoverFails = false;
  await w.invoke(save);
  assert.ok(f.writer.policy());
  await f.wired.close();
  assert.equal(f.wired.providerGroupCommand(), null);
  assert.equal(f.writer.policy(), null);
});

test('on a computer without Codex, turning Fast off in a group stops it in a running task before the save returns', async t => {
  const f = await fixture(t), task = 'running-task';
  const { policies } = createHostSubscriptionFastPolicies(f.storage);
  f.hosts.fast = policies as unknown as typeof f.hosts.fast;
  const w = await f.open();
  await w.invoke(save);
  await f.storage.bindings.writeProviderGroupBinding(task, { providerId: 'anthropic', memberKey: 'local' });
  const running = policies.createSubscriptionFastPolicy(task, () => 'anthropic');
  t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }), { times: 1 });
  const told: boolean[] = [];
  t.after(running.subscribe(async () => { told.push(running.isAllowed()); }));
  assert.equal(running.isAllowed(), true);
  await w.invoke({ ...save, config: { ...config, allowFast: false } });
  assert.deepEqual(told, [false]);
});

test('a group saves and reads Claude groups under one owner without Codex, and Codex arriving later hands the owner and the Fast notice over', async t => {
  const f = await fixture(t);
  const w = await f.open();
  await w.invoke(save);
  const first = f.wired.providerGroupCommand(), firstWriter = f.writer.policy();
  assert.ok(first && firstWriter);
  assert.equal((await w.invoke({ action: 'get', providerId: 'anthropic' }) as ProviderGroupView).config?.autoSwitch, true);
  await w.invoke(saveOff);
  assert.equal(f.storage.groups.readProviderGroup('anthropic')?.autoSwitch, false);
  assert.equal(f.wired.providerGroupCommand(), first);
  assert.equal(f.writer.policy(), firstWriter);
  assert.deepEqual([...new Set(f.state.effects.filter(effect => effect.startsWith('fast policy')))], ['fast policy 1']);

  f.state.effects.length = 0;
  f.hosts.fast = f.fastPolicies(2);
  assert.equal(f.wired.providerGroupCommand(), null);
  assert.throws(() => firstWriter.check(), /PRECONDITION_FAILED\] Provider group owner retired/);
  await f.drained();
  await w.invoke(save);
  assert.deepEqual([...new Set(f.state.effects.filter(effect => effect.startsWith('fast policy')))], ['fast policy 2']);
  assert.deepEqual(f.link.agent, []);

  const secondWriter = f.writer.policy()!;
  f.hosts.config = { readKey: () => 'next-key' };
  assert.equal(f.wired.providerGroupCommand(), null);
  assert.throws(() => secondWriter.check(), /PRECONDITION_FAILED\] Provider group owner retired/);
  await f.drained();
  await w.invoke(saveOff);
  assert.equal(f.storage.groups.readProviderGroup('anthropic')?.autoSwitch, false);
});

test('a Host usage service built after the group refuses only the quota refresh, keeps the owner for Claude group reads and writes, and its arrival hands the owner over', async t => {
  const f = await fixture(t), w = await f.open();
  await updatePool('openai', () => defaultPool());
  bindNativeProviderAuth('openai', { sharedSystem: true });
  await assert.rejects(w.invoke(refreshQuota), /^Error: 409 PRECONDITION_FAILED: Host usage service unavailable$/);
  assert.equal(fs.existsSync(ownerScopedUserDataPath('subscription-dispatch.lock')), false);
  const first = f.wired.providerGroupCommand(), firstWriter = f.writer.policy();
  assert.ok(first && firstWriter);
  await w.invoke(save);
  assert.equal((await w.invoke({ action: 'get', providerId: 'anthropic' }) as ProviderGroupView).config?.autoSwitch, true);
  assert.equal(f.wired.providerGroupCommand(), first);
  assert.equal(f.writer.policy(), firstWriter);

  const usage = usageService(42);
  f.hosts.usage = usage;
  assert.equal(f.wired.providerGroupCommand(), null);
  assert.throws(() => firstWriter.check(), /PRECONDITION_FAILED\] Provider group owner retired/);
  await f.drained();
  assert.deepEqual(quotaOf(await w.invoke(refreshQuota)), { default: 42 });
  assert.deepEqual(usage.reads, ['openai']);
  assert.equal(f.storage.groups.readProviderGroup('anthropic')?.autoSwitch, true);
});

test('a quota read still in flight when the Host usage service is replaced is refused as retired, and the next refresh reads only the new instance', async t => {
  const f = await fixture(t), w = await f.open();
  await updatePool('openai', () => defaultPool());
  bindNativeProviderAuth('openai', { sharedSystem: true });
  const first = usageService(10), next = usageService(42), gate = Promise.withResolvers<void>();
  f.hosts.usage = first;
  first.hold(gate.promise);
  const refreshing = w.invoke(refreshQuota);
  refreshing.catch(() => {});
  await Promise.race([first.reached, refreshing.then(() => assert.fail('answered before reading'), error => assert.fail(String(error)))]);
  const firstWriter = f.writer.policy();
  assert.ok(firstWriter);

  f.hosts.usage = next;
  assert.equal(f.wired.providerGroupCommand(), null);
  assert.equal(f.writer.policy(), firstWriter);
  const released = f.drained();
  gate.resolve();
  await assert.rejects(refreshing, /^Error: 409 (PRECONDITION_FAILED: Provider group owner retired|owner_scope_changed: Active account changed)$/);
  await released;
  assert.equal(f.writer.policy(), null);
  assert.equal(fs.existsSync(ownerScopedUserDataPath('subscription-dispatch.lock')), false);

  assert.deepEqual(quotaOf(await w.invoke(refreshQuota)), { default: 42 });
  assert.deepEqual([first.reads, next.reads], [['openai'], ['openai']]);
});

test('production wiring passes no execution source, so a bound session gets no rebalance suggestion and its turn is never even looked up', async t => {
  const f = await fixture(t);
  const asked: string[] = [];
  f.hosts.graph = { maker: {
    getSession: (id: string) => { asked.push(id); return { isTurnRunning: () => false }; },
    listActiveSessions: () => [],
  } } as unknown as ProviderGroupWiringServices['agentGraph'];
  const w = await f.open();
  await w.invoke(save);
  await f.storage.bindings.writeProviderGroupBinding('s1', { providerId: 'anthropic', memberKey: 'local' });
  assert.equal(await w.invoke({ action: 'rebalance-suggestion', sessionId: 's1' }), null);
  assert.deepEqual(asked, []);
  assert.equal(f.wired.execution(), null);
});

test('an execution source handed to the wiring reaches the owner: execution() is its core on the same runtime, sessions may move, and drained covers the hand-over', async t => {
  const f = await fixture(t, { execution: {
    assertDeviceAuthorized() {}, acquireAccount: async () => null, reserveTarget: async () => null, isMakerTurnRunning: () => false,
    relocate: async () => {},
  } });
  const asked: string[] = [];
  f.hosts.graph = { maker: {
    getSession: (id: string) => { asked.push(id); return { isTurnRunning: () => false }; },
    listActiveSessions: () => [],
  } } as unknown as ProviderGroupWiringServices['agentGraph'];
  const w = await f.open();
  await w.invoke(save);
  const first = f.wired.execution();
  assert.ok(first);
  assert.equal(first.runtime, f.wired.providerGroup());
  assert.deepEqual(f.state.warnings, []);
  await f.storage.bindings.writeProviderGroupBinding('s1', { providerId: 'anthropic', memberKey: 'local' });
  assert.equal(await w.invoke({ action: 'rebalance-suggestion', sessionId: 's1' }), null);
  assert.ok(asked.includes('s1'));
  f.hold();
  await f.wired.drained();
  assert.equal(f.writer.policy(), null);
  f.unhold();
  const next = f.wired.execution();
  assert.ok(next);
  assert.notEqual(next, first);
});

test('the assembled group inputs count a turn as running while the session runs it or the input queue still runs or recovers it', () => {
  const running = new Set(['queued']), recovering = new Set(['recovering']), live = new Set(['live']);
  const services = {
    providerConfig: null, ownerConfirmations: null,
    agentGraph: { maker: { getSession: (id: string) => ({ isTurnRunning: () => live.has(id) }) } },
    inputQueue: { isTurnRunning: (id: string) => running.has(id), isTurnRecovering: (id: string) => recovering.has(id) },
  } as unknown as ProviderGroupInputServices;
  const owner = hostProviderGroupInputs(services, { hostUsageService: () => null, fastPolicies: () => quietFastPolicies }, { readProviderGroupBinding: () => null })
    .open({ live: () => true, stamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 }, link: null });
  assert.deepEqual(['live', 'queued', 'recovering', 'idle'].map(id => owner.session.isTurnRunning(id)), [true, true, true, false]);
});

test('get shows a local member running the Host turns by saved or implicit provider plus turns run here for other devices, and otherwise the bound turns the input queue runs', async t => {
  const f = await fixture(t);
  f.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_kind TEXT NOT NULL, model TEXT NOT NULL, provider_id TEXT, agent_device_id TEXT, remote_host_id TEXT)');
  f.exec(`INSERT INTO sessions VALUES ('m-saved', 'cc', 'claude-fable-5-2', 'anthropic', NULL, NULL), ('m-implicit', 'cc', 'claude-fable-5-2', NULL, NULL, NULL),
    ('m-remote', 'cc', 'claude-fable-5-2', 'anthropic', 'desk', NULL)`);
  const running = new Set(['m-saved', 'm-implicit', 'm-remote']);
  f.hosts.graph = { maker: {
    getSession: (id: string) => ({ isTurnRunning: () => running.has(id) }),
    listActiveSessions: () => [...running].map(id => ({ id, isTurnRunning: () => true })),
  } } as unknown as ProviderGroupWiringServices['agentGraph'];
  f.link.hostRunning.push('anthropic');
  const w = await f.open();
  await w.invoke(save);
  const runningOf = async () => ((await w.invoke({ action: 'get', providerId: 'anthropic' })) as ProviderGroupView).members?.find(member => member.key === 'local')?.running;
  assert.equal(await runningOf(), 3);

  running.clear();
  f.link.hostRunning.length = 0;
  for (const id of ['b1', 'b2']) await f.storage.bindings.writeProviderGroupBinding(id, { providerId: 'anthropic', memberKey: 'local' });
  f.hosts.queued.add('b1');
  f.hosts.queued.add('b2');
  assert.equal(await runningOf(), 2);
  f.hosts.queued.delete('b2');
  assert.equal(await runningOf(), 1);
});

test('group API key reads come from the OpenAI accounts of the live bundle: one instance while it lives, none while the profile is held, a new one with the next bundle and none after closing', async t => {
  const f = await fixture(t), w = await f.open();
  await w.invoke(save);
  const first = hostProviderGroupOpenAiAccounts(f.services);
  assert.ok(first, 'the live bundle hands out its OpenAI account reads');
  assert.equal(hostProviderGroupOpenAiAccounts(f.services), first, 'every read reaches the same instance');
  f.hold();
  assert.equal(hostProviderGroupOpenAiAccounts(f.services), null, 'a held profile has no bundle and so no reads');
  f.unhold();
  await f.drained();
  await w.invoke(saveOff);
  const second = hostProviderGroupOpenAiAccounts(f.services);
  assert.ok(second && second !== first, 'the next bundle has its own instance');
  await f.wired.close();
  assert.equal(hostProviderGroupOpenAiAccounts(f.services), null, 'closing the wiring drops the reads');
});
