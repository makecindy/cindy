import assert from 'node:assert/strict';
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Dispatcher } from 'undici';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
  hostIpcPath,
  type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import type { User } from '../../../desktop/src/shared/authUser.js';
import { MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import {
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners, receiveHostWindowKey } from '../agent/wave4/runtimeOwners.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { pluginAuthorFamily } from './plugin-author.js';
import { createWave4ConfirmationsWiring } from './wave4-plugin-confirmations-window.js';
import { wave4PluginLifecycle } from './wave4-plugin-lifecycle.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchOneSources, batchThreeSources } from './wiring/services.js';

const lifecycleEntries = HOST_IPC_FAMILIES['wave4-plugin-lifecycle']!;
const authorEntries = HOST_IPC_FAMILIES['plugin-author']!.filter(entry => entry.channel === 'plugin-publisher:status');
const entries: readonly HostIpcEntry[] = [...lifecycleEntries, ...authorEntries];
const lifetime = 'internal:document-lifetime';
const FUTURE = '2099-01-01T00:00:00.000Z';
const UPLOAD_ID = 'upload-1';
const PLUGIN_ID = 'c123456789012345678901234';
const PUT_URL = 'https://upload.example.invalid/member-pkg';

class StreamingPutCaptureDispatcher extends Dispatcher {
  constructor(private readonly onPut: (url: string, body: Buffer) => number | Promise<number>) {
    super();
  }

  dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const start = (handler as unknown as {
      onRequestStart?(controller: unknown, context: unknown): void;
      onResponseStart?(controller: unknown, status: number, headers: Record<string, string>, statusMessage: string): void;
      onResponseEnd?(controller: unknown, trailers: Record<string, string>): void;
      onResponseError?(controller: unknown, error: unknown): void;
    });
    start.onRequestStart?.(this, {});
    const target = `${String(opts.origin ?? '')}${opts.path ?? ''}`;
    (async () => {
      const chunks: Buffer[] = [];
      const body = opts.body as AsyncIterable<Buffer | Uint8Array | string> | null | undefined;
      if (body && Symbol.asyncIterator in Object(body)) {
        for await (const chunk of body) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
        }
      }
      const status = await this.onPut(target, Buffer.concat(chunks));
      start.onResponseStart?.(this, status, {}, 'OK');
      start.onResponseEnd?.(this, {});
    })().catch(error => {
      start.onResponseError?.(this, error);
    });
    return true;
  }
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

