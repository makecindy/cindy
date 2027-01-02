import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { ProviderView } from '@cindy/model-providers';
import { hostIpcPath, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.ts';
import { createProviderGroupStoreView } from '../../../desktop/src/main/provider-group/storeViewCore.ts';
import { createProviderGroupBindings } from '../../../desktop/src/main/provider-group/bindings.ts';
import { readProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { testAssemblyContext } from './assembly-context.mjs';
import {
  PROVIDER_GROUP_COMMAND_CHANNEL, PROVIDER_GROUP_COMMAND_IPC, PROVIDER_GROUP_REPLY_SCOPE, providerGroupReadBindings,
} from '../ipc-bindings/provider-group.ts';
import { createHostProviderGroupRuntime } from '../agent/provider-group-runtime.ts';
import { createProviderGroupRuntime } from '../../../desktop/src/main/provider-group/runtimeCore.ts';
import { readProviderGroupCooling, writeProviderGroupCooling } from '../../../desktop/src/main/provider-group/coolingStore.ts';
import { DEVICE_LINK_PUSH, type DeviceLinkDeviceView } from '../../../desktop/src/shared/deviceLinkIpc.ts';
import type { InvokeResultPayload } from '@cindy/device-link';
import type { RemotePushChannelListener } from '../device-link.ts';

export interface FixtureOptions {
  receivedShares?: Parameters<typeof createHostProviderGroupRuntime>[0]['receivedShares'];
  pluginGroups?: Parameters<typeof createHostProviderGroupRuntime>[0]['pluginGroups'];
  shareDirectory?: Parameters<typeof createHostProviderGroupRuntime>[0]['shareDirectory'];
  profileHold?: { held: boolean };
}

export const claude = (id: string) => ({ id, name: 'Claude', source: 'builtin', auth: { method: 'oauth' }, agents: ['claude-code'], connected: true,
  models: { 'claude-code': [{ id: 'claude-fable-5-2', name: 'Fable', contextWindow: 200_000, efforts: [], defaultEffort: null }] },
  routing: { 'claude-code': {} } }) as unknown as ProviderView;

function device(deviceId: string, name: string): DeviceLinkDeviceView {
  return { deviceId, name, platform: 'darwin', appVersion: '9.9.9', lastSeenAt: '2026-12-07T00:00:00.000Z', online: true, busy: false,
    remoteControlEnabled: true, controlEnabled: true, isSelf: false };
}

export function claudeUsage(fiveHour: number, sevenDay: number) {
  return { updatedAt: Date.now(), fiveHour: { utilization: fiveHour, resetsAt: 1_900_000_000 },
    sevenDay: { utilization: sevenDay, resetsAt: 1_900_500_000 }, scoped: [], rateLimitStatus: 'allowed', representativeClaim: null };
}

export function minicomputer(channel: string, args: unknown[] = []): unknown {
  if (channel === 'maker:provider:list') {
    return { ok: true, result: { providers: [{ ...claude(MINI.providerId), auth: { method: 'oauth', native: 'claude' }, remoteInvocationEnabled: true }] } };
  }
  if (channel === 'maker:usage:claude-subscription' && args[0] === MINI.providerId) {
    return { ok: true, result: { providerId: MINI.providerId, ...claudeUsage(70, 55) } };
  }
  return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'not offered' } };
}

