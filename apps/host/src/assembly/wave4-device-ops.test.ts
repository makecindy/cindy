import '../loaders/test-home.mjs';
import { AppShortcutStore, APP_SHORTCUTS_FILE_NAME } from '../../../desktop/src/main/app-shortcuts/AppShortcutStore.js';
import { BrowserBackendController } from '../../../desktop/src/main/mcp-integrations/browser-backend/controller.js';
import { createBrowserBackendSettingsStore } from '../../../desktop/src/main/browser-backend-settings-store.js';
import { fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createFileCallerCapture, currentFileDocument } from '../../../desktop/src/main/cindy-files/localFileActionsCore.js';
import { answerCindyFileWindow, installCindyFileWindow, invokeCindyFileWindow } from '../../../desktop/src/main/cindy-files/cindyFileWindowCore.js';
import { createPendingCindyInstallQueue } from '../../../desktop/src/main/cindy-brain/openFileInstallCore.js';
import sync, { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import JSZip from 'jszip';
import { WebSocket } from 'ws';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { createPlatformClientBridge } from '../platform/client-bridge.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_ROUTE_DOCUMENT_POLICY, HOST_IPC_ROUTE_ENTRIES } from '@cindy/maker-shared/host-ipc-native-internal';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_ENTRIES, HOST_IPC_FAMILIES, hostIpcFingerprint, SETUP_HOST_EXECUTION_CHANNEL,
} from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { isCindySkillEnabled, setCindySkillEnabled } from '../../../desktop/src/main/skillhub/activationPreferences.js';
import { tryAcquireSkillInstallLock } from '../../../desktop/src/main/skillhub/installLock.js';
import { builtInSkillDescriptors, prepareBuiltInSkills } from '../../../desktop/src/main/maker-host/built-in-skills.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { readProfileSettings } from '../profile-settings.mjs';
import { createLspSettingsOwner } from '../../../desktop/src/main/maker-host/lspSettingsOwnerCore.js';
import { createSessionControlAdmission, batchTwoSources } from './wiring/services.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';

import {
  SETUP_SNAPSHOT_CHANNEL, SETUP_TRANSFER_CHANNEL, type SetupSnapshotSettingsGroup, type SetupSnapshotSkill,
} from '@cindy/device-link';
import { SKILLHUB_LOCAL_STATE_CHANGED } from '@cindy/maker-shared/host-channel-contract';
import { attachNativeInternalBindings, nativeInternalRoute } from './native-internal-ipc.js';
import { createSetupHostApplyPort } from '../../../desktop/src/main/setup-migration/setupHostApplyPort.js';
import { resolveAttachedServiceProfile } from '../../../desktop/src/main/attachedClientDataCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createSetupApplyFence, readSetupWriter } from '../../../desktop/src/main/setup-migration/setupApplyWriterCore.js';
import {
  setupLocalSkillImporter, setupSkillEnabledSetter, setupSkillLookup,
  setupTransferClient,
} from '../../../desktop/src/main/setup-migration/setupLocalSkillPortsCore.js';
import { registryService } from '../../../desktop/src/main/skillhub/registry/index.js';
import { importLocalSkill, inspectLocalSkill } from '../../../desktop/src/main/skillhub/importLocalSkill.js';
import { getSkillInstallLockOwner } from '../../../desktop/src/main/skillhub/installLock.js';
import { scanAllSkills } from '../../../desktop/src/main/skillhub/scanner.js';
import { reconcileHostSkillProjectionOwner } from '../agent/skill-projection-owner.js';
import type { SetupWriter } from '../../../desktop/src/main/setup-migration/setupExecutionCore.js';
import { snapshot } from '../../../desktop/src/main/setup-migration/__tests__/fixtures.js';
import { createSetupTransferSource, requestSetupTransfer } from '../../../desktop/src/main/setup-migration/transfer.js';
import { pack as packSkillZip } from '../../../desktop/src/main/skillhub/zipPacker.js';
import {
  createOverrideSettingsFile, isPreservingUnreadableSettingsFilesByDefault, portableOverrideSettings, type PortableOverrideSettings,
} from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { providerOrderPortableSettings } from '../../../desktop/src/main/maker-host/provider-order-store.js';
import { goalPortableSettings } from '../../../desktop/src/main/maker-host/goal-settings-store.js';
import { providerFastPolicyPortableSettings } from '../../../desktop/src/main/maker-host/provider-fast-policy-store.js';
import { sharedGlobalSkillsPortableSettings } from '../../../desktop/src/main/maker-host/shared-global-skills-settings.js';
import { pluginConcurrencyPortableSettings } from '../../../desktop/src/main/cindy-brain/cindyPrefsStore.js';
import { isSetupHostV8SettingsKey } from '../../../desktop/src/main/setup-migration/setupWindowHandoffCore.js';
import { hostSetupV8SettingsGroups } from './setup-settings-groups.js';
import { createSilentEncryptedRetryStore } from '../../../desktop/src/main/maker-host/silentEncryptedRetryCore.js';
import { getMemorySettingsStore, LEGACY_MAKER_MIGRATION_KEY } from '../../../desktop/src/main/maker-host/memory-settings-store.js';
import { createSilentStopAutoResumeSettingsFile } from '../../../desktop/src/main/maker-host/silentStopAutoResumeSettingsCore.js';
import { createCollaborationPortableSettings } from '../../../desktop/src/main/maker-ipc/collaborationSettingsCore.js';
import { createSetupMigrationService } from '../../../desktop/src/main/setup-migration/service.js';
import { answerSetupWindow, dispatchSetupApply, installSetupHostApply, installSetupWindow, invokeSetupWindow } from '../../../desktop/src/main/setup-migration/setupWindowCore.js';
import { setupMigrationStateStore } from '../agent/m10/deviceSetupMigration.js';
import { createSetupHostExecution, hostSetupExecutionSources, type SetupHostTransferPorts } from './setup-host-execution.js';
import { evaluateGhostInstallConsent } from '../../../desktop/src/shared/ghostInstallConsent.js';
import { setupGhostFacts } from '../agent/wave4/setupPluginsCore.js';
import type { GhostManifest, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { createSetupMarketSkillInstall, type SetupSkillNetwork } from '../agent/wave4/setupSkillInstallCore.js';
import type { SharedWiringServices } from './wiring/services.js';

const guide = 'setup-migration:first-run-guide';
const preview = 'setup-migration:preview';
const prepare = 'maker:android:prepare-adb';
const adbPath = 'maker:android:set-adb-path';
const select = 'maker:android:set-default-device';
const status = 'maker:android:status';
const sources = 'setup-migration:sources';
const dismiss = 'setup-migration:dismiss';
const reset = 'task-export-directory:reset';
const taskCopy = 'task-copy:request';
const taskManagement = 'task-management:request';
const entries = HOST_IPC_FAMILIES['wave4-device-ops'];

type FixtureOptions = {
  hostExecution?: boolean;
  services?(services: Record<string, unknown>): void;
  second?(second: ReturnType<typeof batchTwoSources>): void;
};

async function fixture(context: TestContext, options: FixtureOptions = {}) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-device-ops-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'previous');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(importSource);
  const state = { held: false, generation: 0, cutover: true, pending: false,
    beforeSend: async () => {}, onProbe: (_command: string, _action: string) => {},
    onDirectory: async () => {}, downloads: 0, probes: 0, reads: 0, transportId: '5' };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.cutover); },
    verifyRetirement: async directory => ({
      profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureUserDataDir(profile);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  switchOwner('synthetic-a');
  t.after(() => switchOwner(null));
  const owner = getActiveDataOwnerPushStamp();
  const account = ownerScopedUserDataPath();
  await fs.mkdir(account, { recursive: true });
  const raw = new Database(path.join(account, 'fixture.sqlite'));
  t.after(() => raw.close());
  const client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw, { schema }) });
  setCurrentDbClient(client, owner.dataOwnerId!);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  const profileHoldGeneration = () => state.generation;
  const isOwnerBoundaryPending = () => state.pending;
  const assertWritable = () => { lease.assertCurrent(); };
  const authority = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending, assertWritable, profileHoldGeneration };
  const current = () => getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration && !state.pending;
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: 'device-host', admission: () => lease,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, original) => confirmations.captureDocument(req, getActiveDataOwnerPushStamp, original),
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current }));
  const eventHub = createEventHub();
  const services = {
    eventHub, account: { realm: 'global' }, layout: { configDir: root },
    captureWave4: owners.capture, currentDeviceId: 'self',
    runtime: { state: 'ready', owner: owner.dataOwnerId }, profileDir: profile, admission: lease,
    taskWriteAdmission: authority,
    assertHostIpcWritable: assertWritable, inputQueue: { profileHoldGeneration },
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, hostLog: { warn() {} },
    generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {},
  };
  const session = {
    viewerRequests: [] as unknown[], viewer: false, viewerCalls: 0, epoch: 1, plans: 0, actions: [] as string[], onRead: async () => {},
    transfer: undefined as undefined | ((request: unknown) => Promise<unknown>),
    value: snapshot({ skills: [{ name: 'sample', version: '1', enabled: true, catalogScope: 'market', origin: 'installed' }] }),
  };
  const link = {
    listCompanionDevices: () => second.setup.listCompanionDevices(),
    captureRemoteAgentAccess(peer: string, read: boolean) {
      assert.equal(peer, 'peer');
      if (!session.viewer) assert.equal(read, true);
      const epoch = session.epoch;
      const verify = () => { if (epoch !== session.epoch) throw Error('peer replaced'); };
      return Object.assign(verify, { assertDeliveryCurrent: verify });
    },
    async invokeRemoteWorker(id: string, channel: string, args: unknown[], before: () => void, fresh: boolean, setupWindow?: AbortSignal) {
      assert.equal(id, 'peer');
      assert.equal(fresh, true);
      if (channel === SETUP_TRANSFER_CHANNEL) {
        assert.ok(setupWindow instanceof AbortSignal, 'transfer requests use the setup window readiness guard');
      }
      if (session.viewer) {
        assert.equal(channel, 'device-link:remote-desktop:v1');
        before();
        session.viewerCalls++;
        session.viewerRequests.push(args[0]);
        await session.onRead();
        return { ok: true, result: (args[0] as { op: string }).op === 'start' ? { lease: 'held-lease' } : args[0] };
      }
      if (channel === SETUP_TRANSFER_CHANNEL && session.transfer) {
        before();
        return session.transfer(args[0]);
      }
      assert.equal(channel, SETUP_SNAPSHOT_CHANNEL);
      before();
      const { action } = args[0] as { action: string };
      session.actions.push(action);
      if (action === 'caps') return { ok: true, result: { setupSnapshot: 1 } };
      await session.onRead();
      return { ok: true, result: session.value };
    },
  };
  options.services?.(services);
  const second = batchTwoSources(services as unknown as Parameters<typeof batchTwoSources>[0], {
    current, appPath: root, setupLink: () => link,
    async listCompanionDevices() {
      state.reads++;
      await state.onDirectory();
      const desktop = { deviceId: 'peer', name: 'Other', platform: 'darwin', online: true,
        isSelf: false, remoteControlEnabled: true, controlEnabled: true, lastSeenAt: null };
      return [desktop, { ...desktop, deviceId: 'self' }, { ...desktop, deviceId: 'mobile', platform: 'android' },
        { ...desktop, deviceId: 'idle', online: false }];
    },
  } as unknown as Parameters<typeof batchTwoSources>[1]);
  const executable = process.platform === 'win32' ? 'adb.exe' : 'adb';
  second.android.outboundFetch = async (_url, _init, authorize) => {
    authorize?.();
    state.downloads++;
    const zip = new JSZip().file('platform-tools/' + executable, 'isolated');
    return new Response(await zip.generateAsync({ type: 'arraybuffer' }));
  };
  second.android.probe = async (command, args) => {
    state.probes++;
    state.onProbe(command, args[0]);
    const valid = command.startsWith(profile + path.sep) && await fs.readFile(command, 'utf8').catch(() => '') === 'isolated';
    const stdout = valid ? args[0] === 'version' ? 'Android Debug Bridge version 1.0.41'
      : 'List of devices attached\nphone device transport_id:' + state.transportId + '\n' : '';
    return { stdout, stdoutBuffer: Buffer.from(stdout), stderr: '', exitCode: valid ? 0 : 1 };
  };
  options.second?.(second);
  (await owners.beginStartup())({ current, second, rotate: async () => assert.fail(), im: { official: () => null } });
  t.after(owners.retire);
  const ctx = createHostAssemblyContext(hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]));
  const family = HOST_FAMILY_ASSEMBLY.find(item => item.family === 'wave4-device-ops')!;
  const bindings = assembleHostFamilies([family], ctx)[family.family];
  const routeDeps = { instanceId: 'device-host', bindings, assertWritable, captureReplyScope: createHostReplyScopes(ctx),
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending };
  const route = createHostIpcRoute(options.hostExecution
    ? { ...routeDeps, ...nativeInternalRoute({ bindings: attachNativeInternalBindings(bindings, [family], ctx) }),
      unsupported: [...HOST_IPC_ENTRIES, { channel: 'ghosts:live-screen-view:resolve' }, { channel: 'remote-desktop:host-service' }].map(item => item.channel).filter(channel => !Object.hasOwn(bindings, channel)) }
    : { ...routeDeps, entries });
  const routeEntries = options.hostExecution ? HOST_IPC_ROUTE_ENTRIES : entries;

  const token = randomUUID();
  const control = 'internal:document-lifetime';
  const transport = { remote: false, abort: false, writes: 0 };
  const bridge = createPlatformClientBridge({ ownerId: owner.dataOwnerId!, assertCurrent() {
    if (!current()) throw Error('Retired owner');
  } });
  const server = createHostServer({ instanceId: 'device-host', token, events: eventHub,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    platformClient: () => bridge,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, owner, deliver) });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      if (request.channel === dismiss) transport.writes++;
      const invoke = () => route.handle(transport.abort ? { ...request, signal: AbortSignal.abort() } : request);
      const response = await (transport.remote
        ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: request.channel }, invoke) : invoke());
      if (!response.prepareReply || request.channel === control) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => { await state.beforeSend(); return finalize; } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  t.after(() => { confirmations.close(); server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  async function open() {
    const doc = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'device-host', 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
    t.after(() => stream.stop());
    await ready.promise;
    const post = async (channel: string, body: object, native = true) => {
      const entry = routeEntries.find(item => item.channel === channel);
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
          ...(!native && { origin: 'https://example.invalid' }), ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) },
        body: JSON.stringify({ ...body, owner }),
      });
      return { status: response.status, body: await response.json() };
    };
    const opened = await post(control, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result;
    return {
      doc, connection: headers['x-cindy-model-connection'],
      web: () => post(dismiss, { args: [{ kind: 'checklist' }], documentTicket: ticket }, false),
      invoke: (name: string, ...args: unknown[]) => post(name, { args, documentTicket: ticket }),
      noStream: () => { headers['x-cindy-model-connection'] = randomUUID(); },
      retire: () => post(control, { operation: 'retire', ticket }),
    };
  }
  const hold = () => { state.held = true; ++state.generation; };
  return { after: t.after, bridge, root, session, account, state, open, hold, profile, release: occupancy.release, switchOwner, transport, owners, services, owner, url, token,
    file: path.join(profile, executable), settings: path.join(profile, 'android-automation-settings.json'),
    migration: path.join(account, 'setup-migration-state.json'), directory: path.join(account, 'task-export-settings.json') };
}

async function read(file: string) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function absent(file: string) {
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
}

async function ok(reply: Promise<{ status: number; body: any }>) {
  const response = await reply;
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.result;
}

async function rejected(reply: Promise<{ status: number; body: any }>) {
  const response = await reply;
  assert.notEqual(response.status, 200);
  assert.equal(response.body.result, undefined);
}

test('ADB preparation publishes validated tools and discovery stays with its original window', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  const ready = await ok(a.invoke(prepare));
  assert.equal(ready.ready, true);
  assert.equal(ready.source, 'prepared');
  assert.equal(await fs.readFile(ready.path, 'utf8'), 'isolated');
  assert.equal(f.state.downloads, 1);
  await fs.writeFile(f.file, 'isolated', { mode: 0o755 });
  const config = await ok(a.invoke(adbPath, { adbPathOverride: f.file }));
  assert.equal(config.value.adbPathOverride, f.file);
  assert.equal((await read(f.settings)).adbPathOverride, f.file);
  const found = await ok(a.invoke(status));
  assert.equal(found.devices[0].device_serial, 'phone');
  assert.equal(found.adb_path, f.file);
  const selection = { defaultDeviceSerial: 'phone' };
  await rejected(b.invoke(select, selection));
  f.state.transportId = '6';
  await rejected(a.invoke(select, selection));
  assert.equal((await read(f.settings)).defaultDeviceSerial ?? null, null);
  await ok(a.invoke(status));
  const selected = await ok(a.invoke(select, selection));
  assert.equal(selected.value.defaultDeviceSerial, 'phone');
  assert.equal((await read(f.settings)).defaultDeviceSerial, 'phone');
});

test('migration directory filters self and mobile, dismissal and export reset change only original files', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const result = await ok(a.invoke(sources));
  assert.deepEqual(result, [
    { deviceId: 'peer', name: 'Other', platform: 'darwin', online: true, lastSeenAt: null },
    { deviceId: 'idle', name: 'Other', platform: 'darwin', online: false, lastSeenAt: null, unavailable: 'offline' },
  ]);
  assert.equal(f.state.reads, 1);
  await absent(f.migration);
  const lastRun = { sourceName: 'Other', finishedAt: 5, checklist: [{ id: 'p', label: 'Review', kind: 'plugin-manual' }] };
  await fs.writeFile(f.migration, JSON.stringify({ lastRun, pendingMigrationOffer: true }));
  await rejected(a.invoke(dismiss, { kind: 'checklist-item' }));
  assert.deepEqual(await ok(a.invoke(dismiss, { kind: 'pending-offer' })), { lastRun });
  await ok(a.invoke(dismiss, { kind: 'checklist-item', id: 'p' }));
  assert.equal((await read(f.migration)).lastRun.checklist[0].done, true);
  assert.deepEqual(await ok(a.invoke(dismiss, { kind: 'checklist' })), { lastRun: null });
  assert.equal((await read(f.migration)).suggestionDismissed, true);
  await fs.writeFile(f.directory, '{}');
  assert.deepEqual(await ok(a.invoke(reset)), { path: null, exists: false, unreadable: false });
  await absent(f.directory);
});

test('native-only device actions reject browser, missing stream, Device Link, abort and retirement', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  await rejected(a.web());
  a.noStream();
  await rejected(a.invoke(dismiss, { kind: 'checklist' }));
  f.transport.remote = true;
  await rejected(b.invoke(prepare));
  await rejected(b.invoke(sources));
  await rejected(b.invoke(dismiss, { kind: 'checklist' }));
  f.transport.remote = false;
  f.transport.abort = true;
  await rejected(b.invoke(dismiss, { kind: 'checklist' }));
  f.transport.abort = false;
  await ok(b.retire());
  await rejected(b.invoke(dismiss, { kind: 'checklist' }));
  await absent(f.migration);
  assert.equal(f.state.probes + f.state.downloads + f.state.reads, 0);
});

test('hold prevents all five writes and dispatches no Android commands', async t => {
  const f = await fixture(t);
  const a = await f.open();
  await fs.writeFile(f.directory, '{}');
  await fs.writeFile(f.file, 'isolated', { mode: 0o755 });
  f.hold();
  await rejected(a.invoke(prepare));
  await rejected(a.invoke(adbPath, { adbPathOverride: f.file }));
  await rejected(a.invoke(select, { defaultDeviceSerial: null }));
  await rejected(a.invoke(dismiss, { kind: 'checklist' }));
  await rejected(a.invoke(reset));
  await absent(f.settings);
  await absent(f.migration);
  assert.equal(await fs.readFile(f.directory, 'utf8'), '{}');
  assert.equal(f.state.probes + f.state.downloads, 0);
});

test('a hold cycle during tool validation prevents installation and cleans the stage', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.state.onProbe = file => {
    if (!file.includes('.adb-install-')) return;
    f.hold();
    f.state.held = false;
  };
  await rejected(a.invoke(prepare));
  assert.equal(f.state.generation, 1);
  assert.deepEqual(await fs.readdir(path.join(f.profile, 'android-platform-tools')), []);
});

test('revoking the device during final enumeration preserves Android settings', async t => {
  const f = await fixture(t);
  const a = await f.open();
  await fs.writeFile(f.file, 'isolated', { mode: 0o755 });
  await ok(a.invoke(adbPath, { adbPathOverride: f.file }));
  await ok(a.invoke(status));
  const before = await fs.readFile(f.settings);
  f.state.onProbe = (_, action) => {
    if (action === 'devices') f.services.currentDeviceId = 'replacement';
  };
  await rejected(a.invoke(select, { defaultDeviceSerial: 'phone' }));
  assert.equal(f.services.currentDeviceId, 'replacement');
  assert.deepEqual(await fs.readFile(f.settings), before);
});

test('navigation during directory lookup returns no companion data', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  f.state.onDirectory = async () => { await ok(a.retire()); };
  await rejected(a.invoke(sources));
  assert.equal(f.state.reads, 1);
  f.state.onDirectory = async () => {};
  assert.equal((await ok(b.invoke(sources))).length, 2);
});

for (const boundary of ['hold', 'navigation', 'account', 'generation', 'release', 'device', 'retirement']) {
  test('a committed dismissal is delivered to its original owner across ' + boundary, async t => {
    const f = await fixture(t);
    const a = await f.open();
    let reached = false;
    f.state.beforeSend = async () => {
      reached = true;
      if (boundary === 'hold') f.hold();
      if (boundary === 'navigation') await ok(a.retire());
      if (boundary === 'account' || boundary === 'generation') f.switchOwner('synthetic-b');
      if (boundary === 'generation') f.switchOwner('synthetic-a');
      if (boundary === 'release') f.release();
      if (boundary === 'device') f.services.currentDeviceId = 'new';
      if (boundary === 'retirement') await f.owners.retire();
    };
    const reply = a.invoke(dismiss, { kind: 'checklist' });
    if (boundary === 'hold') assert.deepEqual(await ok(reply), { lastRun: null });
    else await rejected(reply);
    assert.ok(reached);
    assert.equal(f.transport.writes, 1);
    assert.equal((await read(f.migration)).suggestionDismissed, true);
  });
}

test('Android and export receipts survive only a post-commit hold', async t => {
  const f = await fixture(t);
  const a = await f.open();
  await fs.writeFile(f.directory, '{}');
  f.state.beforeSend = async () => { f.hold(); };
  const installed = await ok(a.invoke(prepare));
  assert.equal(await fs.readFile(installed.path, 'utf8'), 'isolated');
  assert.ok(f.state.held);
  f.state.held = false;
  const saved = await ok(a.invoke(adbPath, { adbPathOverride: installed.path }));
  assert.equal(saved.value.adbPathOverride, installed.path);
  assert.ok(f.state.held);
  f.state.held = false;
  const cleared = await ok(a.invoke(reset));
  assert.equal(cleared.path, null);
  assert.ok(f.state.held);
  await absent(f.directory);
});

test('native proxy does not replay a committed dismissal after losing the response', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const stream = { id: a.connection, instance: 'device-host', owner: f.owner, signal: new AbortController().signal };
  let dropped = 0;
  const proxy = createHostIpcProxy({
    baseUrl: f.url, token: f.token, instanceId: stream.instance, modelConnection: () => stream,
    readOwner: () => ({ ...f.owner, canEnterApp: true }), applyAuthState() { assert.fail(); },
    async fetch(url, init) {
      const request = new URL(String(url));
      assert.equal(request.origin, f.url);
      const response = await fetch(url, init);
      if (decodeURIComponent(request.pathname).endsWith('/' + dismiss) && response.ok) {
        await response.json();
        dropped++;
        throw new TypeError('lost receipt');
      }
      return response;
    },
  });
  const entry = entries.find(item => item.channel === dismiss)!;
  await assert.rejects(proxy.invoke(entry, [{ kind: 'checklist' }], {
    id: randomUUID(), signal: new AbortController().signal,
  }), { code: 'RESULT_UNKNOWN' });
  assert.equal(dropped, 1);
  assert.equal(f.transport.writes, 1);
  assert.equal((await read(f.migration)).suggestionDismissed, true);
});

test('task-management:request handles read, update, protect, reset and blocks wrong owner or hold over HTTP', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const stamp = { ownerId: f.owner.dataOwnerId!, ownerGeneration: f.owner.ownerGeneration };

  assert.deepEqual(await ok(a.invoke(taskManagement, { operation: 'read' })), { enabled: true, days: 7 });
  assert.deepEqual(await ok(a.invoke(taskManagement, {
    operation: 'update',
    owner: stamp,
    patch: { enabled: false, days: 12 },
  })), { enabled: false, days: 12 });
  assert.equal(await ok(a.invoke(taskManagement, {
    operation: 'protect',
    value: { ...stamp, viewed: ['task-1'], drafts: [] },
  })), undefined);
  await rejected(a.invoke(taskManagement, {
    operation: 'reset',
    owner: { ownerId: 'wrong-owner', ownerGeneration: stamp.ownerGeneration },
  }));
  f.hold();
  await rejected(a.invoke(taskManagement, { operation: 'read' }));
  await rejected(a.invoke(taskManagement, { operation: 'reset', owner: stamp }));
  f.state.held = false;
  assert.deepEqual(await ok(a.invoke(taskManagement, { operation: 'reset', owner: stamp })), { enabled: true, days: 7 });

  const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow);
    const sample = slow.first.find(ms => ms > 0);
    assert.ok(sample);
    t.diagnostic('seed=' + slow.seed + ' positive_ms=' + sample);
  }
});

type SetupTransferPort = ReturnType<Parameters<typeof createSetupMigrationService>[0]['transfer']>;

