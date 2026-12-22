import assert from 'node:assert/strict';
import { randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { EventEmitter } from 'node:events';
import { findHostIpcEntry, HOST_IPC_FAMILIES, HOST_WINDOW_KEY_HEADER, hostIpcFingerprint, hostIpcPath, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKeySpki } from '../../../desktop/src/main/hostWindowRoleCore.js';
import type { ContributionHandoffClient } from '../../../desktop/src/main/plugin-contributions/contributionHandoffClientCore.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { User } from '../../../desktop/src/shared/authUser.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { CONTRIBUTION_HANDOFF_CHANNELS } from '../agent/wave4/plugin43/contributionHandoffSourceCore.js';
import type { ContributionAccountPorts } from '../agent/wave4/plugin43/contributionAccountCore.js';
import { createHostWindowKeyBinding, createWave4RuntimeOwners, createWave4WindowRegistrar, receiveHostWindowKey } from '../agent/wave4/runtimeOwners.js';
import { createHostAssemblyContext } from '../assembly/context.js';
import { pluginAuthorFamily, type HostPluginAuthorAssemblyPorts } from '../assembly/plugin-author.js';
import { wave4PluginContributionExecution } from '../assembly/wave4-plugin-contribution-execution.js';
import { wireWave4PluginLifecycle } from '../assembly/wiring/wave4-plugin-lifecycle.js';
import { batchOneSources, batchThreeSources } from '../assembly/wiring/services.js';
import { pluginTransferRoutes } from '../assembly/wiring/plugins.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';

export const CONTRIBUTION_STATUS_CHANNEL = 'plugin-contributions:status';

export interface ContributionFixtureState {
  held: boolean;
  generation: number;
  current: boolean;
  drained: boolean;
  afterFetch: (pathname: string) => Promise<void>;
  beforeReply: () => Promise<void>;
}

export interface ContributionBootOptions {
  root: string;
  profile: string;
  importSource: string;
  tempDir: string;
  backendOrigin: string;
  ownerId: string;
  instancePrefix: string;
  execChannel: string;
  withExecution?: boolean;
  windowHandoff?: boolean;
  windowAttach?: 'managed' | 'standalone';
  publicExecution?: boolean;
  wrapDeviceContext?: boolean;
  customFetch?: typeof globalThis.fetch;
  onManager?: (manager: ReturnType<typeof createHostGhostManager>) => Promise<void>;
  account?: Pick<ContributionAccountPorts, 'session' | 'accountScoped'>;
  routeLimit?: number;
  registerCleanup: (fn: () => Promise<unknown> | unknown) => void;
  state: ContributionFixtureState;
}

interface PeerPayload {
  mode: 'contend-busy' | 'reconcile-succeed' | 'reconcile-reject' | 'cancel-review-replay';
  root: string;
  profile: string;
  importSource: string;
  tempDir: string;
  backendOrigin: string;
  ownerId: string;
  instanceId: string;
  cancelReview?: { pluginId: string; release: { releaseId: string; sha256: string; revision: string } };
}

export function makeContributionToken(issuer: string, sub: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ iss: issuer, sub, ctx: 'personal' })}.sig`;
}

export function makeContributionUser(id: string): User {
  return {
    id, name: id, avatar: null, email: null, defaultModel: 'fixture', defaultEffort: 'medium',
    membershipKind: 'personal', membershipRole: 'member',
    orgId: null, orgName: null, orgSlug: null, orgLogoUrl: null, passportId: 'passport',
  };
}

async function pairedWindowKey(instanceId: string) {
  const pair = () => {
    const end = Object.assign(new EventEmitter(), {
      connected: true,
      env: { CINDY_HOST_WINDOW_IPC: '1' },
      send(packet: object) { end.emit('packet', packet); },
    });
    return end as unknown as NodeJS.Process;
  };
  const host = pair();
  const desktop = pair();
  desktop.once('packet', packet => host.emit('message', packet));
  host.once('packet', () => announceHostWindowKey({ instanceId, baseUrl: 'http://127.0.0.1', token: randomUUID() }, desktop));
  return receiveHostWindowKey(instanceId, host);
}

export const CONTRIBUTION_PUBLIC_ENTRIES: readonly HostIpcEntry[] = [
  ...CONTRIBUTION_HANDOFF_CHANNELS.map(channel => findHostIpcEntry(channel)!),
  findHostIpcEntry(CONTRIBUTION_STATUS_CHANNEL)!,
  ...HOST_IPC_FAMILIES['wave4-plugin-contribution-execution'],
];

function buildEntries(execChannel: string, publicExecution = false): HostIpcEntry[] {
  return [
    ...(publicExecution ? CONTRIBUTION_PUBLIC_ENTRIES : [
      ...CONTRIBUTION_HANDOFF_CHANNELS.map(channel => findHostIpcEntry(channel)!),
      findHostIpcEntry(CONTRIBUTION_STATUS_CHANNEL)!,
    ]),
    {
      channel: execChannel, audience: ['local'], nativeOnly: true, documentScope: 'connection',
      access: 'write', contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
    },
  ];
}

export async function admitContributionProfile(
  profile: string,
  drizzleDir: string,
  importSource: string,
  state: Pick<ContributionFixtureState, 'current' | 'held'>,
) {
  return admitHostProfile(profile, drizzleDir, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.current),
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
}

export async function bootContributionHostFixture(opts: ContributionBootOptions) {
  const { root, profile, importSource, tempDir, backendOrigin, ownerId, execChannel, registerCleanup, state } = opts;
  const entries = buildEntries(execChannel, opts.publicExecution);
  const layout = hostRuntimeLayout();
  const occupancy = await admitContributionProfile(profile, layout.drizzleDir, importSource, state);
  assert.ok(occupancy.admission, 'Expected profile admission lease');
  const lease = occupancy.admission;
  let leaseReleased = false;
  const releaseLease = async () => {
    if (leaseReleased) return;
    leaseReleased = true;
    await occupancy.release();
  };
  registerCleanup(releaseLease);

  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
    admission: lease,
  });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, ownerId);
  let dbClosed = false;
  const closeDb = () => {
    if (dbClosed) return;
    dbClosed = true;
    clearCurrentDbClient(client);
    db.db.close();
  };
  registerCleanup(closeDb);

  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  let registerWindow: ReturnType<typeof createWave4WindowRegistrar> | undefined;
  const original = createHostConfirmations({
    current: () => state.current,
    ...(opts.windowHandoff ? { onRegistered: (registration, endorsement) => registerWindow!(registration, endorsement) } : {}),
  });
  registerCleanup(original.close);
  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: lease.assertCurrent,
    profileHoldGeneration: () => state.generation,
  };
  const hostInstanceId = opts.instancePrefix + randomUUID();
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: hostInstanceId,
    admission: () => lease, heldReason: () => (state.held ? 'held' : null),
    maker: () => null, orca: () => null,
    captureDocument: (req, check) => confirmations.captureDocument(req, readOwner, check),
  });
  registerWindow = createWave4WindowRegistrar(owners.registerSessionWindow);
  const confirmations = owners.bindConfirmations(original);
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId, trustedSeedRoots: [] });
  registerCleanup(() => manager.disposeNotificationIndex());
  if (opts.onManager) await opts.onManager(manager);

  const credentials = await createPreparedLinuxCredentialStore({
    userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)),
  });
  const pluginRuntime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager, credentials,
    isProfileHeld: () => state.held, assertWritable: authority.assertWritable,
    getLoginEmail: () => null, getSession: () => undefined,
    requestFileConfirmation: async () => assert.fail(),
    invalidateFileConfirmations() {}, publish() {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
  });
  registerCleanup(() => pluginRuntime.close());

  const services = {
    plugins: pluginRuntime, profileDir: profile, captureWave4: owners.capture,
    admission: lease, taskWriteAdmission: authority,
    generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} },
    inputQueue: { profileHoldGeneration: authority.profileHoldGeneration },
    runtime: { owner: owner.dataOwnerId }, layout,
    account: { realm: 'global', authenticated: true },
    currentSessionToken: makeContributionToken(backendOrigin, ownerId),
    accountUser: makeContributionUser(ownerId),
    eventHub: createEventHub(),
    hostWriteRefusal: () => (state.held ? 'held' : null),
    profileHolds: {}, hostLog: { debug() {}, info() {}, warn() {}, error() {} },
    ownerBoundary: {}, interactionBroker: {},
  };
  const pluginAuthor: Partial<HostPluginAuthorAssemblyPorts> = {};
  const transferEvents: Array<boolean> = [];
  if (opts.windowHandoff) Object.defineProperty(pluginAuthor, 'transfers', { get: () => pluginTransferRoutes(services) });
  const source = { plugins: () => services.plugins, current: () => state.current };
  const start = await owners.beginStartup();
  const third = batchThreeSources(services as never, { ...source, layout, idleMaintenance: () => null } as never);
  start({
    ...source,
    rotate: async () => assert.fail(),
    im: { official: () => null },
    batch: batchOneSources(services as never, source as never),
    third: {
      ...third,
      plugin: life => ({
        ...third.plugin(life),
        ...(opts.customFetch ? { fetch: opts.customFetch } : {}),
        tempDir: () => tempDir,
        pluginEndpoint: () => backendOrigin,
        authEndpoint: () => backendOrigin,
      }),
      ...(opts.account ? { contributionAccount: { ...third.contributionAccount!, ...opts.account } } : {}),
      ...(opts.routeLimit ? { contributionRouteLimit: opts.routeLimit } : {}),
      ...(opts.withExecution === false || opts.windowHandoff ? {} : {
        contributionExecution: {
          assertDesktopDrained() { assert.ok(state.drained, 'Desktop not drained'); },
          onTransfers(transfers) {
            pluginAuthor.transfers = transfers ?? undefined;
            transferEvents.push(Boolean(transfers));
          },
        },
      }),
    },
  });
  registerCleanup(() => owners.retire());

  const authorBindings = pluginAuthorFamily.bind(createHostAssemblyContext({
    pluginAuthor: pluginAuthor as HostPluginAuthorAssemblyPorts,
    ownerIngress: {
      ...authority,
      isOwnerCurrent: (stamped: typeof owner) => stamped.dataOwnerId === readOwner().dataOwnerId
        && stamped.ownerGeneration === readOwner().ownerGeneration,
    },
    assertWritable: authority.assertWritable,
    profileHoldGeneration: authority.profileHoldGeneration,
  } as never));

  const publicBindings = opts.publicExecution ? wave4PluginContributionExecution.bind(createHostAssemblyContext({
    captureContributionExecution: wireWave4PluginLifecycle({ captureWave4: owners.capture } as never).captureContributionExecution,
  } as never)) as Record<string, HostIpcBinding> : {};
  const bindings: Record<string, HostIpcBinding> = {
    ...Object.fromEntries(Object.entries(publicBindings).map(([channel, run]): [string, HostIpcBinding] => [channel, async (args, ctx) => {
      const result = await run(args, ctx);
      await state.beforeReply();
      return result;
    }])),
    ...Object.fromEntries(CONTRIBUTION_HANDOFF_CHANNELS.map((channel): [string, HostIpcBinding] => [channel, async (args, ctx) => {
      const op = owners.capture(ctx as never)?.operation('plugins', channel);
      assert.ok(op, `Missing operation ${channel}`);
      return op(args[0]);
    }])),
    [CONTRIBUTION_STATUS_CHANNEL]: async (args, ctx) => {
      const result = await authorBindings[CONTRIBUTION_STATUS_CHANNEL](args, ctx);
      await state.beforeReply();
      return result;
    },
    [execChannel]: async ([raw], ctx) => {
      const { channel, arg, asDevice } = raw as { channel: string; arg: unknown; asDevice?: boolean };
      const execute = async () => {
        const op = owners.capture(ctx)?.operation('plugins', channel);
        assert.ok(op, `Missing operation ${channel}`);
        const res = await op(arg);
        await state.beforeReply();
        return res;
      };
      if (opts.wrapDeviceContext && asDevice) {
        return runDeviceLinkInvokeContext({ controllerDeviceId: 'remote-peer', channel }, execute);
      }
      return execute();
    },
  };

  const serverToken = randomUUID();
  const route = createHostIpcRoute({
    instanceId: hostInstanceId, entries, readOwnerStamp: readOwner, assertWritable: authority.assertWritable, bindings,
  });
  const windowKey = createHostWindowKeyBinding(opts.windowHandoff && opts.windowAttach !== 'standalone'
    ? await pairedWindowKey(hostInstanceId) : undefined);
  const server = createHostServer({
    token: serverToken, instanceId: hostInstanceId, ipcRoute: route, events: createEventHub(),
    nativeWindowPublicKey: windowKey.read, bindNativeWindowKey: (key: KeyObject) => windowKey.bind(key),
    isOwnerReady: () => true, readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(stop, {
        registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  registerCleanup(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  async function openWindow() {
    const born = Date.now();
    const stamp = born.toString(16).padStart(12, '0');
    const doc = opts.windowHandoff ? `${stamp.slice(0, 8)}-${stamp.slice(8)}-7${randomUUID().slice(15)}` : randomUUID();
    const stream = randomUUID();
    const streamAbort = new AbortController();
    const docAbort = new AbortController();
    const frame = { parent: null, isDestroyed: () => false, send() {}, url: 'file:///index.html' };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({
      main: () => win, fromSender: () => win, secondary: () => false,
      trusted: candidate => candidate === win, shell: address => address === 'file:///index.html',
    });
    const streamView = { instance: hostInstanceId, owner, id: stream, signal: streamAbort.signal };
    const headers = {
      authorization: 'Bearer ' + serverToken,
      'x-cindy-host-instance': hostInstanceId,
      'x-cindy-model-connection': stream,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      ...(opts.windowHandoff ? { [HOST_WINDOW_KEY_HEADER]: nativeWindowPublicKeySpki } : {}),
    };
    const ready = Promise.withResolvers<void>();
    const events = startHostEventStream({
      confirmations: true,
      ...(opts.windowHandoff ? {
        wallpaperProgress: { owner: readOwner, connection: () => streamView, onReady: (port: never) => roles.ready(port) },
      } : {}),
      open: (q, signal) => fetch(url + '/events' + q, { headers, signal }),
      onState(s) { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent() {},
    });
    registerCleanup(events.stop);
    registerCleanup(() => streamAbort.abort());
    await ready.promise;
    let binding: ReturnType<typeof roles.open>;
    if (opts.windowHandoff) {
      roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, { id: doc, abort: docAbort });
      binding = roles.open(doc, docAbort.signal, streamView as never, { ...owner, canEnterApp: true }, born, () => true);
      assert.ok(binding, 'Expected a signed original window');
    }
    const post = async (channel: string, body: object) => {
      const res = await fetch(url + hostIpcPath(channel), {
        method: 'POST',
        headers: {
          ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': doc,
          'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]),
        },
        body: JSON.stringify({ owner, ...body }),
      });
      return { status: res.status, body: await res.json() };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born, windowBinding: binding?.metadata });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result as string;
    return {
      doc, ticket, stop: events.stop, binding,
      disconnect: () => { events.stop(); streamAbort.abort(); },
      handoff: (channel: string, arg?: unknown) => post(channel, { args: arg === undefined ? [] : [arg], documentTicket: ticket }),
      exec: (channel: string, arg: unknown, extra: { documentTicket?: string; asDevice?: boolean } = {}) =>
        post(execChannel, { args: [{ channel, arg, asDevice: extra.asDevice }], documentTicket: extra.documentTicket ?? ticket }),
      status: (id: string, documentTicket = ticket) => post(CONTRIBUTION_STATUS_CHANNEL, { args: [id], documentTicket }),
      retire: async () => {
        const result = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket });
        docAbort.abort();
        return result;
      },
    };
  }

  async function openDesktopWindow(contributionHandoff: ContributionHandoffClient) {
    const streamAbort = new AbortController();
    const frame = { parent: null, isDestroyed: () => false, send() {}, url: 'file:///index.html' };
    const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false, send() {} });
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({
      main: () => win, fromSender: () => win, secondary: () => false,
      trusted: candidate => candidate === win, shell: address => address === 'file:///index.html',
    });
    const streamView = { instance: hostInstanceId, owner: readOwner(), id: randomUUID(), signal: streamAbort.signal };
    const ready = Promise.withResolvers<void>();
    const events = startHostEventStream({
      confirmations: true,
      wallpaperProgress: { owner: readOwner, connection: () => streamView, onReady: (port: never) => roles.ready(port) },
      open: (q, signal) => fetch(url + '/events' + q, { signal, headers: {
        authorization: 'Bearer ' + serverToken, 'x-cindy-host-instance': hostInstanceId,
        'x-cindy-model-connection': streamView.id, 'x-cindy-host-owner': streamView.owner.dataOwnerId!,
        'x-cindy-host-owner-generation': String(streamView.owner.ownerGeneration),
        [HOST_WINDOW_KEY_HEADER]: nativeWindowPublicKeySpki,
      } }),
      onState(s) { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent() {},
    });
    const disconnect = () => { events.stop(); streamAbort.abort(); };
    registerCleanup(disconnect);
    await ready.promise;
    const proxy = createHostIpcProxy({
      baseUrl: url, token: serverToken, instanceId: hostInstanceId, windows: roles, contributionHandoff,
      modelConnection: () => streamAbort.signal.aborted ? undefined : streamView as never,
      readOwner: () => ({ ...readOwner(), canEnterApp: true }), applyAuthState() {},
    });
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
    const ipcMain = {
      removeHandler(channel: string) { handlers.delete(channel); },
      handle(channel: string, listener: (event: unknown, ...args: unknown[]) => Promise<unknown>) { handlers.set(channel, listener); },
    };
    const pass = () => {};
    const routed = registerHostIpcProxies({
      ipcMain: ipcMain as never, proxy, entries: CONTRIBUTION_PUBLIC_ENTRIES,
      admit: { 'trusted-app-renderer': pass, 'trusted-main-shell-renderer': pass, 'trusted-main-window-main-frame': pass },
    });
    const call = (channel: string, ...args: unknown[]) => {
      const handler = handlers.get(channel);
      assert.ok(handler, `Missing Desktop handler ${channel}`);
      return handler({ sender, senderFrame: frame }, ...args);
    };
    return {
      ipcMain, routed, sender, call, disconnect,
      reload: () => sender.emit('did-navigate'),
      close: () => sender.emit('destroyed'),
      settle: async (call: () => Promise<unknown>) => call().then(value => ({ ok: true as const, value }),
        (error: { code?: string; message?: string }) => ({ ok: false as const, code: error?.code, message: error?.message })),
    };
  }

  async function waitComplete(win: Awaited<ReturnType<typeof openWindow>>, id: string) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const res = await win.status(id);
      if (res.status === 200 && res.body.result?.stage === 'complete') return res.body.result;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.fail(`Submission ${id} did not complete in time`);
  }

  const auth = {
    refreshSameAccount() {
      services.eventHub.publish({ type: 'auth_changed' });
    },
    switchAccount(nextOwnerId: string) {
      services.account.authenticated = true;
      services.accountUser = makeContributionUser(nextOwnerId);
      services.currentSessionToken = makeContributionToken(backendOrigin, nextOwnerId);
      services.eventHub.publish({ type: 'auth_changed' });
    },
    signOut() {
      services.account.authenticated = false;
      services.accountUser = null as never;
      services.currentSessionToken = '';
      services.eventHub.publish({ type: 'auth_changed' });
    },
  };

  return { ownerRoot, owners, plugins: pluginRuntime, lease, releaseLease, closeDb, pluginAuthor, transferEvents, openWindow, openDesktopWindow, waitComplete, auth };
}

function slowFsInfo() {
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return null;
  const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  assert.ok(sample, 'Missing slow-fs sample in child process');
  const positiveCount = sample.first.filter(ms => ms > 0).length;
  return { seed: sample.seed, positiveCount, maxMs: Math.max(0, ...sample.first) };
}

async function runPeerCli(): Promise<Record<string, unknown>> {
  const gitEnv = Object.keys(process.env).filter(name => name.startsWith('GIT_'));
  assert.deepEqual(gitEnv, [], 'Child process inherited GIT_* environment variables');
  const rawPayload = process.argv[2];
  assert.ok(rawPayload, 'Missing peer payload');
  const payload = JSON.parse(rawPayload) as PeerPayload;
  process.env.CINDY_HOST_APP_DATA_DIR = payload.root;
  configureAppDataDir(payload.root);
  const state: ContributionFixtureState = {
    held: false, generation: 0, current: true, drained: true,
    afterFetch: async () => {}, beforeReply: async () => {},
  };
  const layout = hostRuntimeLayout();
  if (payload.mode === 'contend-busy') {
    let refusalCode: string | null = null;
    try {
      const occupancy = await admitContributionProfile(payload.profile, layout.drizzleDir, payload.importSource, state);
      if (occupancy.admission) {
        await occupancy.release();
        assert.fail('Expected Process B admission refused while Process A holds profile');
      }
    } catch (error) {
      refusalCode = (error as { code?: string }).code ?? 'REJECTED';
    }
    assert.equal(refusalCode, 'WRITER_STILL_RUNNING', `Unexpected refusal code: ${refusalCode}`);
    fs.writeFileSync(path.join(payload.tempDir, '.probe-check'), 'ok');
    fs.rmSync(path.join(payload.tempDir, '.probe-check'));
    return {
      mode: payload.mode, pid: process.pid, admitted: false, refusalCode,
      tempCount: fs.readdirSync(payload.tempDir).length, slowFs: slowFsInfo(),
    };
  }

  const cleanup: Array<() => Promise<unknown> | unknown> = [];
  try {
    const boot = await bootContributionHostFixture({
      root: payload.root, profile: payload.profile, importSource: payload.importSource,
      tempDir: payload.tempDir, backendOrigin: payload.backendOrigin, ownerId: payload.ownerId,
      instancePrefix: 'peer-host-', execChannel: 'peer:contribution-exec',
      registerCleanup: fn => cleanup.push(fn), state,
    });
    const win = await boot.openWindow();
    if (payload.mode === 'cancel-review-replay') {
      const intents = path.join(boot.ownerRoot, 'plugin-contributions', 'cancel-review');
      const replays = [];
      for (let round = 0; round < 2; round++) {
        const replay = await win.exec('plugin-contributions:cancel-review', payload.cancelReview);
        replays.push({
          code: replay.body.error?.code ?? null, reviewStatus: replay.body.result?.reviewStatus ?? null,
          markers: fs.existsSync(intents) ? fs.readdirSync(intents).length : 0,
        });
      }
      await boot.owners.retire();
      return { mode: payload.mode, pid: process.pid, admitted: true, replays, slowFs: slowFsInfo() };
    }
    const prep = await win.exec('plugin-contributions:prepare', { instanceId: payload.instanceId });
    assert.equal(prep.status, 200, JSON.stringify(prep.body));
    const preparedId = prep.body.result.preparedId as string;
    const submitted = await win.exec('plugin-contributions:submit', preparedId);
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const view = await boot.waitComplete(win, preparedId);
    await boot.owners.retire();
    assert.equal(boot.pluginAuthor.transfers, undefined, 'Expected transfers cleared on retire');
    const tempCountAfterRetire = fs.readdirSync(payload.tempDir).length;
    assert.equal(tempCountAfterRetire, 0, 'Expected zero temp dirs remaining after Process B retire');
    return {
      mode: payload.mode, pid: process.pid, admitted: true, preparedId,
      stage: view.stage, errorCode: view.errorCode,
      operationStatus: view.operation?.status ?? null,
      submissionId: view.operation?.receipt?.submissionId ?? null,
      tempCountAfterRetire, slowFs: slowFsInfo(),
    };
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}

const invokedPath = process.argv[1];
const isDirectPeerRun = invokedPath !== undefined
  && fs.existsSync(invokedPath)
  && fs.realpathSync.native(path.resolve(invokedPath)) === fs.realpathSync.native(fileURLToPath(import.meta.url));
if (isDirectPeerRun) {
  runPeerCli().then(
    result => { process.stdout.write(JSON.stringify(result) + '\n'); },
    error => {
      process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + '\n');
      process.exitCode = 1;
    },
  );
}