export const owner = 'synthetic-provider-group-owner';
export const self = 'this-mac';
export const MINI_KEY = 'device:mini:anthropic-1a2b3c4d';
export const LOCAL = { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
export const MINI = { ...LOCAL, key: MINI_KEY, kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d' };
export const KEY_MEMBER = { ...LOCAL, providerId: 'work-key' };
const model = { id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null };
const apiKey = (id: string) => ({ id, name: id, source: 'user', auth: { method: 'apiKey' }, agents: ['codex'], connected: true,
  models: { codex: [model] }, routing: { codex: {
    upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses',
  } } }) as unknown as ProviderView;

export function identity(file: string) {
  if (!fs.existsSync(file)) return null;
  const stat = fs.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.mtimeNs, stat.size].map(String).join(':')
    + ':' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function replaceAtomically(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.desktop-tmp';
  fs.writeFileSync(tmp, typeof value === 'string' ? value : JSON.stringify(value));
  fs.renameSync(tmp, file);
}

const { nativeOnly: _native, documentScope: _document, ...windowless } = PROVIDER_GROUP_COMMAND_IPC;
const READS_IPC: HostIpcEntry = { ...windowless, channel: 'fixture:provider-group-reads' };

export async function providerGroupFixture(context: TestContext, options: FixtureOptions = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-group-read-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  commitVolatileAppSession('cloud', owner, true);
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: owner, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(database, owner);
  t.after(async () => {
    commitVolatileAppSession('signed-out', null, true);
    clearCurrentDbClient();
    await database.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const seed = (id: string, row: Partial<typeof sessions.$inferInsert>) =>
    database.drizzle.insert(sessions).values({
      id, title: id, workingDir: workDir, agentKind: 'cc', model: 'claude-fable-5-2', status: 'active',
      createdAt: 1000, updatedAt: 1000, ...row,
    });
  await seed('s-local', { providerId: 'anthropic' });
  await seed('s-moved', { providerId: 'anthropic-1a2b3c4d', agentDeviceId: 'mini' });
  await seed('s-remote', { providerId: 'openai' });
  await seed('s-review', { providerId: 'anthropic', source: 'review' });
  await seed('s-account', { providerId: 'lab-key' });
  if (options.pluginGroups) {
    await seed('s-plugin', { agentKind: 'acp', providerId: 'acp-plugin:_root__example:engine', agentDeviceId: 'mini', sdkSessionId: 'native' });
  }

  const files = {
    groups: ownerScopedUserDataPath('provider-group-prefs.json'),
    bindings: ownerScopedUserDataPath('provider-group-bindings.json'),
    remoteBindings: ownerScopedUserDataPath('provider-group-remote-bindings.json'),
    released: ownerScopedUserDataPath('provider-group-released.json'),
    apiKeyMembers: ownerScopedUserDataPath('subscription-api-key-members.json'),
    cooling: ownerScopedUserDataPath('provider-group-cooling.json'),
  };
  replaceAtomically(files.groups, { groups: {
    anthropic: { members: [LOCAL, MINI] },
    'work-key': { members: [KEY_MEMBER], localAccountIds: ['lab-key'] },
  } });
  replaceAtomically(files.bindings, { sessions: {
    's-local': { providerId: 'anthropic', memberKey: 'local', at: 1 },
    's-moved': { providerId: 'anthropic', memberKey: 'local', at: 1 },
    's-review': { providerId: 'anthropic', memberKey: 'local', at: 1 },
    's-account': { providerId: 'work-key', memberKey: 'local:lab-key', at: 1 },
    ...(options.pluginGroups ? { 's-plugin': { providerId: 'acp-plugin:example:engine',
      memberKey: 'device:mini:acp-plugin:_root__example:engine', at: 1 } } : {}),
  } });
  replaceAtomically(files.remoteBindings, { sessions: {
    's-remote': { providerId: 'openai', memberKey: `device:${self}:openai`, groupDeviceId: 'desk', at: 1 },
  } });

  const groups = createProviderGroupStore({
    withAvailabilityPolicyMutation: async () => { throw new Error('[UNSUPPORTED_CAPABILITY] Host cannot change provider groups'); },
  });
  const desktopGroupView = createProviderGroupStoreView(groups);
  const bindings = createProviderGroupBindings(groups);
  const writes: string[] = [];
  let desktopWriting = false;
  for (const [name, store] of [['groups', groups], ['bindings', bindings]] as const) {
    for (const [key, fn] of Object.entries(store)) {
      if (typeof fn !== 'function' || /^(read|list|is)/.test(key)) continue;
      t.mock.method(store, key as never, (() => { writes.push(`${name}.${key}`); throw new Error('write port called'); }) as never);
    }
  }
  for (const method of ['writeFileSync', 'renameSync', 'unlinkSync', 'rmSync', 'mkdirSync', 'appendFileSync', 'copyFileSync'] as const) {
    const original = fs[method] as (...args: unknown[]) => unknown;
    t.mock.method(fs, method, ((...args: unknown[]) => {
      if (!desktopWriting && String(args[0]).startsWith(profile) && !/\.(db|sqlite)(-wal|-shm|-journal)?$/.test(String(args[0]))) {
        writes.push(`fs.${method} ${path.relative(profile, String(args[0]))}`);
      }
      return original.apply(fs, args);
    }) as never);
  }
  const views = [apiKey('work-key'), apiKey('lab-key'), claude('anthropic')];
  const listProviderViews = t.mock.fn(async () => views);

  const invokes: { peer: string; channel: string; noResultCache: boolean }[] = [];
  const peers = new Map<string, (channel: string, args: unknown[]) => unknown>([[MINI.agentDeviceId!, minicomputer]]);
  const answer = async (peer: string, channel: string, args: unknown[]) => {
    const serve = peers.get(peer);
    if (!serve) throw Object.assign(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'), { code: 'DEVICE_LINK_DEVICE_OFFLINE' });
    return serve(channel, args) as InvokeResultPayload;
  };
  const devices: DeviceLinkDeviceView[] = [device('mini', 'Mini'), device('desk', 'Desk'), { ...device(self, 'This Mac'), isSelf: true }];
  const closeEpochs = new Map<string, number>();
  const closeEpoch = (peer: string) => closeEpochs.get(peer) ?? 0;
  const usageReads: string[] = [];
  const usage = {
    claude: async (providerId: string) => {
      usageReads.push(`claude:${providerId}`);
      return providerId === 'anthropic' ? claudeUsage(42, 10) : null;
    },
    localLoad: async () => { usageReads.push('local-load'); return new Map([['anthropic', 1]]); },
  };
  const pushListeners = new Set<RemotePushChannelListener>();
  const closeListeners = new Set<(peer: string) => void>();
  const link = {
    async invokeRemoteWorker(peer: string, channel: string, args: unknown[], assertRequestCurrent?: () => void, noResultCache?: boolean) {
      assertRequestCurrent?.();
      invokes.push({ peer, channel, noResultCache: noResultCache === true });
      const reply = await answer(peer, channel, args);
      assertRequestCurrent?.();
      return reply;
    },
    async listAccountDevices() { return { devices }; },
    getRemoteLinkCloseEpoch: closeEpoch,
    onRemoteLinkClosed(listener: (peer: string) => void) {
      closeListeners.add(listener);
      return () => { closeListeners.delete(listener); };
    },
    onRemotePushChannel(listener: RemotePushChannelListener) {
      pushListeners.add(listener);
      return () => { pushListeners.delete(listener); };
    },
  };
  let currentLink: typeof link = link;
  const runtime = createHostProviderGroupRuntime({
    pluginGroups: options.pluginGroups ?? null,
    ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending,
    deviceLink: () => currentLink,
    listLocalProviders: listProviderViews,
    localDeviceName: () => 'This Mac', localAppVersion: () => '9.9.9',
    deviceLinkEndpoint: () => 'https://device-link.invalid',
    groups, listBindings: bindings.listProviderGroupBindings,
    readSubscriptionPoolUsage: async () => undefined,
    usage,
    ...(options.receivedShares ? { receivedShares: options.receivedShares } : {}),
    ...(options.shareDirectory ? { shareDirectory: options.shareDirectory } : {}),
  });
  t.after(runtime.attachDeviceLink(link));
  const desktopRuntime = () => withDesktopReaders(createProviderGroupRuntime({
    pluginGroups: options.pluginGroups ?? null,
    ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending,
    onSubscriptionAccountsChanged: () => () => {}, onRemotePushChannel: () => () => {},
    remoteBackgroundInvoke: async (peer, channel, args, invokeOptions) => {
      invokeOptions?.preSend?.();
      return answer(peer, channel, args);
    },
    getRemoteLinkCloseEpoch: closeEpoch,
    readSubscriptionPoolUsage: async () => undefined,
    readSubscriptionPoolScheduling: async () => null, readSubscriptionPoolModelAvailability: async () => null,
    getReceivedShares: () => options.receivedShares?.list() ?? [], providerShareAccessEpoch: () => 0, receivedShareRemoved: () => false,
    captureCatalogAccess: null,
    listLocalProviders: async () => views, localDeviceName: () => 'This Mac', localAppVersion: () => '9.9.9',
    listDevices: async () => devices, deviceLinkEndpoint: () => 'https://device-link.invalid',
    prepareGroup: async () => {},
    readGroup: providerId => desktopGroupView.readProviderGroup(providerId), listBindings: bindings.listProviderGroupBindings,
    readCooling: readProviderGroupCooling, writeCooling: (value, recovered) => { void writeProviderGroupCooling(value, undefined, recovered); },
  }));
  function withDesktopReaders(desktop: ReturnType<typeof createProviderGroupRuntime>) {
    desktop.setClaudeUsageReader(usage.claude);
    desktop.setLocalLoad(usage.localLoad);
    return desktop;
  }

  const profileHold = options.profileHold ?? { held: true };
  profileHold.held = true;
  let afterBinding: (() => void | Promise<void>) | undefined;
  const readBindings = providerGroupReadBindings({
    groups,
    readProviderGroupBinding: bindings.readProviderGroupBinding,
    readSessionRow: id => readProviderGroupSessionRow(database.drizzle, id, true),
    listProviderViews,
    localDeviceId: () => self,
    ownerKey: activeOwnerScopeKey,
    runtime,
  });
  const assemblyContext = testAssemblyContext({ providerGroup: () => runtime });
  const route = createHostIpcRoute({
    instanceId: 'provider-group-fixture', entries: [READS_IPC],
    bindings: {
      [READS_IPC.channel]: async (...args: Parameters<(typeof readBindings)[string]>) => {
        const result = await readBindings[PROVIDER_GROUP_COMMAND_CHANNEL]!(...args);
        await afterBinding?.();
        return result;
      },
    },
    captureReplyScope: (channel: string) => channel === READS_IPC.channel
      ? PROVIDER_GROUP_REPLY_SCOPE.replyScope(assemblyContext, PROVIDER_GROUP_COMMAND_CHANNEL) : undefined,
    assertWritable: () => { if (profileHold.held) throw holdError('Fixture profile is held'); },
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  const token = 'synthetic-loopback-token';
  const auth = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const server = createHostServer({
    token, instanceId: 'provider-group-fixture', isOwnerReady: () => true, probe: () => ({}),
    ipcRoute: route, webAuth: createWebAuth(), events: createEventHub(), getAuthState: auth,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const statuses: number[] = [];
  let windowOwner = auth();
  const proxy = createHostIpcProxy({
    baseUrl, instanceId: 'provider-group-fixture', token,
    readOwner: () => windowOwner, applyAuthState: state => { windowOwner = state as ReturnType<typeof auth>; },
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (url === baseUrl + hostIpcPath(READS_IPC.channel)) statuses.push(response.status);
      return response;
    },
  });
  const snapshot = () => Object.fromEntries(Object.entries(files).map(([name, file]) => [name, identity(file)]));
  return {
    files, writes, statuses, snapshot, usageReads, listProviderViews, runtime, desktopRuntime, invokes, peers, profile,
    remotePush(...event: Parameters<RemotePushChannelListener>) { for (const listener of pushListeners) listener(...event); },
    closePeerLink(peer: string) {
      closeEpochs.set(peer, closeEpoch(peer) + 1);
      for (const listener of closeListeners) listener(peer);
    },
    revoke(peer: string) {
      closeEpochs.set(peer, closeEpoch(peer) + 1);
      for (const listener of closeListeners) listener(peer);
      for (const listener of pushListeners) listener(peer, DEVICE_LINK_PUSH.ACCESS_REVOKED, undefined);
    },
    desktopReplace(file: string, value: unknown) {
      desktopWriting = true;
      try { replaceAtomically(file, value); } finally { desktopWriting = false; }
    },
    command: (command: Record<string, unknown>) => proxy.invoke(READS_IPC, [command]),
    afterBinding(hook: (() => void | Promise<void>) | undefined) { afterBinding = hook; },
    replaceLink() { currentLink = { ...link }; },
    release: () => { profileHold.held = false; },
    hold: () => { profileHold.held = true; },
  };
}