async function setupWindows(t: TestContext, port: Partial<Pick<SetupTransferPort, 'transfer' | 'importLocalSkill'>> = {}) {
  const f = await fixture(t, { second(second) { second.setupPreviewSkills = async () => new Map(); } });
  const client = new WebSocket(f.url.replace('http:', 'ws:') + '/control/platform/socket', {
    headers: { authorization: 'Bearer ' + f.token, 'x-cindy-host-instance': 'device-host' },
  });
  const rpc = createHostPlatformRpc(client, {
    assertCurrent() {},
    async execute(op: unknown, signal: AbortSignal) {
      const request = op as Record<string, unknown>;
      if (request.method === 'identity') return { pid: process.pid, id: 'setup-window', protocol: 1 };
      if (request.method === 'ready') return true;
      assert.equal(request.method, 'setup.window');
      if (request.action === 'plan') f.session.plans++;
      return answerSetupWindow(request, signal);
    },
  });
  const disconnect = () => { rpc.close(); f.bridge.close(); };
  f.after(disconnect);
  await f.bridge.call({ method: 'ready' });
  const store = setupMigrationStateStore(f.account);
  const original = () => getActiveDataOwnerPushStamp().dataOwnerId;
  const unused = (): never => assert.fail('Unexpected migration effect');
  const state = {
    writes: [] as string[], progress: [] as string[], recent: true, now: 100,
    beforeWrite: async () => {}, beforeLookup: async () => {}, lost: false, generation: 1, accountGeneration: 5, switching: false,
    windowOwner: undefined as (() => string | null) | undefined, beforeLooksNew: async () => {},
    writer: undefined as SetupWriter | undefined, installed: new Set<string>(), checks: 0, plansReady: false, afterCheck: async () => {},
  };
  const settingsPath = path.join(f.account, 'portable.json');
  const openSettings = () => createOverrideSettingsFile({
    filePath: () => settingsPath,
    label: 'setup-readback',
    defaults: { limit: 1 },
    normalize: raw => ({ limit: (raw as { limit: number }).limit }),
    log: { info() {}, warn() {} },
  });
  const settings = portableOverrideSettings(openSettings());
  const layoutPath = path.join(f.account, 'layout.json');
  const openLayout = () => createOverrideSettingsFile({
    filePath: () => layoutPath,
    label: 'setup-layout',
    defaults: { width: 1, theme: 'light' },
    normalize: raw => ({ width: (raw as { width: number }).width, theme: (raw as { theme: string }).theme }),
    log: { info() {}, warn() {} },
  });
  const layoutFile = openLayout();
  const layout = portableOverrideSettings(layoutFile);
  const createService = () => createSetupMigrationService({
    platform: 'darwin', now: () => state.now, ownerKey: original, hostClient: true,
    executionRoot: () => f.account,
    targetGhosts: () => [], catalog: async () => new Map(), marketNames: async () => new Set(),
    localSkills: async () => new Map(), providerIds: async () => new Set(), mcpIds: async () => new Set(),
    builtinTools: async () => new Map(), builtinKeys: () => new Set(), sshHostIds: unused,
    access: () => ({ remoteControlEnabled: false, keepAwake: false }),
    looksNew: async () => { await state.beforeLooksNew(); return state.recent; }, legacyMigrated: () => false, checklistItemDone: () => false,
    listDevices: unused, invokeRemote: unused, settingsGroups: [{ id: 'collaboration', settings }, { id: 'layout', settings: layout }],
    readState: () => store.readStrict(), writeState: unused,
    updateState: (edit, check, publishLocked) => store.updateAtomic(({ value }) => edit(value),
      { assertWritable: check, preserveDefaults: true, publishLocked }),
    source: {
      platform: 'darwin', now: Date.now, settingsGroups: [], readRendererPrefs: unused, readPlugins: unused,
      pluginSetupReady: unused, readMarketSources: unused, readSkills: unused, readMcpServers: unused,
      readProviders: unused, isUserProvider: unused, readBuiltinToolOverrides: unused, readAccess: unused,
      readHints: unused, readSshHosts: unused,
    },
    transfer: () => ({
      transfer: port.transfer ?? unused, createProvider: unused, createMcpServer: unused, hasBuiltinKey: unused, storeBuiltinKey: unused,
      pluginInstanceKey: unused, storePluginSecrets: unused, generateSshKey: unused, addSshHost: unused,
      importLocalSkill: port.importLocalSkill,
    }),
    apply: {
      marketNames: unused, addMarketSource: unused, pluginDetail: unused, installPlugin: unused,
      findGhost: () => null, setPluginEnabled: unused, setSkillEnabled: unused, pluginSetupMissing: unused,
      async findSkill(name) {
        await state.beforeLookup();
        return state.installed.has(name) ? { absolutePath: path.join(f.account, name),
          version: '1', catalogScope: 'market', enabled: true } : null;
      },
      async installSkill(name, _scope, writer) {
        state.writer = writer;
        await state.beforeWrite();
        state.writes.push(name);
        return { absolutePath: path.join(f.account, name) };
      },
    },
  });
  let service = createService();
  const bind = () => installSetupWindow({
    service, owner: () => state.windowOwner ? state.windowOwner() : original(),
    accountState: () => ({ generation: state.accountGeneration, boundaryPending: state.switching }),
    capture(sender) {
      const generation = state.generation;
      const check = () => assert.equal(state.generation, generation);
      return { senderId: sender.id, document: sender, generation, assertCurrent: check, assertDelivery: check };
    },
  });
  bind();
  const restart = () => { service = createService(); bind(); };
  async function window(id: number) {
    const api = await f.open();
    const controller = new AbortController();
    const frame = { isDestroyed: () => false, detached: false, parent: null };
    const event = { sender: { id, mainFrame: frame, isDestroyed: () => false }, senderFrame: frame } as unknown as Parameters<typeof invokeSetupWindow>[0];
    async function viaProxy(name: string, ...args: unknown[]) {
      const stream = { id: api.connection, instance: 'device-host', owner: f.owner, signal: controller.signal };
      const proxy = createHostIpcProxy({
        baseUrl: f.url, token: f.token, instanceId: stream.instance, modelConnection: () => stream,
        readOwner: () => ({ ...f.owner, canEnterApp: true }), applyAuthState() { assert.fail(); },
      });
      const doc = { id: randomUUID(), signal: controller.signal };
      const entry = entries.find(item => item.channel === name)!;
      return invokeSetupWindow(event, doc, name, args, intent => proxy.invoke(entry, [intent], doc));
    }
    async function invoke(name: string, ...args: unknown[]) {
      return invokeSetupWindow(event, { id: api.doc, signal: controller.signal }, name, args, async payload => {
        state.plansReady ||= !!(payload as { consume?: string }).consume;
        const response = await api.invoke(name, payload);
        if (response.status !== 200) throw Error(JSON.stringify(response.body));
        if (name === preview && state.plansReady && (payload as { ticket?: string }).ticket) {
          ++state.checks;
          await state.afterCheck();
        }
        if (state.lost) throw Error('Lost receipt');
        return response.body.result;
      });
    }
    return { api, viaProxy, invoke, controller,
      async plan() {
        const plan = await invoke(preview, 'peer') as import('../../../desktop/src/shared/setupMigration.js').SetupMigrationPlan;
        assert.deepEqual(plan.skills.map(item => item.key), ['skill:sample']);
        return { planId: plan.planId, keys: ['skill:sample'], approvedPluginKeys: [] };
      },
      apply: (request: unknown) => service.applyWindowRequest(request, id, unused, () => state.progress.push(api.doc)),
    };
  }
  return { ...f, restart, openSettings, settings, settingsPath, openLayout, layoutFile, layoutPath, ledger: path.join(f.account, 'setup-migration-apply.json'), disconnect, a: await window(1), b: await window(2), effects: state };
}

test('setup guide through the Host refuses a window request made before the account generation moved', async t => {
  const f = await setupWindows(t);
  const stale = await f.a.viaProxy(guide, { dataOwnerGeneration: 4 }) as { show: boolean };
  assert.equal(stale.show, false);
});

test('setup guide through the Host accepts a window request for the current account generation', async t => {
  const f = await setupWindows(t);
  assert.equal((await f.a.viaProxy(guide, { dataOwnerGeneration: 5 }) as { show: boolean }).show, true);
});

test('setup guide through the Host refuses a window request made while the account is switching', async t => {
  const f = await setupWindows(t);
  f.effects.switching = true;
  f.effects.windowOwner = () => null;
  assert.deepEqual(await f.a.viaProxy(guide, { dataOwnerGeneration: 5 }), { show: false, migration: false, legacyMigrated: false });
  await absent(f.migration);
});

for (const [side, moment] of [
  ['Host', 'before the last window check'],
  ['Host', 'while other computers are being read'],
  ['window', 'before the last window check'],
] as const) {
  test('setup guide drops a request when the ' + side + ' account changes ' + moment, async t => {
    const f = await setupWindows(t);
    f.effects.windowOwner = () => 'synthetic-a:' + f.effects.accountGeneration;
    let changed = false;
    const change = async () => {
      changed = true;
      if (side === 'Host') f.switchOwner('synthetic-b');
      else ++f.effects.accountGeneration;
    };
    if (moment === 'before the last window check') f.effects.beforeLooksNew = change;
    else f.session.onRead = change;
    await assert.rejects(f.a.invoke(guide, { dataOwnerGeneration: 5 }));
    assert.equal(changed, true);
    await absent(f.migration);
  });
}

test('setup guide drops a request when only the Host account generation moves while other computers are being read', async t => {
  const f = await setupWindows(t);
  const before = getActiveDataOwnerPushStamp();
  f.effects.windowOwner = () => 'synthetic-a';
  f.session.onRead = async () => { f.switchOwner('synthetic-a'); };
  await assert.rejects(f.a.invoke(guide, { dataOwnerGeneration: 5 }));
  assert.equal(getActiveDataOwnerPushStamp().dataOwnerId, before.dataOwnerId);
  assert.ok(getActiveDataOwnerPushStamp().ownerGeneration > before.ownerGeneration);
  await absent(f.migration);
});

test('setup guide through the Host answers an older window that sends no account generation as before', async t => {
  const f = await setupWindows(t);
  assert.equal((await f.a.viaProxy(guide) as { show: boolean }).show, true);
  assert.equal((await f.a.viaProxy(guide, { recheck: true }) as { show: boolean }).show, true);
});

test('task-copy:request answers its original window over HTTP with typed migration refusals and stays closed to Device Link', async t => {
  const f = await fixture(t, { services(services) {
    Object.assign(services, { agentGraph: { maker: { getSession: () => undefined } }, currentGateway: () => null, busy: new Set<string>() });
    Object.assign(services.inputQueue as object, { isTurnRunning: () => false, hasPendingQueuedWork: () => false, drainHistories: async () => {} });
  } });
  const a = await f.open();
  const caps = { supported: true, deviceId: 'self', copyEstimate: true };
  const refused = async (reply: Promise<{ status: number; body: any }>, message: string) =>
    assert.deepEqual(await reply.then(r => [r.status, r.body.error]), [409, { code: 'PRECONDITION_FAILED', message }]);

  assert.deepEqual(await ok(a.invoke(taskCopy, null, { action: 'caps' })), caps);
  await refused(a.invoke(taskCopy, null, { action: 'move' }), 'MIGRATION_INVALID_REQUEST');
  await refused(a.invoke(taskCopy, 'peer', { action: 'caps' }), 'MIGRATION_ACCESS_REVOKED');
  assert.equal((await a.invoke(taskCopy, null)).body.error.code, 'INVALID_PARAMS');
  f.transport.remote = true;
  await rejected(a.invoke(taskCopy, null, { action: 'caps' }));
  f.transport.remote = false;
  f.hold();
  await rejected(a.invoke(taskCopy, null, { action: 'caps' }));
  f.state.held = false;
  assert.deepEqual(await ok(a.invoke(taskCopy, null, { action: 'caps' })), caps);
});

test('setup guide commits once on disk and dismissal shares the original owner file', async t => {
  const f = await setupWindows(t);
  const rename = sync.renameSync;
  let elapsed = 0;
  const publishes: string[] = [];
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    const start = performance.now();
    rename(from, to);
    if (to === f.migration) {
      elapsed = performance.now() - start;
      publishes.push(to);
    }
  });
  const result = await f.a.invoke(guide) as Record<string, unknown>;
  assert.equal(result.migration, true);
  assert.equal((result.recommendedSource as { skills: number }).skills, 1);
  assert.deepEqual(f.session.actions, ['caps', 'snapshot']);
  assert.equal((await read(f.migration)).suggestionDismissed, true);
  assert.deepEqual(await f.b.invoke(guide), { show: false, migration: false, legacyMigrated: false });
  assert.deepEqual(publishes, [f.migration]);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
    assert.ok(elapsed > 0);
    t.diagnostic('setup seed=' + process.env.CINDY_TEST_SLOW_FS_SEED + ' pid=' + process.pid +
      ' setup-migration-state.json renameMs=' + elapsed.toFixed(3));
  }
  await ok(f.b.api.invoke(dismiss, { kind: 'checklist' }));
  assert.equal((await read(f.migration)).lastRun, null);
});

test('setup preview belongs to one window and one apply attempt with progress on the initiating document', async t => {
  const f = await setupWindows(t);
  const request = await f.a.plan();
  await assert.rejects(f.b.apply(request));
  await rejected(f.b.api.invoke(preview, { deviceId: 'peer', consume: request.planId }));
  await assert.rejects(f.a.invoke(preview, { deviceId: 'peer', consume: request.planId }));
  const answers = await Promise.allSettled([f.a.apply(request), f.a.apply(request)]);
  assert.equal(answers.filter(item => item.status === 'fulfilled').length, 1, JSON.stringify(answers));
  await assert.rejects(f.a.apply(request));
  assert.deepEqual(f.effects.writes, ['sample']);
  assert.ok(f.effects.progress.length);
  assert.ok(f.effects.progress.every(doc => doc === f.a.api.doc));
  assert.equal((await read(f.migration)).lastRun.sourceDeviceId, 'peer');
});

test('setup rejects forged calls and unavailable, mobile or self targets before invoking the peer', async t => {
  const f = await setupWindows(t);
  await rejected(f.a.api.invoke(guide, { ticket: randomUUID() }));
  await rejected(f.a.api.invoke(preview, { ticket: randomUUID(), deviceId: 'peer' }));
  for (const id of ['idle', 'mobile', 'unknown', 'self']) await assert.rejects(f.a.invoke(preview, id));
  f.transport.remote = true;
  await assert.rejects(f.a.plan());
  f.transport.remote = false;
  f.transport.abort = true;
  await assert.rejects(f.a.invoke(guide));
  assert.deepEqual(f.session.actions, []);
  await absent(f.migration);
});

test('setup a source reconnect during snapshot cannot publish a guide, a stale preview or a migration', async t => {
  const f = await setupWindows(t);
  const request = await f.a.plan();
  f.session.onRead = async () => { f.session.epoch++; };
  await assert.rejects(f.a.invoke(guide));
  await assert.rejects(f.a.plan());
  await assert.rejects(f.a.apply(request));
  assert.deepEqual(f.effects.writes, []);
  await absent(f.migration);
});

test('setup rejects an in-flight preview on final client substitution, profile retirement or navigation', async t => {
  const f = await setupWindows(t);
  f.state.beforeSend = async () => { ++f.session.epoch; };
  await assert.rejects(f.a.plan());
  f.state.beforeSend = async () => {};
  f.session.onRead = async () => { f.a.controller.abort(); };
  await assert.rejects(f.a.plan());
  f.session.onRead = async () => { f.switchOwner('synthetic-b'); };
  await assert.rejects(f.b.plan());
  await absent(f.migration);
});

test('setup admission and final delivery distinguish a hold during discovery from a hold after publication', async t => {
  const f = await setupWindows(t);
  f.session.onRead = async () => { f.hold(); f.state.held = false; };
  await assert.rejects(f.a.invoke(guide));
  await absent(f.migration);
  f.session.onRead = async () => {};
  const request = await f.a.plan();
  f.state.beforeSend = async () => { f.hold(); };
  const result = await f.a.invoke(guide) as { show: boolean };
  assert.equal(result.show, true);
  assert.equal((await read(f.migration)).suggestionDismissed, true);
  f.state.held = false;
  f.state.beforeSend = async () => {};
  await assert.rejects(f.a.apply(request));
  assert.deepEqual(f.effects.writes, []);
});

test('setup lost consume response burns the plan without repeating any side effect', async t => {
  const f = await setupWindows(t);
  const attempt = await f.a.plan();
  f.effects.lost = true;
  await assert.rejects(f.a.apply(attempt), /Lost receipt/);
  f.effects.lost = false;
  await assert.rejects(f.a.apply(attempt));
  await rejected(f.a.api.invoke(preview, { deviceId: 'peer', consume: attempt.planId }));
  assert.deepEqual(f.effects.writes, []);
  await absent(f.migration);
});

test('setup platform disconnect expires the original plan', async t => {
  const f = await setupWindows(t);
  const attempt = await f.a.plan();
  f.disconnect();
  await assert.rejects(f.a.apply(attempt));
  assert.deepEqual(f.effects.writes, []);
  await absent(f.migration);
});

test('setup stale owner, peer or lease cannot consume a previously delivered plan', async t => {
  const f = await setupWindows(t);
  for (const invalidate of [
    () => { f.effects.now += 31 * 60_000; },
    () => { f.effects.generation++; },
    () => { f.session.epoch++; },
    () => { f.release(); },
  ]) {
    const attempt = await f.a.plan();
    invalidate();
    await assert.rejects(f.a.apply(attempt));
  }
  assert.deepEqual(f.effects.writes, []);
  await absent(f.migration);
});

test('setup guide compare and swap preserves a dismissal made in another document during discovery', async t => {
  const f = await setupWindows(t);
  f.session.onRead = async () => { await ok(f.b.api.invoke(dismiss, { kind: 'checklist' })); };
  assert.equal((await f.a.invoke(guide) as { show: boolean }).show, false);
  assert.equal((await read(f.migration)).suggestionDismissed, true);
  assert.equal((await f.a.invoke(guide, { recheck: true }) as { show: boolean }).show, true);
});

test('setup pending probe respects dismissal in another window during discovery', async t => {
  const f = await setupWindows(t);
  await fs.writeFile(f.migration, JSON.stringify({ lastRun: null, suggestionDismissed: true, pendingMigrationOffer: true }));
  f.session.onRead = async () => { await ok(f.b.api.invoke(dismiss, { kind: 'pending-offer' })); };
  const answer = await f.a.invoke(guide, { pendingOnly: true });
  assert.deepEqual(f.session.actions, ['caps', 'snapshot']);
  assert.ok(!(await read(f.migration)).pendingMigrationOffer);
  assert.deepEqual(answer, { show: false, migration: false, legacyMigrated: false });
});

test('setup negotiated native proxy returns the original plan without exposing the snapshot or transport ticket', async t => {
  const f = await setupWindows(t);
  const plan = await f.a.viaProxy(preview, 'peer', { forceRefresh: true }) as Record<string, unknown>;
  assert.equal(typeof plan.planId, 'string');
  assert.equal('snapshot' in plan || 'ticket' in plan, false);
  await f.a.apply({ planId: plan.planId, keys: ['skill:sample'], approvedPluginKeys: [] });
  assert.deepEqual(f.effects.writes, ['sample']);
});

test('setup failed discovery preserves the first-run opportunity and a pending offer clears only for this owner', async t => {
  const f = await setupWindows(t);
  f.state.onDirectory = async () => { throw Error('no directory'); };
  await assert.rejects(f.a.invoke(guide));
  await absent(f.migration);
  f.state.onDirectory = async () => {};
  f.session.onRead = async () => { throw Error('offline'); };
  const answer = await f.a.invoke(guide) as { migration: boolean };
  assert.equal(answer.migration, false);
  assert.equal((await read(f.migration)).pendingMigrationOffer, true);
  f.effects.recent = false;
  const hidden = await f.b.invoke(guide, { pendingOnly: true }) as { show: boolean };
  assert.equal(hidden.show, false);
  assert.ok(!(await read(f.migration)).pendingMigrationOffer);
});

test('setup selected items settle independently but a partial attempt cannot be replayed', async t => {
  const f = await setupWindows(t);
  const original = f.session.value.skills[0];
  f.session.value = snapshot({ skills: [original, { ...original, name: 'second' }] });
  const plan = await f.a.invoke(preview, 'peer') as { planId: string };
  const request = { planId: plan.planId, keys: ['skill:sample', 'skill:second'], approvedPluginKeys: [] };
  let writes = 0;
  f.effects.beforeWrite = async () => { if (++writes === 2) throw Error('Unavailable'); };
  const answer = await f.a.apply(request);
  assert.deepEqual(answer.results.map(item => item.outcome), ['done', 'failed']);
  await assert.rejects(f.a.apply(request));
  assert.equal(writes, 2);
  const ledger = await read(f.ledger);
  assert.deepEqual(ledger.current.effects.map((entry: { result: string }) => entry.result),
    ['returned', 'unknown', 'returned']);
  assert.deepEqual(f.effects.writes, ['sample']);
});

test('setup rejects inline credentials before handing a snapshot to the window', async t => {
  const f = await setupWindows(t);
  const server = { id: 'docs', name: 'Docs', transport: 'http' as const,
    url: 'https://docs.invalid', headers: {}, hasToken: true };
  for (const value of [
    snapshot({ mcpServers: [{ ...server, headers: { Authorization: 'synthetic' } }] }),
    snapshot({ mcpServers: [{ ...server, url: server.url + '/?key=synthetic' }] }),
    snapshot({ providers: [{ id: 'test', name: 'Test', auth: 'apiKey',
      config: { id: 'test', runtimes: { sample: { headers: { 'custom-header': 'synthetic' } } } } }] }),
    snapshot({ settings: [{ id: 'memory', values: { nested: { access_token: 'synthetic' } } }] }),
  ]) {
    f.session.value = value;
    await assert.rejects(f.a.invoke(preview, 'peer'), /SETUP_SNAPSHOT_INVALID/);
  }
  assert.equal(f.session.plans, 0);
  f.session.value = snapshot({ mcpServers: [server] });
  await f.a.invoke(preview, 'peer');
  assert.equal(f.session.plans, 1);
});

const cindy = 'cindy-files:open';

async function importWindow(t: TestContext) {
  const f = await fixture(t);
  t.mock.method(os, 'homedir', () => f.root);
  const themes = path.join(f.root, '.cindy', 'themes');
  const index = path.join(themes, '.packages', 'installed.json');
  const file = path.join(f.root, 'sample.cindy');
  const zip = new JSZip()
    .file('cindy.json', JSON.stringify({ formatVersion: 1, type: 'theme', themes: ['light.json'] }))
    .file('light.json', JSON.stringify({ id: 'mist', name: 'Mist', type: 'light', colors: { surface: '#ffffff' } }));
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  await fs.writeFile(file, bytes);
  const frame = { parent: null, detached: false, isDestroyed: () => false };
  const sender = Object.assign(new EventEmitter(), { id: 12, mainFrame: frame, isDestroyed: () => false });
  const event = { sender, senderFrame: frame } as unknown as Parameters<typeof invokeCindyFileWindow>[0];
  const queue = createPendingCindyInstallQueue<number>({
    document: () => currentFileDocument(event.sender), readTargetId: id => id,
    notifyTarget() {}, reportNotificationFailure: () => assert.fail(),
  });
  const issue = () => {
    assert.ok(queue.queuePendingCindyInstall(file, sender.id, f.owner, getActiveDataOwnerPushStamp));
    return { pendingInstallId: queue.peekPendingCindyInstall(sender.id)!.id };
  };
  const state = {
    authorized: true, approvals: 0, broadcasts: 0, lastTicket: '',
    approve: async () => true, before: async (_action: unknown) => {}, onBroadcast: () => {},
  };
  const client = new WebSocket(f.url.replace('http:', 'ws:') + '/control/platform/socket', {
    headers: { authorization: 'Bearer ' + f.token, 'x-cindy-host-instance': 'device-host' },
  });
  const rpc = createHostPlatformRpc(client, {
    assertCurrent() {},
    async execute(op: unknown, signal: AbortSignal) {
      const request = op as Record<string, unknown>;
      if (request.method === 'identity') return { pid: process.pid, id: 'import-window', protocol: 1 };
      if (request.method === 'ready') return true;
      assert.equal(request.method, 'cindy.file');
      await state.before(request.action);
      return answerCindyFileWindow(request, signal);
    },
  });
  f.after(() => { rpc.close(); f.bridge.close(); });
  await f.bridge.call({ method: 'ready' });
  const a = await f.open(), b = await f.open();
  installCindyFileWindow({
    capture: createFileCallerCapture(() => getActiveDataOwnerPushStamp().dataOwnerId, () => {}),
    themes: () => themes,
    claimPendingInstall: queue.claimSelection,
    async confirm(origin, source) {
      assert.equal(origin, event);
      assert.equal(source, file);
      state.approvals++;
      return state.approve();
    },
    async broadcastThemes(check) {
      check();
      await fs.access(index);
      state.onBroadcast();
      check();
      state.broadcasts++;
    },
    reportFailure() { assert.fail(); },
  });
  const lifetime = new AbortController();
  const open = (input: unknown, window = a) => invokeCindyFileWindow(event, { id: a.doc, signal: lifetime.signal },
    [input], () => state.authorized, async ticket => {
      state.lastTicket = ticket;
      const reply = await window.invoke(cindy, { ticket });
      if (reply.status !== 200) throw Error('Import denied: ' + JSON.stringify(reply.body));
      return reply.body.result;
    });
  return { ...f, a, b, file, bytes, index, event, ui: state, importFile: open, issue, lifetime, sender };
}

test('Cindy file imports publish the approved bytes once and read back after a lost reply', async t => {
  const f = await importWindow(t);
  const rename = sync.renameSync;
  const elapsed: number[] = [];
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    const start = performance.now();
    rename(from, to);
    if (to === f.index) elapsed.push(performance.now() - start);
  });
  await rejected(f.a.invoke(cindy, f.file));
  await rejected(f.a.invoke(cindy, { ticket: randomUUID() }));
  assert.deepEqual(await f.importFile({ ticket: randomUUID() }), { type: 'cancelled' });
  f.ui.approve = async () => false;
  assert.deepEqual(await f.importFile(f.file), { type: 'cancelled' });
  await absent(f.index);
  f.ui.approve = async () => true;
  f.state.beforeSend = async () => { f.ui.authorized = false; };
  const request = f.issue();
  await assert.rejects(f.importFile(request));
  assert.equal(f.ui.broadcasts, 0);
  f.state.beforeSend = async () => {};
  f.ui.authorized = true;
  assert.deepEqual(await f.importFile(request), { type: 'cancelled' });
  const digest = createHash('sha256').update(f.bytes).digest('hex');
  assert.deepEqual((await read(f.index)).themes, [{ id: 'mist', packageSha256: digest, themePath: 'light.json' }]);
  const filename = path.join(path.dirname(f.index), digest, 'light.json');
  assert.equal((await read(filename)).colors.surface, '#ffffff');
  const receipt = await f.importFile(f.file);
  assert.deepEqual(receipt, { type: 'theme', names: ['Mist'] });
  assert.equal(f.ui.approvals, 2);
  assert.equal(f.ui.broadcasts, 1);
  assert.equal(elapsed.length, 1);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
    assert.ok(elapsed[0] > 0);
    t.diagnostic('cindy seed=' + process.env.CINDY_TEST_SLOW_FS_SEED + ' pid=' + process.pid +
      ' installed.json renameMs=' + elapsed[0].toFixed(3));
  }
  await rejected(f.a.invoke(cindy, { ticket: f.ui.lastTicket }));
  await fs.writeFile(filename, 'replaced');
  let repairPublishes = 0;
  f.ui.before = async action => {
    if (action === 'publish') repairPublishes++;
  };
  assert.deepEqual(await f.importFile(f.issue()), { type: 'theme', names: ['Mist'] });
  assert.equal((await read(filename)).colors.surface, '#ffffff');
  assert.deepEqual((await read(f.index)).themes, [{ id: 'mist', packageSha256: digest, themePath: 'light.json' }]);
  assert.equal(repairPublishes, 1);
  assert.equal(f.ui.approvals, 2);
  assert.equal(f.ui.broadcasts, 2);
  assert.equal(elapsed.length, 1);
});

test('Cindy file pending claim and ordinary path bind the selected plugin digest without installing', async t => {
  const f = await importWindow(t);
  const bytes = await new JSZip().file('ghost.json', '{}').generateAsync({ type: 'nodebuffer' });
  await fs.writeFile(f.file, bytes);
  const expected = { type: 'plugin', selection: {
    filePath: f.file, packageSha256: createHash('sha256').update(bytes).digest('hex'),
  } };
  const request = f.issue();
  assert.deepEqual(await f.importFile(request), expected);
  assert.equal(f.ui.approvals, 0);
  assert.deepEqual(await f.importFile(request), { type: 'cancelled' });
  assert.deepEqual(await f.importFile(f.file), expected);
  await assert.rejects(f.importFile(f.file, f.b));
  assert.equal(f.ui.approvals, 1);
  f.ui.approve = async () => {
    await fs.rename(f.file, f.file + '.old');
    await fs.writeFile(f.file, bytes);
    return true;
  };
  await assert.rejects(f.importFile(f.file));
  assert.equal(f.ui.broadcasts, 0);
  await absent(f.index);
});

test('Cindy file aborts publication on transient hold, navigation, owner change or lost authorization', async t => {
  const f = await importWindow(t);
  for (const invalidate of [
    () => { f.hold(); f.state.held = false; },
    () => { f.sender.emit('did-navigate', {}, 'next'); },
    () => { f.ui.authorized = false; },
    () => { f.switchOwner('synthetic-next'); },
  ]) {
    let entered = false;
    f.ui.authorized = true;
    f.ui.before = async action => {
      if (action === 'publish') { entered = true; invalidate(); }
    };
    await assert.rejects(f.importFile(f.file));
    assert.equal(entered, true);
    await absent(f.index);
    assert.equal(f.ui.broadcasts, 0);
  }
});

test('Cindy file delivers after post-commit hold but never broadcasts into a retired document', async t => {
  const f = await importWindow(t);
  f.state.beforeSend = async () => { f.hold(); };
  assert.deepEqual(await f.importFile(f.issue()), { type: 'theme', names: ['Mist'] });
  assert.equal(f.ui.broadcasts, 1);
  f.state.held = false;
  f.state.beforeSend = async () => {};
  f.ui.onBroadcast = () => f.lifetime.abort();
  await assert.rejects(f.importFile(f.file));
  assert.equal(f.ui.broadcasts, 1);
});

test('Cindy file native proxy sends only the selection ticket and does not retry a dropped publication', async t => {
  const f = await importWindow(t);
  const stream = { id: f.a.connection, instance: 'device-host', owner: f.owner, signal: new AbortController().signal };
  let dispatched = 0;
  const proxy = createHostIpcProxy({
    baseUrl: f.url, token: f.token, instanceId: stream.instance, modelConnection: () => stream,
    readOwner: () => ({ ...f.owner, canEnterApp: true }), applyAuthState() { assert.fail(); },
    async fetch(url, init) {
      const request = new URL(String(url));
      assert.equal(request.origin, f.url);
      const response = await fetch(url, init);
      if (decodeURIComponent(request.pathname).endsWith('/' + cindy) && response.ok) {
        const { args } = JSON.parse(String(init?.body));
        assert.equal(args.length, 1);
        assert.deepEqual(Object.keys(args[0]), ['ticket']);
        assert.equal(args[0].ticket.length, 36);
        await response.json();
        dispatched++;
        throw new TypeError('lost package receipt');
      }
      return response;
    },
  });
  let invoke!: Parameters<Parameters<typeof registerHostIpcProxies>[0]['ipcMain']['handle']>[1];
  const entry = entries.find(item => item.channel === cindy)!;
  registerHostIpcProxies({
    ipcMain: { removeHandler() {}, handle(_name, handler) { invoke = handler; } },
    proxy, entries: [entry],
    admit: {
      'trusted-app-renderer': event => assert.equal(event, f.event),
      'trusted-main-shell-renderer': () => assert.fail(),
      'trusted-main-window-main-frame': () => assert.fail(),
    },
  });
  await assert.rejects(async () => invoke(f.event, f.file), { code: 'RESULT_UNKNOWN' });
  assert.equal(dispatched, 1);
  assert.equal(f.ui.approvals, 1);
  assert.equal(f.ui.broadcasts, 0);
  assert.equal((await read(f.index)).themes[0].id, 'mist');
});

