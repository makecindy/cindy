import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
  hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import type { User } from '../../../desktop/src/shared/authUser.js';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import {
  LOCAL_DATA_OWNER_ID,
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
import { createInteractionBroker } from '../agent/interactions.mjs';
import { createWave4RuntimeOwners, receiveHostWindowKey } from '../agent/wave4/runtimeOwners.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostService } from '../service.mjs';
import { createHostServerApi } from '../server-api.js';
import { createHostGithubService, type GithubHostDeps } from '../git-context/github.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { createWave4ConfirmationsWiring } from './wave4-plugin-confirmations-window.js';
import { wave4PluginLifecycle } from './wave4-plugin-lifecycle.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchOneSources } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['wave4-plugin-lifecycle']!;
const lifetime = 'internal:document-lifetime';

function makeUser(id: string): User {
  return {
    id,
    name: id,
    avatar: null,
    email: `${id}@example.test`,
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

interface PromptEvent {
  type?: string;
  channel?: string;
  payload?: unknown;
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
        const check = () => {
          const hit = predicate(items);
          if (hit) {
            signal.removeEventListener('abort', onAbort);
            resolve(hit);
          } else {
            waiters.push(check);
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiters.push(check);
      });
    },
  };
}

async function buildPackage(
  dir: string,
  id: string,
  version: string,
  extraCode = '',
  manifestExtra: Record<string, unknown> = {},
  fileTag = '',
): Promise<string> {
  return writeTestCindyPackage(
    path.join(dir, `${id}-${version}${fileTag ? `-${fileTag}` : ''}.cindy`),
    {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id,
      name: `Plugin ${id}`,
      kind: 'chip',
      version,
      entry: 'main.js',
      agent: { tasks: true },
      network: { hosts: ['api.example.invalid'] },
      tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
      ...manifestExtra,
    },
    {
      'main.js': `export default "${version}${extraCode}";\n`,
      ...(typeof manifestExtra.settingsHtml === 'string' ? { [manifestExtra.settingsHtml]: '<!doctype html>\n' } : {}),
    },
  );
}

interface FixtureGithubOptions {
  readGithubToken?: () => Promise<string | null>;
  githubFetch?: typeof fetch;
  localMode?: boolean;
  githubServiceDeps?: Partial<GithubHostDeps>;
}

async function createFixture(context: TestContext, githubOptions: FixtureGithubOptions = {}) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  trace?.first.splice(0);

  const root = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'plugin-local-pkgs-')));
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
  const pkgDir = path.join(root, 'packages');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource, { recursive: true });
  await mkdir(pkgDir, { recursive: true });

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

  const user = githubOptions.localMode ? null : makeUser('fixture');
  const ownerId = user ? user.id : LOCAL_DATA_OWNER_ID;
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId, mode: githubOptions.localMode ? 'local' : 'cloud' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    admission: occupancy.admission,
  });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, ownerId);
  t.after(() => {
    clearCurrentDbClient(client);
    db.db.close();
  });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });

  const readOwner = getActiveDataOwnerPushStamp;
  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => {
      if (state.held) throw new Error('[PRECONDITION_FAILED] Host profile is held for desktop');
      occupancy.admission!.assertCurrent();
    },
    profileHoldGeneration: () => state.generation,
  };
  configureGhostSnapshotProcess(createSnapshotProcess);

  async function bootHost() {
    const instanceId = `host-local-pkg-${randomUUID()}`;
    const eventHub = createEventHub();
    const published = createEventWaiter<PromptEvent>(context.signal);
    eventHub.subscribe((event: PromptEvent) => published.push(event));
    const interactionBroker = createInteractionBroker({ hub: eventHub });
    t.after(() => interactionBroker.dispose());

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

    const manager = createHostGhostManager({
      userDataDir: profile,
      ownerId,
      trustedSeedRoots: [],
      onChanged: ghosts => {
        eventHub.publish({ type: 'plugin_push', channel: 'ghosts:changed', payload: { ghosts }, ownerStamp: readOwner() });
      },
    });
    t.after(() => manager.disposeNotificationIndex());
    const credentials = await createPreparedLinuxCredentialStore({
      userDataDir: profile,
      keyPromise: Promise.resolve(randomBytes(16)),
    });
    const runtime = await createHostPluginRuntime({
      profileDir: profile,
      ownerId,
      manager,
      credentials,
      isProfileHeld: () => state.held,
      assertWritable: authority.assertWritable,
      getLoginEmail: () => user?.email ?? null,
      getSession: () => undefined,
      requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
      invalidateFileConfirmations() {},
      publish(channel, payload) {
        eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp: readOwner() });
      },
      modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
      appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    });
    t.after(() => runtime.close());

    const logs: unknown[][] = [];
    const recordLog = (...args: unknown[]) => { logs.push(args); };
    const hostLog = {
      trace: recordLog,
      debug: recordLog,
      info: recordLog,
      warn: recordLog,
      error: recordLog,
      fatal: recordLog,
      child() { return this; },
    };
    const github = githubOptions.githubServiceDeps
      ? createHostGithubService({
          owner: readOwner,
          isBoundaryPending: isAppSessionBoundaryPending,
          profileHoldGeneration: authority.profileHoldGeneration,
          held: () => state.held,
          assertWritable: authority.assertWritable,
          profileDir: profile,
          webhookBaseUrl: () => null,
          serverApi: createHostServerApi({
            token: () => null,
            locale: () => 'en',
            refresh: async () => false,
            invalidate: async () => {},
          }),
          openExternal: async () => assert.fail('unexpected openExternal'),
          changed: () => {},
          ...githubOptions.githubServiceDeps,
        })
      : undefined;
    if (github) t.after(github.cancelBackground);
    const services = {
      plugins: runtime,
      profileDir: profile,
      captureWave4: owners.capture,
      admission: occupancy.admission,
      taskWriteAdmission: authority,
      targetedConfirmations: confirmations,
      readSessionOwnerStamp: readOwner,
      generatedImages: {},
      hostAutoTitle: {},
      hostSessionStop: { ipc: {} },
      hostAuxiliaryModels: { ipc: {} },
      inputQueue: { profileHoldGeneration: authority.profileHoldGeneration },
      runtime: { owner: readOwner().dataOwnerId },
      layout,
      account: { realm: 'global', authenticated: Boolean(user) },
      accountUser: user,
      eventHub,
      hostWriteRefusal: () => (state.held ? 'held' : null),
      profileHolds: {},
      hostLog,
      ownerBoundary: {},
      interactionBroker,
      ...(github ? { readGithubToken: (caller: Parameters<typeof github.readLocalToken>[0]) => github.readLocalToken(caller) } : {}),
      ...(githubOptions.readGithubToken ? { readGithubToken: githubOptions.readGithubToken } : {}),
      ...(githubOptions.githubFetch ? { githubFetch: githubOptions.githubFetch } : {}),
    };

    const source = { plugins: () => services.plugins, current: () => state.leaseCurrent };
    const start = await owners.beginStartup();
    start({
      ...source,
      rotate: async () => assert.fail(),
      im: { official: () => null },
      batch: batchOneSources(services as never, source as never),
    });
    t.after(() => owners.retire());

    const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
    const bound = wave4PluginLifecycle.bind(assembly);
    const ipcRoute = createHostIpcRoute({
      entries,
      instanceId,
      readOwnerStamp: readOwner,
      assertWritable: authority.assertWritable,
      bindings: bound,
    });
    const serverToken = randomUUID();
    const hostService = createHostService({
      profileHold: () => (state.held ? 'HOST_PROFILE_IN_USE_BY_DESKTOP' : null),
      interactions: interactionBroker,
      resolvePluginConfirmation: (caller: string, kind: 'confirm' | 'install', requestId: string, confirmed: boolean) =>
        confirmations.resolve(caller, kind, requestId, confirmed),
      readSessionOwnerStamp: readOwner,
    } as never);
    const server = createHostServer({
      token: serverToken,
      instanceId,
      ipcRoute,
      service: hostService,
      events: eventHub,
      isOwnerReady: () => true,
      nativeWindowPublicKey: await pairedKey(instanceId),
      readSessionOwnerStamp: readOwner,
      connectController(caller: string, send: (event: unknown) => boolean) {
        const stop = confirmations.connect(caller, send as never);
        const register = stop.registerDocument;
        return Object.assign(stop, {
          registerDocument: (id: string, deliver: (event: unknown) => boolean) => {
            const stamp = readOwner();
            return stamp.dataOwnerId ? register(id, stamp, deliver as never) : null;
          },
        });
      },
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>(resolve => server.close(() => resolve()));
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    async function openWindow(role: 'main' | 'secondary') {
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
        main: () => (role === 'main' ? win : null),
        fromSender: () => win,
        secondary: () => role === 'secondary',
        trusted: candidate => candidate === win,
        shell: address => address === 'file:///index.html',
      });

      const eventLog = createEventWaiter<PromptEvent>(context.signal);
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

      async function postIpc(channel: string, body: object) {
        const entry = entries.find(item => item.channel === channel);
        const response = await fetch(`${baseUrl}${hostIpcPath(channel)}`, {
          method: 'POST',
          headers: {
            ...headers,
            [HOST_IPC_CALLER_DOCUMENT_HEADER]: docId,
            'content-type': 'application/json',
            ...(entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : {}),
          },
          body: JSON.stringify({ ...body, owner: winOwner }),
        });
        return { status: response.status, body: await response.json() as Record<string, unknown> };
      }

      const opened = await postIpc(lifetime, { operation: 'open', born, windowBinding: proof?.metadata });
      assert.equal(opened.status, 200, JSON.stringify(opened.body));
      const ticket = opened.body.result as string;

      async function resolveInstallConsent(body: Record<string, unknown>, includeDocumentHeaders = true) {
        const response = await fetch(`${baseUrl}/api/ghosts/install-consent/resolve`, {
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
        resolveInstallConsent,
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
          }, `${role} ${channel}`);
        },
      };
    }

    async function shutdown() {
      wiredConfirmations.close();
      await owners.retire();
      await runtime.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    return { manager, runtime, published, logs, openWindow, shutdown };
  }

  const host = await bootHost();
  return {
    root,
    pkgDir,
    state,
    host,
    bootHost,
    switchOwner: (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId }),
  };
}

