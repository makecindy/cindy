import { forwardAttachment } from '../../../desktop/src/main/cindy-media/attachmentTransferCore.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  HOST_IPC_FAMILIES,
  HOST_IPC_MANIFEST_PATH,
  HOST_IPC_PATH_PREFIX,
  findHostIpcEntry,
  matchesHostIpcOwnerStamp,
  type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession,
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
} from '../../../desktop/src/main/appSessionState.js';
import {
  applyAttachedClientElectronPaths,
  prepareAttachedClientDataDir,
  resetAttachedClientDataForTest,
} from '../../../desktop/src/main/attachedClientDataCore.js';
import { runHostChatAttachmentsClear } from '../../../desktop/src/main/cindy-media/chatAttachmentClearProxyCore.js';
import { clearPinnedOwnerChatAttachments } from '../../../desktop/src/main/cindy-media/fixedDirectoryClearCore.js';
import { recordBlob } from '../../../desktop/src/main/cindy-media/ledger.js';
import { createMediaPublicationLock } from '../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { chatAttachmentCacheRoot, chatAttachmentOwnerCacheRoot } from '../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { stagePinnedAttachment } from '../../../desktop/src/main/cindy-media/stagedAttachmentCore.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { resetHostComposerDraftsCacheForTest } from '../agent/composer-drafts.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostBlobStore } from '../media-store.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchOneSources } from './wiring/services.js';

const clearChannel = 'cindy-media:chat-attachments-clear';
const statsChannel = 'cindy-media:storage-stats';
const readImageChannel = 'image-cache:read-base64';
const entries = [...HOST_IPC_FAMILIES['wave4-media'], ...HOST_IPC_FAMILIES['cindy-media']];