test('Cindy file checks hold just before index swap and verifies the committed index before broadcasting', async t => {
  const f = await importWindow(t);
  const write = sync.writeFileSync;
  let held = false;
  const open = sync.openSync;
  let temp: number | undefined;
  t.mock.method(sync, 'openSync', (...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (String(args[0]).startsWith(f.index + '.') && String(args[0]).endsWith('.tmp')) temp = fd;
    return fd;
  });
  t.mock.method(sync, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    if (args[0] === temp && !held) { held = true; f.hold(); f.state.held = false; }
  });
  await assert.rejects(f.importFile(f.issue()));
  assert.ok(held);
  await absent(f.index);
  const rename = sync.renameSync;
  let swapped = false;
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    if (to === f.index) { swapped = true; write(to, '{}'); }
  });
  assert.deepEqual(await f.importFile(f.issue()), { type: 'invalid' });
  assert.ok(swapped);
  assert.equal(f.ui.broadcasts, 0);
});

test('setup drains the original writer before taking a new selection and invalidates earlier previews', async t => {
  const f = await setupWindows(t);
  const first = await f.a.plan();
  const concurrent = await f.b.plan();
  const stale = await f.b.plan();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  f.effects.beforeWrite = async () => { entered.resolve(); await finish.promise; };
  const writing = f.a.apply(first);
  try {
    await Promise.race([entered.promise, writing.then(() => assert.fail('writer never called'))]);
    await assert.rejects(f.b.apply(concurrent));
    assert.equal((await read(f.ledger)).current.effects[0].result, 'pending');
    assert.deepEqual(f.effects.writes, []);
  } finally {
    finish.resolve();
    await writing;
  }
  await assert.rejects(f.b.apply(stale));
  assert.deepEqual(f.effects.writes, ['sample']);
  const contents = await fs.readFile(f.ledger, 'utf8');
  assert.doesNotMatch(contents, /sample|peer|synthetic-a|skill:|absolutePath/);
  assert.equal(JSON.parse(contents).current.settled, true);
});

test('setup a hold cycle during lookup blocks dispatch even when resumed before the next effect', async t => {
  const f = await setupWindows(t);
  const plan = await f.a.plan();
  f.effects.beforeLookup = async () => { f.hold(); f.state.held = false; };
  await assert.rejects(f.a.apply(plan));
  assert.deepEqual(f.effects.writes, []);
  assert.deepEqual((await read(f.ledger)).current.effects, []);
  await absent(f.migration);
});

test('setup disconnect after the first effect preserves uncertainty and requires a fresh preview', async t => {
  const f = await setupWindows(t);
  const skill = f.session.value.skills[0];
  f.session.value = snapshot({ skills: [skill, { ...skill, name: 'second' }] });
  const plan = await f.a.invoke(preview, 'peer') as { planId: string };
  const selection = { planId: plan.planId, keys: ['skill:sample', 'skill:second'], approvedPluginKeys: [] };
  f.effects.beforeWrite = async () => { ++f.session.epoch; };
  await assert.rejects(f.a.apply(selection));
  const interrupted = (await read(f.ledger)).current;
  assert.equal(interrupted.settled, false);
  assert.equal(interrupted.effects.length, 1);
  assert.equal(interrupted.effects[0].result, 'pending');
  assert.deepEqual(f.effects.progress, [f.a.api.doc]);
  await absent(f.migration);
  await assert.rejects(f.a.apply(selection));
  f.effects.beforeWrite = async () => {};
  const next = await f.b.invoke(preview, 'peer') as { planId: string };
  assert.deepEqual(f.effects.writes, ['sample']);
  await f.b.apply({ ...selection, planId: next.planId, keys: ['skill:second'] });
  const receipt = await read(f.ledger);
  assert.deepEqual(receipt.interrupted, interrupted);
  assert.notEqual(receipt.current.run, interrupted.run);
  assert.deepEqual(f.effects.writes, ['sample', 'second']);
});

for (const reason of ['navigation', 'owner', 'lease', 'window', 'stream'] as const) {
  test('setup rejects late completion on ' + reason + ' retirement', async t => {
    const f = await setupWindows(t);
    const plan = await f.a.plan();
    f.effects.beforeWrite = async () => {
      switch (reason) {
        case 'navigation': f.a.controller.abort(); break;
        case 'owner': f.switchOwner('synthetic-b'); break;
        case 'lease': await f.release(); break;
        case 'window': await f.a.api.retire(); break;
        case 'stream': f.disconnect(); break;
      }
    };
    await assert.rejects(f.a.apply(plan));
    assert.deepEqual(f.effects.writes, ['sample']);
    assert.deepEqual(f.effects.progress, [f.a.api.doc]);
    assert.equal((await read(f.ledger)).current.effects[0].result, 'pending');
    await absent(f.migration);
  });
}

test('setup lost final reply cannot roll back or repeat a settled run', async t => {
  const f = await setupWindows(t);
  const plan = await f.a.plan();
  const rename = sync.renameSync;
  let delay = 0;
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    const start = performance.now();
    rename(from, to);
    if (to === f.ledger) delay = performance.now() - start;
  });
  f.effects.afterCheck = async () => {
    if (sync.existsSync(f.ledger) && (await read(f.ledger)).current.settled) f.effects.lost = true;
  };
  await assert.rejects(f.a.apply(plan), /Lost receipt/);
  assert.ok(f.effects.checks > 1);
  assert.equal((await read(f.migration)).lastRun.sourceDeviceId, 'peer');
  const receipt = (await read(f.ledger)).current;
  assert.equal(receipt.settled, true);
  assert.deepEqual(receipt.effects.map((entry: { result: string }) => entry.result), ['returned', 'returned']);
  f.effects.lost = false;
  await assert.rejects(f.a.apply(plan));
  assert.deepEqual(f.effects.writes, ['sample']);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
    assert.ok(delay > 0);
    t.diagnostic('setup seed=' + process.env.CINDY_TEST_SLOW_FS_SEED + ' pid=' + process.pid +
      ' setup-migration-apply.json renameMs=' + delay.toFixed(3));
  }
});

test('setup unreadable receipt cannot be replaced by a concurrent or fresh attempt', async t => {
  const f = await setupWindows(t);
  const request = await f.a.plan();
  await fs.writeFile(f.ledger, '{"current":');
  await assert.rejects(f.a.apply(request));
  await assert.rejects(f.b.plan());
  assert.equal(await fs.readFile(f.ledger, 'utf8'), '{"current":');
  assert.deepEqual(f.effects.writes, []);
});

test('setup new preview cannot redispatch an unresolved operation without reconciliation', async t => {
  const f = await setupWindows(t);
  const first = await f.a.plan();
  f.effects.beforeWrite = async () => { ++f.session.epoch; };
  await assert.rejects(f.a.apply(first));
  assert.deepEqual(f.effects.writes, ['sample']);
  const prior = (await read(f.ledger)).current;
  assert.equal(prior.effects[0].result, 'pending');
  f.effects.beforeWrite = async () => {};
  const next = await f.b.plan();
  assert.notEqual(first.planId, next.planId);
  const retry = await f.b.apply(next);
  assert.deepEqual(f.effects.writes, ['sample']);
  assert.deepEqual(retry.results, [{ key: 'skill:sample', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
});

test('setup a no-write interruption cannot hide a prior unresolved dispatch from the ledger', async t => {
  const f = await setupWindows(t);
  const first = await f.a.plan();
  f.effects.beforeWrite = async () => { ++f.session.epoch; };
  await assert.rejects(f.a.apply(first));
  const prior = (await read(f.ledger)).current;
  assert.equal(prior.effects[0].result, 'pending');
  f.effects.beforeWrite = async () => {};
  const second = await f.b.plan();
  f.effects.beforeLookup = async () => { f.hold(); f.state.held = false; };
  await assert.rejects(f.b.apply(second));
  const mid = await read(f.ledger);
  assert.deepEqual(mid.interrupted, prior);
  assert.equal(mid.current.effects.length, 0);
  f.effects.beforeLookup = async () => {};
  const skill = f.session.value.skills[0];
  f.session.value = snapshot({ skills: [skill, { ...skill, name: 'second' }] });
  const next = await f.a.invoke(preview, 'peer') as { planId: string };
  await f.a.apply({ planId: next.planId, keys: ['skill:second'], approvedPluginKeys: [] });
  assert.deepEqual(f.effects.writes, ['sample', 'second']);
  const ledger = await read(f.ledger);
  assert.deepEqual(ledger.interrupted, prior);
});

test('setup restart verifies the previous target before releasing an uncertain installation', async t => {
  const f = await setupWindows(t);
  f.effects.beforeWrite = async () => { ++f.session.epoch; };
  await assert.rejects(f.a.apply(await f.a.plan()));
  f.restart();
  f.effects.beforeWrite = async () => {};
  f.effects.installed.add('sample');
  f.effects.beforeLookup = async () => { ++f.session.epoch; };
  await assert.rejects(f.b.apply(await f.b.plan()));
  assert.equal((await read(f.ledger)).interrupted.effects[0].result, 'pending');
  f.effects.beforeLookup = async () => {};
  const skill = f.session.value.skills[0];
  f.session.value = snapshot({ skills: [{ ...skill, version: '2' }] });
  assert.equal((await f.b.apply(await f.b.plan())).results[0].outcome, 'failed');
  f.session.value = snapshot({ skills: [skill] });
  const confirmed = await f.b.apply(await f.b.plan());
  assert.equal(confirmed.results[0].outcome, 'skipped');
  assert.deepEqual(f.effects.writes, ['sample']);
  f.restart();
  f.effects.installed.clear();
  assert.equal((await f.a.apply(await f.a.plan())).results[0].outcome, 'done');
  assert.deepEqual(f.effects.writes, ['sample', 'sample']);
});

test('setup a returned result with no matching domain readback cannot be replayed after restart', async t => {
  const f = await setupWindows(t);
  await f.a.apply(await f.a.plan());
  const original = (await read(f.ledger)).current;
  assert.equal(original.settled, true);
  assert.equal(original.effects[0].result, 'returned');
  f.restart();
  const retry = await f.b.apply(await f.b.plan());
  assert.equal(retry.results[0].code, 'PRECONDITION_FAILED');
  assert.deepEqual(f.effects.writes, ['sample']);
});

function priorRun(source: string, key: string) {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  return { run: randomUUID(), settled: false, source: hash(source),
    effects: [{ key: hash(key), result: 'pending' }] };
}

test('setup legacy main and backup both survive interleaved attempts across devices and selections', async t => {
  const f = await setupWindows(t);
  const first = priorRun('peer', 'skill:sample');
  const second = priorRun('peer', 'skill:second');
  const third = priorRun('other', 'skill:third');
  await fs.writeFile(f.ledger, JSON.stringify({ current: second, interrupted: third }));
  await fs.writeFile(f.ledger + '.bak', JSON.stringify({ current: first }));
  const skill = f.session.value.skills[0];
  const names = ['sample', 'second', 'third'];
  f.session.value = snapshot({ skills: names.map(name => ({ ...skill, name })) });
  const select = async () => {
    const plan = await f.b.invoke(preview, 'peer') as { planId: string };
    return f.b.apply({ planId: plan.planId, keys: names.map(name => 'skill:' + name), approvedPluginKeys: [] });
  };
  assert.deepEqual((await select()).results.map(item => item.outcome), ['failed', 'failed', 'done']);
  f.restart();
  assert.deepEqual((await select()).results.map(item => item.outcome), ['failed', 'failed', 'failed']);
  assert.deepEqual(f.effects.writes, ['third']);
  const ledger = await read(f.ledger);
  for (const prior of [first, second, third]) {
    assert.deepEqual([ledger.interrupted, ...ledger.outstanding].find(entry => entry.run === prior.run), prior);
  }
});

test('setup refuses a malformed backup and exhausted recovery budget without evicting older effects', async t => {
  const f = await setupWindows(t);
  const prior = priorRun('peer', 'skill:older');
  const contents = JSON.stringify({ current: prior });
  await fs.writeFile(f.ledger, contents);
  await fs.writeFile(f.ledger + '.bak', '{}');
  await assert.rejects(f.a.plan());
  const backup = priorRun('peer', 'skill:extra');
  backup.effects = Array.from({ length: 8192 }, (_, i) => priorRun('peer', 'skill:' + i).effects[0]);
  const previous = JSON.stringify({ current: backup });
  await fs.writeFile(f.ledger + '.bak', previous);
  await assert.rejects(f.a.apply(await f.a.plan()));
  assert.equal(await fs.readFile(f.ledger, 'utf8'), contents);
  assert.equal(await fs.readFile(f.ledger + '.bak', 'utf8'), previous);
  assert.deepEqual(f.effects.writes, []);
});

for (const change of ['hold', 'device', 'owner'] as const) {
  test('setup final receipt checks ' + change + ' after durable settlement', async t => {
    const f = await setupWindows(t);
    const plan = await f.a.plan();
    let committed = false;
    f.state.beforeSend = async () => {
      if (!sync.existsSync(f.ledger) || !(await read(f.ledger)).current.settled) return;
      committed = true;
      if (change === 'hold') f.hold();
      if (change === 'device') f.session.epoch++;
      if (change === 'owner') f.switchOwner('synthetic-b');
    };
    if (change === 'hold') assert.equal((await f.a.apply(plan)).results[0].outcome, 'done');
    else await assert.rejects(f.a.apply(plan));
    assert.ok(committed);
    assert.deepEqual(f.effects.writes, ['sample']);
    assert.equal((await read(f.ledger)).current.settled, true);
    await assert.rejects(f.a.apply(plan));
  });
}

test('setup a competing ledger change before dispatch is not overwritten', async t => {
  const f = await setupWindows(t);
  const prior = priorRun('peer', 'skill:foreign');
  const bytes = JSON.stringify({ current: prior });
  f.effects.beforeLookup = async () => { await fs.writeFile(f.ledger, bytes); };
  await assert.rejects(f.a.apply(await f.a.plan()));
  assert.deepEqual(f.effects.writes, []);
  assert.equal(await fs.readFile(f.ledger, 'utf8'), bytes);
});

test('setup pending provider cannot fall back to the renderer or suppress an independent skill', async t => {
  const f = await setupWindows(t);
  const prior = priorRun('peer', 'provider:demo');
  await fs.writeFile(f.ledger, JSON.stringify({ current: prior }));
  f.session.value = snapshot({ skills: f.session.value.skills, providers: [
    { id: 'demo', name: 'Demo', auth: 'apiKey', config: { id: 'demo' } },
  ] });
  const selection = await f.a.plan();
  const result = await f.a.apply({ ...selection, keys: [...selection.keys, 'provider:demo'] });
  assert.deepEqual(result.handledKeys, ['provider:demo']);
  assert.deepEqual(result.results.find(item => item.key === 'provider:demo'),
    { key: 'provider:demo', outcome: 'failed', code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.effects.writes, ['sample']);
  assert.deepEqual((await read(f.ledger)).interrupted, prior);
});

test('setup reconciles under the settings lock without trusting stale preferences or overwriting a later choice', async t => {
  const f = await setupWindows(t);
  const rename = sync.renameSync;
  let delay = 0;
  let writes = 0;
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    const start = performance.now();
    rename(from, to);
    if (to === f.settingsPath) {
      if (++writes === 1) delay = performance.now() - start;
    }
  });
  f.session.value = snapshot({ settings: [{ id: 'collaboration', values: { limit: 3 } }] });
  const apply = async () => {
    const { planId } = await f.a.invoke(preview, 'peer') as { planId: string };
    return f.a.apply({ planId, keys: ['settings:collaboration'], approvedPluginKeys: [] });
  };
  assert.equal((await apply()).results[0].outcome, 'done');
  assert.equal(writes, 1);
  assert.deepEqual(f.settings.readCustomized(), { limit: 3 });
  await f.openSettings().writePatchAtomic({ limit: 9 });
  assert.equal((await apply()).results[0].outcome, 'failed');
  assert.deepEqual(f.openSettings().readStrict(), { limit: 9 });
  await f.openSettings().writePatchAtomic({ limit: 3 });
  assert.equal((await apply()).results[0].outcome, 'skipped');
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
  assert.equal(writes, 3);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
    assert.ok(delay > 0);
    t.diagnostic('setup seed=' + process.env.CINDY_TEST_SLOW_FS_SEED + ' pid=' + process.pid +
      ' portable.json renameMs=' + delay.toFixed(3));
  }
});

for (const boundary of ['settings', 'summary'] as const) {
  for (const revoke of ['hold', 'device'] as const) {
    test('setup revalidates ' + revoke + ' after acquiring the ' + boundary + ' writer', async t => {
      const f = await setupWindows(t);
      f.session.value = snapshot({ settings: [{ id: 'collaboration', values: { limit: 3 } }] });
      const { planId } = await f.a.invoke(preview, 'peer') as { planId: string };
      const target = boundary === 'settings' ? f.settingsPath : f.migration;
      const open = fs.open;
      let changed = false;
      t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (args[0] === target + '.lock' && args[1] === 'wx') {
          changed = true;
          if (revoke === 'device') f.session.epoch++;
          else { f.hold(); f.state.held = false; }
        }
        return handle;
      });
      await assert.rejects(f.a.apply({ planId, keys: ['settings:collaboration'], approvedPluginKeys: [] }));
      assert.equal(changed, true);
      await absent(target);
      assert.equal((await read(f.ledger)).current.settled, false);
      if (boundary === 'summary') assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
    });
  }
}

test('setup delivers once when hold starts at the summary rename', async t => {
  const f = await setupWindows(t);
  const plan = await f.a.plan();
  const rename = sync.renameSync;
  let publications = 0;
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    if (to === f.migration) { publications++; f.hold(); }
  });
  assert.equal((await f.a.apply(plan)).results[0].outcome, 'done');
  assert.equal(publications, 1);
  assert.equal((await read(f.ledger)).current.settled, true);
  assert.equal((await read(f.migration)).lastRun.sourceDeviceId, 'peer');
  f.state.held = false;
  await assert.rejects(f.a.apply(plan));
  assert.deepEqual(f.effects.writes, ['sample']);
});

test('setup excludes a live writer in another process and recovers after exit between publish and receipt', async t => {
  const f = await setupWindows(t);
  f.session.value = snapshot({ settings: [{ id: 'collaboration', values: { limit: 3 } }] });
  const previewSettings = async () => {
    const { planId } = await f.a.invoke(preview, 'peer') as { planId: string };
    return { planId, keys: ['settings:collaboration'], approvedPluginKeys: [] };
  };
  const old = await previewSettings();
  const worker = new URL('../test-support/setup-migration-process.ts', import.meta.url);
  const child = fork(worker, [f.account], {
    execArgv: [...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', './src/loaders/test-slow-fs.ts'] : []),
      '--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(child, 'exit');
  try {
    const [state] = await Promise.race([once(child, 'message'), exit]);
    assert.equal(state, 'published');
    assert.equal((await read(f.ledger)).current.effects[0].result, 'pending');
    assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
    await assert.rejects(f.a.apply(old), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(previewSettings());
  } finally {
    if (child.connected) child.disconnect();
    assert.deepEqual(await exit, [0, null]);
  }
  const lock = f.ledger + '.lock';
  const past = new Date(Date.now() - 60_000);
  await fs.utimes(lock, past, past);
  const original = await fs.stat(f.settingsPath, { bigint: true });
  f.restart();
  const next = await f.a.apply(await previewSettings());
  assert.equal(next.results[0].outcome, 'skipped');
  assert.equal((await read(f.ledger)).current.settled, true);
  assert.equal((await read(f.ledger)).interrupted, undefined);
  const recovered = await fs.stat(f.settingsPath, { bigint: true });
  assert.equal(recovered.ino, original.ino);
  assert.equal(recovered.mtimeNs, original.mtimeNs);
  await absent(lock);
});

test('setup install guard expires with the effect and rechecks a changed peer before install', async t => {
  const f = await setupWindows(t);
  f.effects.beforeWrite = async () => {
    const writer = f.effects.writer;
    assert.ok(writer);
    writer.assertCurrent();
    await writer.check();
    f.session.epoch++;
    await writer.check();
  };
  await assert.rejects(f.a.apply(await f.a.plan()));
  assert.deepEqual(f.effects.writes, []);
  const writer = f.effects.writer;
  assert.ok(writer);
  assert.throws(writer.assertCurrent);
  await assert.rejects(writer.check());
  assert.equal((await read(f.ledger)).current.effects[0].result, 'pending');
  await absent(f.migration);
});

test('setup hold after settings publication prevents the next write and resumes by locked readback', async t => {
  const f = await setupWindows(t);
  f.session.value = snapshot({ settings: [{ id: 'collaboration', values: { limit: 3 } }] });
  const apply = async () => {
    const { planId } = await f.a.invoke(preview, 'peer') as { planId: string };
    return f.a.apply({ planId, keys: ['settings:collaboration'], approvedPluginKeys: [] });
  };
  let interrupted = false;
  f.state.beforeSend = async () => {
    if (!interrupted && sync.existsSync(f.settingsPath)) {
      interrupted = true;
      f.hold();
    }
  };
  await assert.rejects(apply());
  assert.ok(interrupted);
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
  await absent(f.migration);
  const original = await fs.stat(f.settingsPath, { bigint: true });
  f.state.held = false;
  f.restart();
  assert.equal((await apply()).results[0].outcome, 'skipped');
  assert.equal((await fs.stat(f.settingsPath, { bigint: true })).mtimeNs, original.mtimeNs);
  assert.equal((await read(f.ledger)).current.settled, true);
});

async function layoutWindows(t: TestContext) {
  const f = await setupWindows(t);
  f.session.value = snapshot({ settings: [{ id: 'layout', values: { width: 5, theme: 'dark' } }] });
  const customized = () => portableOverrideSettings(f.openLayout()).readCustomized();
  const request = (planId: string) => ({ planId, keys: ['settings:layout'], approvedPluginKeys: [] });
  const migrate = async (window: typeof f.a = f.a) => {
    const plan = await window.invoke(preview, 'peer') as import('../../../desktop/src/shared/setupMigration.js').SetupMigrationPlan;
    const state = plan.settings.find(item => item.key === 'settings:layout')?.state;
    return { state, results: (await window.apply(request(plan.planId))).results };
  };
  await f.layoutFile.writePatchAtomic({ theme: 'blue' });
  const first = await migrate();
  assert.equal(first.state, 'ready');
  assert.deepEqual(first.results, [{ key: 'settings:layout', outcome: 'done' }]);
  assert.deepEqual(customized(), { width: 5, theme: 'blue' });
  await f.layoutFile.writePatchAtomic({ theme: 'light' });
  assert.deepEqual(customized(), { width: 5 });
  return { ...f, customized, migrate, request };
}

test('setup a key kept during migration and later cleared to default is migrated again like the desktop main line', async t => {
  const f = await layoutWindows(t);
  const second = await f.migrate();
  assert.equal(second.state, 'ready');
  assert.deepEqual(second.results, [{ key: 'settings:layout', outcome: 'done' }]);
  assert.deepEqual(f.customized(), { width: 5, theme: 'dark' });
  assert.equal((await read(f.ledger)).current.settled, true);
  const third = await f.migrate();
  assert.deepEqual(third.results, [{ key: 'settings:layout', outcome: 'skipped' }]);
  assert.deepEqual(f.customized(), { width: 5, theme: 'dark' });
  assert.doesNotMatch(await fs.readFile(f.ledger, 'utf8'), /width|theme|dark|blue|layout/);
});

for (const change of ['reverted', 'edited', 'source', 'legacy'] as const) {
  test('setup an earlier settings receipt is still refused when the migrated value was ' + change, async t => {
    const f = await layoutWindows(t);
    let expected: Record<string, unknown> = { width: 5 };
    if (change === 'reverted') {
      await f.layoutFile.writePatchAtomic({ width: 1 });
      expected = {};
    }
    if (change === 'edited') {
      await f.layoutFile.writePatchAtomic({ width: 7 });
      expected = { width: 7 };
    }
    if (change === 'source') f.session.value = snapshot({ settings: [{ id: 'layout', values: { width: 6, theme: 'dark' } }] });
    if (change === 'legacy') {
      const ledger = await read(f.ledger);
      assert.ok(ledger.current.effects.some((entry: { written?: string[] }) => entry.written?.length === 1));
      for (const run of [ledger.current, ledger.interrupted, ...(ledger.outstanding ?? [])]) {
        for (const entry of run?.effects ?? []) delete entry.written;
      }
      await fs.writeFile(f.ledger, JSON.stringify(ledger), { mode: 0o600 });
    }
    const before = await fs.readFile(f.layoutPath).catch(() => null);
    const second = await f.migrate();
    assert.equal(second.state, 'ready');
    assert.deepEqual(second.results, [{ key: 'settings:layout', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    assert.deepEqual(f.customized(), expected);
    assert.deepEqual(await fs.readFile(f.layoutPath).catch(() => null), before);
  });
}

test('setup the resumed write for a cleared kept key stops on an account switch at the settings writer', async t => {
  const f = await layoutWindows(t);
  const open = fs.open;
  let locks = 0;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === f.layoutPath + '.lock' && args[1] === 'wx' && ++locks === 2) f.switchOwner('synthetic-b');
    return handle;
  });
  const before = await fs.readFile(f.layoutPath).catch(() => null);
  await assert.rejects(f.migrate());
  assert.equal(locks, 2);
  assert.deepEqual(f.customized(), { width: 5 });
  assert.deepEqual(await fs.readFile(f.layoutPath).catch(() => null), before);
  assert.equal((await read(f.ledger)).current.settled, false);
});

test('setup the resumed write for a cleared kept key excludes a concurrent attempt and writes once', async t => {
  const f = await layoutWindows(t);
  const first = await f.a.invoke(preview, 'peer') as { planId: string };
  const concurrent = await f.b.invoke(preview, 'peer') as { planId: string };
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const open = fs.open;
  let locks = 0;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === f.layoutPath + '.lock' && args[1] === 'wx' && ++locks === 2) {
      entered.resolve();
      await finish.promise;
    }
    return handle;
  });
  const writing = f.a.apply(f.request(first.planId));
  try {
    await Promise.race([entered.promise, writing.then(() => assert.fail('resumed write never started'))]);
    await assert.rejects(f.b.apply(f.request(concurrent.planId)));
    assert.deepEqual(f.customized(), { width: 5 });
  } finally {
    finish.resolve();
  }
  assert.deepEqual((await writing).results, [{ key: 'settings:layout', outcome: 'done' }]);
  assert.deepEqual(f.customized(), { width: 5, theme: 'dark' });
  assert.deepEqual((await f.migrate(f.b)).results, [{ key: 'settings:layout', outcome: 'skipped' }]);
  assert.deepEqual(f.customized(), { width: 5, theme: 'dark' });
});

async function peerTransferWindows(t: TestContext) {
  const source = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'setup-peer-source-')));
  t.after(() => fs.rm(source, { recursive: true, force: true }));
  await fs.mkdir(path.join(source, 'sample'));
  await fs.writeFile(path.join(source, 'sample', 'SKILL.md'), '---\nname: sample\ndescription: Synthetic\n---\nSynthetic sample\n');
  const wire = {
    allow: false, confirms: 0, packs: 0, requests: 0, installs: [] as string[],
    fail: undefined as undefined | ((action: string, reply: () => Promise<unknown>) => Promise<unknown>),
  };
  const peer = createSetupTransferSource({
    ownerKey: () => 'synthetic-peer', requesterName: async () => 'This', describeSecrets: async () => [],
    describeSshHosts: async () => [], describeSkills: async names => [...names],
    async packSkill(name) {
      wire.packs++;
      return packSkillZip(path.join(source, name), { timeoutMs: 30_000 });
    },
    sshKeyFingerprint: () => null,
    async confirm() {
      wire.confirms++;
      return wire.allow;
    },
    collectSecrets: async () => assert.fail('Unexpected secrets'), authorizeSsh: async () => assert.fail('Unexpected SSH'),
  });
  const answer = async (op: unknown) => {
    try {
      return await peer(op, 'controller');
    } catch (error) {
      const code = /\b(?:SETUP|SKILL)_[A-Z0-9_]+\b/.exec((error as Error).message)?.[0] ?? 'SETUP_SOURCE_UNAVAILABLE';
      throw Object.assign(new Error(`[${code}] setup transfer unavailable`), { code: 'IPC_ERROR' });
    }
  };
  const f = await setupWindows(t, {
    transfer: input => requestSetupTransfer({
      randomId: randomUUID,
      invoke: async (_target, op) => {
        const action = (op as { action: string }).action;
        if (action === 'transfer') wire.requests++;
        return wire.fail ? wire.fail(action, () => answer(op)) : answer(op);
      },
    }, { deviceId: 'peer', ...input }),
    async importLocalSkill(name, archive) {
      assert.ok(archive.length > 0);
      wire.installs.push(name);
      return { absolutePath: path.join(source, 'installed', name) };
    },
  });
  f.session.value = snapshot({ transfer: 2, skills: [
    { name: 'sample', version: null, enabled: true, catalogScope: null, origin: null },
  ] });
  const ledger = async () => (await read(f.ledger)) as {
    current: { settled: boolean; effects: { key: string; result: string }[] };
  };
  const step = async () => (await ledger()).current.effects.find(entry => entry.key === createHash('sha256').update('transfer|skill:sample').digest('hex'))?.result;
  return { ...f, wire, ledger, step };
}