function makeToken(issuer: string, sub: string, ctx: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ iss: issuer, sub, ctx })}.sig`;
}

function makeUser(id: string, kind: 'personal' | 'org'): User {
  return {
    id,
    name: id,
    avatar: null,
    email: null,
    defaultModel: 'fixture',
    defaultEffort: 'medium',
    membershipKind: kind,
    membershipRole: 'member',
    orgId: kind === 'org' ? 'org-1' : null,
    orgName: kind === 'org' ? 'Acme' : null,
    orgSlug: kind === 'org' ? 'acme' : null,
    orgLogoUrl: null,
    passportId: 'passport-1',
  };
}

interface PromptRecord {
  channel: string;
  payload: Record<string, unknown>;
}

function createPromptQueue(abort: AbortSignal) {
  const events: PromptRecord[] = [];
  const waiters: Array<{
    predicate: (event: PromptRecord) => boolean;
    resolve: (event: PromptRecord) => void;
    reject: (error: unknown) => void;
  }> = [];

  const onAbort = () => {
    for (const waiter of waiters.splice(0)) waiter.reject(new Error('Test aborted before prompt arrived'));
  };
  abort.addEventListener('abort', onAbort, { once: true });

  return {
    events,
    push(event: PromptRecord) {
      events.push(event);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]!.predicate(event)) {
          const [matched] = waiters.splice(i, 1);
          matched!.resolve(event);
        }
      }
    },
    wait(channel: string, predicate: (payload: Record<string, unknown>) => boolean = () => true) {
      const existing = events.find(event => event.channel === channel && predicate(event.payload));
      if (existing) return Promise.resolve(existing.payload);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        waiters.push({
          predicate: event => event.channel === channel && predicate(event.payload),
          resolve: event => resolve(event.payload),
          reject,
        });
      });
    },
  };
}

async function createBackend(t: TestContext) {
  const hits: string[] = [];
  const publisherUploads: Array<{ url: string; body: Buffer }> = [];
  const prepareBodies: Array<Record<string, unknown>> = [];
  let origin = '';
  let lastPublisher: { sha256: string; sizeBytes: number } | null = null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', origin);
      const method = req.method ?? 'GET';
      const route = `${method} ${url.pathname}`;
      hits.push(route);
      const bodyBuf = Buffer.concat(chunks);
      const send = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (route === 'GET /.well-known/openid-configuration') return send(200, { issuer: origin });
      if (route === 'POST /api/auth/connections/token') {
        const body = JSON.parse(bodyBuf.toString('utf8') || '{}') as { audience?: string };
        return send(200, { token: 'publisher-conn-token', expiresIn: 300, audience: body.audience ?? 'acme:publisher' });
      }
      if (route === 'GET /api/personal/plugins/publish-context') {
        return send(200, { exists: false });
      }
      if (route === 'POST /api/publisher/uploads') {
        const parsed = JSON.parse(bodyBuf.toString('utf8')) as Record<string, unknown>;
        prepareBodies.push(parsed);
        lastPublisher = { sha256: String(parsed.sha256), sizeBytes: Number(parsed.sizeBytes) };
        return send(200, {
          uploadId: UPLOAD_ID,
          putUrl: PUT_URL,
          headers: { 'content-type': 'application/octet-stream' },
          expiresAt: FUTURE,
          status: 'awaiting_upload',
        });
      }
      if (route === `POST /api/publisher/uploads/${UPLOAD_ID}/commit`) {
        return send(200, { uploadId: UPLOAD_ID, status: 'validating' });
      }
      if (route === `GET /api/publisher/uploads/${UPLOAD_ID}`) {
        return send(200, {
          uploadId: UPLOAD_ID,
          status: 'succeeded',
          pluginId: PLUGIN_ID,
          releaseId: 'release-pub-1',
          ghostId: 'sample',
          version: '1.0.0',
          reviewStatus: 'pending',
          failure: null,
        });
      }
      send(404, { code: 'NOT_FOUND', message: 'not found' });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });

  const putDispatcher = new StreamingPutCaptureDispatcher((url, body) => {
    publisherUploads.push({ url, body });
    return 200;
  });

  return {
    origin,
    hits,
    publisherUploads,
    prepareBodies,
    get lastPublisher() { return lastPublisher; },
    putDispatcher,
  };
}

async function createFixture(context: TestContext, kind: 'personal' | 'org') {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  trace?.first.splice(0);

  const backend = await createBackend(context);
  const root = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'plugin-publisher-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
      assert.ok(sample && sample.first.some(ms => ms > 0), 'Expected positive slow-fs delay');
      context.diagnostic(`slow-fs seed=${sample.seed} positive=${sample.first.filter(ms => ms > 0).length} maxMs=${Math.max(...sample.first)}`);
    }
  });

  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  const tempDir = path.join(root, 'temp');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource, { recursive: true });
  await mkdir(tempDir, { recursive: true });

  const state = { held: false, generation: 0, leaseCurrent: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(dir) {
      return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);

  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'fixture',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    admission: occupancy.admission,
  });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, 'fixture');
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
      if (state.held) throw new Error('[PRECONDITION_FAILED] Host profile is held');
      occupancy.admission!.assertCurrent();
    },
    profileHoldGeneration: () => state.generation,
  };
  const instanceId = `host-publisher-${randomUUID()}`;
  const eventHub = createEventHub();

  let confirmations!: ReturnType<typeof createWave4ConfirmationsWiring>['confirmations'];
  const owners = createWave4RuntimeOwners({
    ...authority,
    profileDir: profile,
    instanceId,
    admission: () => occupancy.admission,
    heldReason: () => (state.held ? 'held' : null),
    maker: () => null,
    orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const wiredConfirmations = createWave4ConfirmationsWiring({
    current: () => state.leaseCurrent,
    bindConfirmations: owners.bindConfirmations,
    registerSessionWindow: owners.registerSessionWindow,
    serviceAdmission: null,
    groupRooms: {
      profile,
      realm: () => resolveHostRegion(),
      admission: () => occupancy.admission,
      groupEntry: () => null,
    },
    admission: authority,
    lease: () => occupancy.admission,
    readOwnerStamp: readOwner,
  });
  t.after(() => wiredConfirmations.close());
  confirmations = wiredConfirmations.confirmations;

  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'fixture', trustedSeedRoots: [] });
  t.after(() => manager.disposeNotificationIndex());
  const pkgPath = await writeTestCindyPackage(path.join(root, 'sample.cindy'), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'sample',
    name: 'Sample',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
  }, { 'main.js': 'export default 1;\n' });
  const installed = await manager.install(pkgPath, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed), JSON.stringify(installed));
  const pluginInstanceId = installedGhostStoragePart(installed.ghost);

  const credentials = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });
  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId: 'fixture',
    manager,
    credentials,
    isProfileHeld: () => state.held,
    assertWritable: authority.assertWritable,
    getLoginEmail: () => null,
    getSession: () => undefined,
    requestFileConfirmation: async () => assert.fail(),
    invalidateFileConfirmations() {},
    publish() {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
  });
  t.after(() => runtime.close());

  const user = makeUser('fixture', kind);
  const services = {
    plugins: runtime,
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
    account: { realm: 'global', authenticated: true },
    currentSessionToken: makeToken(backend.origin, 'fixture', kind),
    accountUser: user,
    eventHub,
    hostWriteRefusal: () => (state.held ? 'held' : null),
    profileHolds: {},
    hostLog: { debug() {}, info() {}, warn() {}, error() {} },
    ownerBoundary: {},
    interactionBroker: {},
    readSessionOwnerStamp: readOwner,
    ownerIngress: {
      isOwnerBoundaryPending: authority.isOwnerBoundaryPending,
      isOwnerCurrent: (expected: typeof owner) =>
        expected.dataOwnerId === readOwner().dataOwnerId && expected.ownerGeneration === readOwner().ownerGeneration,
    },
  };

  async function bootOwners() {
    const source = { plugins: () => services.plugins, current: () => state.leaseCurrent };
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
          fetch: globalThis.fetch,
          putDispatcher: async (url: string) => (url === PUT_URL ? backend.putDispatcher : undefined),
          tempDir: () => tempDir,
          pluginEndpoint: () => backend.origin,
          authEndpoint: () => backend.origin,
        }),
      },
    });
  }

  await bootOwners();
  t.after(() => owners.retire());

  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const boundLifecycle = wave4PluginLifecycle.bind(assembly);
  const boundAuthor = pluginAuthorFamily.bind(assembly);
  const bindings = {
    ...boundLifecycle,
    'plugin-publisher:status': boundAuthor['plugin-publisher:status'],
  };

  const route = createHostIpcRoute({
    entries,
    instanceId,
    readOwnerStamp: readOwner,
    assertWritable: authority.assertWritable,
    bindings,
  });
  const serverToken = randomUUID();
  const server = createHostServer({
    token: serverToken,
    instanceId,
    ipcRoute: route,
    events: eventHub,
    isOwnerReady: () => true,
    nativeWindowPublicKey: await pairedKey(instanceId),
    readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: (event: unknown) => boolean) {
      const stop = confirmations.connect(caller, send as never);
      const register = stop.registerDocument;
      return Object.assign(stop, {
        registerDocument: (id: string, deliver: (event: unknown) => boolean) => register(id, owner, deliver as never),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function openWindow(role: 'main' | 'secondary' = 'main') {
    const streamObj = { instance: instanceId, owner, id: randomUUID(), signal: new AbortController().signal };
    const headers = {
      authorization: 'Bearer ' + serverToken,
      'x-cindy-host-instance': instanceId,
      [MODEL_CONNECTION_HEADER]: streamObj.id,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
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
      main: () => (role === 'main' ? win : null),
      fromSender: () => win,
      secondary: () => role === 'secondary',
      trusted: candidate => candidate === win,
      shell: address => address === 'file:///index.html',
    });
    const prompts = createPromptQueue(context.signal);
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      wallpaperProgress: { owner: readOwner, connection: () => streamObj, onReady: port => roles.ready(port) },
      open: (q, signal) => fetch(url + '/events' + q, { headers, signal }),
      onError: ready.reject,
      onEvent(event) {
        if (event.type === 'plugin_push') {
          prompts.push({ channel: event.channel, payload: (event.payload ?? {}) as Record<string, unknown> });
        }
      },
      onState(s) {
        if (s.status === 'connected') ready.resolve();
      },
    });
    t.after(() => stream.stop());
    await ready.promise;

    async function openDocument() {
      const born = Date.now();
      const ts = born.toString(16).padStart(12, '0');
      const doc = `${ts.slice(0, 8)}-${ts.slice(8)}-7${randomUUID().slice(15)}`;
      const docAbort = new AbortController();
      roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, { id: doc, abort: docAbort });
      const proof = roles.open(doc, docAbort.signal, streamObj, { ...owner, canEnterApp: true }, born, () => true);

      const post = async (channel: string, body: object) => {
        const entry = entries.find(e => e.channel === channel);
        const res = await fetch(url + hostIpcPath(channel), {
          method: 'POST',
          headers: {
            ...headers,
            'content-type': 'application/json',
            [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
            ...(entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : {}),
          },
          body: JSON.stringify({ owner, ...body }),
        });
        return { status: res.status, body: await res.json() as Record<string, unknown> };
      };
      const opened = await post(lifetime, { operation: 'open', born, windowBinding: proof?.metadata });
      assert.equal(opened.status, 200, JSON.stringify(opened.body));
      const ticket = opened.body.result as string;
      return {
        doc,
        ticket,
        retire: async () => {
          const result = await post(lifetime, { operation: 'retire', ticket });
          docAbort.abort();
          return result;
        },
        call: (channel: string, ...args: unknown[]) => post(channel, { args, documentTicket: ticket }),
        callWithTicket: (channel: string, documentTicket: string, ...args: unknown[]) =>
          post(channel, { args, documentTicket }),
      };
    }

    const first = await openDocument();
    return {
      ...first,
      prompts,
      stop: () => stream.stop(),
      async replaceDocument() {
        assert.equal((await first.retire()).status, 200);
        return openDocument();
      },
    };
  }

  function slowFsSample() {
    const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
    if (process.env.CINDY_TEST_SLOW_FS !== '1') return 'slow-fs=off';
    assert.ok(sample && sample.first.some(ms => ms > 0), 'Expected positive slow-fs delay');
    return `slow-fs seed=${sample.seed} sampledOps=${sample.first.length} positive=${sample.first.filter(ms => ms > 0).length} maxMs=${Math.max(...sample.first)}`;
  }

  async function waitTempEmpty() {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (fs.readdirSync(tempDir).length === 0) return;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.deepEqual(fs.readdirSync(tempDir), [], 'Expected tempDir empty');
  }

  async function waitUntil<T>(probe: () => Promise<T | null>, label: string): Promise<T> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const result = await probe();
      if (result !== null) return result;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.fail(`Timed out waiting for ${label}`);
  }

  return {
    backend,
    state,
    owners,
    bootOwners,
    pluginInstanceId,
    tempDir,
    openWindow,
    waitTempEmpty,
    waitUntil,
    slowFsSample,
  };
}

type ProgressWindow = { prompts: { events: Array<{ channel: string; payload: Record<string, unknown> }> } };

function progressEvents(win: ProgressWindow, transferId?: string, from = 0) {
  return win.prompts.events.slice(from).filter(event => event.channel === 'plugin-publisher:progress' &&
    (transferId === undefined || event.payload.transferId === transferId));
}

test('plugin-publisher start-installed, resolve-confirm and status route prompt to originating window and complete PUT upload', async t => {
  const f = await createFixture(t, 'org');
  const winA = await f.openWindow('main');
  const winB = await f.openWindow('secondary');

  const startedAt = performance.now();
  const started = await winA.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const startResult = started.body.result as { transferId: string; uploadId: string | null };
  assert.ok(startResult.transferId.length > 0);
  assert.equal(startResult.uploadId, null);

  const prompt = await winA.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string');
  const promptMs = performance.now() - startedAt;
  const requestId = prompt.requestId as string;
  assert.equal(winB.prompts.events.some(event => event.channel === 'plugin-publisher:confirm'), false);

  const wrongResolve = await winB.call('plugin-publisher:resolve-confirm', { requestId, confirmed: true });
  assert.equal(wrongResolve.status, 200, JSON.stringify(wrongResolve.body));
  assert.deepEqual(wrongResolve.body.result, { handled: false });
  assert.equal(f.backend.publisherUploads.length, 0);

  const audience = { type: 'matchAny' as const, emails: ['dev@example.com'] };
  const resolved = await winA.call('plugin-publisher:resolve-confirm', {
    requestId,
    confirmed: true,
    visibilityAudience: audience,
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.deepEqual(resolved.body.result, { handled: true });

  const replay = await winA.call('plugin-publisher:resolve-confirm', { requestId, confirmed: true });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body.result, { handled: false });

  const finalStatus = await f.waitUntil(async () => {
    const res = await winA.call('plugin-publisher:status', startResult.transferId);
    if (res.status !== 200) return null;
    const status = res.body.result as { progress?: { stage?: string; uploadId?: string | null; reviewStatus?: string | null; errorCode?: string | null; message?: string } };
    if (status.progress?.stage === 'failed' || status.progress?.stage === 'cancelled') {
      assert.fail(`Unexpected publisher failure: ${JSON.stringify(status.progress)} hits=${JSON.stringify(f.backend.hits)}`);
    }
    return status.progress?.stage === 'succeeded' ? status.progress : null;
  }, 'publisher status succeeded');

  assert.equal(finalStatus.uploadId, UPLOAD_ID);
  assert.equal(finalStatus.reviewStatus, 'pending');
  assert.equal(f.backend.publisherUploads.length, 1);
  assert.equal(f.backend.publisherUploads[0]!.url, PUT_URL);
  assert.equal(
    crypto.createHash('sha256').update(f.backend.publisherUploads[0]!.body).digest('hex'),
    f.backend.lastPublisher?.sha256,
  );
  assert.deepEqual(f.backend.prepareBodies[0]?.visibilityAudience, audience);

  assert.notEqual((await winB.call('plugin-publisher:status', startResult.transferId)).status, 200);
  await f.waitTempEmpty();
  const primary = await f.waitUntil(async () => {
    const seen = progressEvents(winA, startResult.transferId);
    return seen.some(event => event.payload.stage === 'succeeded') ? seen : null;
  }, 'original window terminal progress');
  assert.equal(primary[0]!.payload.stage, 'confirming');
  assert.ok(primary.every(event => event.payload.document === winA.doc), 'progress must target the original document');
  assert.equal(primary.at(-1)!.payload.uploadId, UPLOAD_ID);
  assert.deepEqual(progressEvents(winB), [], 'other document received publisher progress');
  t.diagnostic(`publish business wait startToPromptMs=${promptMs.toFixed(1)} startToSucceededMs=${(performance.now() - startedAt).toFixed(1)} uploads=${f.backend.publisherUploads.length} ${f.slowFsSample()}`);
});

test('plugin-publisher explicit decline terminates publish with zero upload and cleans temp artifacts', async t => {
  const f = await createFixture(t, 'org');
  const winA = await f.openWindow();

  const started = await winA.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const { transferId } = started.body.result as { transferId: string };

  const prompt = await winA.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string');
  const resolved = await winA.call('plugin-publisher:resolve-confirm', {
    requestId: prompt.requestId as string,
    confirmed: false,
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.deepEqual(resolved.body.result, { handled: true });

  const finalStatus = await f.waitUntil(async () => {
    const res = await winA.call('plugin-publisher:status', transferId);
    if (res.status !== 200) return null;
    const status = res.body.result as { progress?: { stage?: string; errorCode?: string | null } };
    return status.progress?.stage === 'failed' || status.progress?.stage === 'cancelled' ? status.progress : null;
  }, 'publisher declined terminal status');

  assert.ok(finalStatus.stage === 'failed' || finalStatus.stage === 'cancelled');
  assert.equal(f.backend.prepareBodies.length, 0);
  assert.equal(f.backend.publisherUploads.length, 0);
  await f.waitTempEmpty();
});

test('originating window retire or SSE disconnect during pending publish confirmation cancels with zero upload', async t => {
  const f = await createFixture(t, 'org');
  const winA = await f.openWindow();

  const started1 = await winA.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId });
  assert.equal(started1.status, 200, JSON.stringify(started1.body));
  const prompt1 = await winA.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string');
  const requestId1 = prompt1.requestId as string;

  const transfer1 = (started1.body.result as { transferId: string }).transferId;
  assert.ok(progressEvents(winA, transfer1).length > 0, 'original window receives early progress');
  const afterRetire = winA.prompts.events.length;
  const retired = await winA.retire();
  assert.equal(retired.status, 200);
  assert.notEqual((await winA.call('plugin-publisher:resolve-confirm', { requestId: requestId1, confirmed: true })).status, 200);
  await f.waitTempEmpty();
  assert.deepEqual(progressEvents(winA, transfer1, afterRetire), [], 'retired document must not receive later progress');

  const winB = await f.openWindow();
  const started2 = await winB.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId });
  assert.equal(started2.status, 200, JSON.stringify(started2.body));
  await winB.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string');
  winB.stop();
  await f.waitTempEmpty();

  assert.deepEqual(progressEvents(winA, (started2.body.result as { transferId: string }).transferId), []);
  assert.equal(f.backend.prepareBodies.length, 0);
  assert.equal(f.backend.publisherUploads.length, 0);
});

test('profile hold invalidates pending publish confirmation during hold and after hold release', async t => {
  const f = await createFixture(t, 'org');
  const winA = await f.openWindow();

  const started = await winA.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const prompt = await winA.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string');
  const requestId = prompt.requestId as string;

  const beforeHold = { prepares: f.backend.prepareBodies.length, uploads: f.backend.publisherUploads.length };
  const { transferId } = started.body.result as { transferId: string };
  const progressBeforeHold = winA.prompts.events.length;
  f.state.held = true;
  f.state.generation++;
  assert.notEqual((await winA.call('plugin-publisher:resolve-confirm', { requestId, confirmed: true })).status, 200);
  assert.equal(f.backend.prepareBodies.length, 0);

  f.state.held = false;
  const staleResolve = await winA.call('plugin-publisher:resolve-confirm', { requestId, confirmed: true });
  assert.equal(staleResolve.status, 200, JSON.stringify(staleResolve.body));
  assert.deepEqual(staleResolve.body.result, { handled: false });

  const dismissed = await winA.prompts.wait('plugin-publisher:confirm', payload => payload.dismissed === requestId);
  assert.equal(dismissed.dismissed, requestId);
  await f.waitTempEmpty();
  assert.deepEqual(progressEvents(winA, transferId, progressBeforeHold), [], 'progress after a hold change must not reach the window');
  assert.equal(f.backend.prepareBodies.length, 0);
  assert.equal(f.backend.publisherUploads.length, 0);
  t.diagnostic(`hold zero-write before=${JSON.stringify(beforeHold)} after=${JSON.stringify({ prepares: f.backend.prepareBodies.length, uploads: f.backend.publisherUploads.length })} ${f.slowFsSample()}`);
});

test('Host restart dismisses pending publish confirmation and fresh Host rejects stale resolve and status', async t => {
  const f = await createFixture(t, 'org');
  const winA = await f.openWindow();

  const started = await winA.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const { transferId } = started.body.result as { transferId: string };
  const prompt = await winA.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string');
  const requestId = prompt.requestId as string;

  const beforeRetire = winA.prompts.events.length;
  await f.owners.retire();
  const dismissed = await winA.prompts.wait('plugin-publisher:confirm', payload => payload.dismissed === requestId);
  assert.equal(dismissed.dismissed, requestId);
  await f.waitTempEmpty();
  assert.deepEqual(progressEvents(winA, transferId, beforeRetire), [], 'retired Host executor must not deliver late progress');
  assert.equal(f.backend.prepareBodies.length, 0);
  assert.equal(f.backend.publisherUploads.length, 0);

  await f.bootOwners();
  const winB = await f.openWindow();
  const staleResolve = await winB.call('plugin-publisher:resolve-confirm', { requestId, confirmed: true });
  assert.equal(staleResolve.status, 200, JSON.stringify(staleResolve.body));
  assert.deepEqual(staleResolve.body.result, { handled: false });
  assert.notEqual((await winB.call('plugin-publisher:status', transferId)).status, 200);
});

test('document replaced in the same window cannot answer or read the previous document publish', async t => {
  const f = await createFixture(t, 'org');
  const win = await f.openWindow();

  const started = await win.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const { transferId } = started.body.result as { transferId: string };
  const prompt = await win.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string');
  const requestId = prompt.requestId as string;

  const beforeReplace = win.prompts.events.length;
  const next = await win.replaceDocument();
  const answered = await next.call('plugin-publisher:resolve-confirm', { requestId, confirmed: true });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.deepEqual(answered.body.result, { handled: false });
  assert.notEqual((await next.call('plugin-publisher:status', transferId)).status, 200);
  assert.notEqual((await next.callWithTicket('plugin-publisher:resolve-confirm', win.ticket, { requestId, confirmed: true })).status, 200);

  await f.waitTempEmpty();
  assert.deepEqual(progressEvents(win, transferId, beforeReplace), [], 'replaced or replacement document must not receive the previous publish progress');
  assert.equal(f.backend.prepareBodies.length, 0);
  assert.equal(f.backend.publisherUploads.length, 0);
});

test('a confirmation answered after the originating stream disconnects is refused with zero upload', async t => {
  const f = await createFixture(t, 'org');
  const win = await f.openWindow();
  const observer = await f.openWindow('secondary');

  const started = await win.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const { transferId } = started.body.result as { transferId: string };
  const prompt = await win.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string');
  const requestId = prompt.requestId as string;

  win.stop();
  await f.waitTempEmpty();
  const late = await win.call('plugin-publisher:resolve-confirm', { requestId, confirmed: true });
  assert.ok(late.status !== 200 || (late.body.result as { handled: boolean }).handled === false, JSON.stringify(late.body));
  assert.notEqual((await win.call('plugin-publisher:status', transferId)).status, 200);
  assert.deepEqual(progressEvents(observer), [], 'disconnected publish progress must not fall back to another window');
  assert.equal(f.backend.prepareBodies.length, 0);
  assert.equal(f.backend.publisherUploads.length, 0);
});

test('concurrent publishes from two windows keep prompts, answers and uploads isolated per window', async t => {
  const f = await createFixture(t, 'org');
  const winA = await f.openWindow('main');
  const winB = await f.openWindow('secondary');

  const [startedA, startedB] = await Promise.all([
    winA.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId }),
    winB.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId }),
  ]);
  assert.equal(startedA.status, 200, JSON.stringify(startedA.body));
  assert.equal(startedB.status, 200, JSON.stringify(startedB.body));
  const transferA = (startedA.body.result as { transferId: string }).transferId;
  const transferB = (startedB.body.result as { transferId: string }).transferId;
  assert.notEqual(transferA, transferB);

  const [promptA, promptB] = await Promise.all([
    winA.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string'),
    winB.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string'),
  ]);
  const requestA = promptA.requestId as string;
  const requestB = promptB.requestId as string;
  assert.notEqual(requestA, requestB);
  assert.equal(winA.prompts.events.some(event => event.payload.requestId === requestB), false);
  assert.equal(winB.prompts.events.some(event => event.payload.requestId === requestA), false);

  const crossed = await Promise.all([
    winA.call('plugin-publisher:resolve-confirm', { requestId: requestB, confirmed: true }),
    winB.call('plugin-publisher:resolve-confirm', { requestId: requestA, confirmed: true }),
  ]);
  for (const reply of crossed) assert.deepEqual(reply.body.result, { handled: false });
  assert.notEqual((await winA.call('plugin-publisher:status', transferB)).status, 200);
  assert.notEqual((await winB.call('plugin-publisher:status', transferA)).status, 200);

  const answers = await Promise.all([
    winA.call('plugin-publisher:resolve-confirm', { requestId: requestA, confirmed: true }),
    winA.call('plugin-publisher:resolve-confirm', { requestId: requestA, confirmed: true }),
    winB.call('plugin-publisher:resolve-confirm', { requestId: requestB, confirmed: false }),
  ]);
  const handledA = answers.slice(0, 2).filter(reply => (reply.body.result as { handled: boolean }).handled);
  assert.equal(handledA.length, 1, JSON.stringify(answers.map(reply => reply.body)));
  assert.deepEqual(answers[2]!.body.result, { handled: true });

  const finalA = await f.waitUntil(async () => {
    const res = await winA.call('plugin-publisher:status', transferA);
    if (res.status !== 200) return null;
    const progress = (res.body.result as { progress?: { stage?: string } }).progress;
    return progress?.stage === 'succeeded' || progress?.stage === 'failed' || progress?.stage === 'cancelled' ? progress : null;
  }, 'window A publish terminal');
  const finalB = await f.waitUntil(async () => {
    const res = await winB.call('plugin-publisher:status', transferB);
    if (res.status !== 200) return null;
    const progress = (res.body.result as { progress?: { stage?: string } }).progress;
    return progress?.stage === 'failed' || progress?.stage === 'cancelled' || progress?.stage === 'succeeded' ? progress : null;
  }, 'window B publish terminal');
  assert.equal(finalA.stage, 'succeeded');
  assert.notEqual(finalB.stage, 'succeeded');
  const progressA = await f.waitUntil(async () => {
    const seen = progressEvents(winA, transferA);
    return seen.some(event => event.payload.stage === 'succeeded') ? seen : null;
  }, 'window A terminal progress');
  assert.ok(progressA.every(event => event.payload.document === winA.doc));
  assert.ok(progressEvents(winB, transferB).every(event => event.payload.document === winB.doc));
  assert.ok(progressEvents(winB, transferB).length > 0, 'window B receives its own progress');
  assert.deepEqual(progressEvents(winA, transferB), []);
  assert.deepEqual(progressEvents(winB, transferA), []);
  assert.equal(f.backend.prepareBodies.length, 1);
  assert.equal(f.backend.publisherUploads.length, 1);
  await f.waitTempEmpty();
});

test('a foreign window probing a pending confirmation does not shield it from a later hold change', async t => {
  const f = await createFixture(t, 'org');
  const winA = await f.openWindow('main');
  const winB = await f.openWindow('secondary');

  const started = await winA.call('plugin-publisher:start-installed', { instanceId: f.pluginInstanceId });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const prompt = await winA.prompts.wait('plugin-publisher:confirm', payload => typeof payload.requestId === 'string');
  const requestId = prompt.requestId as string;

  const probe = await winB.call('plugin-publisher:resolve-confirm', { requestId, confirmed: true });
  assert.deepEqual(probe.body.result, { handled: false });

  f.state.held = true;
  f.state.generation++;
  f.state.held = false;
  const answered = await winA.call('plugin-publisher:resolve-confirm', { requestId, confirmed: true });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.deepEqual(answered.body.result, { handled: false });
  const dismissed = await winA.prompts.wait('plugin-publisher:confirm', payload => payload.dismissed === requestId);
  assert.equal(dismissed.dismissed, requestId);
  await f.waitTempEmpty();
  assert.equal(f.backend.prepareBodies.length, 0);
  assert.equal(f.backend.publisherUploads.length, 0);
});
