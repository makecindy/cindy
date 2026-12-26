import { ServerResponse } from 'node:http';
import { LIVE_SCREEN_REPLY_IPC } from '@cindy/maker-shared/host-ipc-registry';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE } from '@cindy/maker-shared/interaction';
import type { User } from '../../../desktop/src/shared/authUser.js';
import { MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import {
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { DEBUG_IDENTITY_CONFIRMATIONS_FILE } from '../../../desktop/src/main/cindy-brain/debugIdentityConfirmations.js';
import type { GhostInstallConsentPrompt } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInteractionBroker } from '../agent/interactions.mjs';
import { createWave4RuntimeOwners, receiveHostWindowKey } from '../agent/wave4/runtimeOwners.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHeadlessPluginSandbox } from '../plugins/chromium-sandbox.js';
import { createHostPluginAutomationAccounts, type HostPluginAutomationAccountPorts } from './plugin-automation-account.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { attachHostPluginSyncLink } from '../plugins/pluginDeviceSyncAssembly.js';
import type { PluginAutomationAccountFactory } from '../../../desktop/src/main/device-link/pluginAutomationHostCore.js';
import type { ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostService } from '../service.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { useDeviceLinkEndpoint } from '../test-support/device-link-endpoint.js';
import { createHostAssemblyContext } from './context.js';
import { wave4PluginConfirmations } from './wave4-plugin-confirmations.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchOneSources } from './wiring/services.js';
import { createWave4ConfirmationsWiring } from './wave4-plugin-confirmations-window.js';

const entries = [...HOST_IPC_FAMILIES['wave4-plugin-confirmations']!, LIVE_SCREEN_REPLY_IPC];
const lifetime = 'internal:document-lifetime';

type StreamEvent = Record<string, unknown>;
type IpcReply = { status: number; body: { result?: unknown; error?: { code?: string; message?: string } } };

function orgMember(id = 'fixture-owner'): User {
  return {
    id,
    name: id,
    avatar: null,
    email: null,
    defaultModel: 'fixture',
    defaultEffort: 'medium',
    membershipKind: 'org',
    membershipRole: 'member',
    orgId: 'org-1',
    orgName: 'Acme',
    orgSlug: 'acme',
    orgLogoUrl: null,
    passportId: 'passport-1',
  };
}

function personalMember(id = 'personal-owner'): User {
  return {
    id,
    name: id,
    avatar: null,
    email: null,
    defaultModel: 'fixture',
    defaultEffort: 'medium',
    membershipKind: 'personal',
    membershipRole: 'owner',
    orgId: null,
    orgName: null,
    orgSlug: null,
    orgLogoUrl: null,
    passportId: 'passport-personal',
  };
}

async function createOidcForgePackage(
  root: string,
  id: string,
  version: string,
  hosts: string[] = ['service-a.x.test'],
) {
  const filePath = await writeTestCindyPackage(path.join(root, `${id}-${version}.cindy`), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id,
    name: `Forge ${id}`,
    kind: 'chip',
    version,
    entry: 'main.js',
    network: {
      hosts,
      secrets: [{
        key: 'cindy_identity',
        label: 'Cindy identity',
        source: 'oidc-token',
        inject: {
          header: 'Authorization',
          format: 'Bearer {value}',
          hosts,
        },
      }],
    },
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
  }, { 'main.js': `export default ${JSON.stringify(version)};` });
  const packageSha256 = createHash('sha256').update(await readFile(filePath)).digest('hex');
  return { filePath, packageSha256 };
}

function launchPair() {
  const parent = Object.assign(new EventEmitter(), {
    connected: true,
    env: { CINDY_HOST_WINDOW_IPC: '1' },
    send(packet: object) { parent.emit('packet', packet); },
  });
  return parent as unknown as NodeJS.Process;
}

async function pairedKey(instanceId: string) {
  const host = launchPair();
  const desktop = launchPair();
  desktop.once('packet', packet => host.emit('message', packet));
  host.once('packet', () => announceHostWindowKey(
    { instanceId, baseUrl: 'http://127.0.0.1', token: randomUUID() },
    desktop,
  ));
  return receiveHostWindowKey(instanceId, host);
}

function createEventWaiter<T>(signal: AbortSignal) {
  const items: T[] = [];
  const waiters: Array<() => void> = [];
  return {
    items,
    push(item: T) {
      items.push(item);
      for (const wake of waiters.splice(0)) wake();
    },
    wait<R>(predicate: (list: readonly T[]) => R | undefined | null | false, label: string): Promise<R> {
      const immediate = predicate(items);
      if (immediate) return Promise.resolve(immediate);
      return new Promise<R>((resolve, reject) => {
        const onAbort = () => reject(new Error(`Aborted while waiting for ${label}`));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        const check = () => {
          const hit = predicate(items);
          if (hit) {
            signal.removeEventListener('abort', onAbort);
            resolve(hit);
          } else {
            waiters.push(check);
          }
        };
        waiters.push(check);
      });
    },
  };
}