test('setup a refusal on the source computer lets a fresh preview ask again and installs the Skill once', async t => {
  const f = await peerTransferWindows(t);
  const first = await f.a.plan();
  const refused = await f.a.apply(first);
  assert.deepEqual(refused.results, [{ key: 'skill:sample', outcome: 'failed', code: 'SETUP_TRANSFER_DECLINED' }]);
  assert.deepEqual([f.wire.requests, f.wire.confirms, f.wire.packs, f.wire.installs.length], [1, 1, 0, 0]);
  assert.equal(await f.step(), 'returned');
  assert.equal((await f.ledger()).current.settled, true);
  f.wire.allow = true;
  const again = await f.b.plan();
  assert.notEqual(again.planId, first.planId);
  const retry = await f.b.apply(again);
  assert.deepEqual(retry.results, [{ key: 'skill:sample', outcome: 'done' }]);
  assert.deepEqual([f.wire.requests, f.wire.confirms, f.wire.packs], [2, 2, 1]);
  assert.deepEqual(f.wire.installs, ['sample']);
  assert.ok((await f.ledger()).current.effects.every(entry => entry.result === 'returned'));
});

for (const [name, code, message, allowed] of [
  ['a timeout that mentions the refusal', 'INVOKE_TIMEOUT', 'lost response while waiting for SETUP_TRANSFER_DECLINED or acceptance', false],
  ['a reset link that mentions the refusal', 'PEER_RESET', 'lost response while waiting for SETUP_TRANSFER_DECLINED or acceptance', false],
  ['a plain timeout', 'INVOKE_TIMEOUT', 'lost response', false],
  ['a lost reply after the source allowed', 'INVOKE_TIMEOUT', 'lost response after SETUP_TRANSFER_DECLINED', true],
  ['an unreadable reply after the source allowed', 'IPC_ERROR', '[INTERNAL] invalid invoke result transfer: SETUP_TRANSFER_DECLINED', true],
] as const) {
  test(`setup ${name} stays unknown and is not requested again after a fresh preview`, async t => {
    const f = await peerTransferWindows(t);
    f.wire.allow = allowed;
    f.wire.fail = async (action, reply) => {
      if (action !== 'transfer') return reply();
      if (allowed) await reply();
      throw Object.assign(new Error(message), { code });
    };
    const first = await f.a.plan();
    const answer = await f.a.apply(first);
    assert.equal(answer.results[0].outcome, 'failed');
    assert.equal(await f.step(), 'unknown');
    const again = await f.b.plan();
    assert.notEqual(again.planId, first.planId);
    const retry = await f.b.apply(again);
    assert.deepEqual(retry.results, [{ key: 'skill:sample', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    assert.deepEqual([f.wire.requests, f.wire.confirms, f.wire.installs.length], [1, allowed ? 1 : 0, 0]);
  });
}

test('setup a refusal while fetching an allowed Skill does not reuse the old approval on the next preview', async t => {
  const f = await peerTransferWindows(t);
  f.wire.allow = true;
  f.wire.fail = async (action, reply) => {
    if (action !== 'skill-chunk') return reply();
    f.wire.fail = undefined;
    throw Object.assign(new Error('[SETUP_TRANSFER_DECLINED] setup transfer unavailable'), { code: 'IPC_ERROR' });
  };
  const first = await f.a.plan();
  const refused = await f.a.apply(first);
  assert.deepEqual(refused.results, [{ key: 'skill:sample', outcome: 'failed', code: 'SETUP_TRANSFER_DECLINED' }]);
  assert.equal(await f.step(), 'returned');
  assert.deepEqual(f.wire.installs, []);
  const again = await f.b.plan();
  const retry = await f.b.apply(again);
  assert.deepEqual(retry.results, [{ key: 'skill:sample', outcome: 'done' }]);
  assert.deepEqual([f.wire.requests, f.wire.confirms], [2, 2]);
  assert.deepEqual(f.wire.installs, ['sample']);
});


const SYNTHETIC_MANIFEST = { schemaVersion: 3, minCindyVersion: '0.1.61', id: 'synthetic-tool', name: 'Synthetic tool',
  kind: 'chip', version: '1.0.0', entry: 'main.js',
  tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] } as unknown as GhostManifest;
const SYNTHETIC_PLUGIN = { ghostId: 'synthetic-tool', pluginId: 'plg_synthetic', releaseId: 'rel_synthetic', key: 'plugin:_root:synthetic-tool' };
const SYNTHETIC_HOST = { id: 'box', displayName: 'Box', hostname: 'box.example.invalid', port: 22, user: 'dev', hostKey: 'SHA256:' + 'A'.repeat(43) };
const TRANSFER_KEYS = ['skill:notes', SYNTHETIC_PLUGIN.key, 'secrets', 'ssh:box'];
const syntheticCatalog = () => ({ pluginId: SYNTHETIC_PLUGIN.pluginId, releaseId: SYNTHETIC_PLUGIN.releaseId, version: '1.0.0',
  consent: evaluateGhostInstallConsent(null, SYNTHETIC_MANIFEST) });

function transferSnapshot(settings: { id: string; values: Record<string, unknown> }[] = []) {
  return snapshot({
    skills: [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }],
    plugins: [{ name: 'Synthetic tool', ghostId: SYNTHETIC_PLUGIN.ghostId, version: '1.0.0', namespace: null,
      pluginId: SYNTHETIC_PLUGIN.pluginId, source: 'market', marketName: null, enabled: true, setupReady: null }],
    hints: { builtinKeys: ['brave'], imChannels: [], sshHostCount: 1 }, sshHosts: [SYNTHETIC_HOST], settings, transfer: 2,
  });
}

function hostTransfer(keyFile: string) {
  type Config = { id: string; hostname: string; port: number; user: string; identityFile: string; managedByCindy: boolean };
  const state = {
    manifest: SYNTHETIC_MANIFEST, ghosts: [] as InstalledGhost[], installs: 0, builtin: new Map<string, string>(), hosts: [] as { config: Config }[],
    trust: new Map<string, string>(), keys: 0, connects: 0, writes: [] as string[],
    beforeWrite: async (_step: string) => {},
  };
  const write = async (step: string, check: () => void) => {
    check();
    await state.beforeWrite(step);
    check();
    state.writes.push(step);
  };
  const ports: SetupHostTransferPorts = {
    plugins: {
      sourceNames: async () => [],
      addSource: async () => assert.fail('No market source is needed'),
      detail: async () => ({ releaseId: SYNTHETIC_PLUGIN.releaseId, manifest: state.manifest }),
      release: async () => ({ releaseId: SYNTHETIC_PLUGIN.releaseId, version: '1.0.0', manifest: state.manifest }),
      visible: async ids => ids.filter(id => id === SYNTHETIC_PLUGIN.pluginId),
      async install(id, selection, prompt, check) {
        assert.deepEqual([id, selection.expectedReleaseId], [SYNTHETIC_PLUGIN.pluginId, SYNTHETIC_PLUGIN.releaseId]);
        const allowed = await prompt({ initiator: 'user', origin: 'market', facts: evaluateGhostInstallConsent(null, state.manifest)! });
        if (!allowed) throw Object.assign(new Error('Install declined'), { code: 'CONSENT_DECLINED' });
        await write('plugin', check);
        state.installs++;
        const ghost = { manifest: state.manifest, namespace: null, enabled: true, builtin: false, instanceKey: SYNTHETIC_MANIFEST.id,
          approval: { state: 'approved', revision: 1 }, publishingSource: { kind: 'public-market', pluginId: SYNTHETIC_PLUGIN.pluginId } } as unknown as InstalledGhost;
        state.ghosts.push(ghost);
        return { ghost };
      },
      roster: () => state.ghosts,
      setEnabled: async () => assert.fail('The plugin keeps its source state'),
      setupMissing: () => null,
    },
    secrets: {
      provider: { create: async () => assert.fail('No provider is selected') },
      mcp: { create: async () => assert.fail('No MCP server is selected'), storeToken: () => assert.fail(), refresh: async () => {} },
      builtin: {
        has: id => state.builtin.has(id),
        store(id, value, admit) {
          admit();
          state.writes.push('builtin');
          state.builtin.set(id, value);
        },
      },
      plugins: { roster: () => state.ghosts, saved: () => false, store: () => assert.fail(), changed() {} },
      providerIds: async () => [], mcpIds: async () => [],
    },
    ssh: {
      hydrate: async () => {},
      hosts: () => state.hosts,
      trust: {
        get: async key => state.trust.get(key) ?? null,
        async pin(key, fingerprint, expected) {
          if ((state.trust.get(key) ?? null) !== expected) return false;
          state.trust.set(key, fingerprint);
          return true;
        },
      },
      async mutate(change, raw, check) {
        await write('ssh-' + change, check);
        if (change === 'remove') state.hosts = state.hosts.filter(item => item.config.id !== raw.id);
        else state.hosts.push({ config: { id: String(raw.id), hostname: String(raw.hostname), port: Number(raw.port), user: String(raw.user),
          identityFile: String(raw.identityFile), managedByCindy: true } });
      },
      async connect() {
        state.connects++;
      },
      async disconnect() {},
      async generateKey(check) {
        await write('ssh-key', check);
        state.keys++;
        return { privateKeyPath: keyFile, publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7 host@test' };
      },
    },
  };
  return { state, ports };
}

async function hostExecution(t: TestContext,
  mode: 'host' | 'absent' | 'old-window' | 'v4-window' | 'v4-host' | 'v5-host' | 'v7-host' | 'v7-window' | 'v7-offer' | 'wrong-root' | 'one-key' = 'host',
  options: { liveOwner?: boolean; market?: true; transfer?: true } = {}) {
  const skillsRoot = path.join(os.homedir(), '.agents', 'skills');
  await fs.rm(path.join(skillsRoot, 'notes'), { recursive: true, force: true });
  t.after(() => fs.rm(path.join(skillsRoot, 'notes'), { recursive: true, force: true }));
  const sourceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-source-skills-'));
  t.after(() => fs.rm(sourceRoot, { recursive: true, force: true }));
  await fs.mkdir(path.join(sourceRoot, 'notes'));
  await fs.writeFile(path.join(sourceRoot, 'notes', 'SKILL.md'), '---\nname: notes\ndescription: Synthetic notes\n---\nBody\n');
  const unused = (): never => assert.fail('Unexpected migration effect');
  const effects = { host: 0, desktop: 0, archives: 0, confirms: 0, progress: [] as string[],
    events: [] as import('../../../desktop/src/shared/setupMigration.js').SetupMigrationProgress[],
    onConfirm: async () => {}, confirmAnswer: true, dropReply: false, onAnswer: async (_action: string) => {},
    onPack: async (_name: string) => {}, onInstalled: (_count: number) => {}, onDesktop: (_count: number) => {},
    beforeContinue: async () => {}, continued: 0, prepared: 0, fetched: [] as string[], downloads: 0,
    endSession: () => {}, beforeDownload: async () => {}, desktopInstalls: 0, desktopSettings: 0,
    sshKeys: 0, sshHosts: [] as string[], consents: 0, consentAnswer: true, desktopPlugins: 0, desktopKeys: [] as string[],
    desktopScans: 0, claudeRoot: '', beforeScan: async () => {}, legacyPreview: false as boolean | 'v1', targetSkills: undefined as unknown,
    staleView: undefined as (() => Record<string, unknown>) | undefined, staleSkills: false,
    checklistDone: (_item: import('../../../desktop/src/shared/setupMigration.js').SetupMigrationChecklistItem): boolean | null => null };
  const listCustomizations = async () => {
    await effects.beforeScan();
    const items = [];
    for (const root of effects.claudeRoot ? [effects.claudeRoot, skillsRoot] : [skillsRoot]) {
      const names = await fs.readdir(root).catch(() => [] as string[]);
      items.push(...names.filter(name => !name.startsWith('.')).map(name => ({ kind: 'skill' as const,
        engine: 'claude-code', scope: 'user', name, absolutePath: path.join(root, name), mdPath: path.join(root, name, 'SKILL.md') })));
    }
    return { errors: [], items };
  };
  const scan = async () => (await scanAllSkills({ projects: [] }, { listCustomizations } as never)).skills;
  let stopped = Promise.withResolvers<void>();
  let admission: (() => void) | undefined;
  let wiring!: SharedWiringServices;
  const archive = await packSkillZip(path.join(sourceRoot, 'notes'), { timeoutMs: 30_000 });
  const network: SetupSkillNetwork = {
    canUseCloud: () => true,
    fetch: () => async <T,>(route: string) => {
      effects.fetched.push(route);
      return (route.includes('/download')
        ? { url: 'https://skills.invalid/notes.zip', expiresAt: '', fileHash: archive.sha256, fileSize: archive.size, zipSha256: archive.sha256 }
        : { version: '1.0.0' }) as T;
    },
    async download(options, check) {
      await effects.beforeDownload();
      check();
      effects.downloads++;
      await fs.writeFile(options.targetPath, archive.buffer);
      return { path: options.targetPath, size: archive.size, sha256: archive.sha256, fromCache: false, durationMs: 0, resumedFromBytes: 0 };
    },
  };
  const remote = hostTransfer(path.join(os.tmpdir(), 'setup-host-key-' + randomUUID()));
  const f = await fixture(t, {
    hostExecution: true,
    services(services) {
      Object.assign(services, { account: { realm: 'global', authenticated: true }, accountUser: { id: 'synthetic-a' },
        agentGraph: { maker: { listCustomizations }, ensureSharedGlobalSkills: async () => { effects.prepared++; } },
        currentGateway: () => null });
      const admission = createSessionControlAdmission((services as unknown as SharedWiringServices).admission, getActiveDataOwnerPushStamp, () => () => {});
      effects.endSession = () => admission?.dispose();
      t.after(effects.endSession);
      Object.assign(services, { sessionControlAdmission: admission, hostLog: { info() {}, warn() {} } });
      services.hostMemorySettings = { profileDir: services.profileDir, getRuntime: () => null,
        readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
        profileHoldGeneration: () => 0, assertWritable() {} };
      wiring = services as unknown as SharedWiringServices;
    },
    second(second) {
      const previewSkills = second.setupPreviewSkills;
      second.setupPreviewSkills = async wanted => effects.staleSkills ? new Map() : previewSkills(wanted);
      const production = options.market || options.transfer ? createSetupHostExecution({ ...hostSetupExecutionSources(wiring, {
        maker: () => wiring.agentGraph?.maker as never, managedRoots: () => [],
        prepare: () => wiring.agentGraph?.ensureSharedGlobalSkills(),
      }, network), ...(options.transfer ? { transfer: () => remote.ports } : {}) }) : second.setupExecution!;
      if (mode === 'host') second.setupExecution = async (ports, source) => {
        admission = ports.admission;
        try { return await production(ports, source); } finally { stopped.resolve(); }
      };
      if (mode === 'absent') second.setupExecution = undefined;
      if (mode === 'old-window' || mode === 'v4-window') second.setupExecution = (ports, source) =>
        production({ ...ports, window: op => ports.window(op.action === 'handoff' ? { ...op, version: mode === 'v4-window' ? 4 : 1 } : op) }, source);
      if (mode === 'v7-window') second.setupExecution = production;
      if (mode === 'v7-offer') second.setupExecution = (ports, source) => production({ ...ports, async window(op) {
        if (op.action === 'handoff') return ports.window({ ...op, version: 8 });
        const reply = await ports.window(op);
        return op.action === 'capabilities' ? { ...reply, setupHostExecution: 7 } : reply;
      } }, source);
      if (mode === 'v4-host' || mode === 'v5-host' || mode === 'v7-host') second.setupExecution = (ports, source) => production({ ...ports, async window(op) {
        if (op.action !== 'capabilities') return ports.window(op);
        const maximum = mode === 'v7-host' ? 7 : mode === 'v5-host' ? 5 : 4;
        const reply = await ports.window(maximum > 4 ? { action: 'capabilities', maxVersion: maximum } : { action: 'capabilities' });
        const version = reply?.setupHostExecution;
        if (typeof version !== 'number' || version < 1 || version > maximum) {
          throw Object.assign(new Error('Original window cannot hand migration to this service'), { code: 'PRECONDITION_FAILED' });
        }
        return reply;
      } }, source);
      if (mode === 'one-key') second.setupExecution = (ports, source) =>
        production({ ...ports, window: op => ports.window(op.action === 'handoff' ? { ...op, selection: undefined } : op) }, source);
    },
  });
  f.after(f.services.eventHub.subscribe((event: { type: string; channel?: string; ownerStamp?: unknown }) => {
    if (event.type === 'plugin_push' && event.channel === SKILLHUB_LOCAL_STATE_CHANGED) {
      assert.deepEqual(event.ownerStamp, getActiveDataOwnerPushStamp());
      effects.onInstalled(++effects.host);
    }
  }));
  await reconcileHostSkillProjectionOwner({ userDataDir: f.profile, ownerId: f.owner.dataOwnerId! });
  const peer = createSetupTransferSource({
    ownerKey: () => 'synthetic-peer', requesterName: async () => 'This', describeSecrets: async () => [],
    describeSshHosts: async hosts => [...hosts], describeSkills: async names => [...names],
    async packSkill(name) {
      effects.archives++;
      await effects.onPack(name);
      return packSkillZip(path.join(sourceRoot, name), { timeoutMs: 30_000 });
    },
    sshKeyFingerprint: () => null,
    async confirm() {
      effects.confirms++;
      await effects.onConfirm();
      return effects.confirmAnswer;
    },
    collectSecrets: async request => ({ providers: [], mcpServers: [], plugins: [],
      builtinKeys: request.builtinKeys.map(id => ({ id, value: 'synthetic-' + id })) }),
    authorizeSsh: async request => request.hosts.map(host => ({ host, outcome: 'added' as const })),
  });
  f.session.value = snapshot({ skills: [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }], transfer: 2 });
  f.session.transfer = async request => {
    try {
      return { ok: true, result: await peer(request, 'self') };
    } catch (error) {
      const code = /\b(?:SETUP|SKILL)_[A-Z0-9_]+\b/.exec((error as Error).message)?.[0] ?? 'SETUP_SOURCE_UNAVAILABLE';
      return { ok: false, error: { code: 'IPC_ERROR', message: `[${code}] setup transfer unavailable` } };
    }
  };
  const transfer = (deviceId: string) => setupTransferClient(deviceId, async (_target, request) =>
    await f.session.transfer!(request) as { ok: true; result: unknown });
  const client = new WebSocket(f.url.replace('http:', 'ws:') + '/control/platform/socket', {
    headers: { authorization: 'Bearer ' + f.token, 'x-cindy-host-instance': 'device-host' },
  });
  const rpc = createHostPlatformRpc(client, {
    assertCurrent() {},
    async execute(op: unknown, signal: AbortSignal) {
      const request = op as Record<string, unknown>;
      if (request.method === 'identity') return { pid: process.pid, id: 'setup-window', protocol: 1 };
      if (request.method === 'ready') return true;
      assert.equal(request.method, 'setup.window');
      if (request.action === 'plan') effects.targetSkills = request.targetSkillsV2 !== undefined ? request.targetSkillsV2 : request.targetSkillsV1;
      const answer = await answerSetupWindow(request, signal);
      if (request.action === 'open' && effects.legacyPreview) {
        return effects.legacyPreview === 'v1' ? { legacyMigrated: false, targetSkillsVersion: 1 } : { legacyMigrated: false };
      }
      await effects.onAnswer(String(request.action));
      return answer;
    },
  });
  f.after(() => { rpc.close(); f.bridge.close(); installSetupHostApply(undefined); });
  await f.bridge.call({ method: 'ready' });
  const store = setupMigrationStateStore(f.account);
  const dataOwner = () => getActiveDataOwnerPushStamp().dataOwnerId;
  const owner = () => 'client:' + dataOwner() + ':' + getActiveDataOwnerPushStamp().ownerGeneration;
  const identity = () => ({ userId: 'synthetic-a', dataOwnerId: dataOwner() });
  const otherProfile = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-other-profile-'));
  t.after(() => fs.rm(otherProfile, { recursive: true, force: true }));
  const desktopProfile = () => resolveAttachedServiceProfile(mode === 'wrong-root' ? otherProfile : f.profile);
  assert.equal(ownerScopedPath(f.profile, dataOwner()!), f.account);
  const desktop = { fence: createSetupApplyFence(() => f.account), service: undefined as unknown as ReturnType<typeof createSetupMigrationService> };
  const settingsPath = path.join(f.account, 'portable.json');
  const openSettings = () => createOverrideSettingsFile({
    filePath: () => settingsPath, label: 'setup-continuation', defaults: { limit: 1 },
    normalize: raw => ({ limit: (raw as { limit: number }).limit }), log: { info() {}, warn() {} },
  });
  const settings = portableOverrideSettings(openSettings());
  const counted = (portable: PortableOverrideSettings): PortableOverrideSettings => ({
    readCustomized: () => effects.staleView?.() ?? portable.readCustomized(),
    applyPatch(...args) {
      effects.desktopSettings++;
      return portable.applyPatch(...args);
    },
  });
  const shortcuts = new AppShortcutStore({ getFilePath: () => path.join(f.profile, APP_SHORTCUTS_FILE_NAME), platform: 'darwin' });
  const providerOrder = counted(providerOrderPortableSettings);
  const quiet = { info() {}, warn() {} };
  const auxiliaryPreview = portableOverrideSettings(createOverrideSettingsFile({
    filePath: () => path.join(f.account, 'auxiliary-preview.json'), label: 'setup-auxiliary-preview', defaults: { models: [] as string[] },
    normalize: raw => ({ models: (raw as { models: string[] }).models }), log: quiet,
  }));
  const retry = createSilentEncryptedRetryStore({ getUserDataDir: () => f.profile });
  const v8Groups = [{ id: 'goal', settings: counted(goalPortableSettings) },
    { id: 'pluginConcurrency', settings: counted(pluginConcurrencyPortableSettings) },
    { id: 'providerFastPolicy', settings: counted(providerFastPolicyPortableSettings) },
    { id: 'sharedGlobalSkills', settings: counted(sharedGlobalSkillsPortableSettings) }];
  const start = () => {
    const fence = desktop.fence = createSetupApplyFence(() => f.account);
    const service = desktop.service = createSetupMigrationService({
      platform: 'darwin', now: Date.now, ownerKey: owner, hostClient: true,
      executionRoot: () => f.account, executionWriter: () => fence.assertWriter(),
      targetGhosts: () => options.transfer ? setupGhostFacts(remote.state.ghosts) : [], marketNames: async () => new Set(),
      catalog: async () => new Map([[SYNTHETIC_PLUGIN.pluginId, syntheticCatalog()]]),
      async localSkills() { effects.desktopScans++; throw Error('Client has no Maker'); },
      providerIds: async () => new Set(), mcpIds: async () => new Set(),
      builtinTools: async () => new Map(), builtinKeys: () => new Set(), sshHostIds: async () => new Set(),
      access: () => ({ remoteControlEnabled: false, keepAwake: false }),
      looksNew: async () => true, legacyMigrated: () => false, checklistItemDone: item => effects.checklistDone(item),
      listDevices: unused, invokeRemote: unused,
      settingsGroups: [{ id: 'windowBehavior', settings }, { id: 'memory', settings: counted(portableOverrideSettings(getMemorySettingsStore(f.account))) },
        { id: 'collaboration', settings: counted(createCollaborationPortableSettings(f.profile, quiet)) },
        { id: 'silentStopAutoResume', settings: counted(portableOverrideSettings(createSilentStopAutoResumeSettingsFile(() => f.profile, quiet))) },
        { id: 'auxiliaryModels', settings: counted(auxiliaryPreview) },
        ...['appearance', 'lspMode', 'browserBackend'].map(id => ({ id, settings: counted({ readCustomized: () => ({}), applyPatch: unused }) })),
        { id: 'appShortcuts', samePlatformOnly: true, settings: counted(shortcuts.portableSettings()) },
        { id: 'providerOrder', settings: providerOrder },
        { id: 'silentEncryptedRetry', settings: counted(retry.silentEncryptedRetryPortableSettings) }, ...v8Groups],
      readState: () => store.readStrict(), writeState: unused,
      updateState: (edit, check, publishLocked) => store.updateAtomic(({ value }) => edit(value),
        { assertWritable: check, preserveDefaults: true, publishLocked }),
      source: {
        platform: 'darwin', now: Date.now, settingsGroups: [], readRendererPrefs: unused, readPlugins: unused,
        pluginSetupReady: unused, readMarketSources: unused, readSkills: unused, readMcpServers: unused,
        readProviders: unused, isUserProvider: unused, readBuiltinToolOverrides: unused, readAccess: unused,
        readHints: unused, readSshHosts: unused,
      },
      transfer: deviceId => ({
        transfer: transfer(deviceId),
        importLocalSkill: setupLocalSkillImporter({ identity, inspect: inspectLocalSkill, changed: () => { effects.onDesktop(++effects.desktop); },
          install: params => importLocalSkill({ userDataDir: () => f.profile,
            getCurrentDataOwnerId: () => identity().dataOwnerId, getCurrentUserId: () => identity().userId }, params) }),
        createProvider: unused, createMcpServer: unused, hasBuiltinKey: () => false,
        storeBuiltinKey(id) { effects.desktopKeys.push(id); return true; },
        pluginInstanceKey: unused, storePluginSecrets: unused,
        async generateSshKey() {
          effects.sshKeys++;
          return { privateKeyPath: path.join(f.profile, 'setup-ssh-key'), publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7 setup@test' };
        },
        async addSshHost(host) {
          effects.sshHosts.push(host.id);
          return { outcome: 'done' as const };
        },
      }),
      apply: {
        marketNames: unused, addMarketSource: unused, pluginSetupMissing: () => null,
        pluginDetail: async () => ({ releaseId: SYNTHETIC_PLUGIN.releaseId, manifest: SYNTHETIC_MANIFEST }),
        async installPlugin() {
          effects.desktopPlugins++;
          return { instanceKey: SYNTHETIC_MANIFEST.id, enabled: true, version: '1.0.0', pluginId: SYNTHETIC_PLUGIN.pluginId, approval: 'approved:1' };
        },
        findGhost: () => null, setPluginEnabled: unused,
        setSkillEnabled: setupSkillEnabledSetter({ acquire: name => tryAcquireSkillInstallLock(name, 'market-uninstall'),
          setEnabled: setCindySkillEnabled, changed: () => { effects.onDesktop(++effects.desktop); } }),
        async installSkill(name) {
          effects.desktopInstalls++;
          await fs.mkdir(path.join(skillsRoot, name), { recursive: true });
          await fs.writeFile(path.join(skillsRoot, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Desktop\n---\nBody\n`);
          return { absolutePath: path.join(skillsRoot, name) };
        },
        findSkill: setupSkillLookup(scan, getSkillInstallLockOwner),
      },
    });
    const window = mode !== 'v7-window' ? service : { ...service, reserveHostPlan(raw: unknown, senderId: number) {
      const reserved = service.reserveHostPlan(raw, senderId);
      const newer = reserved?.request.keys.filter(isSetupHostV8SettingsKey) ?? [];
      if (!reserved || !newer.length) return reserved;
      if (newer.length === reserved.request.keys.length) {
        reserved.settle(false);
        return null;
      }
      reserved.deferToDesktop(newer);
      return reserved;
    } };
    installSetupWindow({
      service: window, owner, fence, accountState: () => ({ generation: getActiveDataOwnerPushStamp().ownerGeneration, boundaryPending: false }), executionRoot: () => f.account, executionOwner: dataOwner, profile: desktopProfile,
      capture(sender) {
        const check = () => { if ((sender as { isDestroyed(): boolean }).isDestroyed()) throw Error('closed'); };
        return { senderId: sender.id, document: sender, generation: 1, assertCurrent: check, assertDelivery: check };
      },
    });
  };
  start();
  const previewEntry = HOST_IPC_ROUTE_ENTRIES.find(item => item.channel === preview)!;
  const api = await f.open();
  const stream = { id: api.connection, instance: 'device-host', owner: f.owner, signal: new AbortController().signal };
  const proxy = createHostIpcProxy({
    baseUrl: f.url, token: f.token, instanceId: stream.instance, modelConnection: () => stream,
    readOwner: () => options.liveOwner
      ? { ...getActiveDataOwnerPushStamp(), canEnterApp: !!getActiveDataOwnerPushStamp().dataOwnerId }
      : { ...f.owner, canEnterApp: true },
    applyAuthState() { assert.fail(); },
    documentPolicy: HOST_IPC_ROUTE_DOCUMENT_POLICY,
  });
  let currentDocument!: (sender: Electron.WebContents) => { id: string; signal: AbortSignal };
  let previewHandler!: (event: unknown, ...args: unknown[]) => Promise<unknown>;
  const registered = registerHostIpcProxies({
    ipcMain: { removeHandler() {}, handle(channel, handler) { if (channel === preview) previewHandler = handler as typeof previewHandler; } },
    proxy, entries: [previewEntry],
    admit: {
      'trusted-app-renderer': () => {},
      'trusted-main-shell-renderer': () => assert.fail(),
      'trusted-main-window-main-frame': () => assert.fail(),
    },
    trackWebContents(track) { currentDocument = track; },
  });
  assert.deepEqual(registered, [preview]);
  installSetupHostApply(createSetupHostApplyPort({
    instance: 'device-host', document: sender => currentDocument(sender),
    async invoke(entry, args, document) {
      const reply = await proxy.invoke(entry, args, document);
      if (effects.dropReply) throw Object.assign(new Error('lost receipt'), { code: 'RESULT_UNKNOWN' });
      return reply;
    },
  }));
  async function window(id: number) {
    const view = { closed: false };
    const frame = { isDestroyed: () => false, detached: false, parent: null };
    const sender = Object.assign(new EventEmitter(), { id, mainFrame: frame, isDestroyed: () => view.closed });
    const event = { sender, senderFrame: frame } as unknown as Parameters<typeof invokeSetupWindow>[0];
    return {
      view,
      close() { view.closed = true; sender.emit('destroyed'); },
      navigate() {
        sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
        sender.emit('did-navigate');
      },
      async plan() {
        return await previewHandler(event, 'peer') as import('../../../desktop/src/shared/setupMigration.js').SetupMigrationPlan;
      },
      async request() {
        const plan = await this.plan();
        assert.deepEqual(plan.skills.map(item => [item.key, item.state, item.localTransfer ?? null]), [['skill:notes', 'ready', true]]);
        return { planId: plan.planId, keys: ['skill:notes'], approvedPluginKeys: [] };
      },
      apply(raw: unknown) {
        const emit = (item: import('../../../desktop/src/shared/setupMigration.js').SetupMigrationProgress) => {
          effects.progress.push(item.phase);
          effects.events.push(item);
        };
        const consent = async () => {
          effects.consents++;
          return effects.consentAnswer;
        };
        return dispatchSetupApply(event, raw, emit, async continuation => {
          if (continuation) {
            effects.continued++;
            await effects.beforeContinue();
          }
          return await desktop.fence.admit(() =>
            desktop.service.applyWindowRequest(continuation?.request ?? raw, id, consent, emit, continuation?.token));
        }, consent);
      },
    };
  }
  const a = await window(1);
  const installed = () => sync.existsSync(path.join(skillsRoot, 'notes', 'SKILL.md'));
  async function next(name: string) {
    await fs.mkdir(path.join(sourceRoot, name));
    await fs.writeFile(path.join(sourceRoot, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Synthetic ${name}\n---\nBody\n`);
    t.after(() => fs.rm(path.join(skillsRoot, name), { recursive: true, force: true }));
    f.session.value = snapshot({ skills: [{ name, version: null, enabled: true, catalogScope: null, origin: null }], transfer: 2 });
  }
  async function pair() {
    await next('second');
    f.session.value = snapshot({ skills: ['notes', 'second'].map(name =>
      ({ name, version: null, enabled: true, catalogScope: null, origin: null })), transfer: 2 });
  }
  const has = (name: string) => sync.existsSync(path.join(skillsRoot, name, 'SKILL.md'));
  const body = (name: string) => sync.readFileSync(path.join(skillsRoot, name, 'SKILL.md'), 'utf8');
  async function userSkill(name: string, text: string) {
    await fs.mkdir(path.join(skillsRoot, name), { recursive: true });
    await fs.writeFile(path.join(skillsRoot, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Mine\n---\n${text}\n`);
  }
  const installElsewhere = createSetupMarketSkillInstall({
    network, userDataDir: () => f.profile, identity, admission() {}, changed() {},
  });
  return { ...f, a, window, effects, installed, has, body, userSkill, installElsewhere, desktop, skillsRoot, restart: start, next, pair, openSettings, retry, remote,
    async revoked() {
      for (let attempt = 0; attempt < 3000; attempt++) {
        try { admission!(); } catch { return; }
        // real-wait: Host learns of the closed window only through the proxy's asynchronous document retirement.
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail('Host never observed the closed window');
    },
    stopped: async () => { await stopped.promise; stopped = Promise.withResolvers<void>(); },
    writer: () => readSetupWriter(f.account) };
}

const codeOf = (error: unknown) => (error as { code?: string }).code;

test('setup apply from the original window hands one local Skill to Host and reports progress and results', async t => {
  const f = await hostExecution(t);
  const request = await f.a.request();
  const answer = await f.a.apply(request);
  assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' }]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.confirms], [1, 0, 1, 1]);
  assert.ok(f.installed());
  assert.ok(f.effects.progress.includes('running') && f.effects.progress.at(-1) === 'done', f.effects.progress.join());
  assert.deepEqual([...new Set(f.effects.events.map(item => item.planId))], [request.planId]);
  assert.ok(f.effects.events.some(item => typeof item.confirmCode === 'string' && item.confirmCode.length > 0));
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  assert.equal((await read(f.migration)).lastRun.sourceDeviceId, 'peer');
  await assert.rejects(f.a.apply(request), (error: unknown) => codeOf(error) === 'SETUP_PLAN_EXPIRED');
  const again = await f.a.plan();
  assert.deepEqual(again.skills.map(item => item.state), ['present']);
  assert.equal(f.effects.host + f.effects.desktop, 1);
});

test('setup apply keeps a Skill that is disabled on the source disabled after Host imports it', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ skills: [{ name: 'notes', version: null, enabled: false, catalogScope: null, origin: null }], transfer: 2 });
  const answer = await f.a.apply(await f.a.request());
  assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' }]);
  assert.deepEqual([f.effects.desktop, f.effects.archives], [0, 1]);
  assert.ok(f.installed());
  assert.equal(isCindySkillEnabled(path.join(f.skillsRoot, 'notes')), false);
  assert.equal(f.effects.host, 2);
  assert.deepEqual((await f.a.plan()).skills.map(item => item.state), ['present']);
});

test('setup apply retries a Skill whose disable failed on Host without reimporting it or sticking in reconciliation', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ skills: [{ name: 'notes', version: null, enabled: false, catalogScope: null, origin: null }], transfer: 2 });
  const busy: { release?: (() => void) | null } = {};
  f.effects.onInstalled = count => {
    if (count === 1) busy.release = tryAcquireSkillInstallLock('notes', 'market-install');
  };
  const first = await f.a.apply(await f.a.request());
  assert.equal(first.results[0].outcome, 'failed');
  assert.ok(f.installed());
  assert.equal(isCindySkillEnabled(path.join(f.skillsRoot, 'notes')), true);
  assert.ok(busy.release);
  busy.release();
  const b = await f.window(2);
  const plan = await b.plan();
  const hosted = f.effects.host;
  const again = await b.apply({ planId: plan.planId, keys: ['skill:notes'], approvedPluginKeys: [] });
  assert.deepEqual(again.results, [{ key: 'skill:notes', outcome: 'done' }]);
  assert.deepEqual([f.effects.desktop, f.effects.archives, f.effects.host - hosted], [0, 1, 1]);
  assert.equal(isCindySkillEnabled(path.join(f.skillsRoot, 'notes')), false);
  assert.deepEqual((await f.a.plan()).skills.map(item => item.state), ['present']);
});

test('setup apply keeps the standalone Desktop path when Host or its profile does not accept before sealing', async t => {
  for (const mode of ['absent', 'old-window', 'wrong-root'] as const) {
    await t.test(mode, async t => {
      const f = await hostExecution(t, mode);
      const answer = await f.a.apply(await f.a.request());
      assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' }]);
      assert.deepEqual([f.effects.host, f.effects.desktop], [0, 1]);
      assert.equal(f.writer().writer, 'desktop');
      assert.equal(f.writer().epoch, 0);
    });
  }
});

test('setup apply runs once for duplicate requests and refuses another window or a replaced source', async t => {
  await t.test('duplicate', async t => {
  const f = await hostExecution(t);
  const request = await f.a.request();
  const b = await f.window(2);
  await assert.rejects(b.apply(request));
  const answers = await Promise.allSettled([f.a.apply(request), f.a.apply(request)]);
  assert.equal(answers.filter(item => item.status === 'fulfilled').length, 1, JSON.stringify(answers));
  assert.equal(f.effects.host, 1);
  });
  await t.test('replaced source', async t => {
  const g = await hostExecution(t);
  const next = await g.a.request();
  g.session.epoch++;
  await assert.rejects(g.a.apply(next));
  assert.deepEqual([g.effects.host, g.effects.desktop, g.effects.archives], [0, 0, 0]);
  assert.equal(g.writer().writer, 'desktop');
  });
});

test('setup apply after sealing never falls back when the window closes or Host is held', async t => {
  await t.test('window closed', async t => {
  const f = await hostExecution(t);
  f.effects.onConfirm = async () => { f.a.close(); };
  await assert.rejects(f.a.apply(await f.a.request()));
  await f.stopped();
  assert.deepEqual([f.effects.host, f.effects.desktop], [0, 0]);
  assert.equal(f.installed(), false);
  const role = f.writer();
  assert.equal(role.writer, 'host');
  assert.equal((role as { claimed?: boolean }).claimed, true);
  await assert.rejects((await f.window(2)).request());
  f.restart();
  await assert.rejects((await f.window(3)).request());
  assert.deepEqual([f.effects.host, f.effects.desktop, f.installed()], [0, 0, false]);
  });
  await t.test('held after takeover', async t => {
  const g = await hostExecution(t);
  g.effects.onConfirm = async () => { g.hold(); };
  await assert.rejects(g.a.apply(await g.a.request()));
  await g.stopped();
  assert.deepEqual([g.effects.host, g.effects.desktop], [0, 0]);
  const role = g.writer();
  assert.equal(role.writer, 'host');
  assert.equal((role as { claimed?: boolean }).claimed, true);
  g.state.held = false;
  await assert.rejects((await g.window(3)).request());
  g.restart();
  await assert.rejects((await g.window(4)).request());
  assert.equal(g.writer().writer, 'host');
  assert.deepEqual([g.effects.host, g.effects.desktop], [0, 0]);
  assert.equal(g.installed(), false);
  });
});

test('setup apply with a lost Host receipt is not replayed and reconciles after Desktop restarts', async t => {
  const f = await hostExecution(t);
  f.effects.dropReply = true;
  await assert.rejects(f.a.apply(await f.a.request()), (error: unknown) => codeOf(error) === 'RESULT_UNKNOWN');
  assert.deepEqual([f.effects.host, f.effects.desktop], [1, 0]);
  assert.ok(f.installed());
  assert.equal(f.writer().writer, 'desktop');
  f.effects.dropReply = false;
  f.restart();
  const plan = await (await f.window(2)).plan();
  assert.deepEqual(plan.skills.map(item => item.state), ['present']);
  assert.equal((await read(f.migration)).lastRun.sourceDeviceId, 'peer');
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives], [1, 0, 1]);
});

test('setup apply held at the finished reply returns the role only through a fresh authorized preview', async t => {
  const f = await hostExecution(t);
  f.effects.onAnswer = async action => {
    if (action !== 'finished') return;
    f.effects.onAnswer = async () => {};
    f.hold();
  };
  await assert.rejects(f.a.apply(await f.a.request()));
  await f.stopped();
  assert.deepEqual([f.effects.host, f.effects.desktop, f.installed()], [1, 0, true]);
  assert.equal((f.writer() as { claimed?: boolean }).claimed, true);
  await assert.rejects((await f.window(2)).plan());
  assert.equal((f.writer() as { claimed?: boolean }).claimed, true);
  f.state.held = false;
  f.restart();
  const plans = await Promise.all([3, 4].map(async id => (await f.window(id)).plan()));
  assert.deepEqual(plans.map(plan => plan.skills.map(item => item.state)), [['present'], ['present']]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  await f.next('notes-next');
  const later = await f.window(5);
  const plan = await later.plan();
  assert.deepEqual(plan.skills.map(item => [item.key, item.state]), [['skill:notes-next', 'ready']]);
  const answer = await later.apply({ planId: plan.planId, keys: ['skill:notes-next'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results, [{ key: 'skill:notes-next', outcome: 'done' }]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives], [2, 0, 2]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 4 });
});

test('setup apply closed at the finished reply returns the role to a fresh window once the run drains', async t => {
  const f = await hostExecution(t);
  f.effects.onAnswer = async action => {
    if (action !== 'finished') return;
    f.effects.onAnswer = async () => {};
    f.a.close();
    await f.revoked();
  };
  await assert.rejects(f.a.apply(await f.a.request()));
  await f.stopped();
  assert.deepEqual([f.effects.host, f.effects.desktop, f.installed()], [1, 0, true]);
  assert.equal((f.writer() as { claimed?: boolean }).claimed, true);
  f.restart();
  const plan = await (await f.window(3)).plan();
  assert.deepEqual(plan.skills.map(item => item.state), ['present']);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives], [1, 0, 1]);
});

for (const boundary of ['none', 'account', 'generation', 'sign-out', 'navigation'] as const) {
  test(`setup apply finished on Host before a late reply with ${boundary === 'none' ? 'no' : `a ${boundary}`} change delivers only to the unchanged context and keeps the receipt`, async t => {
    const f = await hostExecution(t, 'host', { liveOwner: true });
    let progressAtBoundary = -1;
    f.effects.onAnswer = async action => {
      if (action !== 'finished') return;
      f.effects.onAnswer = async () => {};
      progressAtBoundary = f.effects.progress.length;
      if (boundary === 'account' || boundary === 'generation') f.switchOwner('synthetic-b');
      if (boundary === 'generation') f.switchOwner('synthetic-a');
      if (boundary === 'sign-out') f.switchOwner(null);
      if (boundary === 'navigation') f.a.navigate();
    };
    const request = await f.a.request();
    const outcome = await f.a.apply(request).then(answer => answer.results, (error: unknown) => codeOf(error) ?? String(error));
    await f.stopped();
    type Run = { settled: boolean; effects: Array<{ result: string }> };
    const ledger = JSON.parse(await fs.readFile(path.join(f.account, 'setup-migration-apply.json'), 'utf8')) as
      { current: Run; interrupted?: Run; outstanding?: Run[] };
    const runs = [ledger.current, ...(ledger.interrupted ? [ledger.interrupted] : []), ...(ledger.outstanding ?? [])];
    t.diagnostic(`late-reply boundary=${boundary} outcome=${JSON.stringify(outcome)} host=${f.effects.host} desktop=${f.effects.desktop} archives=${f.effects.archives} progressAfter=${f.effects.progress.length - progressAtBoundary} receipts=${JSON.stringify(runs.map(run => [run.settled, run.effects.map(item => item.result)]))}`);
    assert.ok(progressAtBoundary >= 0);
    if (boundary === 'none') {
      assert.deepEqual(outcome, [{ key: 'skill:notes', outcome: 'done' }]);
    } else {
      assert.equal(outcome, 'RESULT_UNKNOWN', 'the result finished for the earlier context never reaches the new one');
      assert.equal(f.effects.progress.length, progressAtBoundary, 'no progress is delivered after the boundary');
    }
    assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.installed()], [1, 0, 1, true],
      'the Host effect ran once and Desktop neither fell back nor repeated it');
    assert.ok(runs.length > 0 && runs.every(run => run.settled && run.effects.every(item => item.result === 'returned')),
      'the Host receipt is kept as settled and returned');
    if (boundary === 'account' || boundary === 'sign-out') f.switchOwner('synthetic-a');
    f.restart();
    const back = await f.desktop.service.state();
    assert.equal(back.lastRun?.sourceName, 'Other', 'the original account reads back the finished run');
    if (boundary === 'none' || boundary === 'navigation') {
      const plan = await (await f.window(3)).plan();
      assert.deepEqual(plan.skills.map(item => item.state), ['present'], 'a fresh window reads the installed Skill back');
      assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives], [1, 0, 1]);
    }
  });
}

test('setup apply closed before any effect returns the claimed role and a fresh window runs the item once', async t => {
  const f = await hostExecution(t);
  f.effects.onAnswer = async action => {
    if (action !== 'check') return;
    f.effects.onAnswer = async () => {};
    f.a.close();
    await f.revoked();
  };
  await assert.rejects(f.a.apply(await f.a.request()));
  await f.stopped();
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.installed()], [0, 0, 0, false]);
  assert.equal((f.writer() as { claimed?: boolean }).claimed, true);
  f.restart();
  const fresh = await f.window(2);
  const answer = await fresh.apply(await fresh.request());
  assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' }]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives], [1, 0, 1]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 4 });
});

test('setup apply never hands the role to another window while the original run is still finishing', async t => {
  const f = await hostExecution(t);
  const late = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  f.effects.onAnswer = async action => {
    if (action !== 'finished') return;
    f.effects.onAnswer = async () => {};
    entered.resolve();
    await late.promise;
    f.hold();
  };
  const first = assert.rejects(f.a.apply(await f.a.request()));
  await entered.promise;
  await f.next('notes-next');
  const other = await f.window(2);
  const plan = await other.plan();
  assert.deepEqual(plan.skills.map(item => [item.key, item.state]), [['skill:notes-next', 'ready']]);
  await assert.rejects(other.apply({ planId: plan.planId, keys: ['skill:notes-next'], approvedPluginKeys: [] }),
    (error: unknown) => codeOf(error) === 'PRECONDITION_FAILED');
  assert.equal((f.writer() as { claimed?: boolean }).claimed, true);
  late.resolve();
  await first;
  await f.stopped();
  assert.equal((f.writer() as { claimed?: boolean }).claimed, true);
  f.state.held = false;
  const again = await f.window(3);
  const retry = await again.plan();
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  const answer = await again.apply({ planId: retry.planId, keys: ['skill:notes-next'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results, [{ key: 'skill:notes-next', outcome: 'done' }]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives], [2, 0, 2]);
});

const both = (plan: { planId: string }) => ({ planId: plan.planId, keys: ['skill:notes', 'skill:second'], approvedPluginKeys: [] });
const states = (plan: { skills: { key: string; state: string }[] }) => plan.skills.map(item => [item.key, item.state]);

test('setup apply hands two local Skills selected together to Host in one run', async t => {
  const f = await hostExecution(t);
  await f.pair();
  const plan = await f.a.plan();
  assert.deepEqual(states(plan), [['skill:notes', 'ready'], ['skill:second', 'ready']]);
  const answer = await f.a.apply(both(plan));
  assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' }, { key: 'skill:second', outcome: 'done' }]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.confirms], [2, 0, 2, 1]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'present'], ['skill:second', 'present']]);
});

async function mixedSelection(f: Awaited<ReturnType<typeof hostExecution>>) {
  f.session.value = snapshot({ skills: [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }],
    settings: [{ id: 'windowBehavior', values: { limit: 3 } }], transfer: 2 });
  const plan = await f.a.plan();
  assert.deepEqual(plan.settings.map(item => [item.key, item.state]), [['settings:windowBehavior', 'ready']]);
  return { planId: plan.planId, keys: ['skill:notes', 'settings:windowBehavior'], approvedPluginKeys: [] };
}

test('setup apply hands the local Skill of a mixed selection to Host and finishes the rest on Desktop once', async t => {
  const f = await hostExecution(t);
  const request = await mixedSelection(f);
  const prepared = f.effects.prepared;
  const answer = await f.a.apply(request);
  assert.ok(f.effects.prepared > prepared, 'the Host scan joins shared Skill preparation');
  assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' }, { key: 'settings:windowBehavior', outcome: 'done' }]);
  assert.deepEqual(answer.handledKeys, []);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.continued], [1, 0, 1, 1]);
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  assert.deepEqual([...new Set(f.effects.events.map(item => item.planId))], [request.planId]);
  assert.ok(f.effects.events.some(item => item.key === 'settings:windowBehavior' && item.phase === 'done'));
  assert.equal((await read(f.migration)).lastRun.sourceDeviceId, 'peer');
  await assert.rejects(f.a.apply(request), (error: unknown) => codeOf(error) === 'SETUP_PLAN_EXPIRED');
  const again = await f.a.plan();
  assert.deepEqual([again.skills.map(item => item.state), again.settings.map(item => item.state)], [['present'], ['present']]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.continued], [1, 0, 1]);
});

test('setup apply keeps a mixed selection whole on Desktop when Host does not accept before sealing', async t => {
  for (const mode of ['absent', 'old-window'] as const) {
    await t.test(mode, async t => {
      const f = await hostExecution(t, mode);
      const answer = await f.a.apply(await mixedSelection(f));
      assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(),
        [['settings:windowBehavior', 'done'], ['skill:notes', 'done']]);
      assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.continued], [0, 1, 0]);
      assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
      assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 0 });
    });
  }
});

test('setup apply writes the selected memory settings on Host with or without a Skill', async t => {
  for (const withSkill of [true, false]) {
    await t.test(withSkill ? 'with a Skill' : 'alone', async t => {
      const f = await hostExecution(t);
      const file = path.join(f.account, 'memory-settings.json');
      const migrated = { [LEGACY_MAKER_MIGRATION_KEY]: path.basename(f.account), claudeCode: false };
      await fs.writeFile(file, JSON.stringify(migrated));
      f.session.value = snapshot({ skills: withSkill ? [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }] : [],
        settings: [{ id: 'memory', values: { maker: false } }, { id: 'windowBehavior', values: { limit: 3 } }], transfer: 2 });
      const plan = await f.a.plan();
      assert.deepEqual(plan.settings.map(item => [item.key, item.state]), [['settings:memory', 'ready'], ['settings:windowBehavior', 'ready']]);
      const keys = [...(withSkill ? ['skill:notes'] : []), 'settings:memory', 'settings:windowBehavior'];
      const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
      assert.deepEqual(answer.results, keys.map(key => ({ key, outcome: 'done' })));
      assert.deepEqual(await read(file), { ...migrated, maker: false });
      assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
      assert.deepEqual([f.effects.host, f.effects.desktopSettings, f.effects.continued], [withSkill ? 1 : 0, 0, 1]);
    });
  }
});

test('setup apply keeps memory skipped and Orca settings on Desktop when Host speaks an older handoff', async t => {
  for (const mode of ['old-window', 'v4-host'] as const) {
    await t.test(mode, async t => {
      const f = await hostExecution(t, mode);
      const file = path.join(f.account, 'memory-settings.json');
      await fs.writeFile(file, JSON.stringify({ claudeCode: false }));
      f.session.value = snapshot({ settings: [{ id: 'memory', values: { maker: false } },
        { id: 'collaboration', values: { workerSoftLimit: 3, workerHardLimit: 6 } },
        { id: 'silentStopAutoResume', values: { enabled: false } }], transfer: 2 });
      const plan = await f.a.plan();
      const keys = plan.settings.map(item => item.key);
      assert.deepEqual(keys, ['settings:memory', 'settings:collaboration', 'settings:silentStopAutoResume']);
      const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
      assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), [['settings:collaboration', 'done'],
        ['settings:memory', 'skipped'], ['settings:silentStopAutoResume', 'done']]);
      assert.equal(await fs.readFile(file, 'utf8'), JSON.stringify({ claudeCode: false }));
      assert.deepEqual(await read(path.join(f.profile, 'collaboration-settings.json')), { workerSoftLimit: 3, workerHardLimit: 6 });
      assert.deepEqual(await read(path.join(f.profile, 'silent-stop-auto-resume-settings.json')), { enabled: false });
      assert.deepEqual([f.effects.host, f.effects.desktopSettings, f.effects.continued], [0, 2, 0]);
      assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 0 });
    });
  }
});

test('setup apply writes Orca collaboration and silent stop settings on Host into the business profile', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ settings: [{ id: 'collaboration', values: { workerSoftLimit: 3, workerHardLimit: 6 } },
    { id: 'silentStopAutoResume', values: { enabled: false } }], transfer: 2 });
  const plan = await f.a.plan();
  const keys = ['settings:collaboration', 'settings:silentStopAutoResume'];
  assert.deepEqual(plan.settings.map(item => [item.key, item.state]), keys.map(key => [key, 'ready']));
  const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
  assert.deepEqual(answer.results, keys.map(key => ({ key, outcome: 'done' })));
  assert.deepEqual([f.effects.desktopSettings, f.effects.continued], [0, 0]);
  assert.deepEqual(await read(path.join(f.profile, 'collaboration-settings.json')), { workerSoftLimit: 3, workerHardLimit: 6 });
  assert.deepEqual(await read(path.join(f.profile, 'silent-stop-auto-resume-settings.json')), { enabled: false });
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  assert.deepEqual((await f.a.plan()).settings.map(item => item.state), ['present', 'present']);
});

test('setup apply reports a handed setting whose Host group is missing as skipped and finishes the rest', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ skills: [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }],
    settings: [{ id: 'auxiliaryModels', values: { models: ['synthetic-model'] } },
      { id: 'collaboration', values: { workerSoftLimit: 3, workerHardLimit: 6 } }], transfer: 2 });
  const plan = await f.a.plan();
  const keys = ['skill:notes', 'settings:auxiliaryModels', 'settings:collaboration'];
  assert.deepEqual(plan.settings.map(item => [item.key, item.state]), keys.slice(1).map(key => [key, 'ready']));
  const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
  assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' }, { key: 'settings:collaboration', outcome: 'done' },
    { key: 'settings:auxiliaryModels', outcome: 'skipped' }]);
  assert.ok(f.installed());
  assert.deepEqual(await read(path.join(f.profile, 'collaboration-settings.json')), { workerSoftLimit: 3, workerHardLimit: 6 });
  assert.deepEqual([f.effects.host, f.effects.desktopSettings, f.effects.continued], [1, 0, 0]);
  assert.equal(sync.existsSync(path.join(f.account, 'auxiliary-preview.json')), false);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

test('setup apply reports a lone handed setting whose Host group is missing as skipped', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ settings: [{ id: 'auxiliaryModels', values: { models: ['synthetic-model'] } }], transfer: 2 });
  const plan = await f.a.plan();
  const answer = await f.a.apply({ planId: plan.planId, keys: ['settings:auxiliaryModels'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results, [{ key: 'settings:auxiliaryModels', outcome: 'skipped' }]);
  assert.deepEqual([f.effects.desktopSettings, f.effects.continued], [0, 0]);
  assert.equal(sync.existsSync(path.join(f.account, 'auxiliary-preview.json')), false);
});

test('setup preview keeps a memory settings file that became unreadable after a valid read', async t => {
  assert.equal(isPreservingUnreadableSettingsFilesByDefault(), false);
  const f = await hostExecution(t);
  const file = path.join(f.account, 'memory-settings.json');
  await fs.writeFile(file, JSON.stringify({ claudeCode: false }));
  f.session.value = snapshot({ settings: [{ id: 'memory', values: { maker: false } }], transfer: 2 });
  await f.a.plan();
  await fs.writeFile(file, '{"maker": fal');
  const again = await f.a.plan();
  assert.deepEqual(again.settings.map(item => item.key), ['settings:memory']);
  assert.equal(await fs.readFile(file, 'utf8'), '{"maker": fal');
});

test('setup preview keeps an initially unreadable memory settings file under the Desktop default', async t => {
  assert.equal(isPreservingUnreadableSettingsFilesByDefault(), false);
  const f = await hostExecution(t);
  const file = path.join(f.account, 'memory-settings.json');
  await fs.writeFile(file, '{"maker": fal');
  f.session.value = snapshot({ settings: [{ id: 'memory', values: { maker: false } }], transfer: 2 });
  const plan = await f.a.plan();
  assert.deepEqual(plan.settings.map(item => item.key), ['settings:memory']);
  assert.equal(await fs.readFile(file, 'utf8'), '{"maker": fal');
});

const marketNotes = { name: 'notes', version: '1.0.0', enabled: true, catalogScope: 'market' as const, origin: 'installed' as const };

test('setup preview reads only matching Host switches and refreshes after a toggle without reinstalling', async t => {
  const f = await hostExecution(t, 'host', { market: true });
  await f.userSkill('notes', 'Keep this copy');
  const installedPath = path.join(f.skillsRoot, 'notes');
  await registryService.addInstall('notes', installedPath, {
    version: '1.0.0', origin: 'installed', catalogScope: 'market', installedAt: 1, updatedAt: 1,
  } as never);
  t.after(() => registryService.removeInstall('notes', installedPath));
  f.session.value = snapshot({ skills: [{ ...marketNotes, enabled: false }, { ...marketNotes, name: 'missing' }] });
  const plan = await f.a.plan();
  assert.deepEqual(f.effects.targetSkills, [true, null]);
  assert.deepEqual(states(plan), [['skill:notes', 'ready'], ['skill:missing', 'ready']]);
  const result = await f.a.apply({ planId: plan.planId, keys: ['skill:notes'], approvedPluginKeys: [] });
  assert.deepEqual(result.results, [{ key: 'skill:notes', outcome: 'done' }]);
  assert.equal(isCindySkillEnabled(installedPath), false);
  assert.match(f.body('notes'), /Keep this copy/);
  f.restart();
  assert.deepEqual(states(await (await f.window(2)).plan()), [['skill:notes', 'present'], ['skill:missing', 'ready']]);
  assert.deepEqual(f.effects.targetSkills, [false, null]);
  assert.deepEqual([f.effects.downloads, f.effects.desktopInstalls, f.effects.desktopScans], [0, 0, 0]);
});

async function claudeCopy(t: TestContext, f: Awaited<ReturnType<typeof hostExecution>>, name: string) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'setup-claude-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const folder = path.join(f.effects.claudeRoot = path.join(home, '.claude', 'skills'), name);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: Mine\n---\nMine\n`);
  return folder;
}

test('setup preview recognizes an installed catalog Skill behind the user\'s own same-name copy with another switch', async t => {
  for (const scope of ['market', 'team'] as const) {
    await t.test(scope, async t => {
      const f = await hostExecution(t, 'host', { market: true });
      const mine = await claudeCopy(t, f, 'notes');
      await setCindySkillEnabled(mine, false);
      t.after(() => setCindySkillEnabled(mine, true));
      const source = (skill: Partial<SetupSnapshotSkill>, settings: SetupSnapshotSettingsGroup[] = []) => {
        f.session.value = snapshot({ skills: [{ ...marketNotes, catalogScope: scope, ...skill }], settings, transfer: 2 });
      };
      source({});
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'kept']]);
      assert.deepEqual(f.effects.targetSkills, ['conflict']);
      await f.installElsewhere('notes', scope);
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'present']]);
      assert.deepEqual(f.effects.targetSkills, [true]);
      source({ version: '2.0.0' });
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'present']]);
      source({ catalogScope: scope === 'market' ? 'team' : 'market' });
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'kept']]);
      assert.deepEqual(f.effects.targetSkills, ['conflict']);
      source({ catalogScope: null, version: null, origin: null });
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'ready']]);
      source({}, [{ id: 'providerOrder', values: { providerOrder: ['synthetic-b', 'synthetic-a'] } }]);
      const plan = await f.a.plan();
      const answer = await f.a.apply({ planId: plan.planId, keys: ['settings:providerOrder'], approvedPluginKeys: [] });
      assert.deepEqual(answer.results, [{ key: 'settings:providerOrder', outcome: 'done' }]);
      assert.deepEqual([f.effects.downloads, f.effects.desktopInstalls], [1, 0]);
      assert.equal(isCindySkillEnabled(mine), false);
      assert.match(await fs.readFile(path.join(mine, 'SKILL.md'), 'utf8'), /Mine/);
    });
  }
});

