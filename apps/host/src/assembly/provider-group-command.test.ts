import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { PROVIDER_GROUP_REMOTE_CHANNEL, providerShareGuestPeer, type RemoteAgentFastPolicy } from '@cindy/device-link';
import { createGroupFastPolicyStore, groupFastPolicyStore } from '../../../desktop/src/main/provider-group/fastPolicyStore.js';
import { __testing as fileLocks } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { createGroupFastPolicySync } from '../../../desktop/src/main/provider-group/fastPolicySyncCore.js';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { relayKeyFor, relaySessionIdFor } from '../../../desktop/src/main/remote-agent/host/groupRelay.js';
import { RemoteAgentPoller } from '../../../desktop/src/main/remote-agent/controller/poller.js';
import { RemoteAgentRunClient } from '../../../desktop/src/main/remote-agent/controller/runClient.js';
import { createProviderGroupExternalLoad } from '../../../desktop/src/main/provider-group/externalLoad.js';
import { createProviderGroupGuestRelay } from '../../../desktop/src/main/provider-group/guestRelay.js';
import type { ProviderGroupPickInput } from '../../../desktop/src/main/provider-group/router.js';
import { hostSessionIdFor } from '../../../desktop/src/main/remote-agent/host/sessionIdentity.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { manualTimers } from '../test-support/providerGroupManualTimers.ts';
import { slowFsScaledTimeout } from '../test-support/slow-fs-timeout.ts';
import { hostedAgent } from '../test-support/stand-in-computer.ts';
import { createHostSubscriptionFastPolicies } from '../agent/codex-runtime.js';
import { createHostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import { createHostScheduleAgentStarter } from '../agent/scheduler-agent-starter.js';
import type { ProviderGroupBoundTimers } from '../agent/wave4/providerGroup/boundedSourceCore.js';
import { HOST_IPC_ENTRIES, hostIpcFingerprint, type HostIpcEntry, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { writeStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { apiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { accountOwnerPrefix, defaultPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir, userDataPath } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { PROVIDER_GROUP_IPC, type ProviderGroupConfig, type ProviderGroupView } from '../../../desktop/src/shared/providerGroup.js';
import { readDefaultSubscriptionPoolView } from '../device-link-usage-plugins.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { hostProviderGroupMemberLocator, PROVIDER_GROUP_COMMAND_CHANNEL, PROVIDER_GROUP_COMMAND_IPC } from '../ipc-bindings/provider-group.js';
import type { ProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { readProviderGroupSessionPrefs } from '../agent/wave4/providerGroup/accountActions.js';
import { createProviderGroupHostQuotaRefresh, hostCodexQuotaTargets } from '../agent/wave4/providerGroup/quotaRefreshCore.js';
import { createProviderGroupHostRebalance } from '../agent/wave4/providerGroup/rebalanceCore.js';
import { createHostUsageService } from '../agent/usage-service.js';
import { createHostProviderGroupRuntime } from '../agent/provider-group-runtime.js';
import { createHostGroupFastPolicy, createHostProviderGroupCommand, type HostProviderGroupCommandSources } from './provider-group-command.js';
import { createHostGroupStorage, type HostGroupWriterPolicy } from './provider-group-storage.js';

const entry: HostIpcEntry = { ...PROVIDER_GROUP_COMMAND_IPC, nativeOnly: true, documentScope: 'connection' };
const apiView = (id: string): ProviderView => ({
  id, name: id, source: 'user', auth: { method: 'apiKey' }, agents: ['codex', 'pi'], connected: true,
  models: { codex: [{ id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null }] },
  routing: { codex: { upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' } },
}) as unknown as ProviderView;
const subView = (id: string): ProviderView => ({
  id, name: id, source: 'builtin', auth: { method: 'oauth' }, subscriptionPool: 'openai', connected: true, models: {}, routing: {},
}) as unknown as ProviderView;
const claude = (): ProviderView => ({ id: 'anthropic', name: 'Claude', source: 'builtin', auth: { method: 'oauth', native: 'claude' }, agents: ['claude-code'], connected: true, remoteInvocationEnabled: true, models: { 'claude-code': [{ id: 'claude-fable-5-2', name: 'Fable', contextWindow: 200_000, efforts: [], defaultEffort: null }] }, routing: { 'claude-code': {} } }) as unknown as ProviderView;
const LOCAL_MEMBER = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const save = { action: 'save', providerId: 'anthropic', config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL_MEMBER] } };
const LOGIN = { email: 'owner@example.com', accountId: 'acct-1234567890' };
function signInCodex() {
  const home = userDataPath('codex-home');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ account: { email: LOGIN.email }, tokens: { access_token: 'synthetic', account_id: LOGIN.accountId } }));
}
const refused = (op: string): never => throwIpcError('UNSUPPORTED_CAPABILITY', op + ' belongs to the cutover package');
const refreshQuota = { action: 'account-quota', providerId: 'openai', accountId: 'openai' };
type QuotaRow = { id: string; identity?: string; usage?: { codex?: { buckets: Record<string, { primary: { usedPercent: number } | null }> } } };
const quotaOf = (rows: unknown) => Object.fromEntries((rows as QuotaRow[]).map(row => [row.id, row.usage?.codex?.buckets.codex?.primary?.usedPercent ?? null]));

async function fixture(t: TestContext, options: { boundTimers?: ProviderGroupBoundTimers } = {}) {
  const cleanup = lifoCleanup(t), tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-assembly-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion()), importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  cleanup.after(() => { if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData; });

  let held = false, holdGen = 0;
  const ownerId = 'owner-a';
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource, assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement(root) {
      assert.equal(root, profile); assert.deepEqual(fs.readdirSync(importSource), []);
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held);
  cleanup.after(() => occupancy.release());
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  cleanup.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const handle = new Database(path.join(profile, 'owner-a.sqlite'));
  handle.exec('CREATE TABLE account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  const client = createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }) });
  setCurrentDbClient(client, ownerId);
  cleanup.after(() => { clearCurrentDbClient(client); handle.close(); });
  await updatePool('openai', () => defaultPool());
  const views = [claude(), subView('openai'), apiView('work-key'), apiView('lab-key')];
  const groupsFile = ownerScopedUserDataPath('provider-group-prefs.json');
  fs.mkdirSync(path.dirname(groupsFile), { recursive: true });
  fs.writeFileSync(groupsFile, JSON.stringify({ groups: { 'work-key': {
    members: [{ ...LOCAL_MEMBER, providerId: 'work-key' }], localAccountIds: ['lab-key'],
  } } }));

  const state = {
    writable: true, beforeMutation: () => {}, onSelf: () => {}, onInvoke: async (_device: string, _request: Record<string, unknown>): Promise<unknown> => undefined, capsCache: false, locks: [] as boolean[], effects: [] as string[], remote: [] as string[],
    policy: null as HostGroupWriterPolicy | null,
    rows: new Map<string, ProviderGroupSessionRow>(), patches: [] as string[], moves: true, live: true,
    codexReads: [] as string[], codexLocks: [] as boolean[], onCodexRead: (_providerId?: string) => {},
    pooledLogin: { email: 'pooled@example.com', accountId: 'acct-pooled999999' },
  };
  const policy: HostGroupWriterPolicy = {
    check() { if (!state.writable) throwIpcError('PRECONDITION_FAILED', 'Host provider group writer retired'); },
    async withAvailabilityPolicyMutation(_id, work) {
      state.locks.push(fs.existsSync(ownerScopedUserDataPath('subscription-dispatch.lock')));
      state.beforeMutation();
      return work();
    },
  };
  state.policy = policy;
  const storage = createHostGroupStorage(() => state.policy);
  const shareGuest = { list: () => [], accessEpoch: () => 0, state: () => 'confirmed' as const };
  const runtime = createHostProviderGroupRuntime({
    pluginGroups: null, ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending,
    deviceLink: () => null, listLocalProviders: async () => views, localDeviceName: () => 'Here',
    localAppVersion: () => '1', deviceLinkEndpoint: () => undefined, groups: storage.groups,
    listBindings: storage.bindings.listProviderGroupBindings, readSubscriptionPoolUsage: async () => undefined,
  });
  const owner = getActiveDataOwnerPushStamp, controllers = createHostConfirmations({ current: () => owner().dataOwnerId === ownerId });
  cleanup.after(() => controllers.close());
  const lifetime = new AbortController();
  cleanup.after(() => lifetime.abort());
  const reads: HostProviderGroupCommandSources['reads'] = {
    readProviderGroupBinding: id => storage.bindings.readProviderGroupBinding(id), readSessionRow: async id => state.rows.get(id) ?? null,
    listProviderViews: async () => views, localDeviceId: () => 'here', ownerKey: activeOwnerScopeKey,
  };
  const rebalance = createProviderGroupHostRebalance({
    session: {
      isTurnRunning: () => false, isEligible: async () => true, movesSessions: () => state.moves,
      captureSessionPatch: () => {
        const stamp = owner();
        return (sessionId, patch) => state.patches.push(`${stamp.dataOwnerId} ${sessionId} ${patch.providerGroupRebalanceEnabled}`);
      },
    },
    runtime, locator: hostProviderGroupMemberLocator(reads),
    readBinding: id => storage.bindings.readProviderGroupBinding(id), readGroup: id => storage.groups.readProviderGroup(id),
    readSessionRow: id => reads.readSessionRow(id), readPrefs: readProviderGroupSessionPrefs,
    live: () => state.live, now: () => Date.now(), warn: code => state.effects.push(code),
  });
  const ownerCurrent = () => owner().dataOwnerId === ownerId && !isAppSessionBoundaryPending();
  const usage = createHostUsageService({
    current: ownerCurrent, assertCurrent: () => { if (!ownerCurrent()) throwIpcError('PRECONDITION_FAILED', 'Account scope changed'); },
    refuseWhileHeld: () => { if (held) throwIpcError('PRECONDITION_FAILED', 'Profile held'); }, isProfileHeld: () => held, emitScoped: () => {},
    usage: { codexRateLimits: {
      readRateLimits: async providerId => {
        state.codexReads.push(providerId ?? 'openai');
        state.codexLocks.push(fs.existsSync(ownerScopedUserDataPath('subscription-dispatch.lock')));
        state.onCodexRead(providerId);
        return { rateLimits: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent: 42, windowMinutes: 300, resetsAt: 1_900_000_000 }, secondary: null, planType: 'plus' } } as never;
      },
      consumeResetCredit: async () => refused('reset'),
      readAccountIdentity: async providerId => providerId?.startsWith('openai-account:')
        ? state.pooledLogin : LOGIN,
    } },
  });
  const ownerHold = holdGen;
  const quota = createProviderGroupHostQuotaRefresh({
    live: () => state.live && !held && holdGen === ownerHold, now: Date.now, targets: hostCodexQuotaTargets, warn: code => state.effects.push(code),
    readCodexRateLimits: id => usage.readCodexRateLimits(id), readPoolView: id => readDefaultSubscriptionPoolView(id, { localView: true }),
  });
  const sources: HostProviderGroupCommandSources = {
    profileDir: profile, storage, runtime, reads, rebalance, quota,
    accounts: {
      keyChecks: () => [{ providerId: 'work-key', checks: [{ agent: 'pi' }] }],
      accountResult: () => ({ checks: [{ agent: 'codex' }] }),
      probeAccount: async (_id, _agent, control) => { control!.assertWritable(); return { ok: true }; },
    } as HostProviderGroupCommandSources['accounts'],
    admission: () => occupancy.admission, assertWritable: () => occupancy.admission!.assertCurrent(),
    isHeldForDesktop: () => held, profileHoldGeneration: () => holdGen, captureDocument: controllers.captureDocument,
    publish: channel => state.effects.push(channel), tapBroadcast: channel => state.effects.push('tap ' + channel),
    invokeRemoteAgent: async (device, request) => {
      state.remote.push(device + ' ' + String(request.op));
      const answer = await state.onInvoke(device, request);
      if (answer) return answer as never;
      return request.op === 'caps' ? { ok: true, result: { version: 1, maxRuns: 1, uploadChunkBytes: 1024, maxPayloadBytes: 8192, subscriptionFastPolicy: true,
        ...(state.capsCache ? { subscriptionFastPolicyCache: true } : {}) } }
        : { ok: true, result: { revision: request.revision, allowFast: request.allowFast } };
    },
    selfDeviceId: () => { state.onSelf(); return 'here'; },
    notifyFastPolicyChanged: async () => { state.effects.push('fast policy'); },
    cutover: {
      reshare: { summary: () => null, refreshIfStale: () => {}, kick: reason => state.effects.push('reshare ' + reason) },
      notifyShareCatalogChanged: id => state.effects.push('catalog ' + id),
      remote: {
        shareGuest, lifetime: lifetime.signal, deviceLink: () => null, revocation: () => null, localDeviceId: () => 'here',
        captureRemoteAccess: () => null, readDeviceCatalog: async () => refused('remote'), onApprovalWatchRegistered: () => refused('remote'),
        forgetWatchedRequest: () => {}, shareDirectory: { captureShareGuestAccess: () => refused('share'), readCatalog: async () => refused('share') },
      } as unknown as HostProviderGroupCommandSources['cutover']['remote'],
    },
  };
  const command = createHostProviderGroupCommand({ ...sources, ...(options.boundTimers ? { boundTimers: options.boundTimers } : {}) });
  cleanup.after(() => command.close());
  const route = createHostIpcRoute({
    instanceId: 'host', entries: [entry], readOwnerStamp: owner,
    assertWritable: () => { if (held) throwIpcError('PRECONDITION_FAILED', 'Profile held'); },
    bindings: { [entry.channel]: async ([raw], ctx: HostIpcHandlerContext) => command.command(ctx, raw) },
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
    return { invoke: (cmd: object) => post(entry.channel, { args: [cmd], documentTicket: ticket }) };
  }
  const files = { groups: groupsFile, fastPolicy: ownerScopedUserDataPath('provider-group-fast-policy.json'),
    apiKeyMembers: ownerScopedUserDataPath('subscription-api-key-members.json'), bindings: ownerScopedUserDataPath('provider-group-bindings.json'),
    sessionPrefs: ownerScopedUserDataPath('provider-group-session-prefs.json') };
  const snapshot = () => Object.fromEntries(Object.entries(files).map(([key, file]) => [key, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null]));
  const usageRows = () => (handle.prepare('SELECT agent_kind FROM account_usage_snapshots ORDER BY agent_kind').all() as { agent_kind: string }[]).map(row => row.agent_kind);
  return {
    open, command, state, storage, sources, rebalance, profile, ownerId, files, snapshot, groupsFile, usageRows, after: cleanup.after,
    hold: () => { held = true; holdGen++; }, unhold: () => { held = false; holdGen++; },
    switchOwner: () => configureHostOwner({ userDataDir: profile, ownerId: 'owner-b', mode: 'cloud' }),
  };
}

function holdDesktopWriter(t: TestContext, profile: string, ownerId: string) {
  const child = fork(fileURLToPath(new URL('../test-support/subscription-writer-holder.ts', import.meta.url)), [profile, ownerId], {
    execArgv: ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const stopped = once(child, 'exit'); child.kill(); await stopped; }
  });
  return {
    held: async () => assert.equal((await once(child, 'message'))[0], 'held'),
    release: async () => { const released = once(child, 'message'); child.send('release'); assert.equal((await released)[0], 'released'); },
  };
}