async function createZeroSocketFixture(context: TestContext, initialOwner = 'synthetic-a') {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-clear-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    resetAttachedClientDataForTest();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });

  const businessDir = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'previous');
  await fs.mkdir(businessDir, { recursive: true });
  await fs.mkdir(importSource);

  const clientPaths = new Map<string, string>([
    ['appData', root],
    ['userData', businessDir],
    ['sessionData', businessDir],
  ]);
  const preparedClient = prepareAttachedClientDataDir({
    platform: process.platform === 'linux' ? 'darwin' : process.platform,
    appDataDir: root,
    profileDir: businessDir,
    region: process.env.CINDY_HOST_REGION === 'cn' ? 'cn' : 'global',
    sameDirectoryCutover: true,
  });
  assert.ok(preparedClient);
  applyAttachedClientElectronPaths(
    {
      setPath: (name, value) => { clientPaths.set(name, value); },
    },
    preparedClient,
  );
  const clientUserDataDir = clientPaths.get('userData')!;
  assert.notEqual(clientUserDataDir, businessDir);

  const state = {
    held: false,
    generation: 0,
    cutover: true,
    pending: false,
    trustedNative: true,
    beforeSend: async () => {},
    hostInvocations: 0,
    lastRouteStatus: 0,
    lastRouteBody: null as unknown,
  };
  const occupancy = await admitHostProfile(businessDir, root, {
    target: businessDir,
    importSource,
    assertCurrent() { assert.ok(state.cutover); },
    verifyRetirement: async directory => ({
      profile: directory,
      inventory: 'complete',
      writerPids: [],
      telegram: 'unused',
      discord: 'unused',
      feishu: 'unused',
    }),
  }, () => state.held);
  let activeLease: typeof occupancy.admission | null = occupancy.admission;
  assert.ok(activeLease);
  const releaseLease = () => {
    activeLease = null;
    occupancy.release();
  };
  t.after(releaseLease);

  configureUserDataDir(businessDir);
  configureAppDataDir(root);
  const raw = new Database(path.join(businessDir, 'media.sqlite'));
  t.after(() => raw.close());
  raw.exec(await fs.readFile(new URL('../../../desktop/drizzle/0070_woozy_harpoon.sql', import.meta.url), 'utf8'));
  raw.exec('CREATE TABLE agent_input_queue_snapshots(session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER)');
  const database = drizzle(raw, { schema });
  const client = createDbClientForHandle({ db: raw, drizzle: database });
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });

  let hostOwnerStamp: HostIpcOwnerStamp = { dataOwnerId: null, ownerGeneration: 0 };
  const readHostOwnerStamp = () => hostOwnerStamp;
  const switchOwner = (ownerId: string | null) => {
    const mode = ownerId === LOCAL_PROFILE_DATA_OWNER_ID ? 'local' : ownerId ? 'cloud' : 'signed-out';
    configureHostOwner({ userDataDir: businessDir, ownerId, mode });
    hostOwnerStamp = { ...getActiveDataOwnerPushStamp() };
    if (ownerId) setCurrentDbClient(client, ownerId);
    else clearCurrentDbClient(client);
    return hostOwnerStamp;
  };
  const owner = switchOwner(initialOwner);
  t.after(() => switchOwner(null));
  t.after(resetHostComposerDraftsCacheForTest);

  const image = await hostBlobStore.writeBlob({ buffer: Buffer.from('tiny-png-bytes'), mimeType: 'image/png' });
  await recordBlob(image, database);

  const profileHoldGeneration = () => state.generation;
  const isOwnerBoundaryPending = () => state.pending;
  const assertWritable = () => {
    if (!activeLease) throwIpcError('PRECONDITION_FAILED', 'Media lease retired');
    activeLease.assertCurrent();
  };
  const authority = {
    readOwnerStamp: readHostOwnerStamp,
    isOwnerBoundaryPending,
    assertWritable,
    profileHoldGeneration,
  };
  const current = () => Boolean(readHostOwnerStamp().dataOwnerId) && !state.pending && Boolean(activeLease);
  const owners = createWave4RuntimeOwners({
    ...authority,
    profileDir: businessDir,
    instanceId: 'media-host',
    admission: () => activeLease,
    heldReason: () => state.held ? 'held' : null,
    maker: () => null,
    orca: () => null,
    captureDocument: (req, original) => confirmations.captureDocument(req, readHostOwnerStamp, original),
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current }));
  t.after(() => confirmations.close());

  const eventHub = createEventHub();
  const services = {
    eventHub,
    account: { realm: 'global' },
    layout: { configDir: root },
    captureWave4: owners.capture,
    registerWave4Media: owners.registerMedia,
    runtime: { state: 'ready', owner: owner.dataOwnerId },
    profileDir: businessDir,
    get admission() { return activeLease; },
    taskWriteAdmission: authority,
    assertHostIpcWritable: assertWritable,
    inputQueue: { profileHoldGeneration },
    hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} },
    hostLog: { warn() {} },
    generatedImages: {},
    interactionBroker: {},
    profileHolds: {},
    ownerBoundary: {},
  };
  const batch = batchOneSources(
    services as unknown as Parameters<typeof batchOneSources>[0],
    { current } as Parameters<typeof batchOneSources>[1],
  );
  assert.equal(batch.wallpaper!.source.mode, 'host');
  batch.wallpaper!.source.guardedFetch = async () => assert.fail('unexpected external network');
  const startOwners = async () => {
    (await owners.beginStartup())({
      current,
      batch,
      rotate: async () => assert.fail('unexpected rotate'),
      im: { official: () => null },
    });
  };
  await startOwners();
  t.after(owners.retire);

  const ctx = createHostAssemblyContext(hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]));
  const families = HOST_FAMILY_ASSEMBLY.filter(item => item.family === 'wave4-media' || item.family === 'cindy-media');
  const assembled = assembleHostFamilies(families, ctx);
  const bindings = Object.assign({}, ...families.map(item => assembled[item.family]));
  const route = createHostIpcRoute({
    instanceId: 'media-host',
    entries,
    bindings,
    assertWritable,
    captureReplyScope: createHostReplyScopes(ctx),
    readOwnerStamp: readHostOwnerStamp,
    isOwnerBoundaryPending,
  });

  const token = randomUUID();
  const streams = new Map<string, {
    id: string;
    signal: AbortSignal;
    close(): void;
    registerDocument(docId: string): ReturnType<ReturnType<typeof confirmations.connect>['registerDocument']>;
  }>();

  function openStream(ownerStamp: HostIpcOwnerStamp = readHostOwnerStamp()) {
    const id = randomUUID();
    const abort = new AbortController();
    const connected = confirmations.connect('local-api:media-host', () => !abort.signal.aborted);
    const entry = {
      id,
      signal: abort.signal,
      close() {
        abort.abort();
        connected();
        streams.delete(id);
      },
      registerDocument(docId: string) {
        return connected.registerDocument(docId, ownerStamp, () => !abort.signal.aborted);
      },
    };
    streams.set(id, entry);
    t.after(() => entry.close());
    return {
      id,
      instance: 'media-host',
      owner: { ...ownerStamp },
      signal: abort.signal,
      close: entry.close,
    };
  }

  let activeStream = openStream(owner);
  let projectedAuth = {
    dataOwnerId: owner.dataOwnerId,
    ownerGeneration: owner.ownerGeneration,
    canEnterApp: true,
  };

  const posted: string[] = [];
  const inMemoryFetch: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const headers: Record<string, string> = {};
    const sourceHeaders = new Headers(init?.headers);
    sourceHeaders.forEach((value, key) => { headers[key.toLowerCase()] = value; });
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    posted.push(bodyText);
    const parsedBody = bodyText ? JSON.parse(bodyText) : null;
    const respond = (status: number, body: unknown) => ({
      status,
      ok: status >= 200 && status < 300,
      text: async () => JSON.stringify(body),
      json: async () => body,
    }) as unknown as Response;

    if (headers.authorization !== `Bearer ${token}`) {
      return respond(401, { error: 'unauthorized' });
    }
    if (url.pathname === '/control/attachment') {
      return respond(200, { protocol: 1, instanceId: 'media-host', ready: true, capabilities: [] });
    }
    if (url.pathname === HOST_IPC_MANIFEST_PATH) {
      return respond(200, route.manifest());
    }
    if (url.pathname.startsWith(HOST_IPC_PATH_PREFIX)) {
      const channel = decodeURIComponent(url.pathname.slice(HOST_IPC_PATH_PREFIX.length));
      if (channel === clearChannel) state.hostInvocations += 1;
      const streamId = headers[MODEL_CONNECTION_HEADER];
      const stream = streamId ? streams.get(streamId) : undefined;
      const replyCleanup: Array<() => void> = [];
      const routed = await route.handle({
        channel,
        caller: 'local-api:media-host',
        headers,
        body: parsedBody,
        signal: init?.signal ?? new AbortController().signal,
        trustedNativeClient: state.trustedNative,
        onReplyFinished: (release: () => void) => { replyCleanup.push(release); },
        ...(stream ? {
          documentStream: stream,
          assertCallerAuthorized() {
            if (stream.signal.aborted) throwIpcError('PERMISSION_DENIED', 'Window connection changed');
          },
        } : {}),
      });
      let finalResponse = routed;
      try {
        if (routed.prepareReply && channel !== DOCUMENT_LIFETIME_CONTROL) {
          const finalize = await routed.prepareReply();
          await state.beforeSend();
          finalResponse = finalize();
        }
      } finally {
        for (const release of replyCleanup.splice(0)) release();
      }
      if (channel !== DOCUMENT_LIFETIME_CONTROL) {
        state.lastRouteStatus = finalResponse.status;
        state.lastRouteBody = finalResponse.body;
      }
      return respond(finalResponse.status, finalResponse.body);
    }
    return respond(404, { error: 'not_found' });
  };

  const proxy = createHostIpcProxy({
    baseUrl: 'http://host.invalid',
    token,
    instanceId: 'media-host',
    fetch: inMemoryFetch,
    readOwner: () => projectedAuth,
    isOwnerBoundaryPending,
    modelConnection: () => activeStream,
    applyAuthState() {},
  });

  const setActiveOwner = async (ownerId: string | null) => {
    const next = switchOwner(ownerId);
    services.runtime.owner = next.dataOwnerId;
    projectedAuth = {
      dataOwnerId: next.dataOwnerId,
      ownerGeneration: next.ownerGeneration,
      canEnterApp: Boolean(next.dataOwnerId),
    };
    if (next.dataOwnerId) {
      await startOwners();
      activeStream = openStream(next);
    }
    return next;
  };

  return {
    root,
    businessDir,
    clientUserDataDir,
    image,
    state,
    proxy,
    route,
    owner,
    openStream,
    setActiveOwner,
    posted,
    getActiveStream: () => activeStream,
    setProjectedAuth(next: typeof projectedAuth) { projectedAuth = next; },
    hold() { state.held = true; state.generation += 1; },
    unhold() { state.held = false; },
    retireDocuments: () => confirmations.retireDocuments(),
    releaseLease,
  };
}

