import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { PROVIDER_IMPORT_EXAMPLE_JSON } from '../../../desktop/src/shared/providerImportExample.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
  onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import type { DocumentRegistration } from './request-document.js';
import { createSessionControlAdmission } from './wiring/services.js';
import { installProviderImportWindow } from '../../../desktop/src/main/provider-import/providerImportWindowCore.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { createCustomProvider, getCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { setCodexAppliedCustomProviderRoutes } from '../../../desktop/src/main/maker-host/codex-custom-provider-route.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { closeCliProxyBridge } from '../../../desktop/src/main/maker-host/cli-proxy-bridge.js';
import type { PtySpawnFn } from '../../../desktop/src/main/terminal/ptyFactory.js';
import { createHostProviderConfig } from '../agent/provider-config.js';
import { createProviderSettingsQueues } from '../ipc-bindings/provider-custom.js';
import { hostAssemblySources } from './wiring/index.js';

const pick = 'maker:provider:import:file';
const confirm = 'maker:provider:import:confirm';
const preview = 'maker:provider:import:preview';
const cancel = 'maker:provider:import:cancel';

interface FixtureState {
  held: boolean;
  generation: number;
  changes: number;
  writes: number;
  picks: number;
  grants: number;
  afterRoute?: (channel: string, result: unknown) => ((status: number, outcome: string) => void) | undefined;
  stream?: string;
  selection?: () => void;
  decision?: (destination?: string) => boolean | Promise<boolean>;
  approvals?: Array<{ providerId: string; action: 'create' | 'update' | 'replace-key'; destination?: string; interrupt?: true; displayName?: string }>;
  committed?: () => void;
  beforeWrite?: () => void;
  open?: (url: string) => void;
  terminal?: PtySpawnFn;
  intercept?: (input: { args: unknown[] }) => void;
}