test('the dormant Host assembly answers every read and runs the main write path through the Host writer', async t => {
  const f = await fixture(t), w = await f.open();
  const prefs = await w.invoke({ action: 'list', includeKeyChecks: true }) as { groups: object; keyChecks: unknown[] };
  assert.deepEqual(prefs.keyChecks, [{ providerId: 'work-key', checks: [{ agent: 'pi' }] }]);
  assert.deepEqual(Object.keys(prefs.groups), ['work-key']);
  await assert.rejects(w.invoke({ action: 'candidates', providerId: 'anthropic' }), /UNSUPPORTED_CAPABILITY: Host cannot read shared computers/);
  assert.equal(await w.invoke({ action: 'session-group', sessionId: 's1' }), null);
  assert.equal(await w.invoke({ action: 'rebalance-suggestion', sessionId: 's1' }), null);
  assert.equal(f.state.effects.join(), '');

  const saved = await w.invoke(save) as ProviderGroupView;
  assert.ok(f.state.locks.length > 0 && f.state.locks.every(Boolean), String(f.state.locks));
  assert.deepEqual(saved.config?.members.map(member => member.key), ['local']);
  assert.ok(f.state.effects.includes('fast policy'), String(f.state.effects));
  assert.ok(f.state.effects.includes(PROVIDER_GROUP_IPC.CHANGED), String(f.state.effects));
  assert.ok(f.state.effects.includes('reshare group'), String(f.state.effects));
  const fast = JSON.parse(fs.readFileSync(f.files.fastPolicy, 'utf8')) as { outgoing: Record<string, { targets: Record<string, number>; revision: number }> };
  assert.equal(fast.outgoing.anthropic?.targets['@local'], fast.outgoing.anthropic?.revision);
  assert.deepEqual((await w.invoke({ action: 'get', providerId: 'anthropic' }) as ProviderGroupView).config, saved.config);
  const updated = await w.invoke({ ...save, action: 'save-if-current', expectedConfig: saved.config, config: { ...save.config, autoSwitch: false } }) as ProviderGroupView;
  assert.equal(updated.config?.autoSwitch, false);
  await assert.rejects(w.invoke({ action: 'delete-if-current', providerId: 'anthropic', expectedConfig: saved.config }), /PROVIDER_GROUP_CHANGED/);
  await w.invoke({ action: 'delete-if-current', providerId: 'anthropic', expectedConfig: updated.config });
  assert.equal(f.storage.groups.readProviderGroup('anthropic'), null);
  await w.invoke(save);
  await w.invoke({ action: 'delete', providerId: 'anthropic' });
  assert.equal(f.storage.groups.readProviderGroup('anthropic'), null);

  const expectedConfig = f.storage.groups.readProviderGroup('work-key') as ProviderGroupConfig;
  await w.invoke({ action: 'account-allocation', providerId: 'work-key', expectedConfig, edit: { accountId: 'lab-key', weight: 3 } });
  assert.equal(f.storage.groups.readProviderGroup('work-key')?.localAccountSettings?.weights?.['lab-key'], 3);
  assert.deepEqual(await w.invoke({ action: 'account-remove', providerId: 'work-key', accountId: 'lab-key' }), { ok: true });
  assert.deepEqual(await w.invoke({ action: 'account-merge', providerId: 'work-key', targetProviderId: 'openai' }), { ok: true });
  assert.equal(apiKeyPoolMembers('openai').some(member => member.connectionId === 'work-key'), true);
  assert.deepEqual(await w.invoke({ action: 'account-test', providerId: 'openai', accountId: 'work-key', agent: 'pi' }), { ok: true });
  const accounts = await w.invoke({ action: 'account-list', providerId: 'openai' }) as { id: string; included: boolean }[];
  assert.equal(accounts.find(account => account.id === 'work-key')?.included, true);
  assert.deepEqual((await w.invoke({ action: 'account-detail', providerId: 'openai' }) as { accounts: unknown }).accounts, accounts);
  const mergedKey = apiKeyPoolMembers('openai').find(member => member.connectionId === 'work-key')!.id;
  assert.deepEqual(quotaOf(await w.invoke(refreshQuota)), { default: null, [mergedKey]: null });
  assert.deepEqual(f.state.codexReads, []);
  assert.deepEqual(await w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { ok: false });
  assert.equal(fs.existsSync(ownerScopedUserDataPath('subscription-dispatch.lock')), false);
});