test('ghosts:inspect and ghosts:install enforce original-window consent, approved receipt, roster push and duplicate rejection', async t => {
  const f = await createFixture(t);
  const pkgPath = await buildPackage(f.pkgDir, 'local-tool', '1.0.0');
  const winA = await f.host.openWindow('main');
  const winB = await f.host.openWindow('secondary');

  const inspected = await winA.call('ghosts:inspect', pkgPath);
  assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
  const { packageSha256 } = inspected.body.result as { packageSha256: string };

  const pendingInstall = winA.call('ghosts:install', pkgPath, { expectedPackageSha256: packageSha256, enable: true });
  const prompt = await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'local-tool');
  const requestId = prompt.requestId as string;
  assert.equal(prompt.document, winA.docId);
  assert.equal(prompt.streamId, winA.streamId);
  assert.equal(winB.events.some(event => event.channel === 'ghosts:install-consent:request'), false);

  const wrongResolve = await winB.resolveInstallConsent({ requestId, confirmed: true });
  assert.deepEqual(wrongResolve.body, { handled: false });
  const noDocResolve = await winA.resolveInstallConsent({ requestId, confirmed: true }, false);
  assert.deepEqual(noDocResolve.body, { handled: false });
  assert.equal(f.host.manager.listReadOnly().length, 0);

  const forgeSpoof = await winA.resolveInstallConsent({ requestId, confirmed: true, alwaysAllowForge: true });
  assert.equal(forgeSpoof.status, 400);
  const resolved = await winA.resolveInstallConsent({ requestId, confirmed: true });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.body.handled, true);

  const replay = await winA.resolveInstallConsent({ requestId, confirmed: true });
  assert.equal(replay.body.handled, false);

  await winA.waitPrompt('ghosts:install-consent:dismissed', p => p.requestId === requestId);

  const installRes = await pendingInstall;
  assert.equal(installRes.status, 200, JSON.stringify(installRes.body));
  const { ghost } = installRes.body.result as { ghost: InstalledGhost };
  assert.equal(ghost.manifest.id, 'local-tool');
  assert.equal(ghost.manifest.version, '1.0.0');
  assert.equal(ghost.enabled, true);
  assert.equal(ghost.approval.state, 'approved');
  const instanceId = installedGhostStoragePart(ghost);
  assert.ok(f.host.manager.readApprovedInstallReceipt(instanceId, ghost.approval.revision));
  assert.ok(f.host.published.items.some(event => event.channel === 'ghosts:changed'));

  const duplicate = await winA.call('ghosts:install', pkgPath, { expectedPackageSha256: packageSha256, enable: true });
  assert.notEqual(duplicate.status, 200);
  assert.equal((duplicate.body.error as { code?: string })?.code, 'ALREADY_EXISTS');
});