async function fixture(t: TestContext) {
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'provider-access-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  await fs.mkdir(profile, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state: FixtureState = { held: false, generation: 0, changes: 0, writes: 0, picks: 0, grants: 0 };
  const changeHold = () => { state.held = !state.held; state.generation++; };
  const lifetime = new AbortController();
  const occupancy = await admitHostProfile(profile, path.join(root, 'migrations'), {
    target: profile, importSource: source, assertCurrent: () => lifetime.signal.throwIfAborted(),
    verifyRetirement: async profilePath => ({
      profile: profilePath, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'owner', true);
  await fs.mkdir(ownerScopedUserDataPath(), { recursive: true });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: 'owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner');
  const events = createEventHub();
  const holdGeneration = () => state.generation;
  const sessionControlAdmission = createSessionControlAdmission(
    lease, () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated,
  );
  assert.ok(sessionControlAdmission);
  const current = () => getCurrentDbClientSnapshot()?.client === client;
  const taskWriteAdmission = {
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: holdGeneration, assertWritable: lease.assertCurrent,
  };
  const heldReason = () => state.held ? 'held' : null;
  const deny = (): never => assert.fail('Unexpected unrelated service');
  const owners = createWave4RuntimeOwners({
    ...taskWriteAdmission, instanceId: 'host', profileDir: profile, admission: () => lease,
    heldReason, maker: () => null, orca: deny,
    captureDocument: (req, check) => controllers.captureDocument(req, getActiveDataOwnerPushStamp, check),
  });

  const registered: Array<{ reg: DocumentRegistration; role: 'main' | 'secondary' }> = [];
  const controllers = owners.bindConfirmations(createHostConfirmations({
    current,
    onRegistered(reg, proof) {
      owners.registerSessionWindow(reg, { role: proof.windowRole });
      registered.push({ reg, role: proof.windowRole });
    },
  }));

  const file = path.join(source, 'account.json');
  const contents = JSON.stringify({ kind: 'builtin', provider: 'gemini', apiKey: 'synthetic-only' });
  await fs.writeFile(file, contents);
  const store = await createCredentialStore({ userDataDir: profile, platform: 'linux',
    keyPromise: Promise.resolve(Buffer.alloc(16, 7)) } as Parameters<typeof createCredentialStore>[0]);
  const providerConfig = createHostProviderConfig({
    ownerId: 'owner', profileDir: profile, openExternal: async () => deny(), isProfileHeld: () => state.held,
    getPiBinary: () => process.execPath, spawnPiTerminal: (...args) => (state.terminal ?? deny)(...args),
    credentials: { ...store, write(key, value, guard) {
      state.beforeWrite?.();
      store.write(key, value, guard);
      state.writes++;
      state.committed?.();
    } },
  });
  (await owners.beginStartup())({ current, rotate: deny, im: { official: deny } });
  const busy = ['first'];
  const restarts: string[] = [];
  const services = {
    profileDir: profile, admission: lease, providerConfig, taskWriteAdmission, account: { realm: 'global', authenticated: true },
    hostSessionStop: { ipc: {} }, generatedImages: {}, interactionBroker: {}, ownerBoundary: {},
    profileHolds: {}, hostAuxiliaryModels: { ipc: {} }, inputQueue: { profileHoldGeneration: holdGeneration },
    agentGraph: { codexCustomProviderHostChange: {
      listBusyLocalSessionIds: () => busy,
      async prepare(check: () => void) {
        check();
        restarts.push('prepare');
        return { async finalize() { check(); restarts.push('finalize'); }, cancel() { restarts.push('cancel'); } };
      },
    } },
    runtime: { owner: 'owner', state: 'ready' }, eventHub: events, sessionControlAdmission,
    assertHostIpcWritable: lease.assertCurrent, captureWave4: owners.capture,
    hostProviderSettings: { broadcastProviderChanged() { state.changes++; },
      providerSettingsQueues: createProviderSettingsQueues(), withAvailabilityPolicyMutation: (_: string, run: () => unknown) => run(),
      stageClearRemoteProviderAccess: () => () => true,
      broadcastReferenceModelPricingChanged() {} },
    hostProviderGroups: { readProviderGroup: () => null }, hostLog: { warn() {} },
  };
  const names = ['maker-provider-auth', 'wave4-model-providers'] as const;
  const families = HOST_FAMILY_ASSEMBLY.filter(f => names.some(name => f.family === name));
  const ctx = createHostAssemblyContext(hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]), families);
  const bound = assembleHostFamilies(families, ctx);
  const bindings = { ...bound['wave4-model-providers'], ...bound['maker-provider-auth'] };
  const entries = names.flatMap(name => HOST_IPC_FAMILIES[name]);
  const reports: Array<{ outcome?: string }> = [];
  const route = createHostIpcRoute({
    captureReplyScope: createHostReplyScopes(ctx, families, []),
    instanceId: 'host', entries, bindings, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: ctx.assertWritable,
    log: (report: { outcome?: string }) => reports.push(report),
  });
  const streams: Array<ReturnType<typeof startHostEventStream>> = [];
  const token = randomUUID();
  assert.equal(nativeWindowPublicKey.asymmetricKeyType, 'ed25519');
  const server = createHostServer({
    instanceId: 'host', token, nativeWindowPublicKey, events, requiresNativeOwnerEvent,
    ipcRoute: {
      ...route,
      async handle(request: Parameters<typeof route.handle>[0]) {
        const response = await route.handle(request);
        const observe = response.body.ok && state.afterRoute?.(request.channel, response.body.result);
        if (!observe) return response;
        return { ...response, async prepareReply() {
          const finish = await response.prepareReply();
          return () => {
            const final = finish();
            observe(final.status, final.body.ok ? 'ok' : final.body.error.code);
            return final;
          };
        } };
      },
    },
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: current,
    connectController(caller: string, send: () => boolean) {
      const off = controllers.connect(caller, send), attach = off.registerDocument;
      return Object.assign(off, { registerDocument: (id: string, publish: () => boolean) => attach(id, getActiveDataOwnerPushStamp(), publish) });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(async () => {
    for (const sse of streams) sse.stop();
    controllers.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    state.held = false;
    await owners.retire();
    providerConfig.close();
    sessionControlAdmission.dispose();
    clearCurrentDbClient(client);
    opened.db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
    assert.deepEqual(reports.filter(r => r.outcome === 'result_mismatch'), []);
  });
  async function connect() {
    interface MockFrame { parent: MockFrame | null; isDestroyed(): boolean; url: string }
    interface MockWindow { webContents: EventEmitter & { mainFrame: MockFrame; isDestroyed(): boolean }; kind: string; isDestroyed(): boolean }
    const windows = new Map<unknown, MockWindow>();
    const roles = createHostWindowRoles({
      main: () => ([...windows.values()].find(w => w.kind === 'main') ?? null) as unknown as Electron.BrowserWindow | null,
      fromSender: sender => (windows.get(sender) ?? null) as unknown as Electron.BrowserWindow | null,
      secondary: w => (w as unknown as MockWindow).kind === 'secondary',
      trusted: w => windows.get((w as unknown as MockWindow).webContents) === (w as unknown as MockWindow),
      shell: address => address === 'file:///index.html',
    });
    const owner = getActiveDataOwnerPushStamp();
    const stream = { instance: 'host', owner, id: randomUUID(), signal: lifetime.signal };
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const sse = startHostEventStream({
      confirmations: true,
      wallpaperProgress: {
        owner: getActiveDataOwnerPushStamp, connection: () => stream,
        onReady(port) { roles.ready(port); ready.resolve(); },
      },
      onState: connection => { state.stream = connection.status; },
      onEvent() {},
      onError: ready.reject,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    });
    streams.push(sse);
    await ready.promise;
    assert.equal(state.stream, 'connected');
    type IpcHandler = (event: { sender: unknown; senderFrame: MockFrame }, ...args: unknown[]) => Promise<unknown>;
    const handlers = new Map<string, IpcHandler>();
    const proxy = createHostIpcProxy({
      windows: roles, baseUrl: url, token, instanceId: 'host',
      modelConnection: () => stream, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
      applyAuthState: () => assert.fail('Unexpected authentication change'),
      fetch: async (target, init) => {
        if (String(target).endsWith(encodeURIComponent(confirm)) && typeof init?.body === 'string') {
          const body = JSON.parse(init.body);
          state.intercept?.(body);
          return fetch(target, { ...init, body: JSON.stringify(body) });
        }
        return fetch(target, init);
      },
    });
    registerHostIpcProxies({
      proxy, entries: entries.filter(entry => entry.ipcKind !== 'event'),
      ipcMain: {
        handle: (key: string, handler: unknown) => { handlers.set(key, handler as IpcHandler); },
        removeHandler: (key: string) => { handlers.delete(key); },
      } as unknown as Parameters<typeof registerHostIpcProxies>[0]['ipcMain'],
      admit: {
        'trusted-app-renderer': event => assert.ok(windows.has(event.sender)),
        'trusted-main-shell-renderer': () => assert.fail('Unexpected main-shell sender'),
        'trusted-main-window-main-frame': () => assert.fail('Unexpected main-window sender'),
      },
    });

    installProviderImportWindow({
      window: event => windows.get(event.sender) as unknown as Electron.BrowserWindow,
      owner: () => JSON.stringify(getActiveDataOwnerPushStamp()),
      dialog: { async showOpenDialog() {
        state.picks++;
        state.selection?.();
        return { canceled: false, filePaths: [file] };
      } },
      async openAuthorization(url) { state.open?.(url); },
      async approve(_window, approval) {
        state.grants++;
        state.approvals?.push(approval);
        return state.decision?.(approval.destination) ?? true;
      },
    });
    function openWindow(kind: string) {
      let dead = false;
      const isDestroyed = () => dead;
      const frame: MockFrame = {
        parent: null, isDestroyed,
        url: kind === 'plugin' ? 'file:///plugin.html'
          : 'file:///index.html' + (kind === 'secondary' || kind === 'pretender' ? '?secondaryWindow=1' : ''),
      };
      const progress: unknown[] = [];
      const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed,
        send(channel: string, payload: unknown) {
          assert.equal(channel, 'maker:provider:oauth:progress');
          progress.push(payload);
        },
      });
      windows.set(sender, { webContents: sender, kind: kind === 'plugin' ? 'main' : kind, isDestroyed });
      return {
        send: async <T = Record<string, unknown>>(key: string, args: unknown[] = [], senderFrame: MockFrame = frame): Promise<T> =>
          await handlers.get(key)!({ sender, senderFrame }, ...args) as T,
        progress, child: { ...frame, parent: frame },
        navigate: () => sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
        close() { dead = true; sender.emit('destroyed'); windows.delete(sender); },
      };
    }
    return openWindow;
  }
  const openWindow = await connect();
  return { state, file, contents, changeHold, registered, providerConfig, streams, openWindow, db: opened.db, busy, restarts };
}

test('signed import uses the original window from selection through preview and once-only receipt', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main'), b = f.openWindow('secondary');
  await assert.rejects(a.send(pick, [{ file: f.file }]));
  await assert.rejects(a.send(pick, [], a.child));
  assert.equal(f.state.picks, 0);
  const id = await a.send<string>(pick);
  await assert.rejects(b.send(preview, [id]));
  await assert.rejects(a.send(confirm, [id]));
  assert.equal((await a.send(preview, [id])).providerId, 'gemini');
  await assert.rejects(b.send(confirm, [id]));
  assert.equal(f.state.writes, 0);
  f.state.committed = f.changeHold;
  assert.deepEqual(await a.send(confirm, [id]), { ok: true, providerId: 'gemini', authMethod: 'apiKey' });
  f.changeHold();
  await assert.rejects(a.send(confirm, [id]));
  assert.equal(f.state.writes, 1);
  assert.equal(f.state.changes, 1);
  assert.equal(f.providerConfig.hasBuiltinApiKey('gemini'), true);
  assert.deepEqual(f.registered.map(r => r.role), ['main', 'secondary']);
});