async function createFixture(context: TestContext, options?: {
  user?: User;
  forgeConfirmTimeoutMs?: number;
  confirmTimeoutMs?: number;
  confirmPlugin?: boolean;
  deviceSync?: true;
  automationAccount?: PluginAutomationAccountFactory;
  consentPlugin?: boolean;
}) {
  const t = lifoCleanup(context);
  const delayTrace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  delayTrace?.first.splice(0);

  let clock = 10_000;
  const user = options?.user ?? orgMember();

  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'wave4-plugin-confirmations-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
  });

  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'retired');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource, { recursive: true });

  const state = { held: false, generation: 0, leaseCurrent: true, authenticated: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(p) {
      return { profile: p, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);

  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: user.id });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: user.id,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, user.id);
  t.after(() => {
    clearCurrentDbClient(client);
    db.db.close();
  });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });

  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => {
      if (state.held) throw new Error('[PRECONDITION_FAILED] Host profile is held for desktop');
      occupancy.admission!.assertCurrent();
    },
    profileHoldGeneration: () => state.generation,
  };
  const instanceId = 'host-confirmations-fixture';
  const eventHub = createEventHub();
  const publishedEvents = createEventWaiter<StreamEvent>(context.signal);
  eventHub.subscribe((event: StreamEvent) => {
    publishedEvents.push(event);
  });
  const interactionBroker = createInteractionBroker({ hub: eventHub });
  t.after(() => interactionBroker.dispose());

  let confirmations!: ReturnType<typeof createWave4ConfirmationsWiring>['confirmations'];
  const owners = createWave4RuntimeOwners({
    ...authority,
    profileDir: profile,
    instanceId,
    admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null,
    maker: () => null,
    orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const registeredBindings = new Map<string, Record<string, unknown>>();
  const wiredConfirmations = createWave4ConfirmationsWiring({
    current: () => state.leaseCurrent,
    bindConfirmations: owners.bindConfirmations,
    registerSessionWindow: (registration, binding) => {
      registeredBindings.set(registration.document, binding as unknown as Record<string, unknown>);
      owners.registerSessionWindow(registration, binding);
    },
    groupRooms: {
      profile,
      realm: () => resolveHostRegion(),
      admission: () => occupancy.admission,
      groupEntry: () => null,
    },
    admission: authority,
    lease: () => occupancy.admission,
    readOwnerStamp: readOwner,
    now: () => clock,
    ...(options?.forgeConfirmTimeoutMs !== undefined ? { forgeConfirmTimeoutMs: options.forgeConfirmTimeoutMs } : {}),
    ...(options?.confirmTimeoutMs !== undefined ? { confirmTimeoutMs: options.confirmTimeoutMs } : {}),
  });
  t.after(() => wiredConfirmations.close());
  confirmations = wiredConfirmations.confirmations;
  const { pluginWindowPrompts } = wiredConfirmations;

  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: user.id, trustedSeedRoots: [] });
  t.after(() => manager.disposeNotificationIndex());

  const richPkg = await writeTestCindyPackage(path.join(root, 'confirm-demo.cindy'), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'confirm-demo',
    name: 'Confirm Demo',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    form: true,
    agent: { tasks: true, observe: true, companions: true, checks: true },
    tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
    mcpApps: {
      ui: {
        resources: [{ uri: 'ui://planner', file: 'ui/planner.html' }],
        tools: { echo: { resourceUri: 'ui://planner' } },
      },
    },
  }, { 'main.js': 'export default 1;', 'ui/planner.html': '<main>demo</main>' });
  const installedRich = await manager.install(richPkg, {
    namespace: 'local',
    uiCapabilityApproved: false,
  });
  assert.ok(!('rejection' in installedRich), JSON.stringify(installedRich));
  const richId = installedGhostStoragePart(installedRich.ghost);

  const plainPkg = await writeTestCindyPackage(path.join(root, 'plain-demo.cindy'), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'plain-demo',
    name: 'Plain Demo',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
  }, { 'main.js': 'export default 1;' });
  const installedPlain = await manager.install(plainPkg, { namespace: 'local' });
  assert.ok(!('rejection' in installedPlain), JSON.stringify(installedPlain));
  const plainId = installedGhostStoragePart(installedPlain.ghost);

  let confirmId = '';
  if (options?.confirmPlugin) {
    const confirmPkg = await writeTestCindyPackage(path.join(root, 'ask-demo.cindy'), {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'ask-demo',
      name: 'Ask Demo',
      kind: 'chip',
      version: '1.0.0',
      entry: 'main.js',
      confirm: true,
      launch: 'resident',
      ...(options.deviceSync ? { deviceSync: true } : {}),
      panel: { html: 'panel.html' },
      tools: [{ name: 'ask', description: 'Ask', parameters: { type: 'object' } }],
    }, { 'main.js': 'export default 1;', 'panel.html': '<p>Ask</p>' });
    const installedConfirm = await manager.install(confirmPkg, { namespace: 'local', uiCapabilityApproved: true });
    assert.ok(!('rejection' in installedConfirm), JSON.stringify(installedConfirm));
    confirmId = installedGhostStoragePart(installedConfirm.ghost);
  }
  let consentId = '';
  if (options?.consentPlugin) {
    const consentPkg = await writeTestCindyPackage(path.join(root, 'consent-demo.cindy'), {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'consent-demo',
      name: 'Consent Demo',
      kind: 'chip',
      version: '1.0.0',
      entry: 'main.js',
      launch: 'resident',
      agent: { tasks: true, targets: true, observe: true, companions: true, hiddenTasks: true },
      tools: [{ name: 'noop', description: 'Noop', parameters: { type: 'object' } }],
    }, { 'main.js': 'export default 1;' });
    const installedConsent = await manager.install(consentPkg, { namespace: 'local' });
    assert.ok(!('rejection' in installedConsent), JSON.stringify(installedConsent));
    consentId = installedGhostStoragePart(installedConsent.ghost);
  }
  const pages = new Map<string, (message: unknown) => Promise<unknown>>();

  const credentials = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });
  const runtime = await createHostPluginRuntime({
    ...(options?.confirmPlugin || options?.consentPlugin ? {
      createSandbox: (ports: Parameters<typeof createHeadlessPluginSandbox>[0]) => ({
        ...createHeadlessPluginSandbox(ports),
        adapter: {
          create(source: Parameters<typeof ports.send>[0]) {
            const key = installedGhostStoragePart(source);
            pages.set(key, message => ports.send(source, message));
            return { load: async () => {}, destroy() { pages.delete(key); }, crashForTest() {}, onGone() {} };
          },
        },
      }),
    } : {}),
    profileDir: profile,
    ownerId: user.id,
    manager,
    credentials,
    isProfileHeld: () => state.held,
    assertWritable: authority.assertWritable,
    getUser: () => (state.authenticated ? user : null),
    getLoginEmail: () => null,
    getSession: () => undefined,
    requestFileConfirmation: async () => assert.fail('unexpected file confirmation'),
    invalidateFileConfirmations() {},
    publish(channel, payload) { eventHub.publish({ type: 'plugin_push', channel, payload }); },
    modelRouteSources: () => ({
      localViews: async () => [{
        id: 'prov-1',
        name: 'Fixture Provider',
        connected: true,
        source: 'user',
        authMethod: 'api_key',
        agents: ['codex'],
        routing: { codex: {} },
        models: {
          codex: [{ id: 'gpt-confirm-test', name: 'GPT Confirm Test', efforts: [] }],
        },
      }] as never,
      localAgents: () => ['codex'],
    }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    pluginWindowPrompts,
    ...(options?.automationAccount ? { automationAccount: options.automationAccount } : {}),
  });
  t.after(() => runtime.close());

  const services = {
    plugins: runtime,
    targetedConfirmations: confirmations,
    readSessionOwnerStamp: readOwner,
    pluginWindowPrompts,
    profileDir: profile,
    captureWave4: owners.capture,
    admission: occupancy.admission,
    taskWriteAdmission: authority,
    generatedImages: {},
    hostAutoTitle: {},
    hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} },
    inputQueue: { profileHoldGeneration: authority.profileHoldGeneration },
    runtime: { owner: owner.dataOwnerId },
    layout,
    account: { realm: 'global', get authenticated() { return state.authenticated; } },
    currentSessionToken: null,
    get accountUser() { return state.authenticated ? user : null; },
    eventHub,
    hostWriteRefusal: () => state.held ? 'held' : null,
    profileHolds: {},
    hostLog: { info() {}, warn: (message: string) => context.diagnostic(message) },
    ownerBoundary: {},
    interactionBroker,
  };
  const source = { plugins: () => services.plugins, current: () => state.leaseCurrent };
  const start = await owners.beginStartup();
  start({
    ...source,
    rotate: async () => assert.fail('unexpected rotate'),
    im: { official: () => null },
    batch: batchOneSources(services as never, source as never),
  });
  t.after(owners.retire);
  if (options?.confirmPlugin || options?.consentPlugin) await runtime.reconcile();

  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const bound = wave4PluginConfirmations.bind(assembly);
  const ipcRoute = createHostIpcRoute({
    entries,
    instanceId,
    readOwnerStamp: readOwner,
    assertWritable: authority.assertWritable,
    bindings: { ...bound, ...wave4PluginConfirmations.nativeInternal(assembly) },
  });

  const serverToken = randomUUID();
  const hostService = createHostService({
    profileHold: () => state.held ? 'HOST_PROFILE_IN_USE_BY_DESKTOP' : null,
    interactions: interactionBroker,
    resolvePluginConfirmation: (caller: string, kind: 'confirm' | 'install', requestId: string, confirmed: boolean) =>
      confirmations.resolve(caller, kind, requestId, confirmed),
    readSessionOwnerStamp: readOwner,
  } as never);
  const hostServer = createHostServer({
    token: serverToken,
    instanceId,
    ipcRoute,
    service: hostService,
    events: eventHub,
    isOwnerReady: () => true,
    nativeWindowPublicKey: await pairedKey(instanceId),
    readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: (event: unknown) => boolean) {
      const disconnect = confirmations.connect(caller, send as never);
      const register = disconnect.registerDocument;
      return Object.assign(disconnect, {
        registerDocument: (id: string, deliver: (event: unknown) => boolean) => {
          const stamp = readOwner();
          return stamp.dataOwnerId ? register(id, stamp, deliver as never) : null;
        },
      });
    },
  });
  await new Promise<void>(resolve => hostServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    hostServer.closeAllConnections();
    return new Promise<void>(resolve => hostServer.close(() => resolve()));
  });
  const baseUrl = `http://127.0.0.1:${(hostServer.address() as AddressInfo).port}`;

  async function openWindow(role: 'main' | 'secondary', registerNow = true) {
    const winOwner = readOwner();
    const streamObj = { instance: instanceId, owner: winOwner, id: randomUUID(), signal: new AbortController().signal };
    const headers = {
      authorization: `Bearer ${serverToken}`,
      'x-cindy-host-instance': instanceId,
      [MODEL_CONNECTION_HEADER]: streamObj.id,
      'x-cindy-host-owner': winOwner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(winOwner.ownerGeneration),
    };
    const frame = {
      parent: null,
      isDestroyed: () => false,
      send() {},
      url: `file:///index.html${role === 'secondary' ? '?secondaryWindow=1' : ''}`,
    };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({
      main: () => role === 'main' ? win : null,
      fromSender: () => win,
      secondary: () => role === 'secondary',
      trusted: candidate => candidate === win,
      shell: address => address === 'file:///index.html',
    });

    const eventLog = createEventWaiter<StreamEvent>(context.signal);
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      wallpaperProgress: { owner: readOwner, connection: () => streamObj, onReady: port => roles.ready(port) },
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers, signal }),
      onError: ready.reject,
      onEvent(event) { eventLog.push(event); },
      onState(s) { if (s.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;

    const born = Date.now();
    const ts = born.toString(16).padStart(12, '0');
    const docId = `${ts.slice(0, 8)}-${ts.slice(8)}-7${randomUUID().slice(15)}`;
    const docAbort = new AbortController();
    roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, { id: docId, abort: docAbort });
    const proof = roles.open(docId, docAbort.signal, streamObj, { ...winOwner, canEnterApp: true }, born, () => true);

    async function postIpc(channel: string, body: object, overrideDocument = docId): Promise<IpcReply> {
      const entry = entries.find(item => item.channel === channel);
      const response = await fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: {
          ...headers,
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: overrideDocument,
          'content-type': 'application/json',
          ...(entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : {}),
        },
        body: JSON.stringify({ ...body, owner: winOwner }),
      });
      return { status: response.status, body: await response.json() as IpcReply['body'] };
    }

    const opened = await postIpc(lifetime, { operation: 'open', born, windowBinding: proof?.metadata });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result as string;

    if (registerNow) {
      const boundWindow = await postIpc('ghosts:form:resolve', {
        args: [{ requestId: `register-${role}`, answer: { outcome: 'cancel' } }],
        documentTicket: ticket,
      });
      assert.equal(boundWindow.status, 200, JSON.stringify(boundWindow.body));
      assert.deepEqual(boundWindow.body.result, { handled: false });
    }

    async function resolveConfirmation(kind: 'confirm' | 'install-consent', body: Record<string, unknown>, includeDocumentHeaders = true) {
      const response = await fetch(`${baseUrl}/api/ghosts/${kind}/resolve`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${serverToken}`,
          'x-cindy-host-instance': instanceId,
          'content-type': 'application/json',
          ...(includeDocumentHeaders ? {
            [HOST_IPC_CALLER_DOCUMENT_HEADER]: docId,
            [MODEL_CONNECTION_HEADER]: streamObj.id,
          } : {}),
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    }

    return {
      docId,
      streamId: streamObj.id,
      events: eventLog.items,
      call: (channel: string, ...args: unknown[]) => postIpc(channel, { args, documentTicket: ticket }),
      resolveInstallConsent: (body: Record<string, unknown>, includeDocumentHeaders = true) =>
        resolveConfirmation('install-consent', body, includeDocumentHeaders),
      resolveConfirm: (body: Record<string, unknown>) => resolveConfirmation('confirm', body),
      retire: () => postIpc(lifetime, { operation: 'retire', ticket }),
      disconnect: () => stream.stop(),
      waitPrompt(channel: string, predicate?: (payload: Record<string, unknown>) => boolean) {
        return eventLog.wait(list => {
          const hit = list.find(event =>
            event.type === 'plugin_push'
            && event.channel === channel
            && event.payload
            && typeof event.payload === 'object'
            && (!predicate || predicate(event.payload as Record<string, unknown>)));
          return hit ? hit.payload as Record<string, unknown> : undefined;
        }, `${role} prompt ${channel}`);
      },
    };
  }

  return {
    t,
    root,
    profile,
    user,
    state,
    manager,
    runtime,
    pluginWindowPrompts,
    interactionBroker,
    hostService,
    registeredBindings,
    publishedEvents,
    richId, richGhost: installedRich.ghost,
    plainId,
    confirmId,
    consentId,
    sendFromPage(message: unknown) {
      const send = pages.get(confirmId);
      assert.ok(send, 'confirm plugin page is not running');
      return send(message);
    },
    sendFrom(id: string, message: unknown) {
      const send = pages.get(id);
      assert.ok(send, `plugin page ${id} is not running`);
      return send(message);
    },
    delayTrace,
    advanceClock(ms: number) { clock += ms; },
    openWindow,
    uiPromptsFile: () => path.join(ownerScopedUserDataPath(), 'plugin-ui-prompts.json'),
  };
}

test('ghosts:request-task-approval enforces original-window ownership, one-shot resolve, async cancel and profile hold', async context => {
  const f = await createFixture(context);
  const winA = await f.openWindow('main');
  const winB = await f.openWindow('secondary');

  const bindingA = f.registeredBindings.get(winA.docId);
  assert.equal(typeof bindingA?.captureRoom, 'function');
  assert.equal(typeof bindingA?.send, 'function');

  const pendingApprove = winA.call('ghosts:request-task-approval', f.richId);
  const prompt = await winA.waitPrompt('ghosts:install-consent:request', p => p.purpose === 'task-capability');
  const requestId = prompt.requestId as string;
  assert.equal(prompt.document, winA.docId);
  assert.equal(prompt.streamId, winA.streamId);
  assert.equal(
    winB.events.some(event => event.channel === 'ghosts:install-consent:request'),
    false,
  );

  assert.deepEqual((await winB.resolveInstallConsent({ requestId, confirmed: true })).body, { handled: false });
  assert.deepEqual((await winA.resolveInstallConsent({ requestId, confirmed: true }, false)).body, { handled: false });

  assert.equal((await winA.resolveInstallConsent({ requestId, confirmed: true, alwaysAllowForge: true })).status, 400);
  assert.equal((await winA.resolveInstallConsent({
    requestId,
    confirmed: true,
    permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
  })).status, 400);

  assert.deepEqual((await winA.resolveInstallConsent({ requestId, confirmed: true })).body, { handled: true });
  assert.deepEqual((await winA.resolveInstallConsent({ requestId, confirmed: true })).body, { handled: false });

  const dismissed = await winA.waitPrompt('ghosts:install-consent:dismissed', p => p.requestId === requestId);
  assert.equal(dismissed.document, winA.docId);
  const approveReply = await pendingApprove;
  assert.equal(approveReply.status, 200, JSON.stringify(approveReply.body));
  assert.deepEqual(approveReply.body.result, { granted: true });
  assert.equal(f.manager.listReadOnly().find(item => installedGhostStoragePart(item) === f.richId)?.taskCapabilityApproved, true);
  assert.ok(f.publishedEvents.items.some(event => event.channel === 'ghosts:changed'));

  const pendingCancel = winA.call('ghosts:request-task-approval', f.richId, 'observe');
  const cancelPrompt = await winA.waitPrompt(
    'ghosts:install-consent:request',
    p => p.purpose === 'task-capability' && p.requestId !== requestId,
  );
  const cancelId = cancelPrompt.requestId as string;
  assert.deepEqual((await winA.resolveInstallConsent({ requestId: cancelId, cancel: true })).body, { handled: true });
  const cancelReply = await pendingCancel;
  assert.equal(cancelReply.status, 200, JSON.stringify(cancelReply.body));
  assert.deepEqual(cancelReply.body.result, { granted: false });
  assert.equal(f.manager.listReadOnly().find(item => installedGhostStoragePart(item) === f.richId)?.observeCapabilityApproved, undefined);

  const badCap = await winA.call('ghosts:request-task-approval', f.richId, 'invalid-cap');
  assert.equal(badCap.status, 400);

  f.state.held = true;
  const heldReply = await winA.call('ghosts:request-task-approval', f.richId, 'observe');
  assert.notEqual(heldReply.status, 200);
  f.state.held = false;
});

async function consentFixture(context: TestContext) {
  const f = await createFixture(context, { consentPlugin: true });
  const id = f.consentId;
  const seen = new Set<unknown>();
  const ghost = () => f.manager.listReadOnly().find(item => installedGhostStoragePart(item) === id);
  return {
    f, id, ghost,
    errorCode: (result: unknown) => (result as { error?: { code?: unknown } }).error?.code,
    async prompt(win: Awaited<ReturnType<typeof f.openWindow>>, pending: Promise<unknown>) {
      const next = await Promise.race([
        win.waitPrompt('ghosts:install-consent:request', p => p.purpose === 'task-capability' && !seen.has(p.requestId)),
        pending.then(result => assert.fail(`finished without a capability prompt: ${JSON.stringify(result)}`)),
      ]);
      seen.add(next.requestId);
      return {
        requestId: next.requestId as string,
        added: ((next.facts as { added: Array<{ key: string }> }).added).map(item => item.key),
      };
    },
    prompts: (win: Awaited<ReturnType<typeof f.openWindow>>) =>
      win.events.filter(event => event.channel === 'ghosts:install-consent:request').length,
  };
}

const observeTasks = { type: 'observe-request', kind: 'project-tasks', project: 'consent-project' };

test('cancelling settings approval lets the plugin page prompt on first use', async context => {
  const { f, id, ghost, errorCode, prompt } = await consentFixture(context);
  const main = await f.openWindow('main');
  const settings = main.call('ghosts:request-task-approval', id, 'observe');
  const { requestId } = await prompt(main, settings);
  assert.deepEqual((await main.resolveInstallConsent({ requestId, cancel: true })).body, { handled: true });
  assert.deepEqual((await settings).body.result, { granted: false });
  assert.equal(ghost()?.observeCapabilityApproved, undefined);

  const observing = f.sendFrom(id, observeTasks);
  const retry = await prompt(main, observing);
  assert.deepEqual(retry.added, ['agent:observe']);
  assert.deepEqual((await main.resolveInstallConsent({ requestId: retry.requestId, confirmed: false })).body, { handled: true });
  assert.equal(errorCode(await observing), 'PERMISSION_DENIED');
});

test('a capability declined from plugin settings stays quiet when the plugin page later asks', async context => {
  const { f, id, ghost, errorCode, prompt, prompts } = await consentFixture(context);
  const main = await f.openWindow('main');
  const settings = main.call('ghosts:request-task-approval', id, 'observe');
  const settingsPrompt = await prompt(main, settings);
  assert.deepEqual(settingsPrompt.added, ['agent:observe']);
  assert.deepEqual((await main.resolveInstallConsent({ requestId: settingsPrompt.requestId, confirmed: false })).body, { handled: true });
  assert.deepEqual((await settings).body.result, { granted: false });
  assert.equal(ghost()?.observeCapabilityApproved, undefined);
  const shown = prompts(main);
  const observing = f.sendFrom(id, observeTasks);
  const outcome = await Promise.race([
    main.waitPrompt('ghosts:install-consent:request',
      p => p.purpose === 'task-capability' && p.requestId !== settingsPrompt.requestId).then(() => 're-prompted'),
    observing.then(result => `result:${errorCode(result)}`),
  ]);
  assert.equal(outcome, 'result:PERMISSION_DENIED');
  assert.equal(prompts(main), shown);
  assert.equal(ghost()?.observeCapabilityApproved, undefined);
});

test('a plugin page asks the main window before first use of each agent capability, in Desktop order, and keeps a decline quiet', async context => {
  const { f, id, ghost, errorCode, prompt, prompts } = await consentFixture(context);

  assert.equal(errorCode(await f.sendFrom(id, observeTasks)), 'PERMISSION_DENIED');
  const secondary = await f.openWindow('secondary');
  assert.equal(errorCode(await f.sendFrom(id, observeTasks)), 'PERMISSION_DENIED');
  assert.equal(prompts(secondary), 0);

  const main = await f.openWindow('main');
  const observing = f.sendFrom(id, observeTasks);
  const observePrompt = await prompt(main, observing);
  assert.deepEqual(observePrompt.added, ['agent:observe']);
  assert.deepEqual((await secondary.resolveInstallConsent({ requestId: observePrompt.requestId, confirmed: true })).body, { handled: false });
  assert.deepEqual((await main.resolveInstallConsent({ requestId: observePrompt.requestId, confirmed: true })).body, { handled: true });
  assert.equal(errorCode(await observing), 'TARGET_UNAVAILABLE');
  assert.equal(ghost()?.observeCapabilityApproved, true);
  assert.ok(f.publishedEvents.items.some(event => event.type === 'plugin_push' && event.channel === 'ghosts:changed'));
  assert.equal(errorCode(await f.sendFrom(id, observeTasks)), 'TARGET_UNAVAILABLE');

  const targeting = f.sendFrom(id, { type: 'targets-request', kind: 'capabilities' });
  const tasksPrompt = await prompt(main, targeting);
  assert.deepEqual(tasksPrompt.added, ['agent:tasks']);
  assert.deepEqual((await main.resolveInstallConsent({ requestId: tasksPrompt.requestId, confirmed: true })).body, { handled: true });
  const targetsPrompt = await prompt(main, targeting);
  assert.deepEqual(targetsPrompt.added, ['agent:targets']);
  assert.deepEqual((await main.resolveInstallConsent({ requestId: targetsPrompt.requestId, confirmed: true })).body, { handled: true });
  assert.equal((await targeting as { ok?: unknown }).ok, true, JSON.stringify(await targeting));
  assert.deepEqual([ghost()?.taskCapabilityApproved, ghost()?.targetCapabilityApproved], [true, true]);
  assert.equal((await f.sendFrom(id, { type: 'tasks-request', kind: 'capabilities' }) as { ok?: unknown }).ok, true);
  const host = await f.sendFrom(id, { type: 'host-request', kind: 'capabilities' }) as { features: Record<string, unknown> };
  assert.equal(host.features['tasks.hiddenTasks'], true);

  const promptsBeforeOpen = prompts(main);
  assert.equal(errorCode(await f.sendFrom(id, { type: 'companions-request', kind: 'open', companionId: 'companion' })), 'PERMISSION_DENIED');
  assert.equal(prompts(main), promptsBeforeOpen);
  const listing = f.sendFrom(id, { type: 'companions-request', kind: 'list' });
  const companionsPrompt = await prompt(main, listing);
  assert.deepEqual(companionsPrompt.added, ['agent:companions']);
  const shown = prompts(main);
  const settingsDuringPrompt = await main.call('ghosts:request-task-approval', id, 'companions');
  assert.deepEqual(settingsDuringPrompt.body.result, { granted: false });
  assert.equal(prompts(main), shown);
  assert.deepEqual((await main.resolveInstallConsent({ requestId: companionsPrompt.requestId, confirmed: false })).body, { handled: true });
  assert.equal(errorCode(await listing), 'PERMISSION_DENIED');
  assert.equal(errorCode(await f.sendFrom(id, { type: 'companions-request', kind: 'list' })), 'PERMISSION_DENIED');
  assert.equal(prompts(main), shown);
  assert.equal(ghost()?.companionsCapabilityApproved, undefined);

  const settings = main.call('ghosts:request-task-approval', id, 'companions');
  const settingsPrompt = await prompt(main, settings);
  assert.deepEqual((await main.resolveInstallConsent({ requestId: settingsPrompt.requestId, confirmed: true })).body, { handled: true });
  assert.deepEqual((await settings).body.result, { granted: true });
  assert.notEqual(errorCode(await f.sendFrom(id, { type: 'companions-request', kind: 'list' })), 'PERMISSION_DENIED');
  assert.equal(prompts(main), shown + 1);
});

test('a capability prompt withdrawn by a profile hold, a plugin disable, a closed window or a failed approval write is asked again', async context => {
  const { f, id, ghost, errorCode, prompt } = await consentFixture(context);
  const main = await f.openWindow('main');
  const tasksCapabilities = { type: 'tasks-request', kind: 'capabilities' };

  const observing = f.sendFrom(id, observeTasks);
  const heldPrompt = await prompt(main, observing);
  f.state.held = true;
  f.state.generation += 1;
  f.state.held = false;
  await main.resolveInstallConsent({ requestId: heldPrompt.requestId, confirmed: true });
  assert.equal(errorCode(await observing), 'PERMISSION_DENIED');
  assert.equal(ghost()?.observeCapabilityApproved, undefined);
  const observingAgain = f.sendFrom(id, observeTasks);
  const askedAfterHold = await prompt(main, observingAgain);
  assert.deepEqual(askedAfterHold.added, ['agent:observe']);
  assert.deepEqual((await main.resolveInstallConsent({ requestId: askedAfterHold.requestId, confirmed: true })).body, { handled: true });
  assert.equal(errorCode(await observingAgain), 'TARGET_UNAVAILABLE');
  assert.equal(ghost()?.observeCapabilityApproved, true);

  const tasking = f.sendFrom(id, tasksCapabilities);
  const disabledPrompt = await prompt(main, tasking);
  assert.deepEqual(await f.runtime.setEnabled(id, false), { ok: true });
  await main.waitPrompt('ghosts:install-consent:dismissed', p => p.requestId === disabledPrompt.requestId);
  assert.deepEqual((await main.resolveInstallConsent({ requestId: disabledPrompt.requestId, confirmed: true })).body, { handled: false });
  assert.notEqual((await tasking as { ok?: unknown }).ok, true);
  assert.equal(ghost()?.taskCapabilityApproved, undefined);

  assert.deepEqual(await f.runtime.setEnabled(id, true), { ok: true });
  const taskingAfterEnable = f.sendFrom(id, tasksCapabilities);
  const askedAfterEnable = await prompt(main, taskingAfterEnable);
  assert.deepEqual(askedAfterEnable.added, ['agent:tasks']);
  main.disconnect();
  assert.notEqual((await taskingAfterEnable as { ok?: unknown }).ok, true);
  assert.equal(ghost()?.taskCapabilityApproved, undefined);

  const reopened = await f.openWindow('main');
  const approve = f.manager.approveTaskCapability.bind(f.manager);
  f.manager.approveTaskCapability = async () => { throw new Error('plugin store unavailable'); };
  const taskingDuringStoreFailure = f.sendFrom(id, tasksCapabilities);
  const askedDuringStoreFailure = await prompt(reopened, taskingDuringStoreFailure);
  assert.deepEqual((await reopened.resolveInstallConsent({ requestId: askedDuringStoreFailure.requestId, confirmed: true })).body, { handled: true });
  assert.notEqual((await taskingDuringStoreFailure as { ok?: unknown }).ok, true);
  f.manager.approveTaskCapability = approve;
  const taskingAfterReopen = f.sendFrom(id, tasksCapabilities);
  const askedAfterReopen = await prompt(reopened, taskingAfterReopen);
  assert.deepEqual(askedAfterReopen.added, ['agent:tasks']);
  assert.deepEqual((await reopened.resolveInstallConsent({ requestId: askedAfterReopen.requestId, confirmed: true })).body, { handled: true });
  assert.equal((await taskingAfterReopen as { ok?: unknown }).ok, true, JSON.stringify(await taskingAfterReopen));
  assert.equal(ghost()?.taskCapabilityApproved, true);
});

test('two first-use requests sent together each get their own prompt instead of a silent decline', async context => {
  const { f, id, ghost, errorCode, prompt } = await consentFixture(context);
  const main = await f.openWindow('main');
  const observing = f.sendFrom(id, observeTasks);
  const tasking = f.sendFrom(id, { type: 'tasks-request', kind: 'capabilities' });
  const pending = Promise.race([observing, tasking]);
  const first = await prompt(main, pending);
  assert.deepEqual((await main.resolveInstallConsent({ requestId: first.requestId, confirmed: true })).body, { handled: true });
  const second = await prompt(main, Promise.all([observing, tasking]));
  assert.deepEqual((await main.resolveInstallConsent({ requestId: second.requestId, confirmed: true })).body, { handled: true });
  assert.deepEqual([...first.added, ...second.added].sort(), ['agent:observe', 'agent:tasks']);
  assert.equal(errorCode(await observing), 'TARGET_UNAVAILABLE');
  assert.equal((await tasking as { ok?: unknown }).ok, true, JSON.stringify(await tasking));
  assert.deepEqual([ghost()?.observeCapabilityApproved, ghost()?.taskCapabilityApproved], [true, true]);
});

test('a companion answer asks for companions, tasks and targets in Desktop order and never answers past a decline', async context => {
  const { f, id, ghost, errorCode, prompt, prompts } = await consentFixture(context);
  const main = await f.openWindow('main');
  const answer = {
    type: 'companions-request', kind: 'answer', companionId: 'companion', interactionRef: 'ref',
    answer: { kind: 'permission', decision: 'deny' },
  };
  const answering = f.sendFrom(id, answer);
  const asked: string[] = [];
  for (const confirmed of [true, true, false]) {
    const next = await prompt(main, answering);
    asked.push(...next.added);
    assert.deepEqual((await main.resolveInstallConsent({ requestId: next.requestId, confirmed })).body, { handled: true });
  }
  assert.deepEqual(asked, ['agent:companions', 'agent:tasks', 'agent:targets']);
  assert.equal(errorCode(await answering), 'PERMISSION_DENIED');
  assert.deepEqual(
    [ghost()?.companionsCapabilityApproved, ghost()?.taskCapabilityApproved, ghost()?.targetCapabilityApproved],
    [true, true, undefined],
  );
  const shown = prompts(main);
  assert.equal(errorCode(await f.sendFrom(id, answer)), 'PERMISSION_DENIED');
  assert.equal(prompts(main), shown);
});

test('stopping a plugin does not wait for a capability approval that is still queued for the plugin store', async context => {
  const { f, id, ghost, errorCode, prompt } = await consentFixture(context);
  const main = await f.openWindow('main');
  const store = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const approve = f.manager.approveTaskCapability.bind(f.manager);
  const writes: Array<Promise<boolean>> = [];
  f.manager.approveTaskCapability = (...args) => {
    queued.resolve();
    const write = store.promise.then(() => approve(...args));
    writes.push(write);
    return write;
  };
  const observing = f.sendFrom(id, observeTasks);
  const observePrompt = await prompt(main, observing);
  await main.resolveInstallConsent({ requestId: observePrompt.requestId, confirmed: true });
  await queued.promise;
  assert.deepEqual(await f.runtime.setEnabled(id, false), { ok: true });
  assert.equal(errorCode(await observing), 'PERMISSION_DENIED');
  store.resolve();
  assert.deepEqual(await Promise.all(writes), [false]);
  assert.equal(ghost()?.observeCapabilityApproved, undefined);
});

test('ghosts:request-ui-approval distinguishes async cancel from explicit decline and persists approval under slow-fs', async context => {
  const f = await createFixture(context);
  const winA = await f.openWindow('main');
  const winB = await f.openWindow('secondary');

  const unavailable = await winA.call('ghosts:request-ui-approval', f.plainId);
  assert.equal(unavailable.status, 200, JSON.stringify(unavailable.body));
  assert.deepEqual(unavailable.body.result, { granted: false, state: 'unavailable' });

  const pendingCancel = winA.call('ghosts:request-ui-approval', f.richId);
  const cancelPrompt = await winA.waitPrompt('ghosts:install-consent:request', p => p.purpose === 'ui-capability');
  const cancelId = cancelPrompt.requestId as string;
  f.state.held = true;
  const conflicting = { requestId: cancelId, confirmed: true, cancel: true };
  const held = await winA.resolveInstallConsent(conflicting);
  assert.equal(held.body.error, 'PRECONDITION_FAILED', JSON.stringify(held));
  f.state.held = false;
  const invalid = await winA.resolveInstallConsent(conflicting);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, 'invalid_confirmation');
  assert.deepEqual((await winA.resolveInstallConsent({ requestId: cancelId, cancel: true })).body,
    { handled: true }, 'neither refusal consumes the original pending request');
  const cancelResult = await pendingCancel;
  assert.equal(cancelResult.status, 200, JSON.stringify(cancelResult.body));
  assert.deepEqual(cancelResult.body.result, { granted: false, state: 'pending' });
  assert.equal(fs.existsSync(f.uiPromptsFile()), false);

  const pendingDecline = winA.call('ghosts:request-ui-approval', f.richId);
  const declinePrompt = await winA.waitPrompt(
    'ghosts:install-consent:request',
    p => p.purpose === 'ui-capability' && p.requestId !== cancelId,
  );
  const declineId = declinePrompt.requestId as string;
  assert.deepEqual((await winB.resolveInstallConsent({ requestId: declineId, confirmed: false })).body, { handled: false });
  assert.deepEqual((await winA.resolveInstallConsent({ requestId: declineId, confirmed: false })).body, { handled: true });
  const declineResult = await pendingDecline;
  assert.equal(declineResult.status, 200, JSON.stringify(declineResult.body));
  assert.deepEqual(declineResult.body.result, { granted: false, state: 'declined' });
  assert.equal(fs.existsSync(f.uiPromptsFile()), true);
  assert.ok(f.publishedEvents.items.some(event => event.channel === 'ghosts:ui-prompts-changed'));

  const pendingApprove = winA.call('ghosts:request-ui-approval', f.richId);
  const approvePrompt = await winA.waitPrompt(
    'ghosts:install-consent:request',
    p => p.purpose === 'ui-capability' && p.requestId !== cancelId && p.requestId !== declineId,
  );
  const approveId = approvePrompt.requestId as string;
  assert.deepEqual((await winA.resolveInstallConsent({ requestId: approveId, confirmed: true })).body, { handled: true });
  const approveResult = await pendingApprove;
  assert.equal(approveResult.status, 200, JSON.stringify(approveResult.body));
  assert.deepEqual(approveResult.body.result, { granted: true, state: 'enabled' });
  assert.equal(f.manager.listReadOnly().find(item => installedGhostStoragePart(item) === f.richId)?.uiCapabilityApproved, true);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(f.delayTrace && f.delayTrace.first.some(ms => ms > 0), 'expected positive slow-fs delay');
    context.diagnostic(
      `plugin-confirmations approval/hold slow-fs seed=${process.env.CINDY_TEST_SLOW_FS_SEED ?? 'none'} max ms=${Math.max(...f.delayTrace.first)}`,
    );
  }
});

test('ghosts:form:resolve routes to original window, rejects cross-window/replay and invalidates on plugin retirement or disconnect', async context => {
  const f = await createFixture(context);
  const winSecondary = await f.openWindow('secondary');
  const winMain = await f.openWindow('main');

  const formPayload = {
    title: 'Configure plugin',
    fields: [{ key: 'title', label: 'Title', type: 'text', required: true }],
  };

  const firstForm = f.pluginWindowPrompts.handleFormRequest(f.richId, formPayload);
  const prompt1 = await winMain.waitPrompt('ghosts:form-request');
  const id1 = prompt1.requestId as string;
  assert.equal(prompt1.document, winMain.docId);
  assert.equal(winSecondary.events.some(event => event.channel === 'ghosts:form-request'), false);

  const wrongWindow = await winSecondary.call('ghosts:form:resolve', {
    requestId: id1,
    answer: { outcome: 'submit', values: { title: 'Spoofed' } },
  });
  assert.equal(wrongWindow.status, 200, JSON.stringify(wrongWindow.body));
  assert.deepEqual(wrongWindow.body.result, { handled: false });

  const okSubmit = await winMain.call('ghosts:form:resolve', {
    requestId: id1,
    answer: { outcome: 'submit', values: { title: 'Verified' } },
  });
  assert.equal(okSubmit.status, 200, JSON.stringify(okSubmit.body));
  assert.deepEqual(okSubmit.body.result, { handled: true });
  const replay = await winMain.call('ghosts:form:resolve', {
    requestId: id1,
    answer: { outcome: 'submit', values: { title: 'Replay' } },
  });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body.result, { handled: false });
  assert.deepEqual(await firstForm, { ok: true, outcome: 'submit', values: { title: 'Verified' } });
  await winMain.waitPrompt('ghosts:form-dismissed', p => p.requestId === id1);

  f.advanceClock(2_000);
  const secondForm = f.pluginWindowPrompts.handleFormRequest(f.richId, formPayload);
  const prompt2 = await winMain.waitPrompt('ghosts:form-request', p => p.requestId !== id1);
  const id2 = prompt2.requestId as string;
  f.pluginWindowPrompts.invalidatePlugin(f.richId);
  assert.equal((await secondForm).ok, false);
  await winMain.waitPrompt('ghosts:form-dismissed', p => p.requestId === id2);

  f.advanceClock(2_000);
  const thirdForm = f.pluginWindowPrompts.handleFormRequest(f.richId, formPayload);
  await winMain.waitPrompt('ghosts:form-request', p => p.requestId !== id1 && p.requestId !== id2);
  await winMain.retire();
  assert.deepEqual(await thirdForm, { ok: true, outcome: 'cancel' });
});

test('a confirm-request from the plugin page asks only the original window, answers once and fails closed without a window', async context => {
  const f = await createFixture(context, { confirmPlugin: true });
  const ask = { type: 'confirm-request', body: 'Delete the draft?', confirmText: 'Delete', danger: true };
  const unavailable = (result: unknown) => assert.equal((result as { errorCode?: unknown }).errorCode, 'UNAVAILABLE', JSON.stringify(result));

  unavailable(await f.sendFromPage(ask));
  const winSecondary = await f.openWindow('secondary');
  const winMain = await f.openWindow('main');

  f.advanceClock(4_000);
  unavailable(await f.sendFromPage({ ...ask, mobilePageId: randomUUID() }));
  assert.equal(winMain.events.some(event => event.channel === 'ghosts:confirm-request'), false);

  f.advanceClock(4_000);
  const first = f.sendFromPage(ask);
  const prompt1 = await winMain.waitPrompt('ghosts:confirm-request');
  const id1 = prompt1.requestId as string;
  assert.deepEqual({ ghostId: prompt1.ghostId, body: prompt1.body, confirmText: prompt1.confirmText, danger: prompt1.danger },
    { ghostId: f.confirmId, body: 'Delete the draft?', confirmText: 'Delete', danger: true });
  assert.equal(winSecondary.events.some(event => event.channel === 'ghosts:confirm-request'), false);
  assert.equal((await f.sendFromPage(ask) as { errorCode?: unknown }).errorCode, 'RATE_LIMITED');
  f.advanceClock(4_000);
  assert.equal((await f.sendFromPage(ask) as { errorCode?: unknown }).errorCode, 'BUSY');

  assert.deepEqual((await winSecondary.resolveConfirm({ requestId: id1, confirmed: true })).body, { handled: false });
  assert.deepEqual((await winMain.resolveConfirm({ requestId: id1, confirmed: true })).body, { handled: true });
  assert.deepEqual((await winMain.resolveConfirm({ requestId: id1, confirmed: false })).body, { handled: false });
  assert.deepEqual(await first, { ok: true, confirmed: true });
  await winMain.waitPrompt('ghosts:confirm-dismissed', p => p.requestId === id1);

  f.advanceClock(4_000);
  const second = f.sendFromPage(ask);
  await winMain.waitPrompt('ghosts:confirm-request', p => p.requestId !== id1);
  await winMain.retire();
  assert.deepEqual(await second, { ok: true, confirmed: false });

  f.advanceClock(4_000);
  const third = f.sendFromPage(ask);
  const prompt3 = await winSecondary.waitPrompt('ghosts:confirm-request');
  assert.deepEqual((await winSecondary.resolveConfirm({ requestId: prompt3.requestId, confirmed: false })).body, { handled: true });
  assert.deepEqual(await third, { ok: true, confirmed: false });

  await winSecondary.retire();
  f.advanceClock(4_000);
  unavailable(await f.sendFromPage(ask));

  const winAfter = await f.openWindow('main');
  f.advanceClock(4_000);
  const retired = f.sendFromPage(ask);
  const retiredPrompt = await winAfter.waitPrompt('ghosts:confirm-request');
  assert.deepEqual(await f.runtime.setEnabled(f.confirmId, false), { ok: true });
  assert.equal((await retired as { errorCode?: unknown }).errorCode, 'LIFECYCLE_INVALIDATED');
  await winAfter.waitPrompt('ghosts:confirm-dismissed', p => p.requestId === retiredPrompt.requestId);
  assert.deepEqual((await winAfter.resolveConfirm({ requestId: retiredPrompt.requestId, confirmed: true })).body, { handled: false });
});

test('a confirm-request answered yes still returns no after a profile hold or an account switch back and forth', async context => {
  const f = await createFixture(context, { confirmPlugin: true });
  const ask = { type: 'confirm-request', body: 'Send it?' };
  const win = await f.openWindow('main');
  const seen = new Set<unknown>();
  async function prompt() {
    const next = await win.waitPrompt('ghosts:confirm-request', p => !seen.has(p.requestId));
    seen.add(next.requestId);
    return next.requestId;
  }

  const held = f.sendFromPage(ask);
  const heldId = await prompt();
  f.state.held = true;
  f.state.generation += 1;
  f.state.held = false;
  assert.deepEqual((await win.resolveConfirm({ requestId: heldId, confirmed: true })).body, { handled: true });
  assert.deepEqual(await held, { ok: true, confirmed: false });

  f.advanceClock(4_000);
  const switched = f.sendFromPage(ask);
  const switchedId = await prompt();
  configureHostOwner({ userDataDir: f.profile, ownerId: 'other-owner' });
  configureHostOwner({ userDataDir: f.profile, ownerId: f.user.id });
  assert.deepEqual((await win.resolveConfirm({ requestId: switchedId, confirmed: true })).body, { handled: false });
  assert.equal((await switched as { errorCode?: unknown }).errorCode, 'LIFECYCLE_INVALIDATED');
});

test('an unanswered confirm-request times out as no and dismisses the prompt in the original window', async context => {
  const f = await createFixture(context, { confirmPlugin: true, confirmTimeoutMs: 200 });
  const win = await f.openWindow('main');
  const pending = f.sendFromPage({ type: 'confirm-request', body: 'Still there?' });
  const prompt = await win.waitPrompt('ghosts:confirm-request');
  assert.deepEqual(await pending, { ok: true, confirmed: false });
  await win.waitPrompt('ghosts:confirm-dismissed', p => p.requestId === prompt.requestId);
  assert.deepEqual((await win.resolveConfirm({ requestId: prompt.requestId, confirmed: true })).body, { handled: false });
});

function createAutomationHostServer() {
  const names: Record<string, string> = { 'host-device': 'Host', studio: 'Studio' };
  const state = { revision: 3, primary: null as string | null };
  const dispatched: Array<Record<string, unknown>> = [];
  const failures: Array<{ method: string; statusCode: number }> = [];
  const hooks = { beforeDispatch: null as (() => void) | null, afterWrite: null as (() => void) | null };
  const request = (async (apiPath: string, init: ApiFetchOptions) => {
    const baseUrl = typeof init.baseUrl === 'function' ? init.baseUrl() : init.baseUrl;
    init.beforeHop?.(baseUrl);
    const method = init.method ?? 'GET';
    if (method === 'PUT') hooks.beforeDispatch?.();
    init.beforeDispatch?.();
    init.signal?.throwIfAborted();
    dispatched.push({
      method, path: apiPath, baseUrl, cache: init.cache, redact: init.redactErrorDetails, timeoutMs: init.timeoutMs,
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    const failure = failures.findIndex(entry => entry.method === method);
    if (failure >= 0) {
      const { statusCode } = failures.splice(failure, 1)[0]!;
      throw Object.assign(new Error('synthetic automation host failure'), { statusCode });
    }
    if (method === 'PUT') {
      const body = init.body as { revision: number; useThisDevice: boolean; targetDeviceId?: string };
      if (body.revision !== state.revision) throw Object.assign(new Error('synthetic revision conflict'), { statusCode: 409 });
      state.primary = body.useThisDevice ? 'host-device' : body.targetDeviceId ?? null;
      state.revision += 1;
      hooks.afterWrite?.();
    }
    return {
      revision: state.revision, selected: state.primary !== null, isPrimary: state.primary === 'host-device',
      deviceName: state.primary ? names[state.primary] : null, deviceId: state.primary,
    };
  }) as unknown as HostPluginAutomationAccountPorts['request'];
  return {
    request,
    dispatched,
    hooks,
    fail: (method: string, statusCode: number) => { failures.push({ method, statusCode }); },
    writes: () => dispatched.filter(entry => entry.method === 'PUT').map(entry => entry.body),
  };
}

test('device-sync automation host choices ask only the original main window and write through the Host account', async context => {
  const server = createAutomationHostServer();
  let ready = true;
  let device = 'host-device';
  let online = true;
  useDeviceLinkEndpoint(context, 'https://device-link.example.test');
  const f = await createFixture(context, {
    confirmPlugin: true,
    deviceSync: true,
    automationAccount: createHostPluginAutomationAccounts({
      request: server.request,
      state: () => ({ realm: null, authenticated: ready, closed: false, identityReady: true, deviceId: device }),
    }),
  });
  const link = attachHostPluginSyncLink({
    self: () => 'host-device', online: () => online, peers: () => ['studio'], peerName: () => 'Studio',
    eligible: () => true, revokedByRemote: () => false, send() {},
  });
  f.t.after(() => link.detach());
  const key = 'local/ask-demo';
  const ask = (op: Record<string, unknown>) => f.sendFromPage({ type: 'device-sync-request', ...op }) as Promise<Record<string, unknown>>;
  const select = (choice: Record<string, unknown>) => ask({ op: 'selectAutomationHost', ...choice });
  const seen = new Set<unknown>();
  const nextPrompt = async (win: Awaited<ReturnType<typeof f.openWindow>>) => {
    const prompt = await win.waitPrompt('ghosts:confirm-request', p => !seen.has(p.requestId));
    seen.add(prompt.requestId);
    return prompt;
  };

  assert.deepEqual(await ask({ op: 'automationHost' }), {
    ok: true, revision: 3, selected: false, isPrimary: false, deviceName: null, deviceId: null, localSchedule: 'none',
  });
  assert.deepEqual(server.dispatched.at(-1), {
    method: 'GET', path: `/api/device-link/plugin-automation-host?key=${encodeURIComponent(key)}`,
    baseUrl: 'https://device-link.example.test', cache: 'no-store', redact: true, timeoutMs: 8000,
  });

  assert.deepEqual(await select({ revision: 3, useThisDevice: true }), { ok: false, errorCode: 'HOST_NOT_READY' });
  const secondary = await f.openWindow('secondary');
  assert.deepEqual(await select({ revision: 3, useThisDevice: true }), { ok: false, errorCode: 'HOST_NOT_READY' });
  assert.equal(secondary.events.some(event => event.channel === 'ghosts:confirm-request'), false);
  let main = await f.openWindow('main');
  assert.deepEqual(await select({ revision: 2, useThisDevice: true }), { ok: false, errorCode: 'HOST_CHOICE_CHANGED' });
  assert.deepEqual(server.writes(), []);

  const declined = select({ revision: 3, useThisDevice: true });
  const declinedPrompt = await nextPrompt(main);
  assert.equal(declinedPrompt.ghostId, f.confirmId);
  assert.match(String(declinedPrompt.body), /Ask Demo/);
  assert.deepEqual((await secondary.resolveConfirm({ requestId: declinedPrompt.requestId, confirmed: true })).body, { handled: false });
  assert.deepEqual((await main.resolveConfirm({ requestId: declinedPrompt.requestId, confirmed: false })).body, { handled: true });
  assert.deepEqual(await declined, { ok: false, errorCode: 'CANCELLED' });
  assert.deepEqual(server.writes(), []);

  const accepted = select({ revision: 3, useThisDevice: true });
  await main.resolveConfirm({ requestId: (await nextPrompt(main)).requestId, confirmed: true });
  assert.deepEqual(await accepted, {
    ok: true, revision: 4, selected: true, isPrimary: true, deviceName: 'Host', deviceId: 'host-device', localSchedule: 'none',
  });
  assert.deepEqual(server.writes(), [{ key, revision: 3, useThisDevice: true }]);

  const moved = select({ revision: 4, useThisDevice: false, targetDeviceId: 'studio' });
  const movedPrompt = await nextPrompt(main);
  assert.match(String(movedPrompt.body), /studio/i);
  await main.resolveConfirm({ requestId: movedPrompt.requestId, confirmed: true });
  assert.deepEqual(await moved, {
    ok: true, revision: 5, selected: true, isPrimary: false, deviceName: 'Studio', deviceId: 'studio', localSchedule: 'none',
  });
  assert.deepEqual(server.writes().at(-1), { key, revision: 4, useThisDevice: false, targetDeviceId: 'studio' });

  server.fail('PUT', 409);
  const conflicted = select({ revision: 5, useThisDevice: false, clearAnyDevice: true });
  await main.resolveConfirm({ requestId: (await nextPrompt(main)).requestId, confirmed: true });
  assert.deepEqual(await conflicted, { ok: false, errorCode: 'HOST_CHOICE_CHANGED' });

  const signedOut = select({ revision: 5, useThisDevice: true });
  const signedOutPrompt = await nextPrompt(main);
  ready = false;
  await main.resolveConfirm({ requestId: signedOutPrompt.requestId, confirmed: true });
  assert.deepEqual(await signedOut, { ok: false, errorCode: 'AUTOMATION_HOST_RESULT_UNKNOWN' });
  assert.equal(server.writes().length, 3);
  assert.deepEqual(await ask({ op: 'automationHost' }), { ok: false, errorCode: 'AUTOMATION_HOST_UNAVAILABLE' });
  ready = true;

  server.fail('GET', 404);
  assert.deepEqual(await ask({ op: 'automationHost' }), { ok: false, errorCode: 'AUTOMATION_SERVICE_PENDING' });
  server.fail('GET', 503);
  assert.deepEqual(await ask({ op: 'automationHost' }), { ok: false, errorCode: 'AUTOMATION_HOST_UNAVAILABLE' });

  const rejoined = select({ revision: 5, useThisDevice: true });
  const rejoinedPrompt = await nextPrompt(main);
  device = 'host-device-rejoined';
  await main.resolveConfirm({ requestId: rejoinedPrompt.requestId, confirmed: true });
  assert.deepEqual(await rejoined, { ok: false, errorCode: 'AUTOMATION_HOST_RESULT_UNKNOWN' });
  device = 'host-device';

  const offline = select({ revision: 5, useThisDevice: true });
  const offlinePrompt = await nextPrompt(main);
  online = false;
  link.changed();
  await main.resolveConfirm({ requestId: offlinePrompt.requestId, confirmed: true });
  assert.deepEqual(await offline, { ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  online = true;
  link.changed();
  assert.equal(server.writes().length, 3);

  server.hooks.afterWrite = () => { ready = false; };
  const unverified = select({ revision: 5, useThisDevice: true });
  await main.resolveConfirm({ requestId: (await nextPrompt(main)).requestId, confirmed: true });
  assert.deepEqual(await unverified, { ok: false, errorCode: 'AUTOMATION_HOST_RESULT_UNKNOWN' });
  assert.deepEqual(server.writes().at(-1), { key, revision: 5, useThisDevice: true });
  server.hooks.afterWrite = null;
  ready = true;

  server.hooks.beforeDispatch = () => { ready = false; };
  const signedOutInFlight = select({ revision: 6, useThisDevice: true });
  await main.resolveConfirm({ requestId: (await nextPrompt(main)).requestId, confirmed: true });
  assert.deepEqual(await signedOutInFlight, { ok: false, errorCode: 'AUTOMATION_HOST_RESULT_UNKNOWN' });
  assert.equal(server.writes().length, 4);
  server.hooks.beforeDispatch = null;
  ready = true;

  const closed = select({ revision: 6, useThisDevice: true });
  await nextPrompt(main);
  await main.retire();
  assert.deepEqual(await closed, { ok: false, errorCode: 'CANCELLED' });
  main = await f.openWindow('main');

  const retired = select({ revision: 6, useThisDevice: true });
  const retiredPrompt = await nextPrompt(main);
  assert.deepEqual(await f.runtime.setEnabled(f.confirmId, false), { ok: true });
  assert.deepEqual(await retired, { ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  await main.waitPrompt('ghosts:confirm-dismissed', p => p.requestId === retiredPrompt.requestId);
  assert.deepEqual((await main.resolveConfirm({ requestId: retiredPrompt.requestId, confirmed: true })).body, { handled: false });
  assert.equal(server.writes().length, 4);
});

test('an automation host choice confirmed after an account switch back and forth writes nothing', async context => {
  const server = createAutomationHostServer();
  useDeviceLinkEndpoint(context, 'https://device-link.example.test');
  const f = await createFixture(context, {
    confirmPlugin: true,
    deviceSync: true,
    automationAccount: createHostPluginAutomationAccounts({
      request: server.request,
      state: () => ({ realm: null, authenticated: true, closed: false, identityReady: true, deviceId: 'host-device' }),
    }),
  });
  const link = attachHostPluginSyncLink({
    self: () => 'host-device', online: () => true, peers: () => ['studio'], peerName: () => 'Studio',
    eligible: () => true, revokedByRemote: () => false, send() {},
  });
  f.t.after(() => link.detach());
  const main = await f.openWindow('main');
  const switched = f.sendFromPage({ type: 'device-sync-request', op: 'selectAutomationHost', revision: 3, useThisDevice: true });
  const prompt = await main.waitPrompt('ghosts:confirm-request');
  configureHostOwner({ userDataDir: f.profile, ownerId: 'other-owner' });
  configureHostOwner({ userDataDir: f.profile, ownerId: f.user.id });
  assert.deepEqual((await main.resolveConfirm({ requestId: prompt.requestId, confirmed: true })).body, { handled: false });
  assert.deepEqual(await switched, { ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  assert.deepEqual(server.writes(), []);
});

test('ghosts:model-picker:resolve enforces original window, keeps picker open on unavailable/ACP route, and resolves once', async context => {
  const f = await createFixture(context);
  const winSecondary = await f.openWindow('secondary');
  const winMain = await f.openWindow('main');

  const validRoute = {
    agentKind: 'codex',
    providerId: 'prov-1',
    model: 'gpt-confirm-test',
    effort: '',
    fastMode: false,
  };
  const missingRoute = {
    agentKind: 'codex',
    providerId: 'prov-1',
    model: 'nonexistent-model',
    effort: '',
    fastMode: false,
  };
  const acpRoute = {
    agentKind: 'acp',
    providerId: 'prov-1',
    model: 'gpt-confirm-test',
    effort: '',
    fastMode: false,
  };

  const firstPicker = f.pluginWindowPrompts.handleModelPickerRequest(f.richId, {});
  const prompt1 = await winMain.waitPrompt('ghosts:model-picker:request');
  const id1 = prompt1.requestId as string;
  assert.equal(prompt1.document, winMain.docId);
  assert.equal(winSecondary.events.some(event => event.channel === 'ghosts:model-picker:request'), false);

  const wrongWindow = await winSecondary.call('ghosts:model-picker:resolve', {
    requestId: id1,
    route: validRoute,
  });
  assert.equal(wrongWindow.status, 200, JSON.stringify(wrongWindow.body));
  assert.deepEqual(wrongWindow.body.result, { handled: false, accepted: false });

  const badModel = await winMain.call('ghosts:model-picker:resolve', {
    requestId: id1,
    route: missingRoute,
  });
  assert.equal(badModel.status, 200, JSON.stringify(badModel.body));
  assert.deepEqual(badModel.body.result, { handled: true, accepted: false });

  const badAcp = await winMain.call('ghosts:model-picker:resolve', {
    requestId: id1,
    route: acpRoute,
  });
  assert.equal(badAcp.status, 200, JSON.stringify(badAcp.body));
  assert.deepEqual(badAcp.body.result, { handled: true, accepted: false });

  const accepted = await winMain.call('ghosts:model-picker:resolve', {
    requestId: id1,
    route: validRoute,
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(accepted.body.result, { handled: true, accepted: true });
  const replay = await winMain.call('ghosts:model-picker:resolve', {
    requestId: id1,
    route: validRoute,
  });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body.result, { handled: false, accepted: false });
  assert.deepEqual(await firstPicker, { ok: true, route: validRoute });
  await winMain.waitPrompt('ghosts:model-picker:dismissed', p => p.requestId === id1);

  const secondPicker = f.pluginWindowPrompts.handleModelPickerRequest(f.richId, {});
  const prompt2 = await winMain.waitPrompt('ghosts:model-picker:request', p => p.requestId !== id1);
  const id2 = prompt2.requestId as string;
  const cancelled = await winMain.call('ghosts:model-picker:resolve', { requestId: id2, route: null });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(cancelled.body.result, { handled: true, accepted: true });
  assert.equal((await secondPicker).ok, false);
  await winMain.waitPrompt('ghosts:model-picker:dismissed', p => p.requestId === id2);
});

test('createWave4ConfirmationsWiring preserves group-room capabilities and delivers document-scoped plugin-publisher:confirm over SSE', async context => {
  const f = await createFixture(context);
  const winA = await f.openWindow('main');
  const winB = await f.openWindow('secondary');

  const bindingA = f.registeredBindings.get(winA.docId) as {
    captureRoom?: unknown;
    send?: (channel: string, payload: unknown) => void;
  } | undefined;
  assert.equal(typeof bindingA?.captureRoom, 'function');
  assert.equal(typeof bindingA?.send, 'function');

  assert.throws(() => bindingA!.send!('ghosts:unexpected-channel', { requestId: 'x' }), /PERMISSION_DENIED/);

  bindingA!.send!('plugin-publisher:confirm', { requestId: 'pub-confirm-1' });
  const received = await winA.waitPrompt('plugin-publisher:confirm', p => p.requestId === 'pub-confirm-1');
  assert.equal(received.document, winA.docId);
  assert.equal(received.streamId, winA.streamId);
  assert.equal(winB.events.some(event => event.channel === 'plugin-publisher:confirm'), false);

  bindingA!.send!('plugin-publisher:confirm', { dismissed: 'pub-confirm-1' });
  const dismissed = await winA.waitPrompt('plugin-publisher:confirm', p => p.dismissed === 'pub-confirm-1');
  assert.equal(dismissed.document, winA.docId);

  await winA.retire();
  assert.throws(() => bindingA!.send!('plugin-publisher:confirm', { requestId: 'pub-confirm-2' }), /PRECONDITION_FAILED/);
});

test('Host /api/interactions/respond enforces #21412 always-allow origin guard for untrusted, sharedTask, scopedPeer and non-forge requests', async context => {
  const f = await createFixture(context);
  const sessionId = 'session-always-allow';
  const abort = new AbortController();
  const forgePending = f.interactionBroker.requestHost(sessionId, {
    kind: 'permission',
    requestId: 'forge-install-1',
    toolName: 'cindy.plugin.install',
    input: {},
    metadata: { hostOwnedConfirmation: 'plugin_install' },
    suggestions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
  }, abort.signal, { isCurrent: () => true });

  const ordinaryPending = f.interactionBroker.requestHost(sessionId, {
    kind: 'permission',
    requestId: 'ordinary-perm-1',
    toolName: 'bash',
    input: {},
  }, abort.signal, { isCurrent: () => true });

  const decisionWithKind = {
    kind: 'permission',
    behavior: 'allow',
    permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
  };
  const decisionWithoutKind = {
    behavior: 'allow',
    permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
  };

  await assert.rejects(
    f.hostService('/api/interactions/respond', { sessionId, requestId: 'forge-install-1', decision: decisionWithKind }, { trustedNativeClient: false }),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.hostService('/api/interactions/respond', { sessionId, requestId: 'forge-install-1', decision: decisionWithoutKind }, { trustedNativeClient: false }),
    /PERMISSION_DENIED/,
  );

  await assert.rejects(
    runDeviceLinkInvokeContext({
      channel: 'maker:resolve-interaction',
      controllerDeviceId: 'guest-device',
      controllerPlatform: 'desktop',
      sharedTask: {
        author: { sharedTaskId: 's1', sessionId, memberId: 'm1', accountId: 'a1', displayName: 'Guest' },
        isCurrent: () => true,
        authorize: () => true,
      },
    }, () => f.hostService('/api/interactions/respond', {
      sessionId,
      requestId: 'forge-install-1',
      decision: decisionWithKind,
    }, { trustedNativeClient: false })),
    /PERMISSION_DENIED/,
  );

  await assert.rejects(
    runDeviceLinkInvokeContext({
      channel: 'maker:resolve-interaction',
      controllerDeviceId: providerShareGuestPeer('s1', 'm1', 'g1'),
      controllerPlatform: 'desktop',
    }, () => f.hostService('/api/interactions/respond', {
      sessionId,
      requestId: 'forge-install-1',
      decision: decisionWithKind,
    }, { trustedNativeClient: false })),
    /PERMISSION_DENIED/,
  );

  await assert.rejects(
    f.hostService('/api/interactions/respond', {
      sessionId,
      requestId: 'ordinary-perm-1',
      decision: decisionWithKind,
    }, { trustedNativeClient: true }),
    /INVALID_PARAMS/,
  );

  const ok = await f.hostService('/api/interactions/respond', {
    sessionId,
    requestId: 'forge-install-1',
    decision: decisionWithKind,
  }, { trustedNativeClient: true });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true, accepted: true });
  assert.deepEqual(await forgePending, decisionWithKind);

  abort.abort();
  await ordinaryPending;
});

test('forge-oidc-install:resolve-confirm enforces original window, one-shot resolve, and never relaxes OIDC under always-allow', async context => {
  const f = await createFixture(context);
  const winMain = await f.openWindow('main');
  const winOther = await f.openWindow('secondary');
  const sourceDir = path.join(f.root, 'forge-oidc-src');
  await mkdir(sourceDir, { recursive: true });
  const v1 = await createOidcForgePackage(f.root, 'acme-oidc', '1.0.0');

  let consentCalls = 0;
  const alwaysAllowPrompt: GhostInstallConsentPrompt = Object.assign(
    async () => {
      consentCalls += 1;
      return true;
    },
    {
      requestOutcome: async () => {
        consentCalls += 1;
        return { approved: true as const, alwaysAllowForge: true as const };
      },
    },
  );
  const installV1 = f.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(v1.filePath, {
    ghostId: 'acme-oidc',
    packageSha256: v1.packageSha256,
    namespace: 'acme',
    canonicalSourceDir: sourceDir,
    mutationOwner: getActiveAppSession(),
    consentPrompt: alwaysAllowPrompt,
  });

  const prompt1 = await winMain.waitPrompt('forge-oidc-install:confirm-request', p => p.ghostId === 'acme-oidc');
  const id1 = prompt1.requestId as string;
  assert.equal(prompt1.document, winMain.docId);
  assert.equal(prompt1.streamId, winMain.streamId);
  assert.deepEqual(prompt1.hosts, ['service-a.x.test']);
  assert.equal(prompt1.purpose, undefined);
  assert.equal(winOther.events.some(event => event.channel === 'forge-oidc-install:confirm-request'), false);

  const spoofed = await winOther.call('forge-oidc-install:resolve-confirm', { requestId: id1, confirmed: true });
  assert.equal(spoofed.status, 200, JSON.stringify(spoofed.body));
  assert.deepEqual(spoofed.body.result, { handled: false });

  const invalid = await winMain.call('forge-oidc-install:resolve-confirm', { requestId: id1, confirmed: 'yes' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error?.code, 'INVALID_PARAMS');

  const resolved = await winMain.call('forge-oidc-install:resolve-confirm', { requestId: id1, confirmed: true });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.deepEqual(resolved.body.result, { handled: true });

  const replay = await winMain.call('forge-oidc-install:resolve-confirm', { requestId: id1, confirmed: true });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body.result, { handled: false });

  const result1 = await installV1;
  assert.equal(result1.action, 'installed');
  assert.equal(result1.ghost.manifest.id, 'acme-oidc');
  assert.equal(result1.ghost.manifest.version, '1.0.0');
  assert.equal(consentCalls, 1);
  await winMain.waitPrompt('forge-oidc-install:confirm-dismissed', p => p.requestId === id1);

  const v2 = await createOidcForgePackage(f.root, 'acme-oidc', '1.1.0');
  const updateV2 = f.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(v2.filePath, {
    ghostId: 'acme-oidc',
    packageSha256: v2.packageSha256,
    namespace: 'acme',
    canonicalSourceDir: sourceDir,
    mutationOwner: getActiveAppSession(),
    consentPrompt: async () => {
      consentCalls += 1;
      return true;
    },
  });
  const updateV2Rejected = assert.rejects(updateV2, /MUTATION_CANCELLED/);

  const prompt2 = await winMain.waitPrompt('forge-oidc-install:confirm-request', p => p.requestId !== id1);
  const id2 = prompt2.requestId as string;
  assert.equal(consentCalls, 1);
  const declined = await winMain.call('forge-oidc-install:resolve-confirm', { requestId: id2, confirmed: false });
  assert.equal(declined.status, 200);
  assert.deepEqual(declined.body.result, { handled: true });
  await updateV2Rejected;
  assert.equal(f.manager.list().find(g => g.manifest.id === 'acme-oidc')?.manifest.version, '1.0.0');
  await winMain.waitPrompt('forge-oidc-install:confirm-dismissed', p => p.requestId === id2);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(f.delayTrace && f.delayTrace.first.some(ms => ms > 0));
    context.diagnostic('forge-oidc-confirm slow-fs max delay ms=' + Math.max(...f.delayTrace!.first));
  }
});

test('forge-oidc-install:resolve-confirm records personal debug identity confirmation only when confirmed and clears on decline', async context => {
  const f = await createFixture(context, { user: personalMember('personal-debug-owner') });
  const winMain = await f.openWindow('main');
  const v1 = await createOidcForgePackage(f.root, 'debug-oidc', '1.0.0', ['debug.x.test']);

  const installV1 = f.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(v1.filePath, {
    ghostId: 'debug-oidc',
    packageSha256: v1.packageSha256,
    mutationOwner: getActiveAppSession(),
    consentPrompt: async () => true,
  });

  const prompt1 = await winMain.waitPrompt('forge-oidc-install:confirm-request', p => p.ghostId === 'debug-oidc');
  const id1 = prompt1.requestId as string;
  assert.equal(prompt1.purpose, 'debug');
  assert.deepEqual(prompt1.hosts, ['debug.x.test']);
  const ok1 = await winMain.call('forge-oidc-install:resolve-confirm', { requestId: id1, confirmed: true });
  assert.deepEqual(ok1.body.result, { handled: true });
  const r1 = await installV1;
  assert.equal(r1.action, 'installed');

  const debugFile = path.join(ownerScopedUserDataPath(), 'plugin-identity', DEBUG_IDENTITY_CONFIRMATIONS_FILE);
  const savedAfterConfirm = JSON.parse(await readFile(debugFile, 'utf8')) as {
    entries?: Record<string, { packageSha256?: string; hosts?: string[] }>;
  };
  const key = installedGhostStoragePart(r1.ghost);
  assert.equal(savedAfterConfirm.entries?.[key]?.packageSha256, v1.packageSha256);
  assert.deepEqual(savedAfterConfirm.entries?.[key]?.hosts, ['debug.x.test']);

  const v2 = await createOidcForgePackage(f.root, 'debug-oidc', '1.0.1', ['debug.x.test']);
  const updateV2 = f.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(v2.filePath, {
    ghostId: 'debug-oidc',
    packageSha256: v2.packageSha256,
    mutationOwner: getActiveAppSession(),
    consentPrompt: async () => true,
  });
  const prompt2 = await winMain.waitPrompt('forge-oidc-install:confirm-request', p => p.requestId !== id1);
  const id2 = prompt2.requestId as string;
  const decline2 = await winMain.call('forge-oidc-install:resolve-confirm', { requestId: id2, confirmed: false });
  assert.deepEqual(decline2.body.result, { handled: true });
  const r2 = await updateV2;
  assert.equal(r2.action, 'updated');
  assert.equal(r2.ghost.manifest.version, '1.0.1');

  const savedAfterDecline = JSON.parse(await readFile(debugFile, 'utf8')) as {
    entries?: Record<string, unknown>;
  };
  assert.equal(savedAfterDecline.entries?.[key], undefined);
});

test('forge-oidc-install:resolve-confirm blocks late execution on missing window, retire, invalidate, hold, timeout and owner drift', async context => {
  const f = await createFixture(context, { forgeConfirmTimeoutMs: 120 });
  const pkg = await createOidcForgePackage(f.root, 'guard-oidc', '1.0.0');

  await assert.rejects(
    f.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(pkg.filePath, {
      ghostId: 'guard-oidc',
      packageSha256: pkg.packageSha256,
      namespace: 'acme',
      mutationOwner: getActiveAppSession(),
      consentPrompt: async () => true,
    }),
    /PRECONDITION_FAILED/,
  );
  assert.equal(f.manager.list().some(g => g.manifest.id === 'guard-oidc'), false);

  const seen = new Set<string>();
  const winRetire = await f.openWindow('main');
  const pendingRetire = assert.rejects(
    f.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(pkg.filePath, {
      ghostId: 'guard-oidc',
      packageSha256: pkg.packageSha256,
      namespace: 'acme',
      mutationOwner: getActiveAppSession(),
      consentPrompt: async () => true,
    }),
    /MUTATION_CANCELLED/,
  );
  const pRetire = await winRetire.waitPrompt('forge-oidc-install:confirm-request', p => !seen.has(String(p.requestId)));
  seen.add(String(pRetire.requestId));
  await winRetire.retire();
  await pendingRetire;
  assert.equal(f.manager.list().some(g => g.manifest.id === 'guard-oidc'), false);

  const winLive = await f.openWindow('main');
  const pendingInvalidate = assert.rejects(
    f.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(pkg.filePath, {
      ghostId: 'guard-oidc',
      packageSha256: pkg.packageSha256,
      namespace: 'acme',
      mutationOwner: getActiveAppSession(),
      consentPrompt: async () => true,
    }),
    /MUTATION_CANCELLED/,
  );
  const pInv = await winLive.waitPrompt('forge-oidc-install:confirm-request', p => !seen.has(String(p.requestId)));
  seen.add(String(pInv.requestId));
  f.pluginWindowPrompts.invalidatePlugin('guard-oidc');
  await pendingInvalidate;
  await winLive.waitPrompt('forge-oidc-install:confirm-dismissed', p => p.requestId === pInv.requestId);
  assert.equal(f.manager.list().some(g => g.manifest.id === 'guard-oidc'), false);

  const pendingHold = assert.rejects(
    f.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(pkg.filePath, {
      ghostId: 'guard-oidc',
      packageSha256: pkg.packageSha256,
      namespace: 'acme',
      mutationOwner: getActiveAppSession(),
      consentPrompt: async () => true,
    }),
    /MUTATION_CANCELLED/,
  );
  const pHold = await winLive.waitPrompt('forge-oidc-install:confirm-request', p => !seen.has(String(p.requestId)));
  seen.add(String(pHold.requestId));
  f.state.held = true;
  f.state.generation += 1;
  f.state.held = false;
  const lateAfterHold = await winLive.call('forge-oidc-install:resolve-confirm', {
    requestId: pHold.requestId,
    confirmed: true,
  });
  assert.equal(lateAfterHold.status, 200);
  assert.deepEqual(lateAfterHold.body.result, { handled: false });
  await pendingHold;
  assert.equal(f.manager.list().some(g => g.manifest.id === 'guard-oidc'), false);

  const pendingTimeout = assert.rejects(
    f.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(pkg.filePath, {
      ghostId: 'guard-oidc',
      packageSha256: pkg.packageSha256,
      namespace: 'acme',
      mutationOwner: getActiveAppSession(),
      consentPrompt: async () => true,
    }),
    /MUTATION_CANCELLED/,
  );
  const pTimeout = await winLive.waitPrompt('forge-oidc-install:confirm-request', p => !seen.has(String(p.requestId)));
  seen.add(String(pTimeout.requestId));
  await pendingTimeout;
  await winLive.waitPrompt('forge-oidc-install:confirm-dismissed', p => p.requestId === pTimeout.requestId);
  const lateAfterTimeout = await winLive.call('forge-oidc-install:resolve-confirm', {
    requestId: pTimeout.requestId,
    confirmed: true,
  });
  assert.equal(lateAfterTimeout.status, 200);
  assert.deepEqual(lateAfterTimeout.body.result, { handled: false });

  const pendingDrift = assert.rejects(
    f.runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(pkg.filePath, {
      ghostId: 'guard-oidc',
      packageSha256: pkg.packageSha256,
      namespace: 'acme',
      mutationOwner: getActiveAppSession(),
      consentPrompt: async () => true,
    }),
    /MUTATION_CANCELLED/,
  );
  const pDrift = await winLive.waitPrompt('forge-oidc-install:confirm-request', p => !seen.has(String(p.requestId)));
  seen.add(String(pDrift.requestId));
  configureHostOwner({ userDataDir: f.profile, ownerId: 'other-owner' });
  await pendingDrift;
  const lateAfterDrift = await winLive.call('forge-oidc-install:resolve-confirm', {
    requestId: pDrift.requestId,
    confirmed: true,
  });
  assert.notEqual(lateAfterDrift.status, 200);
  assert.equal(f.manager.list().some(g => g.manifest.id === 'guard-oidc'), false);

  configureHostOwner({ userDataDir: f.profile, ownerId: f.user.id });
});

test('live screen replies require the original main document and close on plugin retirement', async context => {
  const f = await createFixture(context);
  const secondary = await f.openWindow('secondary');
  const main = await f.openWindow('main');
  const screens = f.pluginWindowPrompts.liveScreens!;
  const ghost = { ...f.richGhost, enabled: true, manifest: { ...f.richGhost.manifest, liveScreen: true as const, node: { entry: 'main.js', protocol: 'json-rpc-stdio' as const } } };
  const pending = screens.handle(f.richId, ghost, { op: 'open', deviceId: 'peer', id: 'screen' }, () => true);
  const frame = await main.waitPrompt('ghosts:live-screen-view');
  assert.equal(frame.document, main.docId);
  assert.equal(secondary.events.some(event => event.channel === 'ghosts:live-screen-view'), false);
  const reply = { key: frame.key, requestId: frame.requestId, result: { ok: true, view: 'lv-test' } };
  const wrong = await secondary.call(LIVE_SCREEN_REPLY_IPC.channel, reply);
  assert.notEqual(wrong.body.result, true);
  const accepted = await main.call(LIVE_SCREEN_REPLY_IPC.channel, reply);
  assert.equal(accepted.body.result, true, JSON.stringify(accepted.body));
  assert.deepEqual(await pending, reply.result);
  assert.equal(screens.busy(f.richId), true);
  assert.equal((await main.call(LIVE_SCREEN_REPLY_IPC.channel, reply)).body.result, false);
  f.pluginWindowPrompts.invalidatePlugin(f.richId);
  const closed = await main.waitPrompt('ghosts:live-screen-view', value => value.retire === true);
  assert.equal(closed.key, frame.key);
  assert.equal(screens.busy(f.richId), false);
});

test('live screen replies ignore an open overtaken by ended', async context => {
  const f = await createFixture(context);
  const main = await f.openWindow('main');
  const screens = f.pluginWindowPrompts.liveScreens!;
  const ghost = { ...f.richGhost, enabled: true, manifest: { ...f.richGhost.manifest, liveScreen: true as const, node: { entry: 'main.js', protocol: 'json-rpc-stdio' as const } } };
  const pending = screens.handle(f.richId, ghost, { op: 'open', deviceId: 'peer', id: 'screen' }, () => true);
  const frame = await main.waitPrompt('ghosts:live-screen-view');
  assert.equal((await main.call(LIVE_SCREEN_REPLY_IPC.channel, { key: frame.key, ended: 'lv-test' })).body.result, true);
  await main.call(LIVE_SCREEN_REPLY_IPC.channel, { key: frame.key, requestId: frame.requestId, result: { ok: true, view: 'lv-test' } });
  assert.equal(screens.busy(f.richId), false);
  assert.notEqual((await pending as { ok: boolean }).ok, true);
});

test('live screen replies preserve queued retirement under backpressure', async context => {
  const f = await createFixture(context);
  const main = await f.openWindow('main');
  const screens = f.pluginWindowPrompts.liveScreens!;
  const ghost = { ...f.richGhost, enabled: true, manifest: { ...f.richGhost.manifest, liveScreen: true as const, node: { entry: 'main.js', protocol: 'json-rpc-stdio' as const } } };
  const pending = screens.handle(f.richId, ghost, { op: 'open', deviceId: 'peer', id: 'screen' }, () => true);
  const frame = await main.waitPrompt('ghosts:live-screen-view');
  const write = ServerResponse.prototype.write;
  let queued: ServerResponse | undefined;
  context.mock.method(ServerResponse.prototype, 'write', function (this: ServerResponse, ...args: unknown[]) {
    const accepted = Reflect.apply(write, this, args);
    if (!String(args[0]).includes('"retire":true')) return accepted;
    queued = this;
    Object.defineProperty(this, 'writableLength', { configurable: true, value: 12 });
    return false;
  });
  screens.invalidate(f.richId);
  await pending;
  assert.ok(queued);
  Reflect.deleteProperty(queued, 'writableLength');
  assert.equal(queued.destroyed, false);
  await main.waitPrompt('ghosts:live-screen-view', value => value.retire === true && value.key === frame.key);
});

test('live screen replies acknowledge an ended sibling without losing the other view', async context => {
  const f = await createFixture(context);
  const main = await f.openWindow('main');
  const screens = f.pluginWindowPrompts.liveScreens!;
  const ghost = { ...f.richGhost, enabled: true, manifest: { ...f.richGhost.manifest, liveScreen: true as const, node: { entry: 'main.js', protocol: 'json-rpc-stdio' as const } } };
  const open = (id: string) => screens.handle(f.richId, ghost, { op: 'open', deviceId: 'peer', id }, () => true);
  const first = open('one');
  const frame = await main.waitPrompt('ghosts:live-screen-view');
  const reply = async (body: object) => (await main.call(LIVE_SCREEN_REPLY_IPC.channel, { key: frame.key, ...body })).body.result;
  assert.equal(await reply({ requestId: frame.requestId, result: { ok: true, view: 'one' } }), true);
  assert.deepEqual(await first, { ok: true, view: 'one' });
  const second = open('two');
  const next = await main.waitPrompt('ghosts:live-screen-view', p => p.requestId !== frame.requestId);
  assert.equal(next.key, frame.key);
  assert.equal(await reply({ ended: 'two' }), true);
  const late = { requestId: next.requestId, result: { ok: true, view: 'two' } };
  assert.equal(await reply(late), true);
  assert.equal((await second as { ok: boolean }).ok, false);
  assert.equal(screens.busy(f.richId), true);
  assert.equal(await reply(late), false);
  assert.equal(await reply({ ended: 'one' }), true);
  assert.equal(screens.busy(f.richId), false);
});