test('attached cloud mode clears businessDir owner cache, preserves CindyClient, other owners and non-targets, repeats as no-op and re-stages cleanly', async t => {
  const f = await createZeroSocketFixture(t, 'synthetic-a');
  const clearEntry = findHostIpcEntry(clearChannel)!;
  const statsEntry = findHostIpcEntry(statsChannel)!;
  const ownerARoot = chatAttachmentOwnerCacheRoot(f.businessDir, 'synthetic-a');
  const ownerBRoot = chatAttachmentOwnerCacheRoot(f.businessDir, 'synthetic-b');
  const clientGhostRoot = chatAttachmentOwnerCacheRoot(f.clientUserDataDir, 'synthetic-a');
  const legacyDir = path.join(f.businessDir, 'cc-agent', 'images', 'session-1');

  await fs.mkdir(path.join(ownerARoot, 'nested'), { recursive: true });
  await fs.mkdir(ownerBRoot, { recursive: true });
  await fs.mkdir(clientGhostRoot, { recursive: true });
  await fs.mkdir(legacyDir, { recursive: true });
  await fs.writeFile(path.join(ownerARoot, 'first.bin'), 'alpha');
  await fs.writeFile(path.join(ownerARoot, 'nested', 'second.bin'), 'beta');
  await fs.writeFile(path.join(ownerBRoot, 'other.bin'), 'owner-b');
  await fs.writeFile(path.join(clientGhostRoot, 'client-only.bin'), 'client-data');
  await fs.writeFile(path.join(legacyDir, 'legacy.png'), 'legacy-bytes');

  const doc = { id: randomUUID(), signal: new AbortController().signal };
  const statsBefore = await f.proxy.invoke(statsEntry, [], doc) as {
    fixedCaches: { chatAttachments: { bytes: number; fileCount: number } };
  };
  assert.equal(statsBefore.fixedCaches.chatAttachments.fileCount, 2);
  assert.equal(statsBefore.fixedCaches.chatAttachments.bytes, 9);

  const cleared = await runHostChatAttachmentsClear([], {
    check() {},
    confirm: async () => true,
    invoke: () => f.proxy.invoke(clearEntry, [], doc) as Promise<{ cleared: boolean }>,
  });
  assert.deepEqual(cleared, { cleared: true });
  await assert.rejects(fs.access(ownerARoot));
  assert.equal(await fs.readFile(path.join(ownerBRoot, 'other.bin'), 'utf8'), 'owner-b');
  assert.equal(await fs.readFile(path.join(clientGhostRoot, 'client-only.bin'), 'utf8'), 'client-data');
  assert.equal(await fs.readFile(path.join(legacyDir, 'legacy.png'), 'utf8'), 'legacy-bytes');

  const statsAfter = await f.proxy.invoke(statsEntry, [], doc) as {
    fixedCaches: { chatAttachments: { bytes: number; fileCount: number } };
  };
  assert.deepEqual(statsAfter.fixedCaches.chatAttachments, { bytes: 0, fileCount: 0 });

  assert.deepEqual(await f.proxy.invoke(clearEntry, [], doc), { cleared: true });
  await assert.rejects(fs.access(ownerARoot));

  const source = path.join(f.root, 'reopen.txt');
  await fs.writeFile(source, 'reopened-content');
  const handle = await fs.open(source);
  try {
    const stagedPath = await stagePinnedAttachment(f.businessDir, ownerARoot, 'reopen.exe', {
      expectedSize: 16n,
      copyTo: async target => target.writeFile(await handle.readFile()),
      assertWritable() {},
    });
    assert.equal(await fs.readFile(stagedPath, 'utf8'), 'reopened-content');
  } finally {
    await handle.close();
  }
});