test('file chooser cannot span a hold cycle, navigation, or a non-window sender', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main');
  const unrelated = f.openWindow('plugin');
  await assert.rejects(unrelated.send(pick));
  assert.equal(f.state.picks, 0);
  f.state.selection = () => { f.changeHold(); f.changeHold(); };
  await assert.rejects(a.send(pick));
  f.state.selection = a.navigate;
  await assert.rejects(a.send(pick));
  assert.equal(f.state.picks, 2);
  assert.equal(f.state.writes, 0);
});

test('rejected replacement is retryable, an earlier native answer is not', async t => {
  const f = await fixture(t), a = f.openWindow('main');
  const id = await a.send<string>(pick);
  await a.send(preview, [id]);
  f.state.decision = () => false;
  await assert.rejects(a.send(confirm, [id]), { code: 'MUTATION_CANCELLED' });
  let previous: unknown;
  f.state.intercept = body => {
    if (!(body.args[0] as { ticket?: string }).ticket) return;
    if (!previous) previous = body.args[0];
    else body.args[0] = previous;
  };
  f.state.decision = () => { f.changeHold(); f.changeHold(); return true; };
  await assert.rejects(a.send(confirm, [id]));
  assert.ok(previous);
  f.state.decision = () => true;
  await assert.rejects(a.send(confirm, [id]));
  assert.equal(f.state.writes, 0);
  f.state.intercept = undefined;
  assert.equal((await a.send(confirm, [id])).ok, true);
  assert.equal(f.state.grants, 4);
  assert.equal(f.state.writes, 1);
});

test('same-length replacement between preview and submit leaves no credentials', async t => {
  const f = await fixture(t), a = f.openWindow('main');
  const id = await a.send<string>(pick);
  await a.send(preview, [id]);
  await fs.rename(f.file, f.file + '.old');
  await fs.writeFile(f.file, f.contents.replace('synthetic', 'different'));
  await assert.rejects(a.send(confirm, [id]));
  assert.equal(f.state.writes, 0);
  assert.deepEqual(await a.send(cancel, [id]), { ok: true });
  await assert.rejects(a.send(preview, [id]));
});

test('concurrent confirmation commits once and later navigation cannot authorize a write', async t => {
  const f = await fixture(t), a = f.openWindow('main');
  const id = await a.send<string>(pick);
  await a.send(preview, [id]);
  const results = await Promise.allSettled([a.send(confirm, [id]), a.send(confirm, [id])]);
  assert.equal(results.filter(r => r.status === 'fulfilled' && r.value.ok === true).length, 1);
  const second = await a.send<string>(pick);
  await a.send(preview, [second]);
  f.state.decision = () => { a.navigate(); return true; };
  await assert.rejects(a.send(confirm, [second]));
  assert.equal(f.state.writes, 1);
});

test('custom import uses the shared settings writer for creation and approved key replacement', async t => {
  const f = await fixture(t), a = f.openWindow('main');
  await fs.writeFile(f.file, PROVIDER_IMPORT_EXAMPLE_JSON);
  const first = await a.send<string>(pick);
  const { providerId, action } = await a.send(preview, [first]);
  assert.equal(action, 'create');
  assert.equal((await a.send(confirm, [first, undefined, undefined])).ok, true);
  const views = () => f.providerConfig.publicViewsReadOnly().then(rows => rows.filter(row => row.name === 'Example AI'));
  assert.deepEqual((await views()).map(row => row.id), [providerId]);
  await fs.writeFile(f.file, PROVIDER_IMPORT_EXAMPLE_JSON.replace('REPLACE_WITH_YOUR_API_KEY', 'changed-fixture'));
  const next = await a.send<string>(pick);
  assert.equal((await a.send(preview, [next, providerId])).action, 'update');
  f.state.approvals = [];
  f.state.decision = () => false;
  await assert.rejects(a.send(confirm, [next, providerId]), { code: 'MUTATION_CANCELLED' });
  f.state.decision = () => true;
  assert.equal((await a.send(confirm, [next, providerId])).ok, true);
  assert.equal(f.state.approvals.length, 2);
  for (const approval of f.state.approvals) {
    assert.deepEqual(approval, { providerId, action: 'update', displayName: 'Example AI' });
  }
  assert.deepEqual((await views()).map(row => row.id), [providerId]);
  assert.equal(f.state.changes, 2);
});