test('setup preview never hides a disabled catalog Skill or a different-source same-name Skill behind an enabled copy', async t => {
  await t.test('only different-source same-name Skill exists and is enabled', async t => {
    const f = await hostExecution(t, 'host', { market: true });
    await f.installElsewhere('notes', 'team');
    f.session.value = snapshot({
      skills: [marketNotes],
      settings: [{ id: 'providerOrder', values: hostOrder }],
      transfer: 2,
    });
    const plan = await f.a.plan();
    assert.deepEqual(f.effects.targetSkills, ['conflict']);
    assert.deepEqual([...plan.skills, ...plan.settings].map(item => [item.key, item.state]), [
      ['skill:notes', 'kept'],
      ['settings:providerOrder', 'ready'],
    ]);
    const answer = await f.a.apply({ planId: plan.planId, keys: ['settings:providerOrder'], approvedPluginKeys: [] });
    assert.deepEqual(answer.results, [{ key: 'settings:providerOrder', outcome: 'done' }]);
    assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
    assert.equal(isCindySkillEnabled(path.join(f.skillsRoot, 'notes')), true);
    f.effects.legacyPreview = 'v1';
    const v1Plan = await f.a.plan();
    assert.deepEqual(f.effects.targetSkills, [false]);
    assert.deepEqual(states(v1Plan), [['skill:notes', 'ready']]);
  });

  await t.test('enabled personal copy precedes disabled matching catalog Skill', async t => {
    const f = await hostExecution(t, 'host', { market: true });
    const mine = await claudeCopy(t, f, 'notes');
    const installed = await f.installElsewhere('notes', 'market');
    await setCindySkillEnabled(installed.absolutePath, false);
    t.after(() => setCindySkillEnabled(installed.absolutePath, true));
    f.session.value = snapshot({
      skills: [marketNotes],
      settings: [{ id: 'providerOrder', values: hostOrder }],
      transfer: 2,
    });
    const disabledPlan = await f.a.plan();
    assert.deepEqual(f.effects.targetSkills, [false]);
    assert.deepEqual([...disabledPlan.skills, ...disabledPlan.settings].map(item => [item.key, item.state]), [
      ['skill:notes', 'ready'],
      ['settings:providerOrder', 'ready'],
    ]);
    f.session.value = snapshot({ skills: [{ ...marketNotes, enabled: false }], transfer: 2 });
    assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'present']]);
    await setCindySkillEnabled(installed.absolutePath, true);
    assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'ready']]);
    assert.deepEqual(f.effects.targetSkills, [true]);
    f.session.value = snapshot({ skills: [marketNotes], transfer: 2 });
    assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'present']]);
    assert.equal(isCindySkillEnabled(mine), true);
  });
});