test('attached local mode clears via Host even when Desktop volatile appSession is signed-out', async t => {
  const f = await createZeroSocketFixture(t, LOCAL_PROFILE_DATA_OWNER_ID);
  commitVolatileAppSession('signed-out');
  assert.equal(getActiveAppSession().dataOwnerId, null);

  const localOwnerRoot = chatAttachmentOwnerCacheRoot(f.businessDir, LOCAL_PROFILE_DATA_OWNER_ID);
  const cloudOwnerRoot = chatAttachmentOwnerCacheRoot(f.businessDir, 'cloud-user');
  const clientLocalGhost = chatAttachmentOwnerCacheRoot(f.clientUserDataDir, LOCAL_PROFILE_DATA_OWNER_ID);
  await fs.mkdir(localOwnerRoot, { recursive: true });
  await fs.mkdir(cloudOwnerRoot, { recursive: true });
  await fs.mkdir(clientLocalGhost, { recursive: true });
  await fs.writeFile(path.join(localOwnerRoot, 'local.bin'), 'local-payload');
  await fs.writeFile(path.join(cloudOwnerRoot, 'cloud.bin'), 'cloud-payload');
  await fs.writeFile(path.join(clientLocalGhost, 'client-local.bin'), 'client-local');

  const clearEntry = findHostIpcEntry(clearChannel)!;
  const doc = { id: randomUUID(), signal: new AbortController().signal };
  const result = await runHostChatAttachmentsClear([], {
    check() {
      assert.equal(getActiveAppSession().dataOwnerId, null);
      assert.equal(f.getActiveStream().owner.dataOwnerId, LOCAL_PROFILE_DATA_OWNER_ID);
    },
    confirm: async () => true,
    invoke: () => f.proxy.invoke(clearEntry, [], doc) as Promise<{ cleared: boolean }>,
  });
  assert.deepEqual(result, { cleared: true });
  await assert.rejects(fs.access(localOwnerRoot));
  assert.equal(await fs.readFile(path.join(cloudOwnerRoot, 'cloud.bin'), 'utf8'), 'cloud-payload');
  assert.equal(await fs.readFile(path.join(clientLocalGhost, 'client-local.bin'), 'utf8'), 'client-local');
});

test('confirmation cancel, revocation and non-native callers never mutate businessDir attachments', async t => {
  const f = await createZeroSocketFixture(t, 'synthetic-a');
  const ownerRoot = chatAttachmentOwnerCacheRoot(f.businessDir, 'synthetic-a');
  await fs.mkdir(ownerRoot, { recursive: true });
  const keepFile = path.join(ownerRoot, 'keep.bin');
  await fs.writeFile(keepFile, 'keep');

  const clearEntry = findHostIpcEntry(clearChannel)!;
  const doc = { id: randomUUID(), signal: new AbortController().signal };

  assert.deepEqual(await runHostChatAttachmentsClear([], {
    check() {},
    confirm: async () => false,
    invoke: () => f.proxy.invoke(clearEntry, [], doc) as Promise<{ cleared: boolean }>,
  }), { cleared: false });
  assert.equal(f.state.hostInvocations, 0);

  await assert.rejects(runHostChatAttachmentsClear(['extra'], {
    check() {},
    confirm: async () => true,
    invoke: () => f.proxy.invoke(clearEntry, [], doc) as Promise<{ cleared: boolean }>,
  }), /INVALID_PARAMS/);
  assert.equal(f.state.hostInvocations, 0);

  const initialOwner = { ...f.getActiveStream().owner };
  await assert.rejects(runHostChatAttachmentsClear([], {
    check() {
      if (!matchesHostIpcOwnerStamp(initialOwner, f.getActiveStream().owner)) {
        throwIpcError('OWNER_CHANGED', 'owner changed');
      }
    },
    async confirm() {
      await f.setActiveOwner('synthetic-b');
      return true;
    },
    invoke: () => f.proxy.invoke(clearEntry, [], doc) as Promise<{ cleared: boolean }>,
  }), /OWNER_CHANGED/);
  assert.equal(f.state.hostInvocations, 0);

  await f.setActiveOwner('synthetic-a');
  const navAbort = new AbortController();
  await assert.rejects(runHostChatAttachmentsClear([], {
    check() { navAbort.signal.throwIfAborted(); },
    async confirm() {
      navAbort.abort();
      return true;
    },
    invoke: () => f.proxy.invoke(clearEntry, [], doc) as Promise<{ cleared: boolean }>,
  }), /CONNECTION_CANCELLED/);
  assert.equal(f.state.hostInvocations, 0);

  f.state.trustedNative = false;
  await assert.rejects(f.proxy.invoke(clearEntry, [], { id: randomUUID(), signal: new AbortController().signal }), /PERMISSION_DENIED/);
  f.state.trustedNative = true;
  assert.equal(await fs.readFile(keepFile, 'utf8'), 'keep');
});