test('returning to the same owner cannot renew an outstanding confirmation', async t => {
  const f = await fixture(t), a = f.openWindow('main');
  const id = await a.send<string>(pick);
  await a.send(preview, [id]);
  f.state.decision = () => {
    commitVolatileAppSession('cloud', 'other', true);
    commitVolatileAppSession('cloud', 'owner', true);
    return true;
  };
  await assert.rejects(a.send(confirm, [id]));
  assert.equal(f.state.grants, 1);
  assert.equal(f.state.writes, 0);
  assert.equal(f.state.changes, 0);
});

test('a new preview invalidates the answer while the original confirmation is open', async t => {
  const f = await fixture(t), a = f.openWindow('main');
  const id = await a.send<string>(pick);
  await a.send(preview, [id]);
  f.state.decision = async () => {
    await a.send(preview, [id]);
    return true;
  };
  await assert.rejects(a.send(confirm, [id]));
  assert.equal(f.state.writes, 0);
  f.state.decision = () => true;
  assert.equal((await a.send(confirm, [id])).ok, true);
  assert.equal(f.state.writes, 1);
});

test('a saved local header requires approval of the edited destination in the scanning window', async t => {
  const f = await fixture(t), a = f.openWindow('secondary');
  const settings = path.dirname(f.file);
  const names = ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'];
  const original = names.map(name => [name, process.env[name]] as const);
  for (const name of names) process.env[name] = settings;
  t.after(() => {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  await fs.writeFile(path.join(settings, 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: synthetic-only', ANTHROPIC_MODEL: 'fixture' },
  }));
  const { items } = await a.send<{ items: { source: string; importId: string; endpoints: { protocol: string }[] }[] }>(
    'maker:provider:import:local-scan');
  const item = items.find(row => row.source === 'claude-code');
  assert.ok(item);
  const baseUrl = 'https://fixture.invalid/v1';
  await a.send('maker:provider:import:local-edit', [item.importId, {
    name: 'Imported', endpoints: item.endpoints.map(({ protocol }) => ({ protocol, baseUrl })),
  }]);
  await a.send(preview, [item.importId]);
  const destinations: (string | undefined)[] = [];
  f.state.decision = destination => { destinations.push(destination); return false; };
  await assert.rejects(a.send(confirm, [item.importId]), { code: 'MUTATION_CANCELLED' });
  assert.deepEqual(destinations, [baseUrl]);
  assert.equal(f.state.writes, 0);
  assert.equal(f.state.changes, 0);
});

const login = 'maker:provider:oauth:login';
const stop = 'maker:provider:oauth:cancel';
const logout = 'maker:provider:oauth:logout';

async function imported(t: TestContext, failFirstRequest = false) {
  const f = await fixture(t);
  const a = f.openWindow('main'), b = f.openWindow('secondary');
  const sample = JSON.parse(PROVIDER_IMPORT_EXAMPLE_JSON);
  sample.endpoints[0].targets = ['codex'];
  sample.auth = { method: 'oauth', flow: 'device-code', clientId: 'fixture', scopes: '',
    deviceAuthorizationUrl: 'https://example.invalid/device', tokenUrl: 'https://example.invalid/token' };
  await fs.writeFile(f.file, JSON.stringify(sample));
  const draft = await a.send<string>(pick);
  await a.send(preview, [draft]);
  const result = await a.send<{ authMethod: string; providerId: string }>(confirm, [draft]);
  assert.equal(result.authMethod, 'oauth');
  const providerId = result.providerId;
  const args = [providerId, { ownerId: randomUUID() }];
  const ready = Promise.withResolvers<void>(), exchange = Promise.withResolvers<void>();
  let attempts = 0;
  f.providerConfig.oauth.configureGenericOAuth({
    sleep: async () => {},
    async fetchImpl(url) {
      if (url === sample.auth.deviceAuthorizationUrl) {
        attempts++;
        if (failFirstRequest && attempts === 1) throw new Error('private fixture detail');
        return Response.json({ device_code: 'fixture-only', user_code: 'FAKE', verification_uri: 'https://example.invalid/',
          expires_in: 300, interval: 1 });
      }
      if (url === 'https://example.invalid/v1/models') {
        return Response.json({ data: [{ id: 'synthetic-discovery' }] });
      }
      assert.equal(url, sample.auth.tokenUrl);
      ready.resolve();
      await exchange.promise;
      return Response.json({ access_token: randomUUID(), expires_in: 7200 });
    },
  });
  const run = async () => {
    const done = a.send(login, args);
    await Promise.race([ready.promise, done.then(() => assert.fail('no token exchange'))]);
    return { done };
  };
  return { ...f, a, b, providerId, args, run, exchange, attempts: () => attempts,
    connected: () => f.providerConfig.oauth.hasGenericOAuthLogin(providerId) };
}

test('generic OAuth reports a safe failure before device progress and allows retry', async t => {
  const f = await imported(t, true);
  assert.deepEqual(await f.a.send(login, f.args), { ok: false, reason: 'login_failed' });
  assert.deepEqual(f.a.progress, []);
  assert.equal(f.connected(), false);
  assert.equal(f.state.writes, 0);
  const { done } = await f.run();
  f.exchange.resolve();
  assert.deepEqual(await done, { ok: true });
  assert.equal(f.attempts(), 2);
  assert.equal(f.a.progress.length, 1);
  assert.equal(f.state.writes, 1);
});

test('OAuth import scopes progress and commits credentials once in the importing window', async t => {
  const f = await imported(t);
  const { done } = await f.run();
  assert.equal(f.a.progress.length, 1);
  assert.deepEqual(f.b.progress, []);
  assert.equal(f.state.writes, 0);
  f.exchange.resolve();
  assert.deepEqual(await done, { ok: true });
  assert.equal(f.connected(), true);
  const stored = await getCustomProvider(f.providerId);
  assert.ok(stored?.runtimes.codex?.models.some(model => model.id === 'synthetic-discovery'));
  assert.equal(f.state.writes, 1);
  assert.deepEqual(await f.a.send(logout, [f.providerId, getActiveDataOwnerPushStamp()]), { ok: true });
  assert.equal(f.connected(), false);
});

test('OAuth import rejects a second writer and ignores cancellation by another window or stale owner', async t => {
  const f = await imported(t);
  await assert.rejects(f.openWindow('plugin').send(login, f.args));
  await assert.rejects(f.a.send(login, f.args, f.a.child));
  const { done } = await f.run();
  const release = { releaseOwner: true, ...f.args[1] as { ownerId: string } };
  await f.b.send(stop, [f.providerId, release]);
  await f.a.send(stop, [f.providerId, { ...release, ownerId: randomUUID() }]);
  await assert.rejects(f.b.send(login, [f.providerId, { ownerId: randomUUID() }]));
  await assert.rejects(f.b.send(logout, [f.providerId]));
  assert.deepEqual(await f.a.send(login, f.args), { ok: false, reason: 'login_in_progress' });
  assert.equal(f.attempts(), 1);
  f.exchange.resolve();
  assert.deepEqual(await done, { ok: true });
  assert.equal(f.state.writes, 1);
  await assert.rejects(f.a.send(logout, [f.providerId, { ...getActiveDataOwnerPushStamp(), ownerGeneration: -1 }]));
  assert.equal(f.connected(), true);
});

for (const loss of ['cancel', 'hold', 'generation', 'navigate', 'close', 'owner']) {
  test('OAuth import prevents a late token write after ' + loss, async t => {
    const f = await imported(t);
    const { done } = await f.run();
    const outcome = done.then(value => value.ok, () => false);
    if (loss === 'cancel') {
      await f.a.send(stop, [f.providerId, { ...f.args[1] as { ownerId: string }, releaseOwner: true }]);
    } else if (loss === 'hold' || loss === 'generation') {
      f.changeHold();
      if (loss === 'generation') f.changeHold();
    } else if (loss === 'owner') {
      commitVolatileAppSession('cloud', 'other', true);
      t.after(() => { commitVolatileAppSession('cloud', 'owner', true); });
    } else if (loss === 'navigate') f.a.navigate();
    else f.a.close();
    f.exchange.resolve();
    assert.equal(await outcome, false);
    assert.equal(f.state.writes, 0);
    if (loss === 'owner') assert.throws(f.connected, /PROVIDER_OWNER_CHANGED/);
    else assert.equal(f.connected(), false);
    if (loss === 'cancel') {
      assert.deepEqual(await f.a.send(login, f.args), { ok: true });
      assert.equal(f.attempts(), 2);
    }
  });
}

test('OAuth import delivers a committed receipt across hold without allowing another write', async t => {
  const f = await imported(t);
  const { done } = await f.run();
  f.state.committed = f.changeHold;
  f.exchange.resolve();
  assert.deepEqual(await done, { ok: true });
  assert.equal(f.state.held, true);
  await assert.rejects(f.a.send(logout, [f.providerId]));
  assert.equal(f.state.writes, 1);
  assert.equal(f.connected(), true);
});

test('OAuth import requires fresh confirmation from the logout window for the same busy sessions', async t => {
  const f = await imported(t);
  const { done } = await f.run();
  f.exchange.resolve();
  assert.deepEqual(await done, { ok: true });
  const routing = getActiveCatalog().providers.find(p => p.id === f.providerId)?.routing.codex;
  assert.ok(routing);
  setCodexAppliedCustomProviderRoutes([{
    providerId: f.providerId, routeId: 'route', modelProviderId: 'fixture', capabilities: { imageGeneration: true },
    responseModels: [], routing, responseRoutingByModel: {}, responseEffortsByModel: {}, credentialRevision: 0,
  }]);
  t.after(() => setCodexAppliedCustomProviderRoutes([]));
  const args = [f.providerId, getActiveDataOwnerPushStamp()];
  const interrupt = [...args, { source: 'manual-settings', codexImageGenerationRestartPolicy: 'interrupt' }];
  const busy = { ok: false, confirmationRequired: 'codex-image-generation-reload', busyCount: 1 };
  assert.deepEqual(await f.a.send(logout, args), busy);
  await assert.rejects(f.b.send(logout, interrupt));
  f.busy[0] = 'second';
  await assert.rejects(f.a.send(logout, interrupt));
  assert.deepEqual(await f.a.send(logout, args), busy);
  f.changeHold();
  f.changeHold();
  await assert.rejects(f.a.send(logout, interrupt));
  assert.deepEqual(f.restarts, []);
  assert.equal(f.connected(), true);
  assert.deepEqual(await f.a.send(logout, args), busy);
  assert.deepEqual(await f.a.send(logout, interrupt), { ok: true });
  assert.deepEqual(f.restarts, ['prepare', 'finalize']);
  assert.equal(f.connected(), false);
  f.busy.length = 0;
  f.state.committed = f.changeHold;
  assert.deepEqual(await f.a.send(login, f.args), { ok: true });
  assert.deepEqual(f.restarts, ['prepare', 'finalize', 'prepare', 'cancel']);
  assert.equal(f.connected(), true);
});

test('Codex OAuth distinguishes unavailable CLI, failed retries and cancellation in the original window', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main');
  const id = 'openai-extra';
  await createCustomProvider({ id, name: 'Extra account', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses', models: [] } } });
  await f.providerConfig.list({ migrate: false });
  const attempt = () => a.send(login, [id, { ownerId: randomUUID() }]);
  const unavailable = await attempt();
  let reason = 'login_failed';
  t.mock.method(f.providerConfig.codexAccounts, 'loginCodexAccount', async () => ({ ok: false, reason }));
  const failed = await attempt();
  reason = 'invalid_account';
  const invalid = await attempt();
  reason = 'login_cancelled';
  const cancelled = await attempt();
  assert.deepEqual([unavailable, failed, invalid, cancelled], [
    { ok: false, reason: 'login_failed' },
    { ok: false, reason: 'login_failed' },
    { ok: false, reason: 'login_failed' },
    { ok: false, reason: 'login_cancelled' },
  ]);
  assert.equal(f.state.changes, 0);
});

test('OAuth import rolls back Codex credentials when the capabilities transaction fails', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main');
  const id = 'openai-test';
  await createCustomProvider({ id, name: 'Synthetic account', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses',
      models: [{ id: 'test-model', name: 'Test' }] } } });
  await f.providerConfig.list({ migrate: false });
  let credentials = 0;
  t.mock.method(f.providerConfig.codexAccounts, 'loginCodexAccount', async (
    ...[key, current, , options]: Parameters<typeof f.providerConfig.codexAccounts.loginCodexAccount>
  ) => {
    assert.equal(key, id);
    await options?.beforeCommit?.();
    assert.ok(current());
    credentials++;
    return { ok: true, identityChanged: true, rollbackCredentials() { credentials--; return true; } };
  });
  f.db.exec("CREATE TRIGGER deny_caps BEFORE UPDATE ON custom_providers BEGIN SELECT RAISE(ABORT, 'refused'); END");
  assert.deepEqual(await a.send(login, [id]), { ok: false, reason: 'login_cancelled' });
  assert.equal(credentials, 0);
  assert.equal(f.state.changes, 0);
  f.db.exec('DROP TRIGGER deny_caps');
  assert.deepEqual(await a.send(login, [id]), { ok: true });
  assert.equal(credentials, 1);
  assert.equal(f.state.changes, 1);
});