test('setup preview checks all copies of a Skill from the same catalog', async t => {
  for (const catalogScope of ['market', 'team'] as const) {
    await t.test(catalogScope, async t => {
      const f = await hostExecution(t, 'host', { market: true });
      const entry = { version: '1.0.0', authorId: '', folderHash: 'fixture', catalogScope, installedAt: 1, updatedAt: 1 };
      const first = path.join(f.skillsRoot, 'notes');
      const second = path.join(f.skillsRoot, 'notes-b');
      await f.userSkill('notes', 'First');
      await registryService.addInstall('notes', first, entry);
      t.after(() => registryService.removeInstall('notes', first));
      await setCindySkillEnabled(first, false);
      t.after(() => setCindySkillEnabled(first, true));
      const source = (enabled: boolean) => {
        f.session.value = snapshot({ skills: [{ ...marketNotes, catalogScope, enabled }] });
      };
      source(true);
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'ready']]);
      await f.userSkill('notes-b', 'Second');
      t.after(() => fs.rm(second, { recursive: true, force: true }));
      await registryService.addInstall('notes', second, entry);
      t.after(() => registryService.removeInstall('notes', second));
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'present']]);
      assert.deepEqual([isCindySkillEnabled(first), isCindySkillEnabled(second)], [false, true]);
      source(false);
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'ready']]);
      await setCindySkillEnabled(second, false);
      t.after(() => setCindySkillEnabled(second, true));
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'present']]);
      await setCindySkillEnabled(first, true);
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'ready']]);
      source(true);
      assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'present']]);
      assert.deepEqual([isCindySkillEnabled(first), isCindySkillEnabled(second)], [true, false]);

      await setCindySkillEnabled(first, false);
      await setCindySkillEnabled(second, true);
      const values = { workerSoftLimit: 3, workerHardLimit: 6 };
      f.session.value = snapshot({ skills: [{ ...marketNotes, catalogScope, enabled: false }],
        settings: [{ id: 'collaboration', values }], transfer: 2 });
      const plan = await f.a.plan();
      assert.deepEqual(states(plan), [['skill:notes', 'ready']]);
      const keys = ['skill:notes', 'settings:collaboration'];
      const result = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
      assert.deepEqual(result.results, [
        { key: 'skill:notes', outcome: 'failed', code: 'FAILED' },
        { key: 'settings:collaboration', outcome: 'done' },
      ]);
      assert.deepEqual(await read(path.join(f.profile, 'collaboration-settings.json')), values);
      assert.deepEqual([isCindySkillEnabled(first), isCindySkillEnabled(second)], [false, true]);
      assert.deepEqual([f.effects.downloads, f.effects.desktopInstalls], [0, 0]);
    });
  }
});

test('setup preview matches a catalog Skill installed under another folder name and ignores a project-only copy', async t => {
  const f = await hostExecution(t, 'host', { market: true });
  const projectCopy = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-project-'));
  t.after(() => fs.rm(projectCopy, { recursive: true, force: true }));
  const entry = { version: '1.0.0', origin: 'installed' as const, catalogScope: 'market' as const, installedAt: 1, updatedAt: 1 };
  const inProject = path.join(projectCopy, '.agents', 'skills', 'notes');
  await fs.mkdir(inProject, { recursive: true });
  await fs.writeFile(path.join(inProject, 'SKILL.md'), '---\nname: notes\ndescription: Project\n---\nProject\n');
  await registryService.addInstall('notes', inProject, entry as never);
  t.after(() => registryService.removeInstall('notes', inProject));
  f.session.value = snapshot({ skills: [marketNotes] });
  assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'ready']]);
  const alias = await claudeCopy(t, f, 'notes-alias');
  await registryService.addInstall('notes', alias, entry as never);
  t.after(() => registryService.removeInstall('notes', alias));
  assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'present']]);
});

test('setup preview cannot offer a Skill on failed discovery or missing negotiation and can retry', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ skills: [marketNotes], settings: [{ id: 'windowBehavior', values: { limit: 3 } }] });
  f.effects.legacyPreview = true;
  assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'unavailable']]);
  assert.equal(f.effects.prepared, 0);
  assert.equal(f.effects.targetSkills, undefined);
  f.effects.legacyPreview = false;
  f.effects.beforeScan = async () => { throw Error('discovery unavailable'); };
  const failed = await f.a.plan();
  assert.deepEqual(states(failed), [['skill:notes', 'unavailable']]);
  assert.equal(failed.settings[0].state, 'ready');
  assert.equal(f.effects.targetSkills, null);
  f.effects.beforeScan = async () => {};
  assert.deepEqual(states(await f.a.plan()), [['skill:notes', 'ready']]);
  assert.equal(f.effects.desktopScans, 0);
});

test('setup apply refuses a Host Skill change when the Host scan fails during handoff', async t => {
  const f = await hostExecution(t, 'host', { market: true });
  await f.installElsewhere('notes', 'market');
  f.session.value = snapshot({ skills: [{ ...marketNotes, enabled: false }], transfer: 2 });
  const plan = await f.a.plan();
  assert.deepEqual(states(plan), [['skill:notes', 'ready']]);
  const downloads = f.effects.downloads;
  f.effects.beforeScan = async () => { throw Error('discovery unavailable'); };
  await assert.rejects(f.a.apply({ planId: plan.planId, keys: ['skill:notes'], approvedPluginKeys: [] }));
  assert.equal(f.effects.downloads, downloads);
  assert.equal(f.effects.host, 0);
});

test('setup apply refuses a Host Skill change when projection fails during handoff', async t => {
  const f = await hostExecution(t, 'host', { market: true });
  f.session.value = snapshot({ skills: [marketNotes], transfer: 2 });
  const plan = await f.a.plan();
  assert.deepEqual(states(plan), [['skill:notes', 'ready']]);
  await prepareBuiltInSkills({
    bundledRoot: path.resolve(import.meta.dirname, '../../../desktop/resources/system-skills'),
    userDataDir: f.profile, appDataDir: f.root, homeDir: f.root,
  });
  const [descriptor] = builtInSkillDescriptors(f.profile, f.root);
  assert.ok(descriptor);
  const file = path.join(descriptor.absolutePath, 'SKILL.md');
  f.effects.beforeScan = async () => {
    await fs.rename(file, file + '.missing');
    f.effects.beforeScan = async () => {};
  };
  await assert.rejects(f.a.apply({ planId: plan.planId, keys: ['skill:notes'], approvedPluginKeys: [] }));
  assert.equal(f.effects.downloads, 0);
  assert.equal(f.effects.host, 0);
});

test('setup preview cannot deliver a Host scan across an account change', async t => {
  const f = await hostExecution(t, 'host', { liveOwner: true });
  f.effects.beforeScan = async () => { f.switchOwner('synthetic-b'); };
  await assert.rejects(f.a.plan());
  assert.ok(f.effects.prepared > 0);
  assert.equal(f.effects.targetSkills, undefined);
  await absent(f.migration);
});

test('setup apply installs a market or team Skill on Host after shared Skill preparation and finishes the rest on Desktop', async t => {
  for (const scope of ['market', 'team'] as const) {
    await t.test(scope, async t => {
      const f = await hostExecution(t, 'host', { market: true });
      f.session.value = snapshot({ skills: [{ ...marketNotes, catalogScope: scope }], settings: [{ id: 'windowBehavior', values: { limit: 3 } }], transfer: 2 });
      const plan = await f.a.plan();
      assert.deepEqual(plan.skills.map(item => [item.key, item.state, item.localTransfer ?? null]), [['skill:notes', 'ready', null]]);
      const prepared = f.effects.prepared;
      const answer = await f.a.apply({ planId: plan.planId, keys: ['skill:notes', 'settings:windowBehavior'], approvedPluginKeys: [] });
      assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' }, { key: 'settings:windowBehavior', outcome: 'done' }]);
      assert.ok(f.effects.prepared > prepared);
      assert.deepEqual(f.effects.fetched.slice(0, 2), [`/api/skills-hub/skills/notes?scope=${scope}`,
        `/api/skills-hub/skills/notes/download?version=1.0.0&scope=${scope}`]);
      assert.deepEqual([f.effects.downloads, f.effects.desktopInstalls, f.effects.continued], [1, 0, 1]);
      assert.ok(f.has('notes'));
      assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
      assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
      const again = await f.a.plan();
      assert.deepEqual([...again.skills, ...again.settings].map(item => item.state), ['present', 'present']);
      assert.equal(f.effects.desktopScans, 0);
    });
  }
});

const hostOrder = { providerOrder: ['synthetic-b', 'synthetic-a'] };

test('setup apply skips a team Skill installed after preview and writes the selected setting once', async t => {
  const f = await hostExecution(t, 'host', { market: true });
  f.session.value = snapshot({ skills: [{ ...marketNotes, catalogScope: 'team' }],
    settings: [{ id: 'providerOrder', values: hostOrder }], transfer: 2 });
  const plan = await f.a.plan();
  assert.deepEqual([...plan.skills, ...plan.settings].map(item => [item.key, item.state]),
    [['skill:notes', 'ready'], ['settings:providerOrder', 'ready']]);
  const request = { planId: plan.planId, keys: ['skill:notes', 'settings:providerOrder'], approvedPluginKeys: [] };
  await f.installElsewhere('notes', 'team');
  const answer = await f.a.apply(request);
  assert.deepEqual(answer.results, [{ key: 'settings:providerOrder', outcome: 'done' }, { key: 'skill:notes', outcome: 'skipped' }]);
  await assert.rejects(f.a.apply(request), (error: unknown) => codeOf(error) === 'SETUP_PLAN_EXPIRED');
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  assert.deepEqual(f.effects.events.map(item => [item.key, item.phase]), [
    ['settings:providerOrder', 'running'], ['settings:providerOrder', 'done'],
  ]);
  assert.deepEqual([f.effects.downloads, f.effects.host, f.effects.desktopInstalls, f.effects.desktopSettings], [1, 0, 0, 0]);
  assert.equal(f.writer().writer, 'desktop');
});

test('setup apply declines a busy Skill then recovers with a fresh window preview still missing that Skill', async t => {
  const f = await hostExecution(t, 'host', { market: true });
  f.session.value = snapshot({ skills: [marketNotes], settings: [{ id: 'providerOrder', values: hostOrder }], transfer: 2 });
  const request = async () => ({ planId: (await f.a.plan()).planId, keys: ['skill:notes', 'settings:providerOrder'], approvedPluginKeys: [] });
  const first = await request();
  await f.installElsewhere('notes', 'market');
  const release = tryAcquireSkillInstallLock('notes', 'market-install');
  assert.ok(release);
  try {
    await assert.rejects(f.a.apply(first), (error: unknown) => codeOf(error) === 'SETUP_PLAN_EXPIRED');
    assert.deepEqual(providerOrderPortableSettings.readCustomized(), {});
  } finally {
    release();
  }
  f.effects.staleSkills = true;
  const retry = await f.a.apply(await request());
  assert.deepEqual(retry.results, [{ key: 'settings:providerOrder', outcome: 'done' }, { key: 'skill:notes', outcome: 'skipped' }]);
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  assert.deepEqual([f.effects.downloads, f.effects.host, f.effects.desktopInstalls], [1, 0, 0]);
});

test('setup apply refuses a same-name Skill from another catalog or version before applying settings', async t => {
  const f = await hostExecution(t, 'host', { market: true });
  await f.installElsewhere('notes', 'market');
  f.effects.staleSkills = true;
  for (const skill of [{ ...marketNotes, catalogScope: 'team' as const }, { ...marketNotes, version: '2.0.0' }]) {
    f.session.value = snapshot({ skills: [skill], settings: [{ id: 'providerOrder', values: hostOrder }], transfer: 2 });
    const { planId, skills } = await f.a.plan();
    assert.equal(skills[0].state, 'ready');
    await assert.rejects(f.a.apply({ planId, keys: ['settings:providerOrder', 'skill:notes'], approvedPluginKeys: [] }),
      (error: unknown) => codeOf(error) === 'SETUP_PLAN_EXPIRED');
    assert.deepEqual(providerOrderPortableSettings.readCustomized(), {});
    assert.equal(f.writer().writer, 'desktop');
  }
  assert.deepEqual([f.effects.downloads, f.effects.host, f.effects.events.length], [1, 0, 0]);
});

test('setup apply writes a Host-owned settings group on Host with a Skill and finishes window-owned settings on Desktop', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ skills: [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }],
    settings: [{ id: 'providerOrder', values: hostOrder }, { id: 'windowBehavior', values: { limit: 3 } }], transfer: 2 });
  const plan = await f.a.plan();
  assert.deepEqual(plan.settings.map(item => [item.key, item.state]),
    [['settings:providerOrder', 'ready'], ['settings:windowBehavior', 'ready']]);
  const keys = ['skill:notes', 'settings:providerOrder', 'settings:windowBehavior'];
  const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
  assert.deepEqual(answer.results, keys.map(key => ({ key, outcome: 'done' })));
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.desktopSettings, f.effects.continued], [1, 0, 0, 1]);
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  const again = await f.a.plan();
  assert.deepEqual([...again.skills, ...again.settings].map(item => item.state), ['present', 'present', 'present']);
});

test('setup apply runs a mixed plugin, secret, SSH and Skill selection on Host under one source confirmation', async t => {
  const f = await hostExecution(t, 'host', { transfer: true });
  f.session.value = transferSnapshot([{ id: 'windowBehavior', values: { limit: 3 } }]);
  const plan = await f.a.plan();
  assert.equal(plan.secrets?.state, 'ready');
  const keys = [...TRANSFER_KEYS, 'settings:windowBehavior'];
  const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [SYNTHETIC_PLUGIN.key] });
  assert.deepEqual(answer.results, keys.map(key => ({ key, outcome: 'done' })));
  const remote = f.remote.state;
  assert.deepEqual([f.effects.confirms, f.effects.host, f.effects.desktop, f.effects.continued, f.effects.consents], [1, 1, 0, 1, 0]);
  assert.deepEqual([remote.installs, remote.keys, remote.connects, [...remote.builtin.keys()], remote.hosts.map(item => item.config.id)],
    [1, 1, 1, ['brave'], ['box']]);
  assert.deepEqual([f.effects.desktopPlugins, f.effects.sshKeys, f.effects.sshHosts, f.effects.desktopKeys], [0, 0, [], []]);
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

test('setup apply keeps transfer items together on Desktop when the Host cannot write them', async t => {
  const f = await hostExecution(t);
  f.session.value = transferSnapshot([{ id: 'providerOrder', values: hostOrder }]);
  const plan = await f.a.plan();
  const keys = [...TRANSFER_KEYS, 'settings:providerOrder'];
  const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [SYNTHETIC_PLUGIN.key] });
  assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), keys.map(key => [key, 'done']).sort());
  assert.deepEqual([f.effects.confirms, f.effects.host, f.effects.desktop, f.effects.continued], [1, 0, 1, 1]);
  assert.deepEqual([f.effects.desktopPlugins, f.effects.sshKeys, f.effects.sshHosts, f.effects.desktopKeys], [1, 1, ['box'], ['brave']]);
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

test('setup apply on Host asks the original window before installing a plugin that was not approved', async t => {
  for (const allowed of [true, false]) {
    await t.test(allowed ? 'allowed' : 'declined', async t => {
      const f = await hostExecution(t, 'host', { transfer: true });
      f.effects.consentAnswer = allowed;
      f.session.value = transferSnapshot();
      const plan = await f.a.plan();
      const answer = await f.a.apply({ planId: plan.planId, keys: [SYNTHETIC_PLUGIN.key], approvedPluginKeys: [] });
      assert.equal(answer.results[0]?.key, SYNTHETIC_PLUGIN.key);
      assert.equal(answer.results[0]?.outcome, allowed ? 'done' : 'failed');
      assert.deepEqual([f.effects.consents, f.remote.state.installs, f.effects.desktopPlugins], [1, allowed ? 1 : 0, 0]);
      assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
    });
  }
});

test('setup apply on Host asks the original window again when the plugin release needs more than the approved preview', async t => {
  for (const allowed of [true, false]) {
    await t.test(allowed ? 'allowed' : 'declined', async t => {
      const f = await hostExecution(t, 'host', { transfer: true });
      f.effects.consentAnswer = allowed;
      f.session.value = transferSnapshot();
      const plan = await f.a.plan();
      assert.ok(plan.plugins[0]?.consent);
      f.remote.state.manifest = { ...SYNTHETIC_MANIFEST, network: { hosts: ['api.example.com'] } } as GhostManifest;
      const answer = await f.a.apply({ planId: plan.planId, keys: [SYNTHETIC_PLUGIN.key], approvedPluginKeys: [SYNTHETIC_PLUGIN.key] });
      assert.equal(answer.results[0]?.outcome, allowed ? 'done' : 'failed');
      assert.deepEqual([f.effects.consents, f.remote.state.installs, f.effects.desktopPlugins], [1, allowed ? 1 : 0, 0]);
    });
  }
});

test('setup apply interrupted on Host inside the SSH key effect writes nothing else, never replays and keeps the role', async t => {
  for (const stop of ['close', 'hold'] as const) {
    await t.test(stop, async t => {
      const f = await hostExecution(t, 'host', { transfer: true });
      f.session.value = transferSnapshot();
      const remote = f.remote.state;
      remote.beforeWrite = async step => {
        if (step !== 'ssh-key') return;
        remote.beforeWrite = async () => {};
        if (stop === 'close') {
          f.a.close();
          await f.revoked();
        } else f.hold();
      };
      const plan = await f.a.plan();
      await assert.rejects(f.a.apply({ planId: plan.planId, keys: TRANSFER_KEYS, approvedPluginKeys: [SYNTHETIC_PLUGIN.key] }));
      await f.stopped();
      const claimed = f.writer();
      assert.equal((claimed as { claimed?: boolean }).claimed, true);
      const ledger = await read(path.join(f.account, 'setup-migration-apply.json'));
      assert.ok(ledger.current.effects.some((entry: { result: string }) => entry.result === 'pending'));
      const settled = () => [remote.installs, remote.keys, remote.connects, [...remote.builtin.keys()], remote.hosts.length,
        f.effects.desktopPlugins, f.effects.sshKeys, f.effects.desktopKeys.length];
      const before = settled();
      assert.deepEqual(before, [0, 0, 0, [], 0, 0, 0, 0]);
      if (stop === 'hold') f.state.held = false;
      f.restart();
      for (const id of [2, 3]) await assert.rejects((await f.window(id)).plan());
      assert.deepEqual(f.writer(), claimed);
      assert.deepEqual(settled(), before);
    });
  }
});

test('setup apply held on Host after the plugin result returns the role and never repeats the started transfers', async t => {
  const f = await hostExecution(t, 'host', { transfer: true });
  f.session.value = transferSnapshot();
  const remote = f.remote.state;
  f.effects.onAnswer = async action => {
    if (action !== 'progress' || remote.installs !== 1) return;
    f.effects.onAnswer = async () => {};
    f.hold();
  };
  const plan = await f.a.plan();
  await assert.rejects(f.a.apply({ planId: plan.planId, keys: TRANSFER_KEYS, approvedPluginKeys: [SYNTHETIC_PLUGIN.key] }));
  await f.stopped();
  assert.deepEqual([remote.installs, remote.keys, [...remote.builtin.keys()], remote.hosts.length], [1, 1, [], 0]);
  assert.equal((f.writer() as { claimed?: boolean }).claimed, true);
  f.state.held = false;
  f.restart();
  const fresh = await f.window(2);
  const again = await fresh.plan();
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  assert.deepEqual([...again.plugins, ...again.sshHosts].map(item => [item.key, item.state]),
    [[SYNTHETIC_PLUGIN.key, 'present'], ['ssh:box', 'ready']]);
  assert.equal(again.secrets?.state, 'ready');
  const rest = ['secrets', 'ssh:box'];
  const answer = await fresh.apply({ planId: again.planId, keys: rest, approvedPluginKeys: [] });
  assert.deepEqual(answer.results, ['ssh:box', 'secrets'].map(key => ({ key, outcome: 'failed', code: 'PRECONDITION_FAILED' })));
  assert.deepEqual([remote.installs, remote.keys, [...remote.builtin.keys()], remote.hosts.length, f.effects.confirms],
    [1, 1, [], 0, 1]);
  assert.deepEqual([f.effects.desktopPlugins, f.effects.sshKeys, f.effects.desktopKeys], [0, 0, []]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 4 });
});

test('setup apply still hands v4 settings and a Skill to a Host that only speaks v4', async t => {
  for (const withSkill of [true, false]) {
    await t.test(withSkill ? 'with a Skill' : 'settings only', async t => {
      const f = await hostExecution(t, 'v4-host');
      f.session.value = snapshot({ skills: withSkill ? [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }] : [],
        settings: [{ id: 'providerOrder', values: hostOrder }], transfer: 2 });
      const plan = await f.a.plan();
      const keys = [...(withSkill ? ['skill:notes'] : []), 'settings:providerOrder'];
      const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
      assert.deepEqual(answer.results, keys.map(key => ({ key, outcome: 'done' })));
      assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.desktopSettings, f.effects.continued], [withSkill ? 1 : 0, 0, 0, 0]);
      assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
      assert.equal(f.installed(), withSkill);
      assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
    });
  }
});

test('setup apply keeps v4 items on a v4 Host and continues the newer settings on Desktop', async t => {
  const f = await hostExecution(t, 'v4-host');
  const memory = path.join(f.account, 'memory-settings.json');
  await fs.writeFile(memory, JSON.stringify({ claudeCode: false }));
  f.session.value = snapshot({ skills: [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }],
    settings: [{ id: 'providerOrder', values: hostOrder }, { id: 'memory', values: { maker: false } },
      { id: 'collaboration', values: { workerSoftLimit: 3, workerHardLimit: 6 } }, { id: 'windowBehavior', values: { limit: 3 } }],
    transfer: 2 });
  const plan = await f.a.plan();
  const keys = ['skill:notes', 'settings:providerOrder', 'settings:memory', 'settings:collaboration', 'settings:windowBehavior'];
  assert.deepEqual(plan.settings.map(item => [item.key, item.state]), keys.slice(1).map(key => [key, 'ready']));
  const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
  assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), [['settings:collaboration', 'done'],
    ['settings:memory', 'skipped'], ['settings:providerOrder', 'done'], ['settings:windowBehavior', 'done'], ['skill:notes', 'done']]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.desktopSettings, f.effects.continued], [1, 0, 1, 1]);
  assert.ok(f.installed());
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  assert.equal(await fs.readFile(memory, 'utf8'), JSON.stringify({ claudeCode: false }));
  assert.deepEqual(await read(path.join(f.profile, 'collaboration-settings.json')), { workerSoftLimit: 3, workerHardLimit: 6 });
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

const v8Settings = [
  { id: 'goal', values: { maxTurns: 40, noProgressLimit: 5 } },
  { id: 'pluginConcurrency', values: { inflightLimits: { 'synthetic.plugin': 2 } } },
  { id: 'providerFastPolicy', values: { providers: { 'synthetic-provider': true } } },
  { id: 'sharedGlobalSkills', values: { crossAgentSyncEnabled: true } },
];
const v8Keys = v8Settings.map(item => 'settings:' + item.id);
const collaboration = { id: 'collaboration', values: { workerSoftLimit: 3, workerHardLimit: 6 } };

function v8Files(f: { profile: string; account: string }) {
  return [path.join(f.profile, 'goal-settings.json'), path.join(f.account, 'ghost-cindy-prefs.json'),
    path.join(f.account, 'provider-fast-policy.json'), path.join(f.profile, 'shared-global-skills-settings.json')];
}

async function assertV8Written(f: { profile: string; account: string }) {
  const files = v8Files(f);
  assert.deepEqual(await read(files[0]), { maxTurns: 40, noProgressLimit: 5 });
  assert.deepEqual((await read(files[1])).inflightLimits, { 'synthetic.plugin': 2 });
  assert.deepEqual(await read(files[2]), { providers: { 'synthetic-provider': true } });
  assert.deepEqual(await read(files[3]), { crossAgentSyncEnabled: true });
}