test('serializes with .outbox-media.lock, detects hold cycles, and rejects active hold, owner switch, abort and lease retirement', async t => {
  const f = await createZeroSocketFixture(t, 'synthetic-a');
  const ownerRoot = chatAttachmentOwnerCacheRoot(f.businessDir, 'synthetic-a');
  const clearEntry = findHostIpcEntry(clearChannel)!;
  const lock = createMediaPublicationLock(() => f.businessDir);
  const doc = { id: randomUUID(), signal: new AbortController().signal };

  await fs.mkdir(ownerRoot, { recursive: true });
  const file1 = path.join(ownerRoot, 'queued.bin');
  await fs.writeFile(file1, 'queued');

  const releaseHoldLock = Promise.withResolvers<void>();
  const lockAcquired = Promise.withResolvers<void>();
  const blocker = lock.withRootLock(async () => {
    lockAcquired.resolve();
    await releaseHoldLock.promise;
    return 'done';
  });
  await lockAcquired.promise;

  let finishedBeforeUnlock = false;
  const pendingClear = f.proxy.invoke(clearEntry, [], doc).then(result => {
    finishedBeforeUnlock = true;
    return result;
  });
  for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(finishedBeforeUnlock, false);
  assert.equal(await fs.readFile(file1, 'utf8'), 'queued');
  releaseHoldLock.resolve();
  assert.equal(await blocker, 'done');
  assert.deepEqual(await pendingClear, { cleared: true });
  await assert.rejects(fs.access(file1));

  await fs.mkdir(ownerRoot, { recursive: true });
  const file2 = path.join(ownerRoot, 'hold-cycle.bin');
  await fs.writeFile(file2, 'hold-cycle');
  const releaseCycleLock = Promise.withResolvers<void>();
  const cycleAcquired = Promise.withResolvers<void>();
  const cycleBlocker = lock.withRootLock(async () => {
    cycleAcquired.resolve();
    await releaseCycleLock.promise;
  });
  await cycleAcquired.promise;
  const cycleClear = f.proxy.invoke(clearEntry, [], doc);
  for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve));
  f.hold();
  f.unhold();
  releaseCycleLock.resolve();
  await cycleBlocker;
  await assert.rejects(cycleClear, /PRECONDITION_FAILED/);
  assert.equal(await fs.readFile(file2, 'utf8'), 'hold-cycle');

  f.hold();
  await assert.rejects(f.proxy.invoke(clearEntry, [], doc), /PRECONDITION_FAILED/);
  f.unhold();
  assert.equal(await fs.readFile(file2, 'utf8'), 'hold-cycle');

  const abortController = new AbortController();
  abortController.abort();
  await assert.rejects(f.proxy.invoke(clearEntry, [], { id: doc.id, signal: abortController.signal }));
  assert.equal(await fs.readFile(file2, 'utf8'), 'hold-cycle');

  const file3 = path.join(ownerRoot, 'mid-abort.bin');
  await fs.writeFile(file3, 'mid-abort');
  let checks = 0;
  await assert.rejects(
    clearPinnedOwnerChatAttachments(f.businessDir, 'synthetic-a', () => {
      checks += 1;
      if (checks === 5) throwIpcError('PRECONDITION_FAILED', 'Hold started mid-clear');
    }),
    /PRECONDITION_FAILED/,
  );
  const remaining = await fs.readdir(ownerRoot);
  assert.ok(remaining.length >= 1);

  f.releaseLease();
  await assert.rejects(f.proxy.invoke(clearEntry, [], doc), /PRECONDITION_FAILED|PERMISSION_DENIED/);
});

test('post-commit hold still delivers reply while document navigation, owner switch and retirement withhold reply', async t => {
  const f = await createZeroSocketFixture(t, 'synthetic-a');
  const ownerRoot = chatAttachmentOwnerCacheRoot(f.businessDir, 'synthetic-a');
  const clearEntry = findHostIpcEntry(clearChannel)!;

  await fs.mkdir(ownerRoot, { recursive: true });
  await fs.writeFile(path.join(ownerRoot, 'hold-delivery.bin'), 'ok');
  const docHold = { id: randomUUID(), signal: new AbortController().signal };
  f.state.beforeSend = async () => { f.hold(); };
  assert.deepEqual(await f.proxy.invoke(clearEntry, [], docHold), { cleared: true });
  assert.equal(f.state.lastRouteStatus, 200);
  f.state.beforeSend = async () => {};
  f.unhold();

  await fs.mkdir(ownerRoot, { recursive: true });
  await fs.writeFile(path.join(ownerRoot, 'nav-withhold.bin'), 'ok');
  const docNav = { id: randomUUID(), signal: new AbortController().signal };
  f.state.beforeSend = async () => { f.retireDocuments(); };
  await assert.rejects(f.proxy.invoke(clearEntry, [], docNav), /OWNER_CHANGED|RESULT_UNKNOWN/);
  assert.equal(f.state.lastRouteStatus, 409);
  f.state.beforeSend = async () => {};

  await fs.mkdir(ownerRoot, { recursive: true });
  await fs.writeFile(path.join(ownerRoot, 'owner-withhold.bin'), 'ok');
  const docOwner = { id: randomUUID(), signal: new AbortController().signal };
  f.state.beforeSend = async () => { await f.setActiveOwner('synthetic-b'); };
  await assert.rejects(f.proxy.invoke(clearEntry, [], docOwner), /OWNER_CHANGED|RESULT_UNKNOWN/);
  assert.equal(f.state.lastRouteStatus, 409);
  f.state.beforeSend = async () => {};

  await f.setActiveOwner('synthetic-a');
  await fs.mkdir(ownerRoot, { recursive: true });
  await fs.writeFile(path.join(ownerRoot, 'retire-withhold.bin'), 'ok');
  const docRetire = { id: randomUUID(), signal: new AbortController().signal };
  f.state.beforeSend = async () => { f.releaseLease(); };
  await assert.rejects(f.proxy.invoke(clearEntry, [], docRetire), /OWNER_CHANGED|RESULT_UNKNOWN/);
  assert.equal(f.state.lastRouteStatus, 409);
});

test('concurrent storage-stats and image-cache:read-base64 remain consistent during clear', async t => {
  const f = await createZeroSocketFixture(t, 'synthetic-a');
  const ownerRoot = chatAttachmentOwnerCacheRoot(f.businessDir, 'synthetic-a');
  await fs.mkdir(path.join(ownerRoot, 'batch'), { recursive: true });
  for (let i = 0; i < 6; i += 1) {
    await fs.writeFile(path.join(ownerRoot, 'batch', `f-${i}.bin`), `payload-${i}`);
  }
  const clearEntry = findHostIpcEntry(clearChannel)!;
  const statsEntry = findHostIpcEntry(statsChannel)!;
  const readEntry = findHostIpcEntry(readImageChannel)!;
  const doc = { id: randomUUID(), signal: new AbortController().signal };

  const [clearResult, statsResult, readResult] = await Promise.allSettled([
    f.proxy.invoke(clearEntry, [], doc),
    f.proxy.invoke(statsEntry, [], doc),
    f.proxy.invoke(readEntry, [{ url: f.image.url }], doc),
  ]);
  assert.equal(clearResult.status, 'fulfilled');
  assert.deepEqual(clearResult.value, { cleared: true });
  assert.equal(readResult.status, 'fulfilled');
  const decoded = Buffer.from((readResult.value as { base64: string }).base64, 'base64').toString('utf8');
  assert.equal(decoded, 'tiny-png-bytes');
  if (statsResult.status === 'fulfilled') {
    const stats = statsResult.value as { fixedCaches: { chatAttachments: { bytes: number; fileCount: number } } };
    assert.ok(stats.fixedCaches.chatAttachments.bytes >= 0);
    assert.ok(stats.fixedCaches.chatAttachments.fileCount >= 0);
  } else {
    assert.match(String(statsResult.reason), /PRECONDITION_FAILED/);
  }
  const postStats = await f.proxy.invoke(statsEntry, [], doc) as {
    fixedCaches: { chatAttachments: { bytes: number; fileCount: number } };
  };
  assert.deepEqual(postStats.fixedCaches.chatAttachments, { bytes: 0, fileCount: 0 });
});