test('ghosts:update upgrades local plugin after original-window consent and pushes roster change', async t => {
  const f = await createFixture(t);
  const v1 = await buildPackage(f.pkgDir, 'upgrade-tool', '1.0.0');
  const installed = await f.host.manager.install(v1, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed), JSON.stringify(installed));
  const original = installed.ghost;
  const instanceId = installedGhostStoragePart(original);
  const approval = ghostInstallApprovalToken(original.approval);

  const v2 = await buildPackage(f.pkgDir, 'upgrade-tool', '2.0.0');
  const winA = await f.host.openWindow('main');
  const winB = await f.host.openWindow('secondary');

  const inspected = await winA.call('ghosts:inspect', v2, {
    expectedInstalledInstanceId: instanceId,
    expectedInstalledApproval: approval,
  });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
  const { packageSha256 } = inspected.body.result as { packageSha256: string };

  const beforeChanged = f.host.published.items.filter(event => event.channel === 'ghosts:changed').length;
  const pendingUpdate = winA.call('ghosts:update', v2, {
    expectedPackageSha256: packageSha256,
    expectedInstalledApproval: approval,
    expectedInstalledInstanceId: instanceId,
    alwaysConfirm: true,
  });
  const prompt = await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'upgrade-tool');
  const requestId = prompt.requestId as string;
  assert.equal(winB.events.some(event => event.channel === 'ghosts:install-consent:request'), false);

  assert.deepEqual((await winB.resolveInstallConsent({ requestId, confirmed: true })).body, { handled: false });
  const forgeSpoof = await winA.resolveInstallConsent({ requestId, confirmed: true, alwaysAllowForge: true });
  assert.equal(forgeSpoof.status, 400);
  const resolved = await winA.resolveInstallConsent({ requestId, confirmed: true });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.body.handled, true);

  const updateRes = await pendingUpdate;
  assert.equal(updateRes.status, 200, JSON.stringify(updateRes.body));
  const { ghost } = updateRes.body.result as { ghost: InstalledGhost };
  assert.equal(ghost.manifest.version, '2.0.0');
  assert.equal(ghost.approval.state, 'approved');
  assert.notEqual(ghost.approval.revision, original.approval.state === 'approved' ? original.approval.revision : '');
  const onDisk = JSON.parse(await readFile(path.join(ghost.dir, 'ghost.json'), 'utf8')) as { version: string };
  assert.equal(onDisk.version, '2.0.0');
  assert.ok(f.host.published.items.filter(event => event.channel === 'ghosts:changed').length > beforeChanged);
});

test('explicit decline on ghosts:install and ghosts:update cancels with zero disk mutation', async t => {
  const f = await createFixture(t);
  const winA = await f.host.openWindow('main');

  const freshPkg = await buildPackage(f.pkgDir, 'decline-install', '1.0.0');
  const inspectFresh = await winA.call('ghosts:inspect', freshPkg);
  const { packageSha256: freshSha } = inspectFresh.body.result as { packageSha256: string };

  const pendingInstall = winA.call('ghosts:install', freshPkg, { expectedPackageSha256: freshSha });
  const installPrompt = await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'decline-install');
  const declineInstall = await winA.resolveInstallConsent({ requestId: installPrompt.requestId as string, confirmed: false });
  assert.equal(declineInstall.status, 200);
  assert.equal(declineInstall.body.handled, true);
  const installRes = await pendingInstall;
  assert.notEqual(installRes.status, 200);
  assert.equal((installRes.body.error as { code?: string })?.code, 'MUTATION_CANCELLED');
  assert.equal(f.host.manager.listReadOnly().length, 0);

  const pendingCancelInstall = winA.call('ghosts:install', freshPkg, { expectedPackageSha256: freshSha });
  const cancelPrompt = await winA.waitPrompt(
    'ghosts:install-consent:request',
    p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'decline-install' && p.requestId !== installPrompt.requestId,
  );
  const cancelInstall = await winA.resolveInstallConsent({ requestId: cancelPrompt.requestId as string, cancel: true });
  assert.equal(cancelInstall.status, 200);
  assert.equal(cancelInstall.body.handled, true);
  const cancelRes = await pendingCancelInstall;
  assert.notEqual(cancelRes.status, 200);
  assert.equal((cancelRes.body.error as { code?: string })?.code, 'MUTATION_CANCELLED');
  assert.equal(f.host.manager.listReadOnly().length, 0);

  const v1 = await buildPackage(f.pkgDir, 'decline-update', '1.0.0');
  const installed = await f.host.manager.install(v1, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const original = installed.ghost;
  const beforeManifest = await readFile(path.join(original.dir, 'ghost.json'));
  const v2 = await buildPackage(f.pkgDir, 'decline-update', '2.0.0');
  const inspectV2 = await winA.call('ghosts:inspect', v2);
  const { packageSha256: v2Sha } = inspectV2.body.result as { packageSha256: string };

  const pendingUpdate = winA.call('ghosts:update', v2, {
    expectedPackageSha256: v2Sha,
    expectedInstalledApproval: ghostInstallApprovalToken(original.approval),
    expectedInstalledInstanceId: installedGhostStoragePart(original),
    alwaysConfirm: true,
  });
  const updatePrompt = await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'decline-update');
  assert.equal((await winA.resolveInstallConsent({ requestId: updatePrompt.requestId as string, confirmed: false })).status, 200);
  const updateRes = await pendingUpdate;
  assert.notEqual(updateRes.status, 200);
  assert.equal((updateRes.body.error as { code?: string })?.code, 'MUTATION_CANCELLED');
  assert.deepEqual(await readFile(path.join(original.dir, 'ghost.json')), beforeManifest);
  assert.deepEqual(f.host.manager.listReadOnly()[0]?.approval, original.approval);
});