test('a quota refresh reads each signed-in account of the subscription provider through the Host usage service while holding the Host writer, and answers with the fresh reads over older saved quota', async t => {
  const f = await fixture(t), w = await f.open();
  const account = (n: number) => `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-0000000000${n}`;
  const work = account(42), imported = account(43);
  await updatePool('openai', pool => ({
    ...pool, legacyCodexAccounts: { 'codex-imported': imported },
    accounts: [...pool.accounts, ...[work, imported].map(id => ({ id, paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'pooled@example.com' }))],
  }));
  const savedByDesktop = { appServerBuckets: { codex: { limitId: 'codex', limitName: 'Codex', updatedAt: 1_700_000_000_000, primary: { usedPercent: 10, windowMinutes: 300, resetsAt: 1_900_000_000 }, secondary: null } }, accountFingerprint: codexAccountDisplayKey(LOGIN.email, LOGIN.accountId), updatedAt: 1_700_000_000_000 };
  signInCodex();
  await writeStoredAccountUsage('openai', 'default', savedByDesktop);
  await writeStoredAccountUsage('openai', imported, savedByDesktop);
  assert.deepEqual(quotaOf(await w.invoke(refreshQuota)), { default: 10, [work]: 42, [imported]: 42 });
  assert.deepEqual(f.state.codexReads.sort(), ['codex-imported', `openai-account:${work}`]);
  bindNativeProviderAuth('openai', { sharedSystem: true });
  const rows = await w.invoke(refreshQuota) as QuotaRow[];
  assert.deepEqual(quotaOf(rows), { default: 42, [work]: 42, [imported]: 42 });
  assert.deepEqual(f.state.codexReads.slice(2).sort(), ['codex-imported', 'openai', `openai-account:${work}`]);
  assert.deepEqual(f.state.codexLocks, [true, true, true, true, true]);
  assert.deepEqual(f.state.effects.filter(effect => effect.startsWith('PROVIDER_GROUP')), []);
  assert.ok(rows.every(row => Object.keys(row).every(key => ['id', 'identity', 'usage'].includes(key))), JSON.stringify(rows));
  assert.equal(fs.existsSync(ownerScopedUserDataPath('subscription-dispatch.lock')), false);
  await assert.rejects(w.invoke({ ...refreshQuota, accountId: 'work-key' }), /Subscription account unavailable/);
  await assert.rejects(w.invoke({ ...refreshQuota, providerId: 'work-key', accountId: 'work-key' }), /Subscription account unavailable/);
  assert.deepEqual([hostCodexQuotaTargets('anthropic'), hostCodexQuotaTargets('work-key'), hostCodexQuotaTargets('missing')], [null, null, null]);
  assert.equal(f.state.codexReads.length, 5);
});

for (const [name, raise, refusal, stored] of [
  ['the Host writer is revoked', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.writable = false; }, /^Error: 409 owner_scope_changed: Active account changed$/, true],
  ['the group owner retires', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.live = false; }, /^Error: 409 PRECONDITION_FAILED: Provider group owner retired$/, true],
  ['the account switches', (f: Awaited<ReturnType<typeof fixture>>) => f.switchOwner(), /^Error: 409 owner_scope_changed: Active account changed$/, false],
  ['a profile hold starts', (f: Awaited<ReturnType<typeof fixture>>) => f.hold(), /^Error: 409 PRECONDITION_FAILED: Provider group owner retired$/, false],
] as const) {
  test(`${name} while the quota is read: the refresh is refused${stored ? '' : ' and no snapshot is stored'}`, async t => {
    const f = await fixture(t), w = await f.open();
    bindNativeProviderAuth('openai', { sharedSystem: true });
    let raised = 0;
    f.state.onCodexRead = () => { raised++; raise(f); };
    await assert.rejects(w.invoke(refreshQuota), refusal);
    assert.equal(raised, 1);
    assert.equal(f.usageRows().length > 0, stored);
    assert.equal(fs.existsSync(ownerScopedUserDataPath('subscription-dispatch.lock')), false);
  });
}