test('setup apply v8 settings: a v7 Host takes the older groups and Desktop continues the v8 groups once', async t => {
  for (const withOlder of [true, false]) {
    await t.test(withOlder ? 'mixed selection' : 'only v8 groups', async t => {
      const f = await hostExecution(t, 'v7-host', { transfer: true });
      f.session.value = snapshot({ settings: [...(withOlder ? [collaboration] : []), ...v8Settings], transfer: 2 });
      const plan = await f.a.plan();
      const keys = [...(withOlder ? ['settings:collaboration'] : []), ...v8Keys];
      assert.deepEqual(plan.settings.map(item => [item.key, item.state]), keys.map(key => [key, 'ready']));
      const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
      assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), keys.map(key => [key, 'done']).sort());
      assert.deepEqual([f.effects.desktopSettings, f.effects.continued], [4, withOlder ? 1 : 0]);
      await assertV8Written(f);
      if (withOlder) assert.deepEqual(await read(path.join(f.profile, 'collaboration-settings.json')), collaboration.values);
      assert.deepEqual(f.writer(), { writer: 'desktop', epoch: withOlder ? 2 : 0 });
      assert.deepEqual((await f.a.plan()).settings.map(item => item.state), keys.map(() => 'present'));
    });
  }
  await t.test('with transfer items', async t => {
    const f = await hostExecution(t, 'v7-host', { transfer: true });
    f.session.value = transferSnapshot(v8Settings);
    const plan = await f.a.plan();
    const keys = [...TRANSFER_KEYS, ...v8Keys];
    const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [SYNTHETIC_PLUGIN.key] });
    assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), keys.map(key => [key, 'done']).sort());
    const remote = f.remote.state;
    assert.deepEqual([remote.installs, remote.keys, remote.connects, remote.hosts.map(item => item.config.id)], [1, 1, 1, ['box']]);
    assert.deepEqual([f.effects.desktopPlugins, f.effects.sshKeys, f.effects.desktopSettings, f.effects.continued], [0, 0, 4, 1]);
    await assertV8Written(f);
  });
});

test('setup apply v8 settings: a v7 Desktop keeps them local and the newer Host never writes them', async t => {
  const f = await hostExecution(t, 'v7-window', { transfer: true });
  f.session.value = snapshot({ settings: [collaboration, ...v8Settings], transfer: 2 });
  const plan = await f.a.plan();
  const keys = ['settings:collaboration', ...v8Keys];
  f.effects.onAnswer = async action => {
    if (action !== 'handoff') return;
    for (const file of v8Files(f)) await absent(file);
  };
  const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
  assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), keys.map(key => [key, 'done']).sort());
  assert.deepEqual([f.effects.desktopSettings, f.effects.continued], [4, 1]);
  await assertV8Written(f);
  assert.deepEqual(await read(path.join(f.profile, 'collaboration-settings.json')), collaboration.values);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

test('setup apply v8 settings offered under an older handoff version are refused by Host and never written', async t => {
  const f = await hostExecution(t, 'v7-offer', { transfer: true });
  f.session.value = snapshot({ settings: v8Settings, transfer: 2 });
  const plan = await f.a.plan();
  await assert.rejects(f.a.apply({ planId: plan.planId, keys: v8Keys, approvedPluginKeys: [] }), { code: 'SETUP_PLAN_EXPIRED' });
  for (const file of v8Files(f)) await absent(file);
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup apply v8 settings: a v8 Desktop and Host write all four groups on Host', async t => {
  for (const withOlder of [true, false]) {
    await t.test(withOlder ? 'mixed selection' : 'only v8 groups', async t => {
      const f = await hostExecution(t, 'host', { transfer: true });
      f.session.value = snapshot({ settings: [...(withOlder ? [collaboration] : []), ...v8Settings], transfer: 2 });
      const plan = await f.a.plan();
      const keys = [...(withOlder ? ['settings:collaboration'] : []), ...v8Keys];
      const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
      assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), keys.map(key => [key, 'done']).sort());
      assert.deepEqual([f.effects.desktopSettings, f.effects.continued], [0, 0]);
      await assertV8Written(f);
      assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
      assert.deepEqual((await f.a.plan()).settings.map(item => item.state), keys.map(() => 'present'));
    });
  }
});

test('setup apply v8 settings held during the handoff write nothing and run once after a fresh authorization', async t => {
  const f = await hostExecution(t, 'host', { transfer: true });
  f.session.value = snapshot({ settings: v8Settings, transfer: 2 });
  f.effects.onAnswer = async action => {
    if (action !== 'handoff') return;
    f.effects.onAnswer = async () => {};
    f.hold();
  };
  const plan = await f.a.plan();
  await assert.rejects(f.a.apply({ planId: plan.planId, keys: v8Keys, approvedPluginKeys: [] }));
  await f.stopped();
  for (const file of v8Files(f)) await absent(file);
  assert.equal(f.effects.desktopSettings, 0);
  f.state.held = false;
  f.restart();
  const fresh = await (await f.window(3)).plan();
  assert.deepEqual(fresh.settings.map(item => [item.key, item.state]), v8Keys.map(key => [key, 'ready']));
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  const b = await f.window(4);
  const again = await b.plan();
  const answer = await b.apply({ planId: again.planId, keys: v8Keys, approvedPluginKeys: [] });
  assert.deepEqual(answer.results, v8Keys.map(key => ({ key, outcome: 'done' })));
  assert.equal(f.effects.desktopSettings, 0);
  await assertV8Written(f);
});

test('setup v8 settings on Host check admission and the account before every write', async t => {
  const f = await fixture(t);
  const root = ownerScopedUserDataPath();
  const log = { info() {}, warn() {}, error() {} };
  let allowed = true;
  const groups = hostSetupV8SettingsGroups({ profileDir: f.profile }, log,
    { root, admission() { if (!allowed) throw Object.assign(new Error('held'), { code: 'PROFILE_HELD' }); } }, () => {});
  const group = (id: string) => groups.find(item => item.id === id)!.settings;
  assert.deepEqual(groups.map(item => item.id), v8Settings.map(item => item.id));
  assert.equal(await group('goal').applyPatch(() => ({ maxTurns: 40 })), true);
  assert.deepEqual(await read(path.join(f.profile, 'goal-settings.json')), { maxTurns: 40 });
  allowed = false;
  await assert.rejects(group('sharedGlobalSkills').applyPatch(() => ({ crossAgentSyncEnabled: true })), { code: 'PROFILE_HELD' });
  await absent(path.join(f.profile, 'shared-global-skills-settings.json'));
  allowed = true;
  const moved = hostSetupV8SettingsGroups({ profileDir: f.profile }, log,
    { root: path.join(root, 'other'), admission() {} }, () => {});
  await assert.rejects(moved.find(item => item.id === 'providerFastPolicy')!.settings
    .applyPatch(() => ({ providers: { 'synthetic-provider': true } })), { code: 'OWNER_CHANGED' });
  await absent(path.join(root, 'provider-fast-policy.json'));
});

test('setup apply hands a selection of only Host-owned settings to Host without a Desktop continuation', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ settings: [{ id: 'providerOrder', values: hostOrder }], transfer: 2 });
  const plan = await f.a.plan();
  const answer = await f.a.apply({ planId: plan.planId, keys: ['settings:providerOrder'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results, [{ key: 'settings:providerOrder', outcome: 'done' }]);
  assert.deepEqual([f.effects.desktopSettings, f.effects.continued], [0, 0]);
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  assert.ok(f.effects.events.some(item => item.key === 'settings:providerOrder' && item.phase === 'done'));
});

test('setup apply skips a Host-owned setting that a stale window preview offered and still finishes the rest', async t => {
  const f = await hostExecution(t);
  assert.equal(await providerOrderPortableSettings.applyPatch(() => hostOrder), true);
  f.effects.staleView = () => ({});
  f.session.value = snapshot({ skills: [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }],
    settings: [{ id: 'providerOrder', values: hostOrder }, { id: 'windowBehavior', values: { limit: 3 } }], transfer: 2 });
  const plan = await f.a.plan();
  assert.deepEqual(plan.settings.map(item => item.state), ['ready', 'ready']);
  const answer = await f.a.apply({ planId: plan.planId,
    keys: ['skill:notes', 'settings:providerOrder', 'settings:windowBehavior'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' },
    { key: 'settings:providerOrder', outcome: 'skipped' }, { key: 'settings:windowBehavior', outcome: 'done' }]);
  assert.deepEqual([f.effects.host, f.effects.desktopSettings, f.effects.continued], [1, 0, 1]);
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
});

test('setup apply writes a Host-owned global settings file into the shared Host profile', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ settings: [{ id: 'silentEncryptedRetry', values: { enabled: false } }], transfer: 2 });
  const plan = await f.a.plan();
  const answer = await f.a.apply({ planId: plan.planId, keys: ['settings:silentEncryptedRetry'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results, [{ key: 'settings:silentEncryptedRetry', outcome: 'done' }]);
  assert.equal(f.effects.desktopSettings, 0);
  assert.deepEqual(await read(path.join(f.profile, 'silent-encrypted-retry-settings.json')), { enabled: false });
  assert.equal(f.retry.readSilentEncryptedRetrySettings().enabled, false);
});

test('setup migration settings reads see a change another store instance wrote to the same file after the first read', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-retry-profile-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const migration = createSilentEncryptedRetryStore({ getUserDataDir: () => profile }).silentEncryptedRetryPortableSettings;
  const runtime = createSilentEncryptedRetryStore({ getUserDataDir: () => profile });
  assert.deepEqual(migration.readCustomized(), {});
  runtime.writeSilentEncryptedRetryEnabled(false);
  assert.deepEqual(migration.readCustomized(), { enabled: false });
});

test('setup apply keeps Host-owned settings on Desktop when the Host speaks an older handoff version', async t => {
  const f = await hostExecution(t, 'old-window');
  f.session.value = snapshot({ settings: [{ id: 'providerOrder', values: hostOrder }], transfer: 2 });
  const plan = await f.a.plan();
  const answer = await f.a.apply({ planId: plan.planId, keys: ['settings:providerOrder'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results, [{ key: 'settings:providerOrder', outcome: 'done' }]);
  assert.deepEqual([f.effects.desktopSettings, f.effects.continued], [1, 0]);
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 0 });
});

test('setup apply Host-owned settings written before a held finished reply are never written again', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ settings: [{ id: 'providerOrder', values: hostOrder }], transfer: 2 });
  f.effects.onAnswer = async action => {
    if (action !== 'finished') return;
    f.effects.onAnswer = async () => {};
    f.hold();
  };
  const plan = await f.a.plan();
  await assert.rejects(f.a.apply({ planId: plan.planId, keys: ['settings:providerOrder'], approvedPluginKeys: [] }));
  await f.stopped();
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  const file = path.join(f.account, 'provider-order-prefs.json');
  const written = (await fs.stat(file, { bigint: true })).mtimeNs;
  assert.equal((f.writer() as { claimed?: boolean }).claimed, true);
  await assert.rejects((await f.window(2)).plan());
  f.state.held = false;
  f.restart();
  const fresh = await (await f.window(3)).plan();
  assert.deepEqual(fresh.settings.map(item => [item.key, item.state]), [['settings:providerOrder', 'present']]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  assert.equal((await fs.stat(file, { bigint: true })).mtimeNs, written);
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup apply keeps a market Skill on Desktop when the Host speaks an older handoff version', async t => {
  const f = await hostExecution(t, 'old-window', { market: true });
  f.session.value = snapshot({ skills: [marketNotes], transfer: 2 });
  const plan = await f.a.plan();
  const answer = await f.a.apply({ planId: plan.planId, keys: ['skill:notes'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' }]);
  assert.deepEqual([f.effects.downloads, f.effects.desktopInstalls, f.effects.continued], [0, 1, 0]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 0 });
});

test('setup apply market Skill interrupted inside its effect writes nothing, never replays and keeps the role across fresh windows', async t => {
  const f = await hostExecution(t, 'host', { market: true });
  f.session.value = snapshot({ skills: [marketNotes], transfer: 2 });
  f.effects.beforeDownload = async () => { f.effects.beforeDownload = async () => {}; f.hold(); };
  const first = await f.a.plan();
  await assert.rejects(f.a.apply({ planId: first.planId, keys: ['skill:notes'], approvedPluginKeys: [] }));
  await f.stopped();
  assert.deepEqual([f.has('notes'), f.effects.downloads, f.effects.desktopInstalls], [false, 0, 0]);
  const claimed = f.writer();
  assert.equal((claimed as { claimed?: boolean }).claimed, true);
  const ledger = await read(path.join(f.account, 'setup-migration-apply.json'));
  assert.ok(ledger.current.effects.some((entry: { result: string }) => entry.result === 'pending'));
  f.state.held = false;
  f.restart();
  await assert.rejects((await f.window(2)).plan());
  assert.deepEqual(f.writer(), claimed);
  assert.deepEqual([f.has('notes'), f.effects.downloads, f.effects.desktopInstalls], [false, 0, 0]);
});

test('setup apply keeps a selection whole on Desktop when the rest also needs the source computer to confirm a transfer', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ skills: [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }],
    sshHosts: [{ id: 'box', displayName: 'Box', hostname: 'box.invalid', port: 22, user: 'me', hostKey: null }], transfer: 2 });
  const plan = await f.a.plan();
  assert.deepEqual(plan.sshHosts.map(item => [item.key, item.state]), [['ssh:box', 'ready']]);
  const answer = await f.a.apply({ planId: plan.planId, keys: ['skill:notes', 'ssh:box'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results.find(item => item.key === 'skill:notes'), { key: 'skill:notes', outcome: 'done' });
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.continued], [0, 1, 0]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 0 });
});

const box = { id: 'box', displayName: 'Box', hostname: 'box.invalid', port: 22, user: 'me', hostKey: null };

async function transferMix(f: Awaited<ReturnType<typeof hostExecution>>, withSkill: boolean) {
  f.session.value = snapshot({ skills: withSkill ? [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }] : [],
    settings: [{ id: 'providerOrder', values: hostOrder }, { id: 'silentEncryptedRetry', values: { enabled: false } }],
    sshHosts: [box], transfer: 2 });
  const plan = await f.a.plan();
  const keys = [...(withSkill ? ['skill:notes'] : []), 'settings:providerOrder', 'settings:silentEncryptedRetry', 'ssh:box'];
  assert.deepEqual([...plan.skills, ...plan.settings, ...plan.sshHosts].map(item => [item.key, item.state]), keys.map(key => [key, 'ready']));
  return { planId: plan.planId, keys, approvedPluginKeys: [] };
}

test('setup apply hands settings to Host and continues an SSH host and a local Skill on Desktop under one confirmation', async t => {
  for (const withSkill of [false, true]) {
    await t.test(withSkill ? 'with a local Skill' : 'settings and SSH', async t => {
      const f = await hostExecution(t);
      const request = await transferMix(f, withSkill);
      const answer = await f.a.apply(request);
      assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), request.keys.map(key => [key, 'done']).sort());
      assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.confirms, f.effects.desktopSettings, f.effects.continued],
        [0, withSkill ? 1 : 0, withSkill ? 1 : 0, 1, 0, 1]);
      assert.deepEqual([f.effects.sshKeys, f.effects.sshHosts], [1, ['box']]);
      assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
      assert.equal(f.retry.readSilentEncryptedRetrySettings().enabled, false);
      assert.equal(f.installed(), withSkill);
      assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
    });
  }
});

test('setup apply installs a market Skill on Host while the SSH host continues on Desktop', async t => {
  const f = await hostExecution(t, 'host', { market: true });
  f.session.value = snapshot({ skills: [marketNotes], sshHosts: [box], transfer: 2 });
  const plan = await f.a.plan();
  const answer = await f.a.apply({ planId: plan.planId, keys: ['skill:notes', 'ssh:box'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), [['skill:notes', 'done'], ['ssh:box', 'done']]);
  assert.deepEqual([f.effects.downloads, f.effects.desktopInstalls, f.effects.archives, f.effects.confirms, f.effects.continued], [1, 0, 0, 1, 1]);
  assert.deepEqual([f.effects.sshKeys, f.effects.sshHosts], [1, ['box']]);
  assert.ok(f.has('notes'));
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

test('setup apply never replays Host settings or starts the SSH transfer after losing the Host receipt', async t => {
  const f = await hostExecution(t);
  const request = await transferMix(f, false);
  f.effects.dropReply = true;
  await assert.rejects(f.a.apply(request), (error: unknown) => codeOf(error) === 'RESULT_UNKNOWN');
  f.effects.dropReply = false;
  await assert.rejects(f.a.apply(request), (error: unknown) => codeOf(error) === 'SETUP_PLAN_EXPIRED');
  assert.deepEqual([f.effects.confirms, f.effects.sshKeys, f.effects.desktopSettings, f.effects.continued], [0, 0, 0, 0]);
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  const plan = await f.a.plan();
  assert.deepEqual([...plan.settings, ...plan.sshHosts].map(item => [item.key, item.state]),
    [['settings:providerOrder', 'present'], ['settings:silentEncryptedRetry', 'present'], ['ssh:box', 'ready']]);
  const retry = await f.a.apply({ planId: plan.planId, keys: ['ssh:box'], approvedPluginKeys: [] });
  assert.deepEqual(retry.results, [{ key: 'ssh:box', outcome: 'done' }]);
  assert.deepEqual([f.effects.confirms, f.effects.sshKeys, f.effects.sshHosts], [1, 1, ['box']]);
});

test('setup apply keeps the Host settings and leaves the transfers untouched when a hold stops the Desktop continuation', async t => {
  const f = await hostExecution(t);
  f.effects.beforeContinue = async () => { f.hold(); };
  const request = await transferMix(f, true);
  const answer = await f.a.apply(request);
  assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), [['settings:providerOrder', 'done'],
    ['settings:silentEncryptedRetry', 'done'], ['skill:notes', 'failed'], ['ssh:box', 'failed']]);
  assert.deepEqual([f.effects.confirms, f.effects.archives, f.effects.sshKeys, f.effects.desktop, f.effects.continued], [0, 0, 0, 0, 1]);
  assert.deepEqual(providerOrderPortableSettings.readCustomized(), hostOrder);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  f.state.held = false;
  f.effects.beforeContinue = async () => {};
  f.restart();
  const later = await f.window(2);
  const plan = await later.plan();
  assert.deepEqual([...plan.skills, ...plan.settings, ...plan.sshHosts].map(item => item.state), ['ready', 'present', 'present', 'ready']);
  const retry = await later.apply({ planId: plan.planId, keys: ['skill:notes', 'ssh:box'], approvedPluginKeys: [] });
  assert.deepEqual(retry.results.map(item => [item.key, item.outcome]).sort(), [['skill:notes', 'done'], ['ssh:box', 'done']]);
  assert.deepEqual([f.effects.confirms, f.effects.archives, f.effects.sshKeys, f.effects.sshHosts], [1, 1, 1, ['box']]);
});

test('setup apply keeps the Host result and reports the rest as failed when Desktop cannot continue', async t => {
  const f = await hostExecution(t);
  f.effects.beforeContinue = async () => { f.hold(); };
  const request = await mixedSelection(f);
  const answer = await f.a.apply(request);
  assert.deepEqual(answer.results.map(item => [item.key, item.outcome]),
    [['skill:notes', 'done'], ['settings:windowBehavior', 'failed']]);
  assert.ok(answer.results[1].code);
  assert.deepEqual(answer.handledKeys, ['settings:windowBehavior']);
  assert.deepEqual(f.openSettings().readStrict(), { limit: 1 });
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.continued], [1, 0, 1]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  f.state.held = false;
  f.effects.beforeContinue = async () => {};
  f.restart();
  const later = await f.window(2);
  const plan = await later.plan();
  assert.deepEqual([plan.skills.map(item => item.state), plan.settings.map(item => item.state)], [['present'], ['ready']]);
  const retry = await later.apply({ planId: plan.planId, keys: ['settings:windowBehavior'], approvedPluginKeys: [] });
  assert.deepEqual(retry.results, [{ key: 'settings:windowBehavior', outcome: 'done' }]);
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.continued], [1, 0, 1, 1]);
});

test('setup apply keeps two Skills on Desktop when Host only accepts one', async t => {
  const f = await hostExecution(t, 'one-key');
  await f.pair();
  const answer = await f.a.apply(both(await f.a.plan()));
  assert.deepEqual(answer.results.map(item => item.outcome), ['done', 'done']);
  assert.deepEqual([f.effects.host, f.effects.desktop], [0, 2]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 0 });
});

test('setup apply held after the first of two Skills moves only the second once after a fresh authorization', async t => {
  const f = await hostExecution(t);
  await f.pair();
  f.effects.onPack = async name => { if (name === 'second') { f.effects.onPack = async () => {}; f.hold(); } };
  const original = both(await f.a.plan());
  await assert.rejects(f.a.apply(original));
  await f.stopped();
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.has('notes'), f.has('second')], [1, 0, 2, true, false]);
  const claimed = f.writer();
  assert.equal((claimed as { claimed?: boolean }).claimed, true);
  await assert.rejects((await f.window(2)).plan());
  assert.deepEqual(f.writer(), claimed);
  f.state.held = false;
  f.restart();
  const fresh = await f.window(3);
  const plan = await fresh.plan();
  assert.deepEqual(states(plan), [['skill:notes', 'present'], ['skill:second', 'ready']]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  const request = { planId: plan.planId, keys: ['skill:second'], approvedPluginKeys: [] };
  const retry = await fresh.apply(request);
  assert.deepEqual(retry.results, [{ key: 'skill:second', outcome: 'done' }]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.confirms, f.has('second')], [2, 0, 3, 2, true]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 4 });
  await assert.rejects(fresh.apply(request), (error: unknown) => codeOf(error) === 'SETUP_PLAN_EXPIRED');
  await assert.rejects(f.a.apply(original));
  assert.deepEqual(states(await fresh.plan()), [['skill:notes', 'present'], ['skill:second', 'present']]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.confirms], [2, 0, 3, 2]);
});

test('setup apply cancelled after the first of two Skills skips the completed one and moves the second once', async t => {
  const f = await hostExecution(t);
  await f.pair();
  f.effects.onPack = async name => {
    if (name !== 'second') return;
    f.effects.onPack = async () => {};
    f.a.close();
    await f.revoked();
  };
  await assert.rejects(f.a.apply(both(await f.a.plan())));
  await f.stopped();
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.has('notes'), f.has('second')], [1, 0, 2, true, false]);
  f.restart();
  const fresh = await f.window(2);
  const plan = await fresh.plan();
  assert.deepEqual(states(plan), [['skill:notes', 'present'], ['skill:second', 'ready']]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  const again = await fresh.apply({ planId: plan.planId, keys: ['skill:second'], approvedPluginKeys: [] });
  assert.deepEqual(again.results, [{ key: 'skill:second', outcome: 'done' }]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.confirms, f.has('second')], [2, 0, 3, 2, true]);
  const later = await fresh.plan();
  assert.deepEqual(states(later), [['skill:notes', 'present'], ['skill:second', 'present']]);
  const skipped = await fresh.apply(both(later));
  assert.deepEqual(skipped.results, [{ key: 'skill:second', outcome: 'skipped' }]);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.confirms], [2, 0, 3, 2]);
  const ledger = await read(path.join(f.account, 'setup-migration-apply.json'));
  const released = ['skill:notes', 'transfer|skill:notes', 'skill:second']
    .map(key => createHash('sha256').update(key).digest('hex'));
  assert.deepEqual([ledger.current, ledger.interrupted, ...(ledger.outstanding ?? [])]
    .flatMap(entry => entry?.effects ?? []).filter((effect: { key: string }) => released.includes(effect.key)), []);
});

test('setup apply with the second Skill effect unresolved keeps the role across fresh windows', async t => {
  const f = await hostExecution(t);
  await f.pair();
  f.effects.onInstalled = count => { if (count === 2) { f.effects.onInstalled = () => {}; f.hold(); } };
  await assert.rejects(f.a.apply(both(await f.a.plan())));
  await f.stopped();
  assert.deepEqual([f.effects.host, f.effects.desktop, f.has('notes'), f.has('second')], [2, 0, true, true]);
  const claimed = f.writer();
  assert.equal((claimed as { claimed?: boolean }).claimed, true);
  const ledger = await read(path.join(f.account, 'setup-migration-apply.json'));
  assert.equal(ledger.current.settled, false);
  assert.ok(ledger.current.effects.some((entry: { result: string }) => entry.result === 'pending'));
  f.state.held = false;
  f.restart();
  for (const id of [2, 3]) {
    await assert.rejects((await f.window(id)).plan());
    assert.deepEqual(f.writer(), claimed);
  }
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives], [2, 0, 2]);
});

test('setup standalone Desktop resumes only the untouched second Skill and reads back one that landed unconfirmed', async t => {
  await t.test('untouched', async t => {
    const f = await hostExecution(t, 'absent');
    await f.pair();
    f.effects.onPack = async name => { if (name === 'second') { f.effects.onPack = async () => {}; f.a.close(); } };
    await assert.rejects(f.a.apply(both(await f.a.plan())));
    assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.has('second')], [0, 1, 2, false]);
    const fresh = await f.window(2);
    const plan = await fresh.plan();
    assert.deepEqual(states(plan), [['skill:notes', 'present'], ['skill:second', 'ready']]);
    const answer = await fresh.apply({ planId: plan.planId, keys: ['skill:second'], approvedPluginKeys: [] });
    assert.deepEqual(answer.results, [{ key: 'skill:second', outcome: 'done' }]);
    assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.confirms], [0, 2, 3, 2]);
    assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 0 });
  });
  await t.test('landed unconfirmed', async t => {
    const f = await hostExecution(t, 'absent');
    await f.pair();
    f.effects.onDesktop = count => { if (count === 2) { f.effects.onDesktop = () => {}; f.a.close(); } };
    await assert.rejects(f.a.apply(both(await f.a.plan())));
    assert.deepEqual([f.effects.desktop, f.effects.archives, f.has('second')], [2, 2, true]);
    const pending = (await read(path.join(f.account, 'setup-migration-apply.json'))).current;
    assert.ok(pending.effects.some((entry: { result: string }) => entry.result === 'pending'));
    const fresh = await f.window(2);
    const plan = await fresh.plan();
    assert.deepEqual(states(plan), [['skill:notes', 'present'], ['skill:second', 'present']]);
    const answer = await fresh.apply(both(plan));
    assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'skipped' }, { key: 'skill:second', outcome: 'skipped' }]);
    assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.confirms], [0, 2, 2, 1]);
  });
});

test('setup keeps an unversioned same-name Skill the user already has and never reports it as migrated', async t => {
  const f = await hostExecution(t);
  await f.userSkill('notes', 'my own notes');
  const plan = await f.a.plan();
  assert.deepEqual(states(plan), [['skill:notes', 'present']]);
  assert.match(f.body('notes'), /my own notes/);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives, f.effects.confirms], [0, 0, 0, 0]);
});

test('setup a same-name Skill the user creates after the preview is not overwritten and not reported as done', async t => {
  const f = await hostExecution(t);
  const request = await f.a.request();
  await f.userSkill('notes', 'written after the preview');
  const outcome = await f.a.apply(request).then(answer => answer.results, (error: unknown) => codeOf(error) ?? String(error));
  await f.stopped();
  t.diagnostic(`same-name-after-preview outcome=${JSON.stringify(outcome)} host=${f.effects.host} desktop=${f.effects.desktop} archives=${f.effects.archives} confirms=${f.effects.confirms}`);
  assert.match(f.body('notes'), /written after the preview/, 'the user file is untouched');
  assert.ok(!Array.isArray(outcome) || outcome.every(item => item.outcome !== 'done'), 'the user Skill is not reported as migrated');
  assert.equal(f.effects.desktop, 0);
  f.restart();
  const again = await (await f.window(2)).plan();
  t.diagnostic(`same-name-after-preview replan=${JSON.stringify(states(again))}`);
  assert.deepEqual(states(again), [['skill:notes', 'present']]);
  assert.match(f.body('notes'), /written after the preview/);
});

test('setup reports items this computer already has as done after the Host migrates a local Skill', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({
    skills: [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }], transfer: 2,
    access: { remoteControlEnabled: false, remoteDesktopEnabled: true, keepAwake: false },
    hints: { builtinKeys: ['openai'], imChannels: ['slack', 'telegram'], sshHostCount: 0 },
  });
  const configured = new Set(['remote-desktop', 'builtin-key:openai', 'im-channel:slack']);
  f.effects.checklistDone = item => configured.has(item.id) ? true : null;
  const plan = await f.a.plan();
  assert.deepEqual(plan.checklist.map(item => item.id).sort(), ['builtin-key:openai', 'im-channel:slack', 'im-channel:telegram', 'remote-desktop']);
  const answer = await f.a.apply({ planId: plan.planId, keys: ['skill:notes'], approvedPluginKeys: [] });
  assert.deepEqual(answer.results, [{ key: 'skill:notes', outcome: 'done' }]);
  assert.equal(f.effects.host, 1);
  assert.deepEqual(answer.checklist.map(item => [item.id, item.done === true]).sort(),
    [['builtin-key:openai', true], ['im-channel:slack', true], ['im-channel:telegram', false], ['remote-desktop', true]]);
  const state = await f.desktop.service.state();
  assert.deepEqual(state.lastRun?.checklist.filter(item => !item.done).map(item => item.id), ['im-channel:telegram']);
});