test('a ChatGPT connection still signing in when Cindy switches accounts and its window closes is stopped', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main');
  const id = 'openai-test';
  await createCustomProvider({ id, name: 'Synthetic account', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses',
      models: [{ id: 'test-model', name: 'Test' }] } } });
  await f.providerConfig.list({ migrate: false });
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  t.mock.method(f.providerConfig.codexAccounts, 'loginCodexAccount', async (
    ...[, , , options]: Parameters<typeof f.providerConfig.codexAccounts.loginCodexAccount>
  ) => {
    options?.signal?.addEventListener('abort', () => stopped.resolve(), { once: true });
    started.resolve();
    await stopped.promise;
    return { ok: false, reason: 'login_cancelled' };
  });
  const signingIn = a.send(login, [id]).catch(() => undefined);
  await started.promise;
  t.after(() => { commitVolatileAppSession('cloud', 'owner', true); });

  commitVolatileAppSession('cloud', 'someone-else', true);
  a.close();

  await stopped.promise;
  await signingIn;
});

test('OAuth import rechecks admission inside the credential writer', async t => {
  const f = await imported(t);
  const { done } = await f.run();
  f.state.beforeWrite = f.changeHold;
  f.exchange.resolve();
  assert.equal((await done).ok, false);
  assert.equal(f.state.held, true);
  assert.equal(f.state.writes, 0);
  assert.equal(f.connected(), false);
});