test('a pooled account signing in to another ChatGPT login while its quota is read refuses the refresh instead of answering the earlier login\'s saved quota', async t => {
  const f = await fixture(t), w = await f.open();
  const work = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000042`;
  await updatePool('openai', pool => ({ ...pool, accounts: [...pool.accounts, { id: work, paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'pooled@example.com' }] }));
  await writeStoredAccountUsage('openai', work, { appServerBuckets: { codex: { limitId: 'codex', limitName: 'Codex', updatedAt: 1_700_000_000_000, primary: { usedPercent: 10, windowMinutes: 300, resetsAt: 1_900_000_000 }, secondary: null } }, accountFingerprint: 'earlier-login', updatedAt: 1_700_000_000_000 });
  f.state.onCodexRead = providerId => {
    if (providerId === `openai-account:${work}`) f.state.pooledLogin = { email: 'other@example.com', accountId: 'acct-other99999999' };
  };
  await assert.rejects(w.invoke(refreshQuota), /^Error: 409 PRECONDITION_FAILED: ACCOUNT_CHANGED: Codex account changed while reading rate limits; retry after the account settles$/);
  assert.deepEqual(f.state.codexReads, [`openai-account:${work}`]);
  assert.equal(fs.existsSync(ownerScopedUserDataPath('subscription-dispatch.lock')), false);
  f.state.onCodexRead = () => {};
  assert.deepEqual(quotaOf(await w.invoke(refreshQuota)), { default: null, [work]: 42 });
});

test('rebalance preference and decision go through the Host writer into the session prefs file, and the turn takes an accepted decision once', async t => {
  const f = await fixture(t), w = await f.open();
  const prefsFile = ownerScopedUserDataPath('provider-group-session-prefs.json');
  await w.invoke(save);
  await f.storage.bindings.writeProviderGroupBinding('s1', { providerId: 'anthropic', memberKey: 'local' });
  f.state.rows.set('s1', { agentKind: 'claude-code', model: 'claude-fable-5-2', providerId: 'anthropic', agentDeviceId: null, remoteHostId: null, sdkSessionId: null });

  assert.deepEqual(await w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { ok: true });
  assert.deepEqual(readProviderGroupSessionPrefs('s1'), { autoRebalance: false, rebalanceDisabled: true });
  assert.deepEqual(f.state.patches, ['owner-a s1 false']);
  const turnedOffOnDisk = fs.readFileSync(prefsFile, 'utf8');
  assert.deepEqual(await w.invoke({ action: 'rebalance-decision', sessionId: 's1', memberKey: 'local', remember: true, clientId: 'm1' }), { ok: false });
  assert.deepEqual(await w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: true }), { ok: true });
  fs.writeFileSync(prefsFile, turnedOffOnDisk);
  assert.deepEqual(await w.invoke({ action: 'rebalance-decision', sessionId: 's1', memberKey: 'local', remember: false, clientId: 'm1' }), { ok: false });
  assert.deepEqual(await w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: true }), { ok: true });
  assert.deepEqual(f.state.patches, ['owner-a s1 false', 'owner-a s1 true', 'owner-a s1 true']);

  assert.deepEqual(await w.invoke({ action: 'rebalance-decision', sessionId: 's1', memberKey: 'local', remember: true, clientId: 'm1' }), { ok: true });
  assert.deepEqual(readProviderGroupSessionPrefs('s1'), { autoRebalance: true, rebalanceDisabled: false });
  assert.deepEqual(await w.invoke({ action: 'rebalance-decision', sessionId: 's1', memberKey: 'gone', remember: false, clientId: 'm2' }), { ok: false });
  assert.equal(f.rebalance.take('s1', 'm2'), null);
  assert.equal(f.rebalance.take('s1', 'm1'), 'local');
  assert.equal(f.rebalance.take('s1', 'm1'), null);

  f.state.moves = false;
  assert.equal(await w.invoke({ action: 'rebalance-suggestion', sessionId: 's1' }), null);
  assert.deepEqual(await w.invoke({ action: 'rebalance-decision', sessionId: 's1', memberKey: 'local', remember: false, clientId: 'm3' }), { ok: false });
  assert.equal(f.rebalance.take('s1', 'm3'), null);

  const before = fs.readFileSync(prefsFile, 'utf8');
  f.state.writable = false;
  await assert.rejects(w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), /PRECONDITION_FAILED/);
  assert.equal(fs.readFileSync(prefsFile, 'utf8'), before);
  assert.equal(f.state.patches.length, 3);
});

test('a Desktop process holding the subscription writer keeps every Host write out and nothing changes on disk', { timeout: 60_000 }, async t => {
  const f = await fixture(t), w = await f.open();
  await w.invoke(save);
  await f.storage.bindings.writeProviderGroupBinding('s1', { providerId: 'anthropic', memberKey: 'local' });
  f.state.rows.set('s1', { agentKind: 'claude-code', model: 'claude-fable-5-2', providerId: 'anthropic', agentDeviceId: null, remoteHostId: null, sdkSessionId: null });
  bindNativeProviderAuth('openai', { sharedSystem: true });
  const desktop = holdDesktopWriter(t, f.profile, f.ownerId);
  await desktop.held();
  const before = f.snapshot(), effects = f.state.effects.join();
  await assert.rejects(w.invoke({ ...save, config: { ...save.config, strategy: 'weighted' } }), /Subscription writer unavailable/);
  const expectedConfig = f.storage.groups.readProviderGroup('work-key');
  await assert.rejects(w.invoke({ action: 'account-allocation', providerId: 'work-key', expectedConfig, edit: { strategy: 'expiring' } }), /Subscription writer unavailable/);
  await assert.rejects(w.invoke({ action: 'account-merge', providerId: 'work-key', targetProviderId: 'openai' }), /Subscription writer unavailable/);
  await assert.rejects(w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), /Subscription writer unavailable/);
  await assert.rejects(w.invoke({ action: 'rebalance-decision', sessionId: 's1', memberKey: 'local', remember: true, clientId: 'm1' }), /Subscription writer unavailable/);
  await assert.rejects(w.invoke(refreshQuota), /Subscription writer unavailable/);
  assert.deepEqual([f.state.codexReads, f.usageRows()], [[], []]);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.state.effects.join(), effects);
  assert.deepEqual(f.state.patches, []);
  assert.equal(f.rebalance.take('s1', 'm1'), null);
  await desktop.release();
  assert.deepEqual(await w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { ok: true });
  assert.deepEqual(readProviderGroupSessionPrefs('s1'), { autoRebalance: false, rebalanceDisabled: true });
  assert.deepEqual(quotaOf(await w.invoke(refreshQuota)), { default: 42 });
});

test('a Host writer that is lost, missing or replaced before the call refuses it before anything is written', async t => {
  const f = await fixture(t), w = await f.open();
  const before = f.snapshot();
  f.state.writable = false;
  await assert.rejects(w.invoke(save), /PRECONDITION_FAILED: Host provider group writer retired/);
  await assert.rejects(w.invoke({ action: 'account-merge', providerId: 'work-key', targetProviderId: 'openai' }), /PRECONDITION_FAILED: Host provider group writer retired/);
  f.state.writable = true;
  f.state.policy = null;
  await assert.rejects(w.invoke(save), /PRECONDITION_FAILED/);
  f.state.policy = { check() {}, withAvailabilityPolicyMutation: async (_id, work) => work() };
  await assert.rejects(w.invoke(save), /PRECONDITION_FAILED/);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.state.effects.join(), '');
});

for (const [name, raise] of [
  ['the Host writer is revoked', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.writable = false; }],
  ['a profile hold starts', (f: Awaited<ReturnType<typeof fixture>>) => f.hold()],
  ['the profile hold generation moves on', (f: Awaited<ReturnType<typeof fixture>>) => { f.hold(); f.unhold(); }],
  ['the account switches', (f: Awaited<ReturnType<typeof fixture>>) => f.switchOwner()],
] as const) {
  test(`${name} inside the group mutation: the assembly refuses and the group file stays untouched`, async t => {
    const f = await fixture(t), w = await f.open();
    const before = f.snapshot();
    let raised = 0;
    f.state.beforeMutation = () => { raised++; raise(f); };
    await assert.rejects(w.invoke(save), /PRECONDITION_FAILED|owner_scope_changed|OWNER_CHANGED/);
    assert.equal(raised, 1);
    assert.deepEqual(f.snapshot(), before);
    assert.equal(fs.existsSync(ownerScopedUserDataPath('subscription-dispatch.lock')), false);
  });

  test(`${name} before the local fast policy is received: that write does not land`, async t => {
    const f = await fixture(t), w = await f.open();
    let raised = 0;
    f.state.onSelf = () => { if (!raised++) raise(f); };
    await w.invoke(save).catch(() => {});
    assert.equal(raised, 1);
    const fast = JSON.parse(f.snapshot().fastPolicy ?? '{}') as { sources?: object; outgoing?: Record<string, { targets: Record<string, number>; revision: number }> };
    assert.deepEqual(Object.keys(fast.sources ?? {}), [], JSON.stringify(fast));
    const outgoing = fast.outgoing?.anthropic;
    assert.notEqual(outgoing?.targets['@local'], outgoing?.revision ?? -1, JSON.stringify(fast));
  });
}

test('a Desktop process holding the subscription writer keeps fast policy writes out', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const prefs = JSON.parse(fs.readFileSync(f.groupsFile, 'utf8')) as { groups: Record<string, unknown> };
  prefs.groups.anthropic = save.config;
  fs.writeFileSync(f.groupsFile, JSON.stringify(prefs));
  const fastPolicy = createHostGroupFastPolicy(f.sources);
  const desktop = holdDesktopWriter(t, f.profile, f.ownerId);
  await desktop.held();
  const before = f.snapshot();
  await assert.rejects(fastPolicy.sync('anthropic'), /Subscription writer unavailable/);
  assert.deepEqual(f.snapshot(), before);
  await desktop.release();
  await fastPolicy.sync('anthropic');
  const fast = JSON.parse(fs.readFileSync(f.files.fastPolicy, 'utf8')) as { outgoing: Record<string, { targets: Record<string, number>; revision: number }>; sources: object };
  assert.equal(fast.outgoing.anthropic?.targets['@local'], fast.outgoing.anthropic?.revision);
  assert.deepEqual(Object.keys(fast.sources), [JSON.stringify(['here', 'anthropic'])]);
});

type Fast = { sources?: Record<string, unknown>; outgoing?: Record<string, { targets: Record<string, number>; revision: number; allowFast?: boolean }> };
const readFast = (f: Awaited<ReturnType<typeof fixture>>) => JSON.parse(f.snapshot().fastPolicy ?? '{}') as Fast;
const fromPeer = <T>(run: () => Promise<T>) => runDeviceLinkInvokeContext({ channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: 'desk' }, run);
function withAnthropicGroup(f: Awaited<ReturnType<typeof fixture>>) {
  const prefs = JSON.parse(fs.readFileSync(f.groupsFile, 'utf8')) as { groups: Record<string, unknown> };
  prefs.groups.anthropic = save.config;
  fs.writeFileSync(f.groupsFile, JSON.stringify(prefs));
}
function peerLink(assertCurrent = () => {}) {
  const stamp = getActiveDataOwnerPushStamp();
  return { controller: 'desk', owner: { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration },
    signal: new AbortController().signal, assertCurrent, assertBeforeCommit: assertCurrent };
}

test('a linked pick binds the fast policy: a local member lands in the local store, another computer is sent the policy and confirmed', async t => {
  const f = await fixture(t);
  withAnthropicGroup(f);
  await fromPeer(() => f.command.inbound!.bindFastPolicy(peerLink(), { group: 'anthropic', sessionId: 's1', controllerDeviceId: 'desk' }));
  assert.deepEqual(Object.keys(readFast(f).sources ?? {}), [JSON.stringify(['here', 'anthropic'])]);
  assert.ok(f.state.effects.includes('fast policy'));
  await fromPeer(() => f.command.inbound!.bindFastPolicy(peerLink(), { group: 'anthropic', deviceId: 'lab', sessionId: 's2', controllerDeviceId: 'desk' }));
  const outgoing = readFast(f).outgoing?.anthropic;
  assert.equal(outgoing?.targets.lab, outgoing?.revision);
  assert.deepEqual(f.state.remote.filter(call => call.startsWith('lab ')), ['lab caps', 'lab fast-policy']);
  await assert.rejects(f.command.inbound!.bindFastPolicy(peerLink(), { group: 'anthropic', sessionId: 's3' }), /PERMISSION_DENIED/);
});

for (const [name, raise] of [
  ['the requesting computer disconnects', (_f: Awaited<ReturnType<typeof fixture>>, link: { gone: boolean }) => { link.gone = true; }],
  ['the Host writer is replaced', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.writable = false; }],
  ['a profile hold starts', (f: Awaited<ReturnType<typeof fixture>>) => f.hold()],
] as const) {
  test(`${name} while the policy is sent to another computer: it is not confirmed and the pick does not succeed`, async t => {
    const f = await fixture(t);
    withAnthropicGroup(f);
    const link = { gone: false };
    f.state.onInvoke = async (_device, request) => { if (request.op === 'fast-policy') raise(f, link); };
    await assert.rejects(fromPeer(() => f.command.inbound!.bindFastPolicy(
      peerLink(() => { if (link.gone) throwIpcError('PRECONDITION_FAILED', 'The requesting computer disconnected'); }),
      { group: 'anthropic', deviceId: 'lab', sessionId: 's1' })));
    const outgoing = readFast(f).outgoing?.anthropic;
    assert.notEqual(outgoing?.targets.lab ?? -1, outgoing?.revision ?? -2);
  });
}

test('sending the policy to another computer holds no writer lock: a computer picking back meanwhile still binds', async t => {
  const f = await fixture(t);
  withAnthropicGroup(f);
  const sending = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
  f.state.onInvoke = async (device, request) => {
    if (device === 'lab' && request.op === 'fast-policy') { sending.resolve(); await reply.promise; }
  };
  try {
    const outward = fromPeer(() => f.command.inbound!.bindFastPolicy(peerLink(), { group: 'anthropic', deviceId: 'lab', sessionId: 's1' }));
    await sending.promise;
    const pickBack = fromPeer(() => f.command.inbound!.bindFastPolicy(peerLink(), { group: 'anthropic', sessionId: 's2', controllerDeviceId: 'desk' }))
      .then(() => 'bound' as const);
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<'still waiting'>(resolve => {
      timer = setTimeout(resolve, slowFsScaledTimeout(10_000, 'a pick back binding while the outgoing send waits for its reply'), 'still waiting');
    });
    const first = await Promise.race([pickBack, limit]).finally(() => clearTimeout(timer));
    assert.equal(first, 'bound', 'the pick back waited for the outgoing send');
    assert.deepEqual(Object.keys(readFast(f).sources ?? {}), [JSON.stringify(['here', 'anthropic'])]);
    reply.resolve();
    await outward;
    const outgoing = readFast(f).outgoing?.anthropic;
    assert.equal(outgoing?.targets.lab, outgoing?.revision);
  } finally {
    reply.resolve();
  }
});

test('a task dispatched to another computer binds the fast policy through the same writer and is refused after a hold', async t => {
  const f = await fixture(t);
  withAnthropicGroup(f);
  const source = { signal: new AbortController().signal, assertCurrent() {} };
  await f.command.dispatchFastPolicy!({ group: 'anthropic', deviceId: 'lab', sessionId: 's1' }, source);
  const outgoing = readFast(f).outgoing?.anthropic;
  assert.equal(outgoing?.targets.lab, outgoing?.revision);
  f.hold();
  await assert.rejects(f.command.dispatchFastPolicy!({ group: 'anthropic', deviceId: 'lab', sessionId: 's2' }, source));
});

test('a fast policy bind stuck on the other computer gives up at the next recheck after a hold, so the owner bundle still closes', async t => {
  const clock = manualTimers();
  const f = await fixture(t, { boundTimers: clock.timers });
  withAnthropicGroup(f);
  const reached = Promise.withResolvers<void>(), never = Promise.withResolvers<void>();
  f.state.onInvoke = async (_device, request) => {
    if (request.op === 'fast-policy') { reached.resolve(); await never.promise; }
    return undefined;
  };
  const binding = f.command.dispatchFastPolicy!({ group: 'anthropic', deviceId: 'lab', sessionId: 's1' },
    { signal: new AbortController().signal, assertCurrent() {} });
  await reached.promise;
  f.hold();
  clock.fire(1_000);
  await assert.rejects(binding);
  await f.command.close();
  const outgoing = readFast(f).outgoing?.anthropic;
  assert.notEqual(outgoing?.targets.lab ?? -1, outgoing?.revision ?? -2);
  never.resolve();
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type StartedTask = { sessionId: string; fastModePolicy: { isAllowed(): boolean; subscribe(listener: () => Promise<void>): () => void } };

function switchedComputer(f: Fixture, notified = async () => {}) {
  const { policies, requestPolicy } = createHostSubscriptionFastPolicies(f.storage);
  const fast = createHostGroupFastPolicy({ ...f.sources, selfDeviceId: () => 'mini',
    notifyFastPolicyChanged: async () => { await policies.notifySubscriptionFastPolicyChanged(); await notified(); } });
  const starts: StartedTask[] = [];
  const host = createRemoteAgentHost({
    ...createHostBuiltinRemoteHosting({
      getMaker: () => ({
        listAvailableAgents: () => ['claude-code'],
        startHostedAgentSession: async (kind: 'claude-code', options: StartedTask & { model: string }) => {
          starts.push(options);
          return hostedAgent({ kind, hostSessionId: options.sessionId, options: { model: options.model } }, () => {});
        },
      }) as never,
      readProviders: async () => [claude()], isRemoteProviderInvocationAllowed: () => true,
      modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null }) }),
      readInheritedReserve: () => 0, readBoundSubscriptionBelowReserve: async () => undefined, readBoundPluginEngineBelowReserve: async () => undefined,
      piAgentHome: () => path.join(f.profile, 'pi-agent-home'),
      createFastModePolicy: policies.createSubscriptionFastPolicy,
      receiveGroupFastPolicy: fast.receive, forgetGroupFastPolicy: fast.forget,
    }),
    isControllerAuthorized: () => true, captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: path.join(f.profile, 'remote-agent'),
  });
  f.after(() => host.dispose());
  async function invoke(from: string, request: Record<string, unknown>) {
    try {
      const result = await host.handle(from, JSON.parse(JSON.stringify(request)));
      return { ok: true as const, result: JSON.parse(JSON.stringify(result ?? null)) as unknown };
    } catch (error) {
      return { ok: false as const, error: { code: 'INTERNAL', message: (error as Error).message } };
    }
  }
  const workingDir = path.join(f.profile, 'work');
  fs.mkdirSync(workingDir, { recursive: true });
  async function run(from: string, sessionId: string) {
    const link = {
      captureRemoteAgentAccess: () => Object.assign(() => {}, { assertDeliveryCurrent: () => {} }),
      invokeRemoteAgent: async (_peer: string, _channel: string, [request]: unknown[]) => invoke(from, request as Record<string, unknown>),
    };
    const start = createHostScheduleAgentStarter({ link: () => link as never, readProviderGroupBinding: () => null, isGroupAssigned: () => true,
      rgPath: () => path.join(f.profile, 'rg'), mcpProviders: [], prepareMcpBridge: async () => null, disabledSkillPaths: () => [] });
    const session = await start({ deviceId: 'mini', agentKind: 'claude-code',
      options: { sessionId, workingDir, model: 'claude-fable-5-2', providerId: 'anthropic' } });
    f.after(() => session.close({ reason: 'navigation' }));
    const task = starts.at(-1)!;
    return { ...task, requestAllowed: () => requestPolicy.subscriptionRequestAllowsFast(task.sessionId, 'anthropic') };
  }
  return { fast, invoke, run, allows: (task: string) => policies.createSubscriptionFastPolicy(task, () => 'anthropic', true).isAllowed() };
}

function desktopComputer(f: Fixture, invoke: ReturnType<typeof switchedComputer>['invoke']) {
  const store = createGroupFastPolicyStore({ filePath: () => path.join(f.profile, 'desk-fast-policy.json'), scopeKey: () => 'desk' });
  const sync = createGroupFastPolicySync({
    store, readGroup: () => null, listGroups: () => ({}), eligible: () => true, ownerKey: () => 'desk', captureScope: () => () => {},
    invoke: (_device, request) => invoke('desk', request) as never, receiveLocal: async () => undefined, notify: async () => undefined,
  });
  return async (allowFast: boolean, binding: NonNullable<RemoteAgentFastPolicy['binding']>) => {
    const { revision } = await store.prepare('anthropic', allowFast, ['mini'], () => {});
    return sync.send('mini', { group: 'anthropic', revision, allowFast, binding }, () => {}, true);
  };
}

function assignFrom(f: Fixture, from: 'desktop' | 'Host', mini: ReturnType<typeof switchedComputer>) {
  if (from === 'desktop') {
    const send = desktopComputer(f, mini.invoke);
    return { device: 'desk', assign: (allowFast: boolean, sessionId: string) => send(allowFast, { sessionId }) };
  }
  f.state.onInvoke = async (_device, request) => mini.invoke('here', request);
  return { device: 'here', assign: async (allowFast: boolean, sessionId: string) => {
    const prefs = JSON.parse(fs.readFileSync(f.groupsFile, 'utf8')) as { groups: Record<string, unknown> };
    prefs.groups.anthropic = { ...save.config, allowFast };
    fs.writeFileSync(f.groupsFile, JSON.stringify(prefs));
    return f.command.dispatchFastPolicy!({ group: 'anthropic', deviceId: 'mini', sessionId }, { signal: new AbortController().signal, assertCurrent() {} });
  } };
}

for (const from of ['desktop', 'Host'] as const) {
  test(`a group task a ${from} computer assigns here follows that group's Fast switch, on and off, and turning it off reaches the running task`, async t => {
    const f = await fixture(t);
    const mini = switchedComputer(f);
    const { device, assign } = assignFrom(f, from, mini);
    assert.equal(await assign(false, 'slow'), true);
    const slow = await mini.run(device, 'slow');
    assert.deepEqual([slow.fastModePolicy.isAllowed(), slow.requestAllowed()], [false, false]);

    assert.equal(await assign(true, 'fast'), true);
    const fast = await mini.run(device, 'fast');
    assert.equal(fast.sessionId, hostSessionIdFor(device, 'fast'));
    assert.deepEqual([fast.fastModePolicy.isAllowed(), fast.requestAllowed()], [true, true]);

    const unsent = await mini.run(device, 'unsent');
    assert.equal(unsent.fastModePolicy.isAllowed(), false);

    let told = 0;
    t.after(fast.fastModePolicy.subscribe(async () => { told++; }));
    assert.equal(await assign(false, 'fast'), true);
    assert.deepEqual([fast.fastModePolicy.isAllowed(), fast.requestAllowed(), told], [false, false, 1]);
  });
}