test('setup never disables a same-name Skill the user created while a source-disabled import is still unconfirmed', async t => {
  const f = await hostExecution(t);
  f.session.value = snapshot({ skills: [{ name: 'notes', version: null, enabled: false, catalogScope: null, origin: null }], transfer: 2 });
  f.effects.onPack = async () => { f.effects.onPack = async () => {}; f.hold(); };
  await assert.rejects(f.a.apply(await f.a.request()));
  await f.stopped();
  assert.equal(f.installed(), false);
  await f.userSkill('notes', 'written by the user while the import was unconfirmed');
  f.state.held = false;
  f.restart();
  const b = await f.window(2);
  const plan = await b.plan();
  const again = await b.apply({ planId: plan.planId, keys: ['skill:notes'], approvedPluginKeys: [] })
    .then(answer => answer.results, (error: unknown) => codeOf(error) ?? String(error));
  assert.ok(!Array.isArray(again) || again.every(item => item.outcome !== 'done'), 'the user Skill is not reported as migrated');
  assert.equal(isCindySkillEnabled(path.join(f.skillsRoot, 'notes')), true, 'the user Skill stays enabled');
  assert.match(f.body('notes'), /written by the user while the import was unconfirmed/);
});

test('setup the user edits the first migrated Skill before the interrupted second one continues and the edit is kept', async t => {
  const f = await hostExecution(t);
  await f.pair();
  f.effects.onPack = async name => { if (name === 'second') { f.effects.onPack = async () => {}; f.hold(); } };
  await assert.rejects(f.a.apply(both(await f.a.plan())));
  await f.stopped();
  assert.deepEqual([f.has('notes'), f.has('second')], [true, false]);
  const migrated = f.body('notes');
  await f.userSkill('notes', 'edited by the user after migration');
  f.state.held = false;
  f.restart();
  const fresh = await f.window(3);
  const plan = await fresh.plan();
  assert.deepEqual(states(plan), [['skill:notes', 'present'], ['skill:second', 'ready']]);
  const retry = await fresh.apply({ planId: plan.planId, keys: ['skill:second'], approvedPluginKeys: [] });
  t.diagnostic(`edit-then-continue results=${JSON.stringify(retry.results)} host=${f.effects.host} desktop=${f.effects.desktop} archives=${f.effects.archives} confirms=${f.effects.confirms}`);
  assert.deepEqual(retry.results, [{ key: 'skill:second', outcome: 'done' }]);
  assert.match(f.body('notes'), /edited by the user after migration/);
  assert.notEqual(f.body('notes'), migrated);
  assert.match(f.body('second'), /Synthetic second/);
  assert.deepEqual([f.effects.host, f.effects.desktop, f.effects.archives], [2, 0, 3]);
  assert.deepEqual(states(await fresh.plan()), [['skill:notes', 'present'], ['skill:second', 'present']]);
});

for (const mode of ['host', 'absent'] as const) {
  test(`setup a declined confirmation migrates nothing and a fresh preview and authorization can migrate the Skill (${mode})`, async t => {
    const f = await hostExecution(t, mode);
    f.effects.confirmAnswer = false;
    const first = await f.a.apply(await f.a.request()).then(answer => answer.results, (error: unknown) => codeOf(error) ?? String(error));
    if (mode === 'host') await f.stopped();
    t.diagnostic(`declined mode=${mode} first=${JSON.stringify(first)} installed=${f.installed()} host=${f.effects.host} desktop=${f.effects.desktop} archives=${f.effects.archives} confirms=${f.effects.confirms}`);
    assert.equal(f.installed(), false);
    assert.equal(f.effects.archives, 0, 'nothing was packed after the refusal');
    f.effects.confirmAnswer = true;
    f.restart();
    const fresh = await f.window(2);
    const plan = await fresh.plan();
    t.diagnostic(`declined mode=${mode} replan=${JSON.stringify(states(plan))}`);
    const second = await fresh.apply({ planId: plan.planId, keys: ['skill:notes'], approvedPluginKeys: [] })
      .then(answer => answer.results, (error: unknown) => codeOf(error) ?? String(error));
    if (mode === 'host') await f.stopped();
    t.diagnostic(`declined mode=${mode} second=${JSON.stringify(second)} installed=${f.installed()} host=${f.effects.host} desktop=${f.effects.desktop} archives=${f.effects.archives} confirms=${f.effects.confirms}`);
    assert.deepEqual(second, [{ key: 'skill:notes', outcome: 'done' }]);
    assert.equal(f.installed(), true);
    assert.equal(f.effects.archives, 1);
  });
}

test('attached viewer uses native relay with original document and refuses a held profile', async t => {
  const f = await fixture(t, { hostExecution: true });
  f.session.viewer = true;
  const win = await f.open();
  const invoke = () => win.invoke('remote-viewer:host-relay', 'peer', { op: 'screens' });
  assert.deepEqual(await ok(invoke()), { ok: true, result: { op: 'screens' } });
  f.hold();
  assert.notEqual((await invoke()).status, 200);
  assert.equal(f.session.viewerCalls, 1);
});

test('attached viewer forwards credential requests through the native relay', async t => {
  const f = await fixture(t, { hostExecution: true });
  f.session.viewer = true;
  const win = await f.open();
  const request = { op: 'credential', version: 1, kind: 'status' };
  assert.deepEqual(await ok(win.invoke('remote-viewer:host-relay', 'peer', request)), { ok: true, result: request });
  assert.deepEqual(f.session.viewerRequests, [request]);
});

for (const boundary of ['peer', 'owner', 'hold', 'document'] as const) {
  test('attached viewer discards an in-flight response after ' + boundary + ' changes', async t => {
    const f = await fixture(t, { hostExecution: true });
    f.session.viewer = true;
    const win = await f.open();
    f.session.onRead = async () => {
      if (boundary === 'peer') f.session.epoch++;
      if (boundary === 'owner') f.switchOwner('synthetic-b');
      if (boundary === 'hold') { f.hold(); f.state.held = false; }
      if (boundary === 'document') await win.retire();
    };
    const response = await win.invoke('remote-viewer:host-relay', 'peer', { op: 'capabilities' });
    assert.equal(f.session.viewerCalls, 1);
    assert.notEqual(response.status, 200);
  });
}

test('attached viewer compensates a start that crossed a hold without delivering the lease', async t => {
  const f = await fixture(t, { hostExecution: true });
  f.session.viewer = true;
  const win = await f.open();
  f.session.onRead = async () => { f.hold(); };
  const response = await win.invoke('remote-viewer:host-relay', 'peer', { op: 'start', displayId: 'screen', lockOnExit: true });
  assert.notEqual(response.status, 200);
  assert.equal(f.session.viewerCalls, 2);
  assert.deepEqual(f.session.viewerRequests[1], { op: 'stop', lease: 'held-lease', lockScreen: true });
});

const profileGroups = [
  { id: 'appearance', values: { density: 1.12, motion: 0.5, wallpaperId: 'custom', customWallpaperUrl: 'local-only' } },
  { id: 'lspMode', values: { enabled: true } },
];

async function applyProfileGroups(f: Awaited<ReturnType<typeof hostExecution>>, groups: ReturnType<typeof snapshot>['settings'] = profileGroups) {
  f.session.value = snapshot({ settings: groups, transfer: 2 });
  const plan = await f.a.plan();
  const keys = groups.map(group => 'settings:' + group.id);
  assert.deepEqual(plan.settings.map(item => item.key), keys);
  return f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
}

test('setup profile writers publish appearance and LSP on Host and preserve local choices on readback', async t => {
  const f = await hostExecution(t);
  const appearance = path.join(f.profile, 'appearance-settings.json');
  await fs.writeFile(appearance, '{"motion":1.5}');
  const events: string[] = [];
  f.after(f.services.eventHub.subscribe((event: { type: string; domain?: string }) => {
    if (event.type === 'appearance_changed' || event.domain === 'appearance') events.push(event.type);
  }));
  const result = await applyProfileGroups(f);
  assert.deepEqual(result.results, profileGroups.map(group => ({ key: 'settings:' + group.id, outcome: 'done' })));
  assert.deepEqual(await read(appearance), { density: 1.12, motion: 1.5 });
  const saved = readProfileSettings({ dataDir: f.profile, ownerId: f.owner.dataOwnerId }).appearance;
  assert.deepEqual([saved.density, saved.motion], [1.12, 1.5]);
  assert.deepEqual(events, ['appearance_changed', 'settings_changed']);
  const lsp = createLspSettingsOwner(() => f.profile, { info() {}, warn() {} }, 'host');
  assert.deepEqual(lsp.readLspModeSettings(), { enabled: true });
  assert.equal(f.effects.desktopSettings, 0);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  const again = await applyProfileGroups(f);
  assert.deepEqual(again.results.map(item => item.outcome), ['skipped', 'skipped']);
  assert.equal((await read(appearance)).density, 1.12);
  assert.equal((await read(path.join(f.profile, 'lsp-mode-settings.json'))).enabled, true);
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup profile writers never fall back to Desktop on a version 4 handoff', async t => {
  const f = await hostExecution(t, 'v4-window');
  const result = await applyProfileGroups(f);
  assert.deepEqual(result.results, profileGroups.map(group => ({ key: 'settings:' + group.id, outcome: 'skipped' })));
  assert.equal(f.effects.desktopSettings, 0);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 0 });
});

test('setup profile writers report both unreadable settings without overwriting them', async t => {
  const f = await hostExecution(t);
  const files = ['appearance-settings.json', 'lsp-mode-settings.json'].map(name => path.join(f.profile, name));
  for (const file of files) await fs.writeFile(file, '{');
  const result = await applyProfileGroups(f);
  assert.deepEqual(result.results.map(item => [item.key, item.outcome]), [['settings:appearance', 'failed'], ['settings:lspMode', 'failed']]);
  for (const file of files) assert.equal(await fs.readFile(file, 'utf8'), '{');
  assert.equal(f.effects.desktopSettings, 0);
});

for (const [id, name] of [['appearance', 'appearance-settings.json'], ['lspMode', 'lsp-mode-settings.json']]) {
  test(`setup profile writers refuse ${id} if held at the locked window check`, async t => {
    const f = await hostExecution(t);
    const file = path.join(f.profile, name);
    f.effects.onAnswer = async action => {
      if (action === 'check' && sync.existsSync(file + '.lock')) f.hold();
    };
    await assert.rejects(applyProfileGroups(f, profileGroups.filter(group => group.id === id)));
    await f.stopped();
    assert.equal(f.state.held, true);
    assert.equal(sync.existsSync(file), false);
    assert.equal(f.writer().writer, 'host');
    assert.equal(f.effects.desktopSettings, 0);
  });
}

test('setup profile writers require exclusive LSP admission and continue unrelated settings', async t => {
  const f = await hostExecution(t);
  f.effects.endSession();
  const result = await applyProfileGroups(f, [...profileGroups].reverse());
  assert.deepEqual(result.results, [
    { key: 'settings:lspMode', outcome: 'failed', code: 'PRECONDITION_FAILED' },
    { key: 'settings:appearance', outcome: 'done' },
  ]);
  assert.equal(sync.existsSync(path.join(f.profile, 'lsp-mode-settings.json')), false);
  assert.equal((await read(path.join(f.profile, 'appearance-settings.json'))).density, 1.12);
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup profile writers return the role after a held receipt without replaying either write', async t => {
  const f = await hostExecution(t);
  f.effects.onAnswer = async action => {
    if (action === 'finished') {
      f.effects.onAnswer = async () => {};
      f.hold();
    }
  };
  await assert.rejects(applyProfileGroups(f));
  await f.stopped();
  assert.equal(f.writer().writer, 'host');
  const files = ['appearance-settings.json', 'lsp-mode-settings.json'].map(name => path.join(f.profile, name));
  const identity = () => files.map(file => sync.statSync(file, { bigint: true })).map(stat => [stat.ino, stat.mtimeNs]);
  const saved = identity();
  f.state.held = false;
  f.restart();
  const fresh = await f.window(3);
  const plan = await fresh.plan();
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  const result = await fresh.apply({ planId: plan.planId, keys: plan.settings.map(item => item.key), approvedPluginKeys: [] });
  assert.deepEqual(result.results.map(item => item.outcome), ['skipped', 'skipped']);
  assert.deepEqual(identity(), saved);
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup profile writers skip a stale preview when Host already has local choices', async t => {
  const f = await hostExecution(t);
  const appearance = path.join(f.profile, 'appearance-settings.json');
  const lsp = path.join(f.profile, 'lsp-mode-settings.json');
  await fs.writeFile(appearance, '{"density":1.2,"motion":0}');
  await fs.writeFile(lsp, '{"enabled":false}');
  const result = await applyProfileGroups(f);
  assert.deepEqual(result.results, profileGroups.map(group => ({ key: 'settings:' + group.id, outcome: 'skipped' })));
  assert.deepEqual(await read(appearance), { density: 1.2, motion: 0 });
  assert.deepEqual(await read(lsp), { enabled: false });
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup profile writers retain explicit default overrides and reject changes to a recorded target', async t => {
  const f = await hostExecution(t);
  const settings = [{ id: 'appearance', values: { density: 1 } }, { id: 'lspMode', values: { enabled: false } }];
  const initial = await applyProfileGroups(f, settings);
  assert.deepEqual(initial.results.map(item => item.outcome), ['done', 'done']);
  const changed = await applyProfileGroups(f, [
    { id: 'appearance', values: { density: 1.2 } }, { id: 'lspMode', values: { enabled: true } },
  ]);
  assert.deepEqual(changed.results, profileGroups.map(group => ({
    key: 'settings:' + group.id, outcome: 'failed', code: 'PRECONDITION_FAILED',
  })));
  assert.deepEqual(await read(path.join(f.profile, 'appearance-settings.json')), { density: 1 });
  assert.deepEqual(await read(path.join(f.profile, 'lsp-mode-settings.json')), { enabled: false });
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup profile writers keep a local custom wallpaper chosen after preview while applying density', async t => {
  const f = await hostExecution(t);
  const appearance = path.join(f.profile, 'appearance-settings.json');
  const media = path.join(f.profile, 'custom-wallpaper.json');
  const url = 'cindy-media://client-wallpaper/' + 'a'.repeat(64) + '.webp';
  const wallpaper = JSON.stringify({ url });
  let changed = false;
  f.effects.onAnswer = async action => {
    if (action !== 'check' || changed) return;
    changed = true;
    await fs.writeFile(media, wallpaper);
    await fs.writeFile(appearance, '{"wallpaperId":"custom"}');
  };
  const answer = await applyProfileGroups(f, [{ id: 'appearance', values: { density: 1.1, wallpaperId: 'dune-dawn' } }]);
  assert.equal(changed, true);
  assert.deepEqual(answer.results, [{ key: 'settings:appearance', outcome: 'done' }]);
  assert.deepEqual(await read(appearance), { wallpaperId: 'custom', density: 1.1 });
  assert.equal(await fs.readFile(media, 'utf8'), wallpaper);
  const saved = readProfileSettings({ dataDir: f.profile, ownerId: f.owner.dataOwnerId }).appearance;
  assert.deepEqual([saved.wallpaperId, saved.customWallpaperUrl], ['custom', url]);
  assert.equal(f.effects.desktopSettings, 0);
});

const browserGroup = [{ id: 'browserBackend', values: { kind: 'rsb-webview', useRealProfile: true } }];

async function browserFixture(t: TestContext) {
  const f = await hostExecution(t);
  const settings = createBrowserBackendSettingsStore(() => f.profile);
  const file = path.join(f.profile, 'browser-backend-settings.json');
  const backend = (kind: 'external' | 'rsb-webview') => ({ kind, async call(): Promise<never> { throw Error('unexpected call'); }, async dispose() {} });
  const controller = new BrowserBackendController({
    initialKind: 'external', externalBackend: backend('external'), createRsbBackend: () => backend('rsb-webview'),
    logger: { info() {}, warn() {} },
  });
  Object.assign(f.services, { setupBrowser: {
    getHostBrowserBackendStore: settings.getHostBrowserBackendStore,
    commitHostBrowserBackendKind: controller.setKind.bind(controller),
    getActiveBrowserBackendKind: () => controller.kind,
  } });
  return { ...f, browserSettings: settings, browserFile: file, controller };
}

test('setup profile writers switch the live browser only after Host saves kind without transferring profile consent', async t => {
  const f = await browserFixture(t);
  assert.equal(f.browserSettings.readBrowserBackendSettings().kind, 'external');
  const result = await applyProfileGroups(f, browserGroup);
  assert.deepEqual(result.results, [{ key: 'settings:browserBackend', outcome: 'done' }]);
  assert.equal(f.controller.kind, 'rsb-webview');
  assert.deepEqual(await read(f.browserFile), { kind: 'rsb-webview' });
  assert.deepEqual(f.browserSettings.readBrowserBackendSettings(), { kind: 'rsb-webview', useRealProfile: false });
  assert.equal(f.writer().writer, 'desktop');
  assert.deepEqual((await applyProfileGroups(f, browserGroup)).results.map(item => item.outcome), ['skipped']);
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup profile writers refuse unreadable browser settings and reject an unconfirmed result after repair', async t => {
  const f = await browserFixture(t);
  await fs.writeFile(f.browserFile, '{');
  assert.equal((await applyProfileGroups(f, browserGroup)).results[0].outcome, 'failed');
  assert.equal(await fs.readFile(f.browserFile, 'utf8'), '{');
  await fs.writeFile(f.browserFile, '{"kind":"external","useRealProfile":true}');
  assert.deepEqual((await applyProfileGroups(f, browserGroup)).results, [
    { key: 'settings:browserBackend', outcome: 'failed', code: 'PRECONDITION_FAILED' },
  ]);
  assert.deepEqual(await read(f.browserFile), { kind: 'external', useRealProfile: true });
  assert.equal(f.controller.kind, 'external');
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup profile writers preserve an explicit browser default and existing local consent', async t => {
  const f = await browserFixture(t);
  await fs.writeFile(f.browserFile, '{"kind":"external","useRealProfile":true}');
  assert.equal((await applyProfileGroups(f, browserGroup)).results[0].outcome, 'skipped');
  assert.deepEqual(await read(f.browserFile), { kind: 'external', useRealProfile: true });
  assert.equal(f.controller.kind, 'external');
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup profile writers refuse a held browser switch while awaiting the original window under lock', async t => {
  const f = await browserFixture(t);
  f.effects.onAnswer = async action => {
    if (action === 'check' && sync.existsSync(f.browserFile + '.lock')) f.hold();
  };
  await assert.rejects(applyProfileGroups(f, browserGroup));
  await f.stopped();
  assert.equal(f.state.held, true);
  assert.equal(f.controller.kind, 'external');
  assert.equal(sync.existsSync(f.browserFile), false);
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup profile writers do not switch the browser when a local edit overtakes publication', async t => {
  const f = await browserFixture(t);
  f.effects.onAnswer = async action => {
    if (action === 'check' && sync.existsSync(f.browserFile + '.lock')) {
      await fs.writeFile(f.browserFile, '{"kind":"external","useRealProfile":true}');
    }
  };
  await assert.rejects(applyProfileGroups(f, browserGroup), (error: unknown) => codeOf(error) === 'SETUP_PLAN_EXPIRED');
  assert.deepEqual(await read(f.browserFile), { kind: 'external', useRealProfile: true });
  assert.equal(f.controller.kind, 'external');
  assert.equal(f.effects.desktopSettings, 0);
});

test('setup profile writers hand back to Desktop only for shortcuts after Host migrates the browser, appearance and LSP', async t => {
  const f = await browserFixture(t);
  const groups = [...profileGroups, ...browserGroup, { id: 'appShortcuts', values: { 'toggle-sidebar': null } }];
  const result = await applyProfileGroups(f, groups);
  assert.deepEqual(result.results, groups.map(group => ({ key: 'settings:' + group.id, outcome: 'done' })));
  assert.equal(f.controller.kind, 'rsb-webview');
  assert.deepEqual(await read(f.browserFile), { kind: 'rsb-webview' });
  assert.deepEqual(await read(path.join(f.profile, APP_SHORTCUTS_FILE_NAME)), { version: 1, overrides: { 'toggle-sidebar': null } });
  assert.deepEqual(readProfileSettings({ dataDir: f.profile, ownerId: f.owner.dataOwnerId }).appShortcuts.overrides, { 'toggle-sidebar': null });
  assert.deepEqual([f.effects.desktopSettings, f.effects.continued], [1, 1]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

test('setup profile writers keep v5 and v6 on Host with one Desktop continuation for shortcuts, SSH and a local Skill', async t => {
  const f = await browserFixture(t);
  const settings = [...profileGroups, ...browserGroup, { id: 'collaboration', values: { workerSoftLimit: 3, workerHardLimit: 6 } },
    { id: 'appShortcuts', values: { 'toggle-sidebar': null } }];
  f.session.value = snapshot({ settings, sshHosts: [box], transfer: 2,
    skills: [{ name: 'notes', version: null, enabled: true, catalogScope: null, origin: null }] });
  const plan = await f.a.plan();
  const keys = ['skill:notes', ...settings.map(group => 'settings:' + group.id), 'ssh:box'];
  const answer = await f.a.apply({ planId: plan.planId, keys, approvedPluginKeys: [] });
  assert.deepEqual(answer.results.map(item => [item.key, item.outcome]).sort(), keys.map(key => [key, 'done']).sort());
  assert.deepEqual([f.effects.desktopSettings, f.effects.continued, f.effects.confirms], [1, 1, 1]);
  assert.deepEqual([f.effects.sshKeys, f.effects.sshHosts, f.effects.archives, f.effects.desktop], [1, ['box'], 1, 1]);
  assert.equal(f.installed(), true);
  assert.deepEqual(await read(path.join(f.profile, 'collaboration-settings.json')), { workerSoftLimit: 3, workerHardLimit: 6 });
  assert.equal((await read(path.join(f.profile, 'appearance-settings.json'))).density, 1.12);
  assert.deepEqual(await read(path.join(f.profile, 'lsp-mode-settings.json')), { enabled: true });
  assert.deepEqual(await read(f.browserFile), { kind: 'rsb-webview' });
  assert.equal(f.controller.kind, 'rsb-webview');
  assert.deepEqual(readProfileSettings({ dataDir: f.profile, ownerId: f.owner.dataOwnerId }).appShortcuts.overrides, { 'toggle-sidebar': null });
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

async function mixedProfilePlan(f: Awaited<ReturnType<typeof hostExecution>>) {
  const settings = [{ id: 'providerOrder', values: hostOrder }, ...profileGroups, ...browserGroup,
    { id: 'windowBehavior', values: { limit: 3 } }];
  f.session.value = snapshot({ skills: [marketNotes], settings, transfer: 2 });
  const plan = await f.a.plan();
  const keys = ['skill:notes', ...settings.map(item => 'settings:' + item.id)];
  assert.deepEqual([...plan.skills, ...plan.settings].map(item => [item.key, item.state]), keys.map(key => [key, 'ready']));
  return { planId: plan.planId, keys, approvedPluginKeys: [] };
}

test('setup profile writers skip unsupported settings without an offer from a v4 Host', async t => {
  const f = await hostExecution(t, 'v4-host');
  const groups = [...profileGroups, ...browserGroup];
  const answer = await applyProfileGroups(f, groups);
  assert.deepEqual(answer.results, groups.map(group => ({ key: 'settings:' + group.id, outcome: 'skipped' })));
  assert.deepEqual([f.effects.desktopSettings, f.effects.continued], [0, 0]);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 0 });
});

test('setup profile writers keep mixed settings and a Skill on a v4 Host', async t => {
  const f = await hostExecution(t, 'v4-host', { market: true });
  const request = await mixedProfilePlan(f);
  const answer = await f.a.apply(request);
  assert.deepEqual([f.effects.downloads, f.effects.desktopInstalls, f.effects.desktopSettings, f.effects.continued], [1, 0, 0, 1]);
  assert.deepEqual(answer.results, request.keys.map(key => ({ key, outcome:
    ['settings:appearance', 'settings:lspMode', 'settings:browserBackend'].includes(key) ? 'skipped' : 'done' })));
  assert.deepEqual(await read(path.join(f.account, 'provider-order-prefs.json')), hostOrder);
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
  assert.equal(f.installed(), true);
  for (const name of ['appearance', 'lsp-mode', 'browser-backend']) {
    assert.equal(sync.existsSync(path.join(f.profile, name + '-settings.json')), false);
  }
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

test('setup profile writers leave a mixed v4 settings-only request on Host without a Desktop continuation', async t => {
  const f = await hostExecution(t, 'v4-host');
  const answer = await applyProfileGroups(f, [...browserGroup, { id: 'silentEncryptedRetry', values: { enabled: false } }]);
  assert.deepEqual(answer.results, [
    { key: 'settings:silentEncryptedRetry', outcome: 'done' },
    { key: 'settings:browserBackend', outcome: 'skipped' },
  ]);
  assert.deepEqual([f.effects.desktopSettings, f.effects.continued], [0, 0]);
  assert.equal(f.retry.readSilentEncryptedRetrySettings().enabled, false);
  assert.equal(sync.existsSync(path.join(f.profile, 'browser-backend-settings.json')), false);
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

test('setup profile writers never replay a mixed v4 Host offer after losing the receipt', async t => {
  const f = await hostExecution(t, 'v4-host', { market: true });
  const request = await mixedProfilePlan(f);
  f.effects.dropReply = true;
  await assert.rejects(f.a.apply(request), (error: unknown) => codeOf(error) === 'RESULT_UNKNOWN');
  f.effects.dropReply = false;
  await assert.rejects(f.a.apply(request), (error: unknown) => codeOf(error) === 'SETUP_PLAN_EXPIRED');
  assert.deepEqual([f.effects.downloads, f.effects.desktopInstalls, f.effects.desktopSettings, f.effects.continued], [1, 0, 0, 0]);
  assert.deepEqual(await read(path.join(f.account, 'provider-order-prefs.json')), hostOrder);
  assert.equal(f.installed(), true);
  assert.deepEqual(f.openSettings().readStrict(), { limit: 1 });
  assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
});

for (const mode of ['v4-host', 'v5-host', 'host'] as const) {
  test('setup profile writers preserve each generation in a combined request on ' + mode, async t => {
    const f = await hostExecution(t, mode);
    const groups = [{ id: 'providerOrder', values: hostOrder },
      { id: 'collaboration', values: { workerSoftLimit: 3, workerHardLimit: 6 } }, ...profileGroups];
    const result = await applyProfileGroups(f, groups);
    assert.deepEqual(result.results.map(item => [item.key, item.outcome]).sort(), groups.map(group =>
      ['settings:' + group.id, mode === 'host' || ['providerOrder', 'collaboration'].includes(group.id) ? 'done' : 'skipped']).sort());
    assert.deepEqual([f.effects.desktopSettings, f.effects.continued], mode === 'v4-host' ? [1, 1] : [0, 0]);
    assert.deepEqual(await read(path.join(f.account, 'provider-order-prefs.json')), hostOrder);
    assert.deepEqual(await read(path.join(f.profile, 'collaboration-settings.json')), { workerSoftLimit: 3, workerHardLimit: 6 });
    for (const name of ['appearance', 'lsp-mode']) {
      assert.equal(sync.existsSync(path.join(f.profile, name + '-settings.json')), mode === 'host');
    }
    assert.deepEqual(f.writer(), { writer: 'desktop', epoch: 2 });
  });
}

test('setup apply switches the matching catalog Skill beside a same-name personal copy', async t => {
  for (const [mineEnabled, catalogEnabled, sourceEnabled] of [[true, false, true], [false, true, false]] as const) {
    await t.test(`${mineEnabled}/${catalogEnabled}/${sourceEnabled}`, async t => {
      const f = await hostExecution(t, 'host', { market: true });
      const mine = await claudeCopy(t, f, 'notes');
      if (!mineEnabled) await setCindySkillEnabled(mine, false);
      t.after(() => setCindySkillEnabled(mine, true));
      const installed = await f.installElsewhere('notes', 'market');
      await setCindySkillEnabled(installed.absolutePath, catalogEnabled);
      t.after(() => setCindySkillEnabled(installed.absolutePath, true));
      f.session.value = snapshot({ skills: [{ ...marketNotes, enabled: sourceEnabled }], transfer: 2 });
      const plan = await f.a.plan();
      assert.deepEqual(states(plan), [['skill:notes', 'ready']]);
      const result = await f.a.apply({ planId: plan.planId, keys: ['skill:notes'], approvedPluginKeys: [] });
      assert.deepEqual(result.results, [{ key: 'skill:notes', outcome: 'done' }]);
      assert.equal(isCindySkillEnabled(installed.absolutePath), sourceEnabled);
      assert.equal(isCindySkillEnabled(mine), mineEnabled);
      assert.match(await fs.readFile(path.join(mine, 'SKILL.md'), 'utf8'), /Mine/);
    });
  }
});