test('OAuth browser progress stays in the signed frame and only a verified address reaches the opener', async t => {
  const f = await imported(t);
  const opened: string[] = [];
  f.state.open = url => { opened.push(url); };
  let url = 'https://example.invalid/authorize';
  t.mock.method(f.providerConfig.oauth, 'runGenericOAuthLogin', async (
    ...[, , options]: Parameters<typeof f.providerConfig.oauth.runGenericOAuthLogin>
  ) => {
    assert.ok(options?.window);
    await options.window.open(url);
    return { ok: false };
  });
  assert.deepEqual(await f.a.send(login, f.args), { ok: false, reason: 'login_cancelled' });
  assert.deepEqual(opened, [url]);
  assert.deepEqual(f.a.progress, [{ providerId: f.providerId, ...f.args[1] as { ownerId: string }, phase: 'browser-url', url }]);
  assert.deepEqual(f.b.progress, []);
  url = 'file:///disallowed';
  await assert.rejects(f.a.send(login, f.args), { code: 'INVALID_PARAMS' });
  assert.equal(opened.length, 1);
  assert.equal(f.a.progress.length, 1);
  assert.equal(f.state.writes, 0);
});

test('OAuth subscription keeps native defaults private and clears only the selected custom account', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main'), b = f.openWindow('secondary');
  const id = 'xai-extra';
  await createCustomProvider({ id, name: 'Extra subscription', auth: { method: 'oauth', native: 'xai' },
    runtimes: { codex: { baseUrl: 'https://api.x.ai/v1', wireProtocol: 'openai-responses', models: [] } } });
  await f.providerConfig.list({ migrate: false });
  let started = 0;
  t.mock.method(f.providerConfig.grok, 'runGrokOAuthLogin', async (
    ...[options, key]: Parameters<typeof f.providerConfig.grok.runGrokOAuthLogin>
  ) => {
    started++;
    assert.equal(key, id);
    assert.equal(options?.method, 'device');
    options?.onDeviceCode?.({ userCode: 'FIXTURE', verificationUrl: 'https://example.invalid/', expiresAt: Date.now() + 60000 });
    await options?.beforeCommit?.();
    return { ok: false };
  });
  const input = { method: 'device', ownerId: randomUUID() };
  await assert.rejects(b.send(login, ['xai', input]));
  await assert.rejects(b.send(login, [id, { method: 'device' }]));
  assert.equal(started, 0);
  assert.deepEqual(await a.send(login, [id, input]), { ok: false });
  assert.equal(started, 1);
  assert.equal(a.progress.length, 1);
  assert.deepEqual(b.progress, []);
  const cache = ownerScopedUserDataPath('model-discovery');
  await fs.mkdir(cache, { recursive: true });
  const selected = path.join(cache, id + '-models.json'), other = path.join(cache, 'other-models.json');
  await fs.writeFile(selected, '[]');
  await fs.writeFile(other, '[]');
  assert.deepEqual(await a.send(logout, [id]), { ok: true });
  await assert.rejects(fs.stat(selected), { code: 'ENOENT' });
  assert.equal(await fs.readFile(other, 'utf8'), '[]');
});