test('a policy sent for a task an invited person runs through the desktop computer binds that task only, and a direct shared task is refused', async t => {
  const f = await fixture(t);
  const mini = switchedComputer(f);
  const send = desktopComputer(f, mini.invoke);
  const guest = providerShareGuestPeer('share-1', 'member-1', 'guest-device');
  const sessionId = relaySessionIdFor(guest, 's1'), relay = relayKeyFor(guest);
  const task = hostSessionIdFor(`desk\0relay:${relay}`, sessionId);
  assert.equal(await send(true, { sessionId, relay }), true);
  assert.deepEqual([mini.allows(task), mini.allows(hostSessionIdFor('desk', sessionId))], [true, false]);
  assert.equal(await send(false, { sessionId, relay }), true);
  assert.equal(mini.allows(task), false);

  const before = f.snapshot();
  const direct = await mini.invoke('desk', { op: 'fast-policy', group: 'anthropic', revision: 9, allowFast: true,
    binding: { sessionId: 's1', providerShareGuest: { shareId: 'share-1', memberId: 'member-1', guestDeviceId: 'guest-device' } } });
  assert.match(direct.error?.message ?? '', /REMOTE_AGENT_UNSUPPORTED/);
  assert.deepEqual(f.snapshot(), before);
});

const INVITED = 'share-guest-1';
type Hosting = ReturnType<typeof createRemoteAgentHost>;