test('originating window retire or SSE disconnect mid-consent aborts install and update with zero disk mutation', async t => {
  const f = await createFixture(t);
  const winA = await f.host.openWindow('main');
  const pkg = await buildPackage(f.pkgDir, 'retire-install', '1.0.0');
  const { packageSha256 } = (await winA.call('ghosts:inspect', pkg)).body.result as { packageSha256: string };

  const pendingInstall = winA.call('ghosts:install', pkg, { expectedPackageSha256: packageSha256 });
  await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'retire-install');
  assert.equal((await winA.retire()).status, 200);
  assert.notEqual((await pendingInstall).status, 200);
  assert.equal(f.host.manager.listReadOnly().length, 0);

  const v1 = await buildPackage(f.pkgDir, 'disconnect-update', '1.0.0');
  const installed = await f.host.manager.install(v1, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const original = installed.ghost;
  const beforeManifest = await readFile(path.join(original.dir, 'ghost.json'));
  const v2 = await buildPackage(f.pkgDir, 'disconnect-update', '2.0.0');
  const winB = await f.host.openWindow('secondary');
  const { packageSha256: v2Sha } = (await winB.call('ghosts:inspect', v2)).body.result as { packageSha256: string };

  const pendingUpdate = winB.call('ghosts:update', v2, {
    expectedPackageSha256: v2Sha,
    expectedInstalledApproval: ghostInstallApprovalToken(original.approval),
    expectedInstalledInstanceId: installedGhostStoragePart(original),
    alwaysConfirm: true,
  });
  await winB.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'disconnect-update');
  winB.disconnect();
  assert.notEqual((await pendingUpdate).status, 200);
  assert.deepEqual(await readFile(path.join(original.dir, 'ghost.json')), beforeManifest);
});

test('profile hold during consent blocks resolution while held and invalidates stale confirmation after release', async t => {
  const f = await createFixture(t);
  const winA = await f.host.openWindow('main');

  const pkg = await buildPackage(f.pkgDir, 'hold-install', '1.0.0');
  const { packageSha256 } = (await winA.call('ghosts:inspect', pkg)).body.result as { packageSha256: string };

  const pendingInstall = winA.call('ghosts:install', pkg, { expectedPackageSha256: packageSha256 });
  const prompt = await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'hold-install');
  const requestId = prompt.requestId as string;

  f.state.held = true;
  f.state.generation++;
  const heldResolve = await winA.resolveInstallConsent({ requestId, confirmed: true });
  assert.notEqual(heldResolve.status, 200);
  assert.equal(f.host.manager.listReadOnly().length, 0);

  f.state.held = false;
  await winA.resolveInstallConsent({ requestId, confirmed: true });
  assert.notEqual((await pendingInstall).status, 200);
  assert.equal(f.host.manager.listReadOnly().length, 0);

  const v1 = await buildPackage(f.pkgDir, 'hold-update', '1.0.0');
  const installed = await f.host.manager.install(v1, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const original = installed.ghost;
  const beforeManifest = await readFile(path.join(original.dir, 'ghost.json'));
  const v2 = await buildPackage(f.pkgDir, 'hold-update', '2.0.0');
  const { packageSha256: v2Sha } = (await winA.call('ghosts:inspect', v2)).body.result as { packageSha256: string };

  const pendingUpdate = winA.call('ghosts:update', v2, {
    expectedPackageSha256: v2Sha,
    expectedInstalledApproval: ghostInstallApprovalToken(original.approval),
    expectedInstalledInstanceId: installedGhostStoragePart(original),
    alwaysConfirm: true,
  });
  const updatePrompt = await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'hold-update');

  f.state.held = true;
  f.state.generation++;
  f.state.held = false;
  await winA.resolveInstallConsent({ requestId: updatePrompt.requestId as string, confirmed: true });
  assert.notEqual((await pendingUpdate).status, 200);
  assert.deepEqual(await readFile(path.join(original.dir, 'ghost.json')), beforeManifest);
});

