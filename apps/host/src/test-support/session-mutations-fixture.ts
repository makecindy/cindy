import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostSessionReader } from '../agent/companion-assembly.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostAgentHandoffPending } from '../agent/handoff-pending.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from './cleanup.mjs';
import { createFakeMaker } from './input-queue-maker.mjs';
import { createHostAssemblyContext } from '../assembly/context.js';
import { requiresNativeOwnerEvent } from '../assembly/native-owner-events.js';
import { sessionMutations } from '../assembly/session-mutations.js';
import { hostAssemblySources } from '../assembly/wiring/index.js';
import { batchThreeSources, batchTwoSources, createSessionControlAdmission } from '../assembly/wiring/services.js';

export const compact = 'maker:compact-session';
const lifetime = 'internal:document-lifetime';
const entries = HOST_IPC_FAMILIES['session-mutations'];
export type Live = { capabilities: { manualCompact?: { supported: boolean } }; compactSession(instructions?: string, beforeDelivery?: () => Promise<void>): Promise<unknown> };

export async function fixture(context: TestContext, options: { productionReader?: boolean } = {}) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'session-mutations-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', 'global'), importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = { leaseCurrent: true };
  const forks = { calls: 0, before: undefined as undefined | (() => void | Promise<void>) };
  const maker = Object.assign(createFakeMaker(), {
    async forkSdkSession() {
      forks.calls++;
      await forks.before?.();
      return { newSdkSessionId: 'child-native-' + forks.calls, uuidMap: new Map<string, string>() };
    },
  });
  const rows = new Map<string, Record<string, unknown>>();
  const reads = { started: undefined as undefined | ((id: string) => void), pause: undefined as undefined | ((id: string) => Promise<void> | undefined) };
  const productionReader = options.productionReader ? createHostSessionReader(() => false) : undefined;
  const readSession = (id: string) => {
    reads.started?.(id);
    const read = (): Promise<unknown> => productionReader?.(id) ?? Promise.resolve({ id, status: 'active', agentKind: 'pi', model: 'stored-model', workingDir: root, ...rows.get(id) });
    const pause = reads.pause?.(id);
    return pause ? pause.then(read) : read();
  };
  const queue = createInputQueue({
    supportsScheduledDeviceAgent: true,
    getMaker: () => maker, getOwner: getCurrentDbClientSnapshot, statDirectory: async () => ({ isDirectory: () => true }),
    readSession,
    persistMessage: async () => {}, readAuthorizationHistory: async () => [], sent: () => {}, admitLocalRoute: async () => {},
    hub: { publish() {} },
  } as never);
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => queue.isHeldForDesktop());
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); db.db.close(); });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });
  t.after(() => queue.dispose());
  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  const original = createHostConfirmations({ current: () => state.leaseCurrent });
  t.after(original.close);
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent, profileHoldGeneration: () => queue.profileHoldGeneration() };
  const instanceId = 'original-host';
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId, admission: () => occupancy.admission,
    heldReason: () => queue.profileHoldReason(), maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const events = createEventHub();
  const refusal = () => queue.profileHoldReason();
  const notifier = createProfileHoldNotifier();
  const holdListeners = new Set<() => void>();
  const holds = { notify: notifier.notify, subscribe(listener: () => void) {
    const stop = notifier.subscribe(listener), handle = () => { holdListeners.delete(handle); stop(); };
    holdListeners.add(handle);
    return handle;
  } };
  const control = createSessionControlAdmission(occupancy.admission,
    () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated);
  t.after(() => control?.dispose());
  const created: string[] = [];
  const pendingHandoff = createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot,
    publish: event => events.publish(event), log: { warn: (message: string) => context.diagnostic(message) } as never });
  const services = { eventHub: events, hostWriteRefusal: refusal, runtime: { owner: owner.dataOwnerId },
    currentGateway: () => null, listProviders: async () => ({ providers: [] }), profileDir: profile, captureWave4: owners.capture,
    admission: occupancy.admission, taskWriteAdmission: authority, generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} }, inputQueue: queue, profileHolds: holds, ownerBoundary: {},
    interactionBroker: { pending: () => [] }, sessionControlAdmission: control, pendingHandoff,
    sessionDraftPorts: { emitSessionCreated: (id: string) => created.push(id) },
    agentGraph: { maker, contextRecovery: { resolveHandoffWindow: async () => null } },
    hostLog: { warn: (message: string) => context.diagnostic(message), info() {}, error() {}, debug() {} } };
  const source = { current: () => state.leaseCurrent, layout, idleMaintenance: () => null, sessionCreated() {} };
  const start = await owners.beginStartup();
  start({ ...source, rotate: async () => assert.fail(), im: { official: () => null },
    third: batchThreeSources(services as never, source as never), second: batchTwoSources(services as never, source as never) });
  t.after(owners.retire);
  const sources = hostAssemblySources(services as never);
  t.after(() => sources.sessionBranches?.close());
  const assembly = createHostAssemblyContext(sources);
  const mismatches: unknown[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ entries, instanceId, readOwnerStamp: readOwner,
    log: (record: { outcome: string }) => { if (record.outcome === 'result_mismatch') mismatches.push(record); },
    assertWritable: authority.assertWritable, bindings: sessionMutations.bind(assembly) });
  const token = randomUUID();
  const server = createHostServer({ token, instanceId, ipcRoute: route, events, requiresNativeOwnerEvent, isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner, connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, readOwner(), deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window() {
    const owner = readOwner();
    const doc = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': randomUUID(), 'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = (channel: string, body: object) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': doc, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]) },
      body: JSON.stringify({ ...body, owner }),
    });
    const device = () => route.handle({ channel: compact, caller: 'device', headers, body: { args: ['task'], owner } });
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent() {}, onState(s) { if (s.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return { ticket, post, device, call: (args: unknown[], channel = compact) => post(channel, { args, documentTicket: ticket }),
      retire: () => post(lifetime, { operation: 'retire', ticket }) };
  }
  async function live(id: string) {
    const session = await maker.createSession({ id, agentKind: 'pi', model: 'stored-model', workingDir: root }) as unknown as Live;
    session.capabilities.manualCompact = { supported: true };
    return session;
  }
  async function seed(id = 'source', agentKind = 'pi', directory = id) {
    const workingDir = path.join(root, 'work-' + directory);
    await mkdir(workingDir, { recursive: true });
    const stored = normalizeWorkingDirForStorage(workingDir)!;
    await client.drizzle.insert(sessions).values({ id, title: 'Source', workingDir: stored, agentKind, sdkSessionId: id + '-native',
      model: 'fixture-model', providerId: 'fixture-provider', status: 'active', createdAt: 1, updatedAt: 1 }).run();
    await client.drizzle.insert(messages).values([
      { id: id + '-q', clientId: id + '-q', sessionId: id, role: 'user', content: '"question"', createdAt: 1 },
      { id: id + '-a', clientId: id + '-reply', sessionId: id, role: 'assistant', content: '"answer"', createdAt: 2 },
    ]).run();
    return stored;
  }
  const children = () => client.drizzle.select({ id: sessions.id, parent: sessions.parentSessionId, workingDir: sessions.workingDir,
    projectDir: sessions.projectDir, sdk: sessions.sdkSessionId }).from(sessions).all()
    .filter(row => row.parent !== null && row.parent !== undefined);
  return { t, state, window, live, queue, maker, forks, seed, children, created, holds, holdListeners: () => holdListeners.size,
    control: control!, client, profile, root, rows, reads };
}

export async function body(response: Response) {
  const text = await response.text();
  return { status: response.status, ...JSON.parse(text) as { result?: unknown; error?: { code?: string } } };
}