function sharingDesktop(f: Fixture, autoSwitch: boolean) {
  const starts: Record<string, string[]> = { studio: [], olderMini: [] };
  const desktop = (name: string, extra: Partial<Parameters<typeof createRemoteAgentHost>[0]>): Hosting => {
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const, isAgentAvailable: () => true,
      startHosted: async input => {
        starts[name]?.push(input.hostSessionId);
        return hostedAgent(input, () => {});
      },
      providerAccess: { resolve: async (_kind, _model, id) => id ?? 'anthropic', isAllowed: () => true },
      bindGuestProviderRoute: async () => ({ routeToken: 'route', modelIds: ['claude-fable-5-2'], release: () => {} }),
      isControllerAuthorized: () => true, captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: path.join(f.profile, name), ...extra,
    });
    f.after(() => host.dispose());
    return host;
  };
  const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;
  const switched = switchedComputer(f);
  const olderMini = desktop('olderMini', {}), studio = desktop('studio', {});
  const state = { miniSwitched: true, asked: [] as string[] };
  const members = ['mini', 'studio'].map(device => ({ ...LOCAL_MEMBER, key: `device:${device}:anthropic`, kind: 'device' as const, agentDeviceId: device }));
  const connect = (device: string) => {
    const invoke = async ([request]: unknown[]) => {
      const { op } = request as { op: string };
      if (op === 'open') state.asked.push(device);
      if (device === 'studio') return plain(await studio.handle('desk', plain(request)));
      if (!state.miniSwitched) return plain(await olderMini.handle('desk', plain(request)));
      const answer = await switched.invoke('desk', request as Record<string, unknown>);
      if (!answer.ok) throw new Error(answer.error.message);
      return answer.result;
    };
    return { invoke, poller: new RemoteAgentPoller(invoke) };
  };
  const links = new Map(members.map(({ agentDeviceId }) => [agentDeviceId, connect(agentDeviceId)]));
  const picked: string[] = [];
  const router = {
    pick: async ({ exclude, onPicked }: ProviderGroupPickInput) => {
      const member = members.find(item => !exclude?.has(item.key));
      if (!member) return { kind: 'unavailable', resolved: [] };
      picked.push(member.agentDeviceId);
      onPicked?.(member.key);
      return { kind: 'member', member, label: member.agentDeviceId, resolved: [] };
    },
    markCooling: () => {},
  };
  const owner = desktop('sharing', {
    controllerTrust: controller => controller === INVITED ? 'guest' : 'owner',
    groupRelay: createProviderGroupGuestRelay({
      scope: () => ({ router, externalLoad: createProviderGroupExternalLoad({ now: Date.now }), isCurrent: () => true }) as never,
      readGroup: () => ({ strategy: 'order', autoSwitch, members }), readLocalReservePercent: () => 0,
      connect: device => links.get(device)!, now: Date.now, log: { warn: () => {} },
    }),
  });
  async function open(sessionId: string, extra: { resumeSessionId?: string; groupSwitchToken?: string } = {}) {
    const poller = new RemoteAgentPoller(async ([request]) => plain(await owner.handle(INVITED, plain(request))));
    let token: string | undefined;
    const client = new RemoteAgentRunClient(randomUUID(), poller, {
      onEvent: () => {}, onRequest: async () => ({ type: 'callback', value: undefined }), onWs: () => {}, onClosed: () => {},
      onState: value => { if (typeof value.providerGroupSwitch === 'string') token = value.providerGroupSwitch; },
    }, randomUUID);
    const { resumeSessionId, groupSwitchToken } = extra;
    try {
      const started = await client.open('claude-code', {
        sessionId, virtualWorkspace: true, acceptsGroupSwitch: true, ...(groupSwitchToken ? { groupSwitchToken } : {}),
        options: { model: 'claude-fable-5-2', providerId: 'anthropic', ...(resumeSessionId ? { resumeSessionId } : {}) },
        workspace: { workingDir: '/Users/guest/project', platform: 'darwin', shell: 'zsh' },
        projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [],
      });
      await client.close('close', 'navigation');
      return { nativeId: String(started.id), token, error: null };
    } catch (error) {
      return { nativeId: null, token, error: error as Error };
    }
  }
  return { open, starts, picked, state };
}