test('tampered package, organization plugin update and Host restart enforce fail-closed boundaries', async t => {
  const f = await createFixture(t);
  const winA = await f.host.openWindow('main');

  const pkg = await buildPackage(f.pkgDir, 'tamper-tool', '1.0.0');
  const { packageSha256 } = (await winA.call('ghosts:inspect', pkg)).body.result as { packageSha256: string };
  await buildPackage(f.pkgDir, 'tamper-tool', '1.0.0', '-mutated');

  const tamperedInstall = await winA.call('ghosts:install', pkg, { expectedPackageSha256: packageSha256 });
  assert.notEqual(tamperedInstall.status, 200);
  assert.equal((tamperedInstall.body.error as { code?: string })?.code, 'GHOST_FILE_INVALID');
  assert.equal(winA.events.some(event => event.channel === 'ghosts:install-consent:request'), false);
  assert.equal(f.host.manager.listReadOnly().length, 0);

  const orgPkg = await buildPackage(f.pkgDir, 'org-tool', '1.0.0');
  const orgInstalled = await f.host.manager.install(orgPkg, { namespace: 'acme', uiCapabilityApproved: true });
  assert.ok(!('rejection' in orgInstalled), JSON.stringify(orgInstalled));
  const orgV2 = await buildPackage(f.pkgDir, 'org-tool', '2.0.0');
  const { packageSha256: orgV2Sha } = (await winA.call('ghosts:inspect', orgV2)).body.result as { packageSha256: string };
  const orgUpdate = await winA.call('ghosts:update', orgV2, {
    expectedPackageSha256: orgV2Sha,
    expectedInstalledApproval: ghostInstallApprovalToken(orgInstalled.ghost.approval),
    expectedInstalledInstanceId: installedGhostStoragePart(orgInstalled.ghost),
    alwaysConfirm: true,
  });
  assert.notEqual(orgUpdate.status, 200);
  assert.equal((orgUpdate.body.error as { code?: string })?.code, 'PRECONDITION_FAILED');

  const restartPkg = await buildPackage(f.pkgDir, 'restart-tool', '1.0.0');
  const { packageSha256: restartSha } = (await winA.call('ghosts:inspect', restartPkg)).body.result as { packageSha256: string };
  const pendingInstall = winA.call('ghosts:install', restartPkg, { expectedPackageSha256: restartSha }).catch(() => ({ status: 0, body: {} }));
  const prompt = await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'restart-tool');
  const staleRequestId = prompt.requestId as string;

  await f.host.shutdown();
  const abandoned = await pendingInstall;
  assert.notEqual(abandoned.status, 200);

  const restarted = await f.bootHost();
  const winFresh = await restarted.openWindow('main');
  const staleResolve = await winFresh.resolveInstallConsent({ requestId: staleRequestId, confirmed: true });
  assert.equal(staleResolve.body.handled, false);
  assert.deepEqual(restarted.manager.listReadOnly().map(item => item.manifest.id), ['org-tool']);
});

interface MockReleaseAsset {
  repository: string;
  tag: string;
  assetName: string;
  assetId: number;
  bytes: Buffer;
  advertisedSha256?: string;
}

