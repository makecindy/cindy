import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import {
  captureReporterKey,
  createTrafficHourStore,
  type CaptureTransport,
} from '../../../desktop/src/main/device-link/linkTrafficHourStoreCore.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import {
  DEVICE_TRAFFIC_CHANNELS,
  deviceTrafficWindowMode,
  type AuthenticatedCaptureReporter,
  type DeviceTrafficChannel,
} from '../agent/wave4/deviceTrafficCore.js';
import { createWave4RuntimeOwners, type BatchThreePorts } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext, type HostAssemblySources } from './context.js';
import { createHostReplyScopes } from './manifest.js';
import { wave4DeviceTrafficFamily } from './wave4-device-traffic.js';
import { wireWave4DeviceTraffic } from './wiring/wave4-device-traffic.js';

const productionEntries = HOST_IPC_FAMILIES['wave4-device-traffic'];
const fingerprints = new Map(productionEntries.map(entry => [entry.channel, hostIpcFingerprint(entry)]));

test('wave4-device-traffic production assembly serves all three channels over real HTTP via runtimeOwners with fail-closed default and concurrency fences', async (context: TestContext) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-device-traffic-http-')));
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
  const state = { held: false, holdGeneration: 1, pending: false, attachReporterPort: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() {},
    verifyRetirement: async dir => ({
      profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  assert.ok(occupancy.admission);
  const lease = occupancy.admission;
  t.after(occupancy.release);
  configureUserDataDir(profile);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'http-traffic-owner-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

  const reporters = new Map<string, AuthenticatedCaptureReporter & { retiring: boolean }>();
  const register = (
    documentId: string,
    transport: CaptureTransport,
    generation: number,
    stream: string,
  ) => {
    const owner = getActiveDataOwnerPushStamp();
    const record = {
      owner: owner.dataOwnerId!,
      ownerGeneration: owner.ownerGeneration,
      transport,
      reporter: `win-${documentId}`,
      generation,
      stream,
      windowMode: deviceTrafficWindowMode(transport),
      retiring: false,
      assertCurrent() {},
    };
    reporters.set(`${documentId}::${transport}`, record);
    return record;
  };

  const instanceId = 'host-device-traffic-e2e';
  const confirmationsRef: { current?: ReturnType<typeof createHostConfirmations> } = {};
  const wave4 = createWave4RuntimeOwners({
    profileDir: profile,
    instanceId,
    admission: () => lease,
    heldReason: () => (state.held ? 'held' : null),
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable: () => lease.assertCurrent(),
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => state.pending,
    captureDocument: (req, docLease) => confirmationsRef.current?.captureDocument(req, getActiveDataOwnerPushStamp, docLease) ?? null,
    orca: () => null,
    maker: () => null,
  });
  const confirmations = wave4.bindConfirmations(createHostConfirmations({ current: () => !state.pending }));
  confirmationsRef.current = confirmations;
  const finishStartup = await wave4.beginStartup();
  const thirdStub = {
    captureMaintenance: () => null,
    maintenance: { idleMaintenance: () => false, hasBackgroundActivity: () => false, heldReason: () => null, queue: {} as never, agent: () => null, tidy: {} as never },
    imports: {} as never,
    project: {} as never,
    help: {} as never,
    issues: {} as never,
    ssh: {} as never,
    plugin: () => ({} as never),
    groupEntry: () => null,
    reads: {} as never,
    readIdentity: async () => { throw new Error('unused'); },
    deviceTraffic: {
      log: { warn() {} },
      captureReporter: (request: HostIpcHandlerContext, transport: CaptureTransport) => {
        if (!state.attachReporterPort || !request.callerDocument) return null;
        return reporters.get(`${request.callerDocument}::${transport}`) ?? null;
      },
    },
  } as unknown as BatchThreePorts;
  finishStartup({
    current: () => !state.pending,
    rotate: async () => { throw new Error('unused'); },
    im: { official: () => null } as never,
    third: thirdStub,
  });
  t.after(() => wave4.retire());

  assert.equal(wave4DeviceTrafficFamily.family, 'wave4-device-traffic');
  assert.deepEqual(wave4DeviceTrafficFamily.ports, { captureDeviceTraffic: 'lazy' });
  assert.deepEqual(wave4DeviceTrafficFamily.replyChannels, DEVICE_TRAFFIC_CHANNELS);
  assert.deepEqual(productionEntries.map(entry => entry.channel), [...DEVICE_TRAFFIC_CHANNELS]);
  const portReads: string[] = [];
  const portProxy = new Proxy({ captureDeviceTraffic: wave4.capture } as unknown as HostAssemblySources, {
    get(target, key: string) {
      portReads.push(key);
      return Reflect.get(target, key);
    },
  });
  const portCtx = createHostAssemblyContext(portProxy, [wave4DeviceTrafficFamily]);
  assert.deepEqual(portReads, ['profileDir']);
  assert.equal(portCtx.captureDeviceTraffic, wave4.capture);
  assert.equal(portCtx.captureDeviceTraffic, wave4.capture);
  assert.deepEqual(portReads, ['profileDir', 'captureDeviceTraffic', 'captureDeviceTraffic']);
  assert.throws(
    () => createHostAssemblyContext({} as HostAssemblySources, [
      wave4DeviceTrafficFamily,
      { family: 'duplicate-traffic', ports: { captureDeviceTraffic: 'lazy' } },
    ]),
    /captureDeviceTraffic is wired twice/,
  );

  const wired = wireWave4DeviceTraffic({ captureWave4: wave4.capture });
  const assemblyCtx = testAssemblyContext({
    ...wired,
    localDbAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: () => state.pending,
      profileHoldGeneration: () => state.holdGeneration,
      assertWritable: () => lease.assertCurrent(),
    },
  });
  const bindings = wave4DeviceTrafficFamily.bind(assemblyCtx);
  const captureReplyScope = createHostReplyScopes(assemblyCtx);

  const token = randomUUID();
  const route = createHostIpcRoute({
    instanceId,
    entries: productionEntries,
    bindings,
    captureReplyScope,
    assertWritable: () => lease.assertCurrent(),
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => state.pending,
  });

  const server = createHostServer({
    instanceId,
    token,
    events: createEventHub(),
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerReady: () => true,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const registerDoc = close.registerDocument;
      return Object.assign(close, {
        registerDocument: (doc: string, deliver: () => boolean) => registerDoc(doc, getActiveDataOwnerPushStamp(), deliver),
      });
    },
    ipcRoute: route,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function openClient(documentId: string) {
    const connection = randomUUID();
    const stamp = getActiveDataOwnerPushStamp();
    const baseHeaders: Record<string, string> = {
      authorization: `Bearer ${token}`,
      [HOST_INSTANCE_HEADER]: instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': stamp.dataOwnerId ?? '',
      'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${url}/events${query}`, { headers: baseHeaders, signal }),
      onState(next) { if (next.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent() {},
    });
    t.after(() => stream.stop());
    await ready.promise;
    const openRes = await fetch(`${url}/api/ipc/${encodeURIComponent(DOCUMENT_LIFETIME_CONTROL)}`, {
      method: 'POST',
      headers: {
        ...baseHeaders,
        'content-type': 'application/json',
        [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
      },
      body: JSON.stringify({ operation: 'open', born: Date.now(), owner: stamp }),
    });
    const openBody = await openRes.json() as { ok: boolean; result: string };
    assert.equal(openRes.status, 200);
    const ticket = openBody.result;
    return {
      async post(channel: DeviceTrafficChannel, payload: unknown, ownerOverride = getActiveDataOwnerPushStamp(), native = true) {
        const response = await fetch(`${url}/api/ipc/${encodeURIComponent(channel)}`, {
          method: 'POST',
          headers: {
            ...baseHeaders,
            'content-type': 'application/json',
            [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
            [HOST_IPC_CONTRACT_HEADER]: fingerprints.get(channel)!,
            ...(!native ? { origin: 'https://example.invalid' } : {}),
          },
          body: JSON.stringify({ owner: ownerOverride, args: [payload], documentTicket: ticket }),
        });
        return { status: response.status, body: await response.json() as { ok: boolean; error?: { code?: string } } };
      },
    };
  }

  const now = Math.floor(Date.now() / 15_000) * 15_000;
  const tick = Math.floor(now / 15_000);
  const directClient1 = await openClient('doc-direct-1');
  const directClient2 = await openClient('doc-direct-2');
  const filesClient1 = await openClient('doc-files-1');
  const ordinaryClient = await openClient('doc-ordinary-app');

  const direct1 = register('doc-direct-1', 'direct-link', 1, 'd1');
  const rtc1 = register('doc-direct-1', 'agent-net-rtc', 1, 'r1');
  const files1 = register('doc-files-1', 'file-peer', 1, 'f1');

  state.attachReporterPort = false;
  const failClosed = await directClient1.post('direct-link:host:traffic', {
    source: captureReporterKey(direct1), time: now, sequence: 1, sent: 100, received: 200,
  });
  assert.equal(failClosed.status, 403);
  assert.equal(failClosed.body.error?.code, 'PERMISSION_DENIED');
  state.attachReporterPort = true;

  assert.equal((await directClient1.post('direct-link:host:traffic', {
    source: captureReporterKey(direct1), time: now, sequence: 1, sent: 100, received: 200,
  })).status, 200);
  assert.equal((await directClient1.post('agent-net-rtc:host:traffic', {
    source: captureReporterKey(rtc1), time: now, sequence: 1, sent: 40, received: 60,
  })).status, 200);
  assert.equal((await filesClient1.post('file-peer:host:traffic', {
    source: captureReporterKey(files1), time: now, sequence: 1, sent: 15, received: 25,
  })).status, 200);

  const nonNative = await directClient1.post('direct-link:host:traffic', {
    source: captureReporterKey(direct1), time: now, sequence: 2, sent: 150, received: 250,
  }, getActiveDataOwnerPushStamp(), false);
  assert.equal(nonNative.status, 403);

  const deniedOrdinary = await ordinaryClient.post('direct-link:host:traffic', {
    source: captureReporterKey(direct1), time: now, sequence: 2, sent: 150, received: 250,
  });
  assert.equal(deniedOrdinary.status, 403);
  assert.equal(deniedOrdinary.body.error?.code, 'PERMISSION_DENIED');

  const direct2 = register('doc-direct-2', 'direct-link', 2, 'd2');
  const blockedTakeover = await directClient2.post('direct-link:host:traffic', {
    source: captureReporterKey(direct2), time: now, sequence: 1, sent: 10, received: 10,
  });
  assert.equal(blockedTakeover.status, 409);
  assert.equal(blockedTakeover.body.error?.code, 'PRECONDITION_FAILED');

  direct1.retiring = true;
  state.held = true;
  state.holdGeneration += 1;
  const heldFinal = await directClient1.post('direct-link:host:traffic', {
    source: captureReporterKey(direct1), time: now, sequence: 2, sent: 130, received: 220, final: true,
  });
  assert.notEqual(heldFinal.status, 200);
  state.held = false;

  const [finalA, finalB] = await Promise.all([
    directClient1.post('direct-link:host:traffic', {
      source: captureReporterKey(direct1), time: now, sequence: 2, sent: 130, received: 220, final: true,
    }),
    directClient1.post('direct-link:host:traffic', {
      source: captureReporterKey(direct1), final: true,
    }),
  ]);
  assert.equal(finalA.status, 200);
  assert.equal(finalB.status, 403);
  assert.equal(finalB.body.error?.code, 'PERMISSION_DENIED');

  const retryWinner = await directClient1.post('direct-link:host:traffic', {
    source: captureReporterKey(direct1), time: now, sequence: 2, sent: 130, received: 220, final: true,
  });
  assert.equal(retryWinner.status, 200);

  const takeoverOk = await directClient2.post('direct-link:host:traffic', {
    source: captureReporterKey(direct2), time: now, sequence: 1, sent: 10, received: 12,
  });
  assert.equal(takeoverOk.status, 200);

  const staleOwner = getActiveDataOwnerPushStamp();
  configureHostOwner({ userDataDir: profile, ownerId: 'http-traffic-owner-b' });
  const staleOwnerRes = await directClient2.post('direct-link:host:traffic', {
    source: captureReporterKey(direct2), time: now, sequence: 2, sent: 20, received: 24,
  }, staleOwner);
  assert.equal(staleOwnerRes.status, 409);

  const storeA = createTrafficHourStore(ownerScopedPath(profile, 'http-traffic-owner-a', 'device-link', 'traffic-v1'), { warn() {} });
  assert.deepEqual(await storeA.read(), [[tick, 155, 257, 40, 60]]);
});