test("an invited person's new task given to a computer that already switched moves on to another computer in the group", async t => {
  const f = await fixture(t);
  const desk = sharingDesktop(f, true);
  assert.equal((await desk.open('new-task')).error, null);
  assert.deepEqual([desk.picked, desk.state.asked, desk.starts.studio!.length], [['mini', 'studio'], ['studio'], 1]);

  assert.equal((await desk.open('next-task')).error, null);
  assert.deepEqual(desk.picked, ['mini', 'studio', 'studio']);
});

test("an invited person's earlier task on a computer that has since switched is offered another computer and continues there", async t => {
  const f = await fixture(t);
  const desk = sharingDesktop(f, true);
  desk.state.miniSwitched = false;
  const before = await desk.open('kept-task');
  assert.deepEqual([before.error, desk.starts.olderMini!.length], [null, 1]);

  desk.state.miniSwitched = true;
  const stopped = await desk.open('kept-task', { resumeSessionId: before.nativeId! });
  assert.match(stopped.error?.message ?? '', /REMOTE_AGENT_UNAVAILABLE/);
  assert.ok(stopped.token);
  assert.equal(desk.starts.studio!.length, 0);

  assert.equal((await desk.open('kept-task', { groupSwitchToken: stopped.token })).error, null);
  assert.equal(desk.starts.studio!.length, 1);
});

test('with automatic computer switching off, the first invited task given to a switched computer fails and the next one goes elsewhere', async t => {
  const f = await fixture(t);
  const desk = sharingDesktop(f, false);
  const first = await desk.open('first-task');
  assert.match(first.error?.message ?? '', /REMOTE_AGENT_UNAVAILABLE/);
  assert.deepEqual([desk.picked, first.token], [['mini'], undefined]);
  assert.equal((await desk.open('second-task')).error, null);
  assert.deepEqual([desk.picked, desk.starts.studio!.length], [['mini', 'studio'], 1]);
});

test('while the profile is held a policy from another computer is refused and nothing changes on disk', async t => {
  const f = await fixture(t);
  const mini = switchedComputer(f);
  const send = desktopComputer(f, mini.invoke);
  assert.equal(await send(false, { sessionId: 's1' }), true);
  const before = f.snapshot();
  f.hold();
  assert.equal(await send(true, { sessionId: 's1' }), false);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(mini.allows(hostSessionIdFor('desk', 's1')), false);
  await assert.rejects(mini.fast.forget([hostSessionIdFor('desk', 's1')]), /WRITER_STILL_RUNNING/);
  assert.deepEqual(f.snapshot(), before);
  f.unhold();
  assert.equal(await send(true, { sessionId: 's1' }), true);
  assert.equal(mini.allows(hostSessionIdFor('desk', 's1')), true);
});