function createGithubReleaseFetch(
  assets: () => readonly MockReleaseAsset[],
  hooks: {
    onRequest?: (url: string, headers: Headers) => Promise<Response | void> | Response | void;
  } = {},
) {
  const seenAuth: string[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization');
    if (auth) seenAuth.push(auth);
    const intercepted = await hooks.onRequest?.(url, headers);
    if (intercepted) return intercepted;

    const listMatch = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/releases(?:\?.*)?$/i.exec(url);
    if (listMatch) {
      const repo = listMatch[1]!.toLowerCase();
      const matching = assets().filter(item => item.repository.toLowerCase() === repo);
      const releases = matching.map(item => {
        const digest = item.advertisedSha256 ?? createHash('sha256').update(item.bytes).digest('hex');
        return {
          tag_name: item.tag,
          draft: false,
          prerelease: false,
          assets: [{
            id: item.assetId,
            name: item.assetName,
            state: 'uploaded',
            size: item.bytes.byteLength,
            digest: `sha256:${digest}`,
          }],
        };
      });
      return new Response(JSON.stringify(releases), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    const assetMatch = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/releases\/assets\/(\d+)$/i.exec(url);
    if (assetMatch) {
      const repo = assetMatch[1]!.toLowerCase();
      const assetId = Number(assetMatch[2]);
      const hit = assets().find(item => item.repository.toLowerCase() === repo && item.assetId === assetId);
      if (!hit) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(hit.bytes), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }

    return new Response(null, { status: 404 });
  }) as typeof fetch;

  return { mockFetch, seenAuth };
}

test('ghosts:install-github-release and ghosts:github-release enforce consent, deliver progress to originating window only, and never leak GitHub token', async t => {
  const secretToken = 'ghp_secret_sentinel_987654321_never_leak';
  const repo = 'acme/gh-plugin';
  let currentAssets: MockReleaseAsset[] = [];
  const { mockFetch, seenAuth } = createGithubReleaseFetch(() => currentAssets);
  const f = await createFixture(t, {
    readGithubToken: async () => secretToken,
    githubFetch: mockFetch,
  });

  const v1Path = await buildPackage(f.pkgDir, 'gh-demo', '1.0.0', '', { githubRelease: repo, settingsHtml: 'settings.html' });
  const v1Bytes = await readFile(v1Path);
  currentAssets = [{ repository: repo, tag: 'v1.0.0', assetName: 'gh-demo-1.0.0.cindy', assetId: 101, bytes: v1Bytes }];

  const winA = await f.host.openWindow('main');
  const winB = await f.host.openWindow('secondary');
  const reqIdDecline = `install:${randomUUID()}`;

  const declinedInstall = winA.call('ghosts:install-github-release', 'install', `https://github.com/${repo}`, reqIdDecline);
  const declinePrompt = await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'gh-demo');
  assert.equal(winB.events.some(event => event.channel === 'ghosts:install-consent:request'), false);
  assert.equal((await winA.resolveInstallConsent({ requestId: declinePrompt.requestId as string, confirmed: false })).status, 200);
  const declineRes = await declinedInstall;
  assert.notEqual(declineRes.status, 200);
  assert.equal((declineRes.body.error as { code?: string })?.code, 'MUTATION_CANCELLED');
  assert.equal(f.host.manager.listReadOnly().length, 0);

  const reqIdConfirm = `install:${randomUUID()}`;
  const pendingInstall = winA.call('ghosts:install-github-release', 'install', `https://github.com/${repo}`, reqIdConfirm);
  const installPrompt = await winA.waitPrompt(
    'ghosts:install-consent:request',
    p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'gh-demo' && p.requestId !== declinePrompt.requestId,
  );
  assert.equal((await winA.resolveInstallConsent({ requestId: installPrompt.requestId as string, confirmed: true })).status, 200);
  const installRes = await pendingInstall;
  assert.equal(installRes.status, 200, JSON.stringify(installRes.body));
  assert.deepEqual(installRes.body.result, { status: 'installed', instanceId: '_ns__local__gh-demo', version: '1.0.0' });
  const installedId = (installRes.body.result as { instanceId: string }).instanceId;
  assert.ok(winA.events.some(event => event.channel === 'ghosts:github-release:progress'
    && (event.payload as { instanceId?: string })?.instanceId === reqIdConfirm));
  assert.equal(winB.events.some(event => event.channel === 'ghosts:github-release:progress'), false);
  assert.ok(seenAuth.includes(`Bearer ${secretToken}`));

  const v2Path = await buildPackage(f.pkgDir, 'gh-demo', '2.0.0', '', {
    githubRelease: repo,
    settingsHtml: 'settings.html',
    network: { hosts: ['api.example.invalid', 'updates.example.invalid'] },
  });
  const v2Bytes = await readFile(v2Path);
  currentAssets = [{ repository: repo, tag: 'v2.0.0', assetName: 'gh-demo-2.0.0.cindy', assetId: 202, bytes: v2Bytes }];

  const checkRes = await winA.call('ghosts:github-release', 'check', installedId);
  assert.equal(checkRes.status, 200, JSON.stringify(checkRes.body));
  assert.equal((checkRes.body.result as { status?: string }).status, 'available');
  assert.equal((checkRes.body.result as { release?: { assetId?: number } }).release?.assetId, 202);

  const declinedUpdate = winA.call('ghosts:github-release', 'update', installedId, 202);
  const updateDeclinePrompt = await winA.waitPrompt(
    'ghosts:install-consent:request',
    p => (p.facts as { kind?: string; version?: string } | undefined)?.kind === 'update'
      && (p.facts as { version?: string }).version === '2.0.0',
  );
  assert.equal((await winA.resolveInstallConsent({ requestId: updateDeclinePrompt.requestId as string, confirmed: false })).status, 200);
  const declineUpdateRes = await declinedUpdate;
  assert.notEqual(declineUpdateRes.status, 200);
  assert.equal((declineUpdateRes.body.error as { code?: string })?.code, 'MUTATION_CANCELLED');
  assert.equal(f.host.manager.listReadOnly()[0]?.manifest.version, '1.0.0');

  const pendingUpdate = winA.call('ghosts:github-release', 'update', installedId, 202);
  const updateConfirmPrompt = await winA.waitPrompt(
    'ghosts:install-consent:request',
    p => (p.facts as { kind?: string; version?: string } | undefined)?.kind === 'update'
      && p.requestId !== updateDeclinePrompt.requestId,
  );
  assert.equal((await winA.resolveInstallConsent({ requestId: updateConfirmPrompt.requestId as string, confirmed: true })).status, 200);
  const updateRes = await pendingUpdate;
  assert.equal(updateRes.status, 200, JSON.stringify(updateRes.body));
  assert.deepEqual(updateRes.body.result, { status: 'updated', version: '2.0.0' });
  assert.equal(f.host.manager.listReadOnly()[0]?.manifest.version, '2.0.0');
  assert.ok(winA.events.some(event => event.channel === 'ghosts:github-release:progress'
    && (event.payload as { instanceId?: string })?.instanceId === installedId));

  const serialized = JSON.stringify({
    logs: f.host.logs,
    winA: winA.events,
    winB: winB.events,
    published: f.host.published.items,
    replies: [declineRes, installRes, checkRes, declineUpdateRes, updateRes],
  });
  assert.equal(serialized.includes(secretToken), false);
});