for (const channel of [pick, confirm, login, stop, logout]) {
  for (const boundary of ['generation', 'switch', 'hold']) {
    test(`signed ${channel} checks ${boundary} after the final action before HTTP delivery`, async t => {
      const f = await imported(t);
      const { a, providerId, args } = f;
      let action: () => Promise<unknown>;
      let drain: Promise<boolean> | undefined;
      if (channel === confirm) {
        await fs.writeFile(f.file, PROVIDER_IMPORT_EXAMPLE_JSON);
        const draft = await a.send<string>(pick);
        await a.send(preview, [draft]);
        action = () => a.send(confirm, [draft]);
      } else if (channel === pick) {
        action = () => a.send(pick);
      } else if (channel === stop) {
        const { done } = await f.run();
        drain = done.then(result => !!result.ok, () => false);
        action = () => a.send(stop, [providerId, { ...args[1] as { ownerId: string }, releaseOwner: true }]);
      } else {
        f.exchange.resolve();
        if (channel === logout) assert.deepEqual(await a.send(login, args), { ok: true });
        action = () => a.send(channel, channel === login ? args : [providerId]);
      }
      let hits = 0;
      const deliveries: Array<[number, string]> = [];
      f.state.afterRoute = (key, result) => {
        if (key !== channel || !result || typeof result !== 'object' ||
            !(channel === pick ? 'ids' in result : 'ok' in result && result.ok === true)) return;
        hits++;
        if (boundary === 'hold') f.changeHold();
        else commitVolatileAppSession('cloud', boundary === 'switch' ? 'other' : 'owner', true);
        return (status, outcome) => { deliveries.push([status, outcome]); };
      };
      try {
        if (boundary === 'hold') {
          const result = await action();
          if (channel === pick) assert.equal(typeof result, 'string');
          else assert.equal((result as { ok: boolean }).ok, true);
          assert.equal(f.state.held, true);
        } else await assert.rejects(action(), { code: channel === login ? 'PERMISSION_DENIED' : 'RESULT_UNKNOWN' });
        assert.deepEqual(deliveries, [boundary === 'hold' ? [200, 'ok'] : [409, 'owner_scope_changed']]);
        assert.equal(hits, 1);
      } finally {
        f.exchange.resolve();
        if (drain) assert.equal(await drain, false);
        if (boundary === 'switch') commitVolatileAppSession('cloud', 'owner', true);
      }
    });
  }
}