test('the next account sees none of the policies saved for the previous one, and a policy caught by the switch is not confirmed', async t => {
  const f = await fixture(t);
  const task = hostSessionIdFor('desk', 's1');
  let changed = async () => {};
  const mini = switchedComputer(f, () => changed());
  const send = desktopComputer(f, mini.invoke);
  assert.equal(await send(true, { sessionId: 's1' }), true);
  assert.equal(mini.allows(task), true);
  changed = async () => { f.switchOwner(); };
  const caught = await mini.invoke('desk', { op: 'fast-policy', group: 'anthropic', revision: 1, allowFast: true, binding: { sessionId: 's1' } });
  assert.match(caught.error?.message ?? '', /account changed/);
  assert.equal(mini.allows(task), false);
  assert.equal(groupFastPolicyStore.received('desk', 'anthropic'), null);
  assert.equal(fs.existsSync(ownerScopedUserDataPath('provider-group-fast-policy.json')), false);
});

test('clearing a finished task forgets its policy binding and leaves the others', async t => {
  const f = await fixture(t);
  const mini = switchedComputer(f);
  const send = desktopComputer(f, mini.invoke);
  await send(true, { sessionId: 'done' });
  await send(true, { sessionId: 'kept' });
  await mini.fast.forget([hostSessionIdFor('desk', 'done')]);
  assert.deepEqual(['done', 'kept'].map(id => mini.allows(hostSessionIdFor('desk', id))), [false, true]);
});

test('the policy is sent again on its own while the group owner is open, and closing it ends that and waits for a write in progress', async t => {
  const f = await fixture(t);
  const prefs = JSON.parse(fs.readFileSync(f.groupsFile, 'utf8')) as { groups: Record<string, unknown> };
  prefs.groups.anthropic = { ...save.config, allowFast: false,
    members: [LOCAL_MEMBER, { ...LOCAL_MEMBER, key: 'device:lab:anthropic', kind: 'device', agentDeviceId: 'lab' }] };
  fs.writeFileSync(f.groupsFile, JSON.stringify(prefs));
  const checks = t.mock.method(f.storage.groups, 'listProviderGroups');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const sent = Promise.withResolvers<Record<string, unknown>>();
  f.state.onInvoke = async (device, request) => { if (device === 'lab' && request.op === 'fast-policy') sent.resolve(request); return undefined; };
  f.command.startFastPolicyRefresh();
  t.mock.timers.tick(5_000);
  const { revision, allowFast } = await sent.promise;
  assert.deepEqual([revision, allowFast], [1, false]);

  const saving = f.command.receiveFastPolicy('desk', { group: 'anthropic', revision: 1, allowFast: true });
  await f.command.close();
  const closed = f.snapshot();
  await saving;
  assert.deepEqual(f.snapshot(), closed);
  assert.ok(readFast(f).sources?.[JSON.stringify(['desk', 'anthropic'])]);
  assert.ok(checks.mock.callCount() > 0);
  checks.mock.resetCalls();
  t.mock.timers.tick(60_000);
  assert.equal(checks.mock.callCount(), 0);
});

test("a running task's Fast setting still holds after half an hour because the open group owner keeps confirming it, and lapses once the owner closes", async t => {
  const f = await fixture(t);
  const mini = switchedComputer(f);
  const prefs = JSON.parse(fs.readFileSync(f.groupsFile, 'utf8')) as { groups: Record<string, unknown> };
  prefs.groups.anthropic = { ...save.config, allowFast: true,
    members: [LOCAL_MEMBER, { ...LOCAL_MEMBER, key: 'device:mini:anthropic', kind: 'device', agentDeviceId: 'mini' }] };
  fs.writeFileSync(f.groupsFile, JSON.stringify(prefs));
  let sent = 0;
  f.state.onInvoke = async (_device, request) => {
    const answer = await mini.invoke('sender', request);
    if (request.op === 'fast-policy') sent++;
    return answer;
  };
  await f.command.dispatchFastPolicy!({ group: 'anthropic', deviceId: 'mini', sessionId: 's1' }, { signal: new AbortController().signal, assertCurrent() {} });
  const task = await mini.run('sender', 's1');
  assert.equal(task.fastModePolicy.isAllowed(), true);

  fileLocks.setProcessIdentityProbeOverride(async () => ({ status: 'unavailable' }));
  f.after(() => fileLocks.setProcessIdentityProbeOverride(null));
  let later = 0;
  const wall = Date.now.bind(Date), mono = performance.now.bind(performance);
  t.mock.method(Date, 'now', () => wall() + later);
  t.mock.method(performance, 'now', () => mono() + later);
  t.mock.timers.enable({ apis: ['setInterval'] });
  f.command.startFastPolicyRefresh();
  let writing = 0;
  const { withWriter } = f.storage;
  t.mock.method(f.storage, 'withWriter', async (task: () => Promise<unknown>) => {
    writing++;
    try { return await withWriter(task); } finally { writing--; }
  });
  const notices = () => f.state.effects.filter(effect => effect === 'fast policy').length;
  for (const minutes of [0, 16, 32, 48]) {
    const before = sent, syncEnded = notices() + 2;
    const giveUp = mono() + slowFsScaledTimeout(10_000, 'the policy going out again and that sync ending');
    later = minutes * 60_000;
    while (sent === before || writing || notices() < syncEnded) {
      assert.ok(mono() < giveUp, `no confirmation after ${minutes} minutes`);
      if (sent === before) t.mock.timers.tick(5_000);
      // real-wait: 等真实文件写入和锁释放，之后才能把时钟往后拨。
      await delay(5);
    }
    assert.deepEqual([minutes, task.fastModePolicy.isAllowed(), task.requestAllowed()], [minutes, true, true]);
  }

  await f.command.close();
  const checks = t.mock.method(f.storage.groups, 'listProviderGroups');
  later += 31 * 60_000;
  t.mock.timers.tick(60_000);
  assert.deepEqual([checks.mock.callCount(), task.fastModePolicy.isAllowed(), task.requestAllowed()], [0, false, false]);
});

test('the production Host answers the provider group command only through its named assembly', () => {
  assert.equal(HOST_IPC_ENTRIES.filter(item => item.channel === PROVIDER_GROUP_COMMAND_CHANNEL).length, 1);
  const hostSrc = path.join(import.meta.dirname, '..');
  const inside = [
    path.join('assembly', 'provider-group-command.ts'),
    path.join('assembly', 'provider-group-wiring.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'hostRuntimeCore.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'hostOwnerCore.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'rebalanceCore.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'quotaRefreshCore.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'hostInputsCore.ts'),
    path.join('assembly', 'provider-group-inputs.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'ownerLoadCore.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'schedulingCore.ts'),
    path.join('assembly', 'provider-group-scheduling.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'executionCore.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'rebalanceMoveCore.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'deviceDispatchCore.ts'),
    path.join('assembly', 'provider-group-device-dispatch.ts'),
    path.join('assembly', 'provider-group-owner.ts'),
  ];
  const users = fs.readdirSync(hostSrc, { recursive: true }).map(String)
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support'))
    .filter(file => !inside.includes(file))
    .filter(file => {
      const text = fs.readFileSync(path.join(hostSrc, file), 'utf8').replace(/^import type [^;]+;$/gm, '');
      return /(provider-group-command|provider-group-wiring|provider-group-inputs|provider-group-scheduling|hostRuntimeCore|hostOwnerCore|rebalanceCore|quotaRefreshCore|hostInputsCore|ownerLoadCore|schedulingCore|executionCore|rebalanceMoveCore)(\.[jt]s)?['"]|createHostProviderGroupCommand|wireProviderGroup\b|wireProviderGroupServices\b|createProviderGroupHostInputs|hostProviderGroupInputs\b|hostProviderGroupScheduling\b|createProviderGroupScheduling\b|createProviderGroupLocalLoad\b|createProviderGroupRebalanceEligibility\b|createProviderExecutionCore\b|moveForRebalance\b/.test(text);
    });
  assert.deepEqual(users, [path.join('assembly', 'provider-group', 'provider-group-recovery.ts'), path.join('assembly', 'wiring', 'index.ts'), path.join('assembly', 'wiring', 'provider-group.ts')]);
});