test('ghosts:install-github-release and ghosts:github-release reject mismatched SHA-256, plugin ID, version and repository origin', async t => {
  const repo = 'acme/verify-plugin';
  let currentAssets: MockReleaseAsset[] = [];
  const { mockFetch } = createGithubReleaseFetch(() => currentAssets);
  const f = await createFixture(t, {
    readGithubToken: async () => 'ghp_verify_token_not_leaked',
    githubFetch: mockFetch,
  });
  const winA = await f.host.openWindow('main');

  const validV1 = await readFile(await buildPackage(f.pkgDir, 'verify-demo', '1.0.0', '', { githubRelease: repo, settingsHtml: 'settings.html' }, 'valid'));
  const wrongIdPkg = await readFile(await buildPackage(f.pkgDir, 'impostor-id', '1.0.0', '', { githubRelease: repo, settingsHtml: 'settings.html' }, 'badid'));
  const wrongVerPkg = await readFile(await buildPackage(f.pkgDir, 'verify-demo', '1.0.1', '', { githubRelease: repo, settingsHtml: 'settings.html' }, 'badver'));
  const wrongRepoPkg = await readFile(await buildPackage(f.pkgDir, 'verify-demo', '1.0.0', '', { githubRelease: 'evil/other-repo', settingsHtml: 'settings.html' }, 'badrepo'));

  currentAssets = [{
    repository: repo, tag: 'v1.0.0', assetName: 'verify-demo-1.0.0.cindy', assetId: 301,
    bytes: validV1, advertisedSha256: '0'.repeat(64),
  }];
  const badShaInstall = await winA.call('ghosts:install-github-release', 'install', `https://github.com/${repo}`, `install:${randomUUID()}`);
  assert.equal(badShaInstall.status, 200);
  assert.deepEqual(badShaInstall.body.result, { status: 'unavailable' });

  for (const [assetId, bytes] of [[302, wrongIdPkg], [303, wrongVerPkg], [304, wrongRepoPkg]] as const) {
    currentAssets = [{ repository: repo, tag: 'v1.0.0', assetName: 'verify-demo-1.0.0.cindy', assetId, bytes }];
    const res = await winA.call('ghosts:install-github-release', 'install', `https://github.com/${repo}`, `install:${randomUUID()}`);
    assert.notEqual(res.status, 200);
    assert.equal((res.body.error as { code?: string })?.code, 'GHOST_FILE_INVALID');
  }
  assert.equal(winA.events.some(event => event.channel === 'ghosts:install-consent:request'), false);
  assert.equal(f.host.manager.listReadOnly().length, 0);

  const v1Path = await buildPackage(f.pkgDir, 'verify-demo', '1.0.0', '', { githubRelease: repo, settingsHtml: 'settings.html' });
  const installed = await f.host.manager.install(v1Path, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const verifyInstanceId = installedGhostStoragePart(installed.ghost);

  const validV2 = await readFile(await buildPackage(f.pkgDir, 'verify-demo', '2.0.0', '', { githubRelease: repo, settingsHtml: 'settings.html' }, 'valid'));
  const wrongIdV2 = await readFile(await buildPackage(f.pkgDir, 'impostor-id', '2.0.0', '', { githubRelease: repo, settingsHtml: 'settings.html' }, 'badid'));
  const wrongVerV2 = await readFile(await buildPackage(f.pkgDir, 'verify-demo', '2.0.1', '', { githubRelease: repo, settingsHtml: 'settings.html' }, 'badver'));
  const wrongRepoV2 = await readFile(await buildPackage(f.pkgDir, 'verify-demo', '2.0.0', '', { githubRelease: 'evil/other-repo', settingsHtml: 'settings.html' }, 'badrepo'));

  currentAssets = [{
    repository: repo, tag: 'v2.0.0', assetName: 'verify-demo-2.0.0.cindy', assetId: 401,
    bytes: validV2, advertisedSha256: 'f'.repeat(64),
  }];
  const badShaUpdate = await winA.call('ghosts:github-release', 'update', verifyInstanceId, 401);
  assert.equal(badShaUpdate.status, 200);
  assert.deepEqual(badShaUpdate.body.result, { status: 'unavailable' });

  for (const [assetId, bytes] of [[402, wrongIdV2], [403, wrongVerV2], [404, wrongRepoV2]] as const) {
    currentAssets = [{ repository: repo, tag: 'v2.0.0', assetName: 'verify-demo-2.0.0.cindy', assetId, bytes }];
    const res = await winA.call('ghosts:github-release', 'update', verifyInstanceId, assetId);
    assert.notEqual(res.status, 200);
    assert.equal((res.body.error as { code?: string })?.code, 'GHOST_FILE_INVALID');
  }
  assert.equal(f.host.manager.listReadOnly()[0]?.manifest.version, '1.0.0');
});

test('ghosts:install-github-release and ghosts:github-release refuse writes during hold and invalidate on owner switch', async t => {
  const repo = 'acme/fence-plugin';
  let currentAssets: MockReleaseAsset[] = [];
  let seenRequests = 0;
  let downloadReached: PromiseWithResolvers<void> | null = null;
  let downloadGate: PromiseWithResolvers<void> | null = null;
  const { mockFetch } = createGithubReleaseFetch(() => currentAssets, {
    async onRequest(url) {
      seenRequests++;
      if (downloadGate && url.includes('/releases/assets/')) {
        downloadReached?.resolve();
        downloadReached = null;
        const gate = downloadGate;
        downloadGate = null;
        await gate.promise;
      }
    },
  });
  const f = await createFixture(t, {
    readGithubToken: async () => 'ghp_fence_token_secret',
    githubFetch: mockFetch,
  });
  const winA = await f.host.openWindow('main');

  const v1Path = await buildPackage(f.pkgDir, 'fence-demo', '1.0.0', '', { githubRelease: repo, settingsHtml: 'settings.html' });
  const v1Bytes = await readFile(v1Path);
  currentAssets = [{ repository: repo, tag: 'v1.0.0', assetName: 'fence-demo-1.0.0.cindy', assetId: 501, bytes: v1Bytes }];

  f.state.held = true;
  const heldInstall = await winA.call('ghosts:install-github-release', 'install', `https://github.com/${repo}`, `install:${randomUUID()}`);
  assert.notEqual(heldInstall.status, 200);
  assert.equal(seenRequests, 0);
  assert.equal(f.host.manager.listReadOnly().length, 0);
  f.state.held = false;

  const midHoldInstall = winA.call('ghosts:install-github-release', 'install', `https://github.com/${repo}`, `install:${randomUUID()}`);
  const midHoldPrompt = await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'fence-demo');
  f.state.held = true;
  f.state.generation++;
  f.state.held = false;
  await winA.resolveInstallConsent({ requestId: midHoldPrompt.requestId as string, confirmed: true });
  assert.notEqual((await midHoldInstall).status, 200);
  assert.equal(f.host.manager.listReadOnly().length, 0);

  const installed = await f.host.manager.install(v1Path, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const fenceInstanceId = installedGhostStoragePart(installed.ghost);
  const v2Bytes = await readFile(await buildPackage(f.pkgDir, 'fence-demo', '2.0.0', '', {
    githubRelease: repo,
    settingsHtml: 'settings.html',
    network: { hosts: ['api.example.invalid', 'extra.example.invalid'] },
  }));
  currentAssets = [{ repository: repo, tag: 'v2.0.0', assetName: 'fence-demo-2.0.0.cindy', assetId: 502, bytes: v2Bytes }];

  f.state.held = true;
  assert.notEqual((await winA.call('ghosts:github-release', 'check', fenceInstanceId)).status, 200);
  assert.notEqual((await winA.call('ghosts:github-release', 'update', fenceInstanceId, 502)).status, 200);
  f.state.held = false;

  downloadReached = Promise.withResolvers<void>();
  const updateGate = Promise.withResolvers<void>();
  downloadGate = updateGate;
  const switchingUpdate = winA.call('ghosts:github-release', 'update', fenceInstanceId, 502);
  await downloadReached.promise;
  f.switchOwner('other-owner');
  updateGate.resolve();
  const switchedRes = await switchingUpdate;
  assert.notEqual(switchedRes.status, 200);
  assert.equal(f.host.manager.listReadOnly()[0]?.manifest.version, '1.0.0');
  assert.equal(JSON.stringify(switchedRes).includes('ghp_fence_token_secret'), false);
});

test('ghosts:install-github-release invalidates in-flight install when owner switches mid-download', async t => {
  const repo = 'acme/owner-switch-install';
  let currentAssets: MockReleaseAsset[] = [];
  const downloadReached = Promise.withResolvers<void>();
  const downloadGate = Promise.withResolvers<void>();
  const { mockFetch } = createGithubReleaseFetch(() => currentAssets, {
    async onRequest(url) {
      if (url.includes('/releases/assets/')) {
        downloadReached.resolve();
        await downloadGate.promise;
      }
    },
  });
  const f = await createFixture(t, {
    readGithubToken: async () => 'ghp_owner_switch_secret',
    githubFetch: mockFetch,
  });
  const winA = await f.host.openWindow('main');
  const v1Bytes = await readFile(await buildPackage(f.pkgDir, 'switch-demo', '1.0.0', '', { githubRelease: repo, settingsHtml: 'settings.html' }));
  currentAssets = [{ repository: repo, tag: 'v1.0.0', assetName: 'switch-demo-1.0.0.cindy', assetId: 601, bytes: v1Bytes }];

  const pending = winA.call('ghosts:install-github-release', 'install', `https://github.com/${repo}`, `install:${randomUUID()}`);
  await downloadReached.promise;
  f.switchOwner('other-owner');
  downloadGate.resolve();
  const res = await pending;
  assert.notEqual(res.status, 200);
  assert.equal(f.host.manager.listReadOnly().length, 0);
  assert.equal(JSON.stringify(res).includes('ghp_owner_switch_secret'), false);
});

test('local mode checks and installs public GitHub Release plugins anonymously or with gh token without reading App or plugin credentials', async t => {
  const repo = 'acme/public-local-plugin';
  let currentAssets: MockReleaseAsset[] = [];
  let credentialCalls = 0;
  let ghState: { ok: true; token: string } | { ok: false; reason: 'gh-missing' } = { ok: false, reason: 'gh-missing' };
  const { mockFetch, seenAuth } = createGithubReleaseFetch(() => currentAssets, {
    onRequest(url) {
      if (url === `https://github.com/${repo}/releases/download/v1.0.0/local-pub-1.0.0.cindy`) {
        return new Response(new Uint8Array(currentAssets[0]!.bytes), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
    },
  });
  const f = await createFixture(t, {
    localMode: true,
    githubFetch: mockFetch,
    githubServiceDeps: {
      readGhToken: async () => ghState,
      credentials: async () => {
        credentialCalls++;
        throw new Error('local mode must not read account App or plugin credentials');
      },
    },
  });
  const winA = await f.host.openWindow('main');
  const v1Bytes = await readFile(await buildPackage(f.pkgDir, 'local-pub', '1.0.0', '', { githubRelease: repo, settingsHtml: 'settings.html' }));
  currentAssets = [{ repository: repo, tag: 'v1.0.0', assetName: 'local-pub-1.0.0.cindy', assetId: 701, bytes: v1Bytes }];

  const pendingInstall = winA.call('ghosts:install-github-release', 'install', `https://github.com/${repo}`, `install:${randomUUID()}`);
  const prompt = await winA.waitPrompt('ghosts:install-consent:request', p => (p.facts as { ghostId?: string } | undefined)?.ghostId === 'local-pub');
  assert.equal((await winA.resolveInstallConsent({ requestId: prompt.requestId as string, confirmed: true })).status, 200);
  const installRes = await pendingInstall;
  assert.equal(installRes.status, 200, JSON.stringify(installRes.body));
  assert.deepEqual(installRes.body.result, { status: 'installed', instanceId: '_ns__local__local-pub', version: '1.0.0' });
  assert.equal(seenAuth.length, 0);
  assert.equal(credentialCalls, 0);

  const anonCheck = await winA.call('ghosts:github-release', 'check', '_ns__local__local-pub');
  assert.equal(anonCheck.status, 200, JSON.stringify(anonCheck.body));
  assert.equal((anonCheck.body.result as { status?: string }).status, 'current');
  assert.equal(seenAuth.length, 0);
  assert.equal(credentialCalls, 0);

  const ghToken = 'gho_local_mode_fake_token_887766';
  ghState = { ok: true, token: ghToken };
  const ghCheck = await winA.call('ghosts:github-release', 'check', '_ns__local__local-pub');
  assert.equal(ghCheck.status, 200, JSON.stringify(ghCheck.body));
  assert.equal((ghCheck.body.result as { status?: string }).status, 'current');
  assert.ok(seenAuth.includes(`Bearer ${ghToken}`));
  assert.equal(credentialCalls, 0);
  assert.equal(JSON.stringify({ logs: f.host.logs, events: winA.events, ghCheck }).includes(ghToken), false);
});