const ULTRA = 'google-ai-ultra';
const consent = 'https://accounts.google.com/o/oauth2/v2/auth?state=synthetic';
const ultraCredential = (account: string) => ({ type: 'oauth', access: `access-${account}`, refresh: `refresh-${account}`,
  expires: Date.now() + 3_600_000, dpopKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' } });

async function ultraFixture(t: TestContext) {
  t.after(closeCliProxyBridge);
  const f = await fixture(t);
  const store = ownerScopedUserDataPath('credentials', 'pi-google-ai-ultra');
  const opened: string[] = [];
  f.state.open = url => { opened.push(url); };
  const terminals: Array<{ args: string[]; cwd: string; killed: boolean; say(text: string): void; exit(code: number): void }> = [];
  let started = Promise.withResolvers<typeof terminals[number]>();
  f.state.terminal = ((_binary: string, args: string[], options: { cwd: string }) => {
    let output = (_: string) => {}, exited = (_: { exitCode: number }) => {};
    const terminal = { args, cwd: options.cwd, killed: false, say: (text: string) => output(text), exit: (exitCode: number) => exited({ exitCode }) };
    terminals.push(terminal);
    started.resolve(terminal);
    started = Promise.withResolvers();
    return {
      onData(handler: typeof output) { output = handler; return { dispose() { output = () => {}; } }; },
      onExit(handler: typeof exited) { exited = handler; return { dispose() { exited = () => {}; } }; },
      kill() { terminal.killed = true; },
    };
  }) as unknown as PtySpawnFn;
  const window = f.openWindow('main');
  return {
    ...f, window, store, opened, terminals,
    begin(args: unknown[] = [ULTRA]) {
      const terminal = started.promise;
      return { terminal, done: window.send(login, args) };
    },
    async signIn(account: string) {
      const { terminal, done } = this.begin();
      const pi = await terminal;
      pi.say(consent + '\r\n');
      await fs.writeFile(path.join(pi.cwd, 'auth.json'), JSON.stringify({ [ULTRA]: ultraCredential(account) }));
      pi.exit(0);
      return done;
    },
    view: async () => (await f.providerConfig.publicViewsReadOnly()).find(row => row.id === ULTRA)!,
    async saved() {
      const files: string[] = await fs.readdir(store).catch(() => []);
      if (!files.includes('current')) return { account: null, files: files.length };
      const { [ULTRA]: entry, ...others } = JSON.parse(await fs.readFile(path.join(store, await fs.readFile(path.join(store, 'current'), 'utf8'), 'auth.json'), 'utf8'));
      return { account: entry.access.slice('access-'.length), files: files.length, ...others };
    },
  };
}

test('Google AI Ultra signs in, is replaced and signs out from the settings window', { timeout: 30_000 }, async t => {
  const f = await ultraFixture(t);
  const savedWhenAsked: boolean[] = [];
  f.state.afterRoute = (_channel, result) => {
    if (result && typeof result === 'object' && 'ready' in result) savedWhenAsked.push(existsSync(path.join(f.store, 'current')));
    return undefined;
  };
  assert.equal((await f.view()).connected, false);
  assert.deepEqual(await f.signIn('first'), { ok: true });
  assert.deepEqual(f.opened, [consent]);
  assert.deepEqual(savedWhenAsked, [false]);
  assert.deepEqual(f.terminals[0]!.args, ['auth', 'login', ULTRA, '--no-browser']);
  assert.equal((await f.view()).connected, true);
  assert.deepEqual(await f.saved(), { account: 'first', files: 2 });
  assert.equal(f.state.changes, 1);

  const failed = f.begin();
  (await failed.terminal).exit(1);
  assert.deepEqual(await failed.done, { ok: false, reason: 'pi_login_failed' });
  assert.deepEqual(await f.saved(), { account: 'first', files: 2 });

  assert.deepEqual(await f.signIn('second'), { ok: true });
  assert.deepEqual(await f.saved(), { account: 'second', files: 2 });
  assert.deepEqual(await f.window.send(logout, [ULTRA, getActiveDataOwnerPushStamp()]), { ok: true });
  assert.equal((await f.view()).connected, false);
  assert.deepEqual(await f.saved(), { account: null, files: 0 });
});

test('cancelling a Google AI Ultra sign-in stops Pi and keeps the saved one', { timeout: 30_000 }, async t => {
  const f = await ultraFixture(t);
  await f.signIn('kept');
  const { terminal, done } = f.begin();
  const pi = await terminal;
  pi.say(consent + '\n');
  assert.deepEqual(await f.window.send(stop, [ULTRA]), { ok: true });
  assert.deepEqual(await done, { ok: false, reason: 'login_cancelled' });
  assert.equal(pi.killed, true);
  assert.deepEqual(await f.saved(), { account: 'kept', files: 2 });

  const ultra = f.providerConfig.piGoogleAiUltra;
  const mocked = t.mock.method(ultra, 'login', async () => {
    await f.window.send(stop, [ULTRA]);
    return { ok: false, reason: 'pi_upgrade_required' };
  });
  assert.deepEqual(await f.window.send(login, [ULTRA]), { ok: false, reason: 'login_cancelled' });
  mocked.mock.restore();
  assert.deepEqual(await f.signIn('next'), { ok: true });
});

test('a Google AI Ultra sign-in that loses the profile is not saved', { timeout: 30_000 }, async t => {
  const f = await ultraFixture(t);
  await f.signIn('kept');
  const inFlight = t.mock.method(f.providerConfig.piGoogleAiUltra, 'login');
  const { terminal, done } = f.begin();
  const pi = await terminal;
  pi.say(consent + '\n');
  await fs.writeFile(path.join(pi.cwd, 'auth.json'), JSON.stringify({ [ULTRA]: ultraCredential('late') }));
  f.changeHold();
  pi.exit(0);
  await done.then(result => assert.equal(result.ok, false), () => {});
  assert.equal(inFlight.mock.callCount(), 1);
  assert.equal((await inFlight.mock.calls[0]!.result)?.ok, false);
  inFlight.mock.restore();
  f.changeHold();
  assert.deepEqual(await f.saved(), { account: 'kept', files: 2 });

  const stopped = f.begin();
  const stoppedPi = await stopped.terminal;
  await f.providerConfig.cancelLogins();
  assert.equal(stoppedPi.killed, true);
  assert.equal((await stopped.done).ok, false);

  const ultra = f.providerConfig.piGoogleAiUltra, run = ultra.login;
  t.mock.method(ultra, 'login', async (...args: Parameters<typeof run>) => {
    const result = await run(...args);
    f.changeHold();
    return result;
  });
  await f.signIn('late').then(result => assert.equal(result.ok, false), () => {});
  f.changeHold();
  assert.deepEqual(await f.saved(), { account: 'kept', files: 2 });
});

test('the Pi sign-in on this computer is imported only for Google AI Ultra', { timeout: 30_000 }, async t => {
  const f = await ultraFixture(t);
  const pi = path.join(path.dirname(f.file), 'pi-agent'), source = path.join(pi, 'auth.json');
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = pi;
  t.after(() => { if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved; });
  const local = { ownerId: 'wizard', method: 'local' };
  assert.deepEqual(await f.window.send(login, [ULTRA, local]), { ok: false, reason: 'pi_local_login_unavailable' });
  await fs.mkdir(pi);
  const contents = JSON.stringify({ [ULTRA]: ultraCredential('mine'), another: { type: 'api_key', key: 'synthetic' } });
  await fs.writeFile(source, contents);
  assert.equal(f.providerConfig.piGoogleAiUltra.hasLocalLogin(), true);
  await assert.rejects(f.window.send(login, [ULTRA, { method: 'local' }]), { code: 'PERMISSION_DENIED' });
  await createCustomProvider({ id: 'openai-local', name: 'Synthetic account', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses', models: [] } } });
  await f.providerConfig.list({ migrate: false });
  await assert.rejects(f.window.send(login, ['openai-local', local]), { code: 'PERMISSION_DENIED' });
  const ultra = f.providerConfig.piGoogleAiUltra;
  assert.deepEqual(await ultra.login(() => true, undefined, 'local', async () => ultra.cancelLogin()), { ok: false, reason: 'login_cancelled' });
  assert.deepEqual(await f.saved(), { account: null, files: 0 });
  assert.deepEqual(await f.window.send(login, [ULTRA, local]), { ok: true });
  assert.deepEqual(await f.saved(), { account: 'mine', files: 2 });
  assert.equal(await fs.readFile(source, 'utf8'), contents);
  assert.deepEqual(f.terminals, []);
  assert.deepEqual(f.opened, []);
});