test('refuses symlinks, non-directory roots, mid-clear directory swaps and surfaces OS failures without leaking paths', async t => {
  const f = await createZeroSocketFixture(t, 'synthetic-a');
  const clearEntry = findHostIpcEntry(clearChannel)!;
  const doc = { id: randomUUID(), signal: new AbortController().signal };
  const cacheRoot = chatAttachmentCacheRoot(f.businessDir);
  const ownerRoot = chatAttachmentOwnerCacheRoot(f.businessDir, 'synthetic-a');
  const outside = path.join(f.root, 'outside-target');
  await fs.mkdir(outside, { recursive: true });
  const outsideFile = path.join(outside, 'secret.txt');
  await fs.writeFile(outsideFile, 'do-not-delete');

  await fs.symlink(outside, cacheRoot);
  await assert.rejects(f.proxy.invoke(clearEntry, [], doc), /PRECONDITION_FAILED/);
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'do-not-delete');
  await fs.unlink(cacheRoot);

  await fs.mkdir(cacheRoot, { recursive: true });
  await fs.symlink(outside, ownerRoot);
  await assert.rejects(f.proxy.invoke(clearEntry, [], doc), /PRECONDITION_FAILED/);
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'do-not-delete');
  await fs.unlink(ownerRoot);

  await fs.writeFile(ownerRoot, 'not-a-directory');
  await assert.rejects(f.proxy.invoke(clearEntry, [], doc), /PRECONDITION_FAILED/);
  assert.equal(await fs.readFile(ownerRoot, 'utf8'), 'not-a-directory');
  await fs.unlink(ownerRoot);

  await fs.mkdir(ownerRoot, { recursive: true });
  await fs.symlink(outsideFile, path.join(ownerRoot, 'escape-link'));
  await assert.rejects(f.proxy.invoke(clearEntry, [], doc), /PRECONDITION_FAILED/);
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'do-not-delete');
  await fs.rm(ownerRoot, { recursive: true, force: true });

  const syncFs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  const identity = (dir: string) => {
    const { dev, ino } = syncFs.lstatSync(dir, { bigint: true });
    assert.notEqual(ino, 0n);
    return [dev, ino];
  };
  async function exerciseSwap(phase: 'before-pin' | 'after-pin' | 'busy') {
    const displaced = path.join(f.root, 'displaced-' + phase);
    const replacement = path.join(f.root, 'replacement-' + phase);
    await fs.mkdir(ownerRoot);
    await fs.mkdir(replacement);
    await fs.writeFile(path.join(ownerRoot, 'old.bin'), 'old');
    await fs.writeFile(path.join(replacement, 'successor.bin'), 'preserve-me');
    const original = identity(ownerRoot);
    const successor = identity(replacement);
    assert.notDeepEqual(original, successor);
    const checkpoint = phase === 'before-pin' ? 3 : 4;
    let checks = 0;
    let attempts = 0;
    let moved = false;
    const rename = phase === 'busy' && process.platform !== 'win32'
      ? t.mock.method(syncFs, 'renameSync', () => { throw Object.assign(new Error('pinned directory'), { code: 'EBUSY' }); })
      : undefined;
    const operation = clearPinnedOwnerChatAttachments(f.businessDir, 'synthetic-a', () => {
      if (++checks !== checkpoint) return;
      attempts++;
      syncFs.renameSync(ownerRoot, displaced);
      syncFs.renameSync(replacement, ownerRoot);
      moved = true;
    });
    if (phase === 'busy') {
      try {
        await assert.rejects(operation, { code: 'EBUSY' });
      } finally {
        rename?.mock.restore();
      }
      assert.equal(checks, checkpoint);
      assert.equal(moved, false);
      assert.equal(syncFs.existsSync(displaced), false);
    } else {
      await assert.rejects(operation, /PRECONDITION_FAILED/);
      assert.equal(moved, true);
      assert.notDeepEqual(identity(ownerRoot), original);
    }
    assert.equal(attempts, 1);
    const current = moved ? displaced : ownerRoot;
    const other = moved ? ownerRoot : replacement;
    assert.deepEqual(identity(current), original);
    assert.deepEqual(identity(other), successor);
    assert.equal(await fs.readFile(path.join(current, 'old.bin'), 'utf8'), 'old');
    assert.equal(await fs.readFile(path.join(other, 'successor.bin'), 'utf8'), 'preserve-me');
    assert.equal(await fs.readFile(outsideFile, 'utf8'), 'do-not-delete');
    await fs.rm(ownerRoot, { recursive: true });
  }
  await exerciseSwap('before-pin');
  await exerciseSwap('busy');
  if (process.platform !== 'win32') await exerciseSwap('after-pin');

  const lockedDir = path.join(ownerRoot, 'locked');
  await fs.mkdir(lockedDir, { recursive: true });
  const stuck = path.join(lockedDir, 'stuck.bin');
  await fs.writeFile(stuck, 'stuck');
  const windows = process.platform === 'win32';
  if (!windows) await fs.chmod(lockedDir, 0o500);
  const unlink = syncFs.unlinkSync;
  let attempted = 0;
  let attemptedPath = '';
  const probe = t.mock.method(syncFs, 'unlinkSync', (file: Parameters<typeof unlink>[0]) => {
    if (path.basename(String(file)) === 'stuck.bin') {
      attempted++;
      if (windows) {
        attemptedPath = path.resolve(String(file));
        throw Object.assign(new Error('unlink failed at ' + stuck), { code: 'EACCES' });
      }
    }
    return unlink(file);
  });
  try {
    let caught: unknown;
    try {
      await f.proxy.invoke(clearEntry, [], doc);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error);
    assert.match(caught.message, /INTERNAL/);
    assert.equal(caught.message.includes(f.businessDir), false);
    assert.equal(caught.message.includes(lockedDir), false);
    assert.equal(attempted, 1);
    if (windows) assert.equal(attemptedPath, stuck);
    assert.equal(await fs.readFile(stuck, 'utf8'), 'stuck');
  } finally {
    probe.mock.restore();
    if (!windows) await fs.chmod(lockedDir, 0o700);
  }
});

test('stops before unlink/rmdir when hold, lease release, or owner switch occurs mid-clear while preserving drafts and in-use attachments', async t => {
  const f = await createZeroSocketFixture(t, 'synthetic-a');
  const clearEntry = findHostIpcEntry(clearChannel)!;
  const reportEntry = findHostIpcEntry('cindy-media:report-draft-urls')!;
  const readEntry = findHostIpcEntry(readImageChannel)!;
  const doc = { id: randomUUID(), signal: new AbortController().signal };
  await f.proxy.invoke(reportEntry, [[f.image.url]], doc);

  const ownerRoot = chatAttachmentOwnerCacheRoot(f.businessDir, 'synthetic-a');
  const deepDir = path.join(ownerRoot, 'nested', 'deep');
  await fs.mkdir(deepDir, { recursive: true });
  const holdVictim = path.join(deepDir, 'keep-on-hold.bin');
  await fs.writeFile(holdVictim, 'hold-survive');

  const syncFs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  const orig = {
    asyncLstat: fs.lstat, syncLstat: syncFs.lstatSync, asyncReaddir: fs.readdir,
    asyncUnlink: fs.unlink, syncUnlink: syncFs.unlinkSync, asyncRmdir: fs.rmdir, syncRmdir: syncFs.rmdirSync,
  };
  const withDeleteWatch = async (isRevoked: () => boolean, run: () => Promise<void>) => {
    const deletes: string[] = [];
    const isLock = (p: Parameters<typeof fs.unlink>[0]) => String(p).includes('.outbox-media.lock');
    (fs as unknown as { unlink: typeof fs.unlink }).unlink = (async (p: Parameters<typeof fs.unlink>[0]) => { if (isRevoked() && !isLock(p)) deletes.push(String(p)); return orig.asyncUnlink(p); }) as typeof fs.unlink;
    (syncFs as unknown as { unlinkSync: typeof syncFs.unlinkSync }).unlinkSync = ((p: Parameters<typeof syncFs.unlinkSync>[0]) => { if (isRevoked() && !isLock(p)) deletes.push(String(p)); return orig.syncUnlink(p); }) as typeof syncFs.unlinkSync;
    (fs as unknown as { rmdir: typeof fs.rmdir }).rmdir = (async (p: Parameters<typeof fs.rmdir>[0], ...r: unknown[]) => { if (isRevoked() && !isLock(p)) deletes.push(String(p)); return (orig.asyncRmdir as (...a: unknown[]) => Promise<void>)(p, ...r); }) as typeof fs.rmdir;
    (syncFs as unknown as { rmdirSync: typeof syncFs.rmdirSync }).rmdirSync = ((p: Parameters<typeof syncFs.rmdirSync>[0], ...r: unknown[]) => { if (isRevoked() && !isLock(p)) deletes.push(String(p)); return (orig.syncRmdir as (...a: unknown[]) => void)(p, ...r); }) as typeof syncFs.rmdirSync;
    try { await run(); return deletes; } finally {
      (fs as unknown as { lstat: typeof fs.lstat }).lstat = orig.asyncLstat;
      (syncFs as unknown as { lstatSync: typeof syncFs.lstatSync }).lstatSync = orig.syncLstat;
      (fs as unknown as { readdir: typeof fs.readdir }).readdir = orig.asyncReaddir;
      (fs as unknown as { unlink: typeof fs.unlink }).unlink = orig.asyncUnlink;
      (syncFs as unknown as { unlinkSync: typeof syncFs.unlinkSync }).unlinkSync = orig.syncUnlink;
      (fs as unknown as { rmdir: typeof fs.rmdir }).rmdir = orig.asyncRmdir;
      (syncFs as unknown as { rmdirSync: typeof syncFs.rmdirSync }).rmdirSync = orig.syncRmdir;
    }
  };

  let holdTriggered = false;
  let holdAsyncLstats = 0;
  const holdDeletes = await withDeleteWatch(() => holdTriggered, async () => {
    (fs as unknown as { lstat: typeof fs.lstat }).lstat = (async (target: Parameters<typeof fs.lstat>[0], ...rest: unknown[]) => {
      const res = await (orig.asyncLstat as (...a: unknown[]) => Promise<unknown>)(target, ...rest);
      if (String(target).endsWith('keep-on-hold.bin') && ++holdAsyncLstats === 2 && !holdTriggered) { holdTriggered = true; f.hold(); }
      return res;
    }) as typeof fs.lstat;
    (syncFs as unknown as { lstatSync: typeof syncFs.lstatSync }).lstatSync = ((target: Parameters<typeof syncFs.lstatSync>[0], ...rest: unknown[]) => {
      const res = (orig.syncLstat as (...a: unknown[]) => unknown)(target, ...rest);
      if (String(target).endsWith('keep-on-hold.bin') && !holdTriggered) { holdTriggered = true; f.hold(); }
      return res;
    }) as typeof syncFs.lstatSync;
    await assert.rejects(f.proxy.invoke(clearEntry, [], doc), /PRECONDITION_FAILED|OWNER_CHANGED|RESULT_UNKNOWN/);
  });
  assert.equal(holdTriggered, true);
  assert.deepEqual(holdDeletes, []);
  assert.equal(await fs.readFile(holdVictim, 'utf8'), 'hold-survive');

  f.unhold();
  const readAfterHold = await f.proxy.invoke(readEntry, [{ url: f.image.url }], doc) as { base64: string };
  assert.equal(Buffer.from(readAfterHold.base64, 'base64').toString('utf8'), 'tiny-png-bytes');

  let leaseReleased = false;
  const leaseDeletes = await withDeleteWatch(() => leaseReleased, async () => {
    (fs as unknown as { readdir: typeof fs.readdir }).readdir = (async (target: Parameters<typeof fs.readdir>[0], ...rest: unknown[]) => {
      const res = await (orig.asyncReaddir as (...a: unknown[]) => Promise<unknown>)(target, ...rest);
      if (!leaseReleased && Array.isArray(res) && res.includes('keep-on-hold.bin')) { leaseReleased = true; f.releaseLease(); }
      return res;
    }) as typeof fs.readdir;
    await assert.rejects(f.proxy.invoke(clearEntry, [], doc), /PRECONDITION_FAILED|OWNER_CHANGED|RESULT_UNKNOWN/);
  });
  assert.equal(leaseReleased, true);
  assert.deepEqual(leaseDeletes, []);
  assert.equal(await fs.readFile(holdVictim, 'utf8'), 'hold-survive');

  const f2 = await createZeroSocketFixture(t, 'synthetic-a');
  const doc2 = { id: randomUUID(), signal: new AbortController().signal };
  const ownerA2 = chatAttachmentOwnerCacheRoot(f2.businessDir, 'synthetic-a');
  const ownerB2 = chatAttachmentOwnerCacheRoot(f2.businessDir, 'synthetic-b');
  await fs.mkdir(path.join(ownerA2, 'sub'), { recursive: true });
  await fs.mkdir(ownerB2, { recursive: true });
  const switchVictim = path.join(ownerA2, 'sub', 'keep-on-switch.bin');
  const ownerBKeep = path.join(ownerB2, 'b-keep.bin');
  await fs.writeFile(switchVictim, 'switch-survive');
  await fs.writeFile(ownerBKeep, 'b-keep');

  let switched = false;
  const switchDeletes = await withDeleteWatch(() => switched, async () => {
    (fs as unknown as { readdir: typeof fs.readdir }).readdir = (async (target: Parameters<typeof fs.readdir>[0], ...rest: unknown[]) => {
      const res = await (orig.asyncReaddir as (...a: unknown[]) => Promise<unknown>)(target, ...rest);
      if (!switched && Array.isArray(res) && res.includes('keep-on-switch.bin')) { switched = true; await f2.setActiveOwner('synthetic-b'); }
      return res;
    }) as typeof fs.readdir;
    await assert.rejects(f2.proxy.invoke(clearEntry, [], doc2), /PRECONDITION_FAILED|OWNER_CHANGED|RESULT_UNKNOWN/);
  });
  assert.equal(switched, true);
  assert.deepEqual(switchDeletes, []);
  assert.equal(await fs.readFile(switchVictim, 'utf8'), 'switch-survive');
  assert.equal(await fs.readFile(ownerBKeep, 'utf8'), 'b-keep');

  await f2.setActiveOwner('synthetic-a');
  const doc3 = { id: randomUUID(), signal: new AbortController().signal };
  assert.deepEqual(await f2.proxy.invoke(clearEntry, [], doc3), { cleared: true });
  await assert.rejects(fs.access(ownerA2));
  assert.equal(await fs.readFile(ownerBKeep, 'utf8'), 'b-keep');
  const readFinal = await f2.proxy.invoke(readEntry, [{ url: f2.image.url }], doc3) as { base64: string };
  assert.equal(Buffer.from(readFinal.base64, 'base64').toString('utf8'), 'tiny-png-bytes');
});

test('attached proxy transports only a bound handover for images above the request body limit', async t => {
  const f = await createZeroSocketFixture(t);
  const document = { id: randomUUID(), signal: new AbortController().signal };
  const channel = 'image-cache:from-buffer';
  const entry = findHostIpcEntry(channel)!;
  const buffer = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(1024 * 1024, 1),
    Buffer.from('0000000049454e44ae426082', 'hex')]);
  const result = await forwardAttachment(channel, [{ buffer, sessionId: 's', mimeType: 'image/png' }], {
    document, readOwner: () => f.owner, profileDir: f.businessDir,
    invoke: payload => f.proxy.invoke(entry, [payload], document),
  }) as { url: string; filename: string };
  assert.equal(result.url, 'cindy-media://blobs/' + result.filename);
  const dest = hostBlobStore.resolveSafe(result.url).absPath;
  assert.equal((await fs.readFile(dest)).equals(buffer), true);
  assert.ok(f.posted.some(body => body.includes('"transferId"')));
  for (const body of f.posted) {
    assert.ok(Buffer.byteLength(body) < 4096);
    assert.ok(!body.includes(f.root));
    assert.ok(!body.includes('"buffer"'));
  }
  assert.deepEqual(await fs.readdir(path.join(f.businessDir, 'media-handover')), []);
  await assert.rejects(fs.stat(path.join(f.clientUserDataDir, 'media-handover')), { code: 'ENOENT' });
});
