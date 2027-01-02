import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import {
  captureReporterKey,
  createTrafficHourStore,
  type CaptureTransport,
} from '../../../../desktop/src/main/device-link/linkTrafficHourStoreCore.js';
import { TICKS_PER_HOUR } from '../../../../desktop/src/main/device-link/linkTraffic.js';
import { bindCaptureReports, type CaptureReportFrame } from '../../../../desktop/src/main/host-window-adapters/m10CaptureReports.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import type { Wave4Scope } from './runtimeOwners.js';
import {
  createDeviceTrafficCore,
  deviceTrafficWindowMode,
  type AuthenticatedCaptureReporter,
  type DeviceTrafficChannel,
} from './deviceTrafficCore.js';

interface ReporterRecord {
  documentId: string;
  transport: CaptureTransport;
  windowMode: 'direct' | 'files';
  windowKey?: string;
  reporter: string;
  generation: number;
  stream: string;
  owner: string;
  ownerGeneration: number;
  retiring: boolean;
  alive: boolean;
  connectionGeneration?: number;
  streamDisconnectOnly?: boolean;
}

type CaptureInvokeEvent = Parameters<typeof bindCaptureReports>[0];
type CaptureSender = CaptureInvokeEvent['sender'];

async function setup(context: TestContext) {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-device-traffic-')));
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
  const state = {
    held: false,
    holdGeneration: 1,
    pending: false,
    writable: true,
    leaseAlive: true,
    warnings: [] as string[],
    beforeWrite: undefined as (() => void) | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() {
      if (!state.leaseAlive) throw new Error('Admission expired');
    },
    verifyRetirement: async directory => ({
      profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  assert.ok(occupancy.admission);
  let currentLease = occupancy.admission;
  t.after(occupancy.release);
  configureUserDataDir(profile);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  switchOwner('traffic-owner-a');
  t.after(() => switchOwner(null));

  const reporters = new Map<string, ReporterRecord>();
  const slotKey = (documentId: string, transport: CaptureTransport) => `${documentId}::${transport}`;

  function registerReporter(
    documentId: string,
    transport: CaptureTransport,
    options: Partial<Omit<ReporterRecord, 'documentId' | 'transport'>> = {},
  ): ReporterRecord {
    const stamp = getActiveDataOwnerPushStamp();
    const record: ReporterRecord = {
      documentId,
      transport,
      windowMode: options.windowMode ?? deviceTrafficWindowMode(transport),
      windowKey: options.windowKey,
      reporter: options.reporter ?? `win-${documentId}`,
      generation: options.generation ?? 1,
      stream: options.stream ?? `stream-${transport}-${options.generation ?? 1}`,
      owner: options.owner ?? stamp.dataOwnerId!,
      ownerGeneration: options.ownerGeneration ?? stamp.ownerGeneration,
      retiring: options.retiring ?? false,
      alive: options.alive ?? true,
      connectionGeneration: options.connectionGeneration,
      streamDisconnectOnly: options.streamDisconnectOnly,
    };
    reporters.set(slotKey(documentId, transport), record);
    return record;
  }

  function makeAuth(record: ReporterRecord): AuthenticatedCaptureReporter {
    return {
      owner: record.owner,
      ownerGeneration: record.ownerGeneration,
      transport: record.transport,
      reporter: record.reporter,
      generation: record.generation,
      stream: record.stream,
      windowMode: record.windowMode,
      ...(record.windowKey !== undefined ? { windowKey: record.windowKey } : {}),
      ...(record.connectionGeneration !== undefined ? { connectionGeneration: record.connectionGeneration } : {}),
      ...(record.streamDisconnectOnly !== undefined ? { wasStreamDisconnectOnly: () => record.streamDisconnectOnly === true } : {}),
      get retiring() {
        return record.retiring;
      },
      assertCurrent() {
        if (!record.alive) throw new Error('Capture reporter closed');
      },
    };
  }

  function makeWindow(documentId: string) {
    const abort = new AbortController();
    const identity = {};
    const ownerStamp = getActiveDataOwnerPushStamp();
    const grant: Wave4Scope = {
      registration: {
        connection: Symbol(documentId),
        document: documentId,
        owner: ownerStamp,
        signal: abort.signal,
      },
      document: {
        owner: ownerStamp,
        documentId,
        generation: 1,
        identity,
        signal: abort.signal,
        assertCurrent() { abort.signal.throwIfAborted(); },
      },
      signal: abort.signal,
      assertCurrent() {
        abort.signal.throwIfAborted();
      },
      assertBeforeCommit() {
        abort.signal.throwIfAborted();
      },
    };
    function makeRequest(overrides: Partial<HostIpcHandlerContext> = {}): HostIpcHandlerContext {
      const reqAbort = new AbortController();
      return {
        caller: 'local',
        callerDocument: documentId,
        nativeHostInstance: 'host-traffic-test',
        owner: getActiveDataOwnerPushStamp(),
        signal: reqAbort.signal,
        assertCallerAuthorized() {
          abort.signal.throwIfAborted();
          reqAbort.signal.throwIfAborted();
        },
        ...overrides,
      };
    }
    return { documentId, abort, grant, makeRequest };
  }

  const core = createDeviceTrafficCore({
    profileDir: profile,
    admission: () => currentLease,
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable() {
      state.beforeWrite?.();
      if (!state.writable) throw new Error('Profile not writable');
      currentLease.assertCurrent();
    },
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => state.pending,
    heldReason: () => (state.held ? 'profile-held' : null),
    captureReporter(request, transport) {
      if (!request.callerDocument) return null;
      const record = reporters.get(slotKey(request.callerDocument, transport));
      if (!record) return null;
      return makeAuth(record);
    },
    log: {
      warn(message) {
        state.warnings.push(message);
      },
    },
  });
  t.after(() => core.close());

  function trafficDir(ownerId = getActiveDataOwnerPushStamp().dataOwnerId!) {
    return ownerScopedPath(profile, ownerId, 'device-link', 'traffic-v1');
  }

  function readStore(ownerId = getActiveDataOwnerPushStamp().dataOwnerId!) {
    return createTrafficHourStore(trafficDir(ownerId), { warn() {} });
  }

  return {
    root,
    profile,
    state,
    core,
    reporters,
    registerReporter,
    makeWindow,
    switchOwner,
    trafficDir,
    readStore,
    setLease(next: typeof currentLease) {
      currentLease = next;
    },
  };
}

test('all three traffic channels settle into owner-scoped traffic-v1 and integrate with m10CaptureReports and Desktop mergeHour', async t => {
  const f = await setup(t);
  const directWin = f.makeWindow('capture-direct-1');
  const filesWin = f.makeWindow('capture-files-1');
  const directRec = f.registerReporter(directWin.documentId, 'direct-link', { generation: 1, stream: 'dl-1' });
  const rtcRec = f.registerReporter(directWin.documentId, 'agent-net-rtc', { generation: 1, stream: 'rtc-1' });
  const filesRec = f.registerReporter(filesWin.documentId, 'file-peer', { generation: 1, stream: 'fp-1' });

  const now = Math.floor(Date.now() / 15_000) * 15_000;
  const tick = Math.floor(now / 15_000);
  const hour = Math.floor(tick / TICKS_PER_HOUR);

  await f.core.report(directWin.makeRequest(), directWin.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(directRec),
    time: now,
    sequence: 1,
    sent: 120,
    received: 240,
  });
  await f.core.report(directWin.makeRequest(), directWin.grant, 'agent-net-rtc:host:traffic', {
    source: captureReporterKey(rtcRec),
    time: now,
    sequence: 1,
    sent: 300,
    received: 500,
  });
  await f.core.report(filesWin.makeRequest(), filesWin.grant, 'file-peer:host:traffic', {
    source: captureReporterKey(filesRec),
    time: now,
    sequence: 1,
    sent: 80,
    received: 60,
  });

  const store = f.readStore();
  assert.deepEqual(await store.read(), [[tick, 200, 300, 300, 500]]);

  await store.mergeHour(hour, [[tick, 10, 20, 5, 15]]);
  assert.deepEqual(await store.read(), [[tick, 210, 320, 305, 515]]);

  const frame = {};
  const fakeContents = { isDestroyed: () => false, mainFrame: frame } as unknown as CaptureSender;
  const fakeEvent = { sender: fakeContents, senderFrame: frame } as unknown as CaptureInvokeEvent;
  directRec.retiring = true;
  await f.core.report(directWin.makeRequest(), directWin.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(directRec),
    final: true,
  });
  const bridgeRec = f.registerReporter(directWin.documentId, 'direct-link', { generation: 2, stream: 'dl-2' });
  const bridgePort = {
    identity: Object.freeze({
      owner: bridgeRec.owner,
      ownerGeneration: bridgeRec.ownerGeneration,
      transport: bridgeRec.transport,
      reporter: bridgeRec.reporter,
      generation: bridgeRec.generation,
      stream: bridgeRec.stream,
    }),
    report: (sample: { source: string; time: number; sequence: number; sent: number; received: number }) =>
      f.core.report(directWin.makeRequest(), directWin.grant, 'direct-link:host:traffic', sample),
  };
  let captureRetiring = false;
  const reports = bindCaptureReports(
    fakeEvent,
    {
      direct: {
        assertSender: () => { if (captureRetiring) throw new Error('retiring'); },
        retiringSender: () => captureRetiring,
      },
      files: {
        assertSender: () => { throw new Error('wrong window'); },
        retiringSender: () => false,
      },
    },
    () => bridgePort,
    () => now,
  );
  await reports.sample(fakeEvent, 'direct-link', 40, 50);
  captureRetiring = true;
  bridgeRec.retiring = true;
  const flushFinal = reports.takeFinal(fakeContents);
  await flushFinal(55, 75);
  assert.equal(f.core.hasActiveReporter('direct-link'), false);
  assert.deepEqual(await store.read(), [[tick, 265, 395, 305, 515]]);
});

test('device traffic rejects remote calls, ordinary renderers, wrong capture windows, bad schemas, and counter regressions', async t => {
  const f = await setup(t);
  const directWin = f.makeWindow('capture-direct-sec');
  const filesWin = f.makeWindow('capture-files-sec');
  const ordinaryWin = f.makeWindow('app-main-1');
  const directRec = f.registerReporter(directWin.documentId, 'direct-link', { generation: 1 });
  const filesRec = f.registerReporter(filesWin.documentId, 'file-peer', { generation: 1 });
  const now = Math.floor(Date.now() / 15_000) * 15_000;
  const key = captureReporterKey(directRec);

  await assert.rejects(
    runDeviceLinkInvokeContext(
      { controllerDeviceId: 'peer-1', channel: 'direct-link:host:traffic' },
      () => f.core.report(directWin.makeRequest(), directWin.grant, 'direct-link:host:traffic', {
        source: key, time: now, sequence: 1, sent: 10, received: 10,
      }),
    ),
    /PERMISSION_DENIED/,
  );

  await assert.rejects(
    f.core.report(ordinaryWin.makeRequest(), ordinaryWin.grant, 'direct-link:host:traffic', {
      source: key, time: now, sequence: 1, sent: 10, received: 10,
    }),
    /PERMISSION_DENIED/,
  );

  await assert.rejects(
    f.core.report(
      directWin.makeRequest({ caller: 'external' as unknown as HostIpcHandlerContext['caller'] }),
      directWin.grant,
      'direct-link:host:traffic',
      { source: key, time: now, sequence: 1, sent: 10, received: 10 },
    ),
    /PERMISSION_DENIED/,
  );

  await assert.rejects(
    f.core.report(directWin.makeRequest(), filesWin.grant, 'direct-link:host:traffic', {
      source: key, time: now, sequence: 1, sent: 10, received: 10,
    }),
    /PERMISSION_DENIED/,
  );

  f.registerReporter(directWin.documentId, 'file-peer', { windowMode: 'direct', generation: 1 });
  await assert.rejects(
    f.core.report(directWin.makeRequest(), directWin.grant, 'file-peer:host:traffic', {
      source: captureReporterKey(filesRec), time: now, sequence: 1, sent: 10, received: 10,
    }),
    /PERMISSION_DENIED/,
  );

  await assert.rejects(
    f.core.report(directWin.makeRequest(), directWin.grant, 'direct-link:host:traffic', {
      source: key, time: now, sequence: 1, sent: 10, received: 10, extra: true,
    }),
    /INVALID_PARAMS/,
  );

  await assert.rejects(
    f.core.report(directWin.makeRequest(), directWin.grant, 'direct-link:host:traffic', {
      source: key, time: now, sequence: 0, sent: 10, received: 10,
    }),
    /INVALID_PARAMS/,
  );

  await assert.rejects(
    f.core.report(directWin.makeRequest(), directWin.grant, 'direct-link:host:traffic', {
      source: 'wrong-source-key', time: now, sequence: 1, sent: 10, received: 10,
    }),
    /PERMISSION_DENIED/,
  );

  await f.core.report(directWin.makeRequest(), directWin.grant, 'direct-link:host:traffic', {
    source: key, time: now, sequence: 2, sent: 100, received: 200,
  });

  await assert.rejects(
    f.core.report(directWin.makeRequest(), directWin.grant, 'direct-link:host:traffic', {
      source: key, time: now, sequence: 2, sent: 101, received: 200,
    }),
    /Inconsistent traffic replay/,
  );

  await assert.rejects(
    f.core.report(directWin.makeRequest(), directWin.grant, 'direct-link:host:traffic', {
      source: key, time: now, sequence: 3, sent: 90, received: 200,
    }),
    /Traffic counter regressed/,
  );

  const tick = Math.floor(now / 15_000);
  assert.deepEqual(await f.readStore().read(), [[tick, 100, 200, 0, 0]]);
});

test('handover blocks takeover until retirement is confirmed, retries idempotently across hold and crash recovery, and revives cleanly', async t => {
  const f = await setup(t);
  const win1 = f.makeWindow('capture-direct-gen1');
  const win2 = f.makeWindow('capture-direct-gen2');
  const rec1 = f.registerReporter(win1.documentId, 'direct-link', { generation: 1, stream: 's1' });
  const rec2 = f.registerReporter(win2.documentId, 'direct-link', { generation: 2, stream: 's2' });
  const key1 = captureReporterKey(rec1);
  const key2 = captureReporterKey(rec2);
  const now = Math.floor(Date.now() / 15_000) * 15_000;
  const tick = Math.floor(now / 15_000);
  const hour = Math.floor(tick / TICKS_PER_HOUR);
  const slot = hour % 25;

  await f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 1, sent: 100, received: 50,
  });

  await f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 1, sent: 100, received: 50,
  });
  assert.deepEqual(await f.readStore().read(), [[tick, 100, 50, 0, 0]]);

  await assert.rejects(
    f.core.report(win2.makeRequest(), win2.grant, 'direct-link:host:traffic', {
      source: key2, time: now, sequence: 1, sent: 25, received: 25,
    }),
    /PRECONDITION_FAILED/,
  );

  rec1.retiring = true;
  f.state.held = true;
  f.state.holdGeneration += 1;
  await assert.rejects(
    f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
      source: key1, time: now, sequence: 2, sent: 140, received: 80, final: true,
    }),
    /PRECONDITION_FAILED|WRITER_STILL_RUNNING/,
  );
  assert.equal(f.core.hasActiveReporter('direct-link'), true);

  f.state.held = false;
  let injectedHold = false;
  f.state.beforeWrite = () => {
    if (!injectedHold) {
      injectedHold = true;
      f.state.holdGeneration += 1;
    }
  };
  await assert.rejects(
    f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
      source: key1, time: now, sequence: 2, sent: 140, received: 80, final: true,
    }),
    /PRECONDITION_FAILED|WRITER_STILL_RUNNING/,
  );
  f.state.beforeWrite = undefined;
  assert.equal(f.core.hasActiveReporter('direct-link'), true);

  await assert.rejects(
    f.core.report(win2.makeRequest(), win2.grant, 'direct-link:host:traffic', {
      source: key2, time: now, sequence: 1, sent: 25, received: 25,
    }),
    /PRECONDITION_FAILED/,
  );

  await f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 2, sent: 140, received: 80, final: true,
  });
  assert.equal(f.core.hasActiveReporter('direct-link'), false);
  assert.deepEqual(await f.readStore().read(), [[tick, 140, 80, 0, 0]]);

  await f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 2, sent: 140, received: 80, final: true,
  });
  assert.deepEqual(await f.readStore().read(), [[tick, 140, 80, 0, 0]]);

  await assert.rejects(
    f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
      source: key1, time: now, sequence: 3, sent: 180, received: 90, final: true,
    }),
    /PERMISSION_DENIED/,
  );

  rec1.retiring = false;
  await assert.rejects(
    f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
      source: key1, time: now, sequence: 3, sent: 180, received: 90,
    }),
    /PERMISSION_DENIED/,
  );

  const staleGenWin = f.makeWindow('capture-direct-stale');
  const staleRec = f.registerReporter(staleGenWin.documentId, 'direct-link', { generation: 1, stream: 's1-replayed' });
  const pendingFile = path.join(f.trafficDir(), `${slot}.json.pending`);
  const recoveredIntent = {
    hour,
    marks: { [key1]: [2, 140, 80] },
    rows: [[tick, 145, 85, 0, 0]],
  };
  await fs.writeFile(pendingFile, JSON.stringify(recoveredIntent), 'utf8');

  await f.core.report(win2.makeRequest(), win2.grant, 'direct-link:host:traffic', {
    source: key2, time: now, sequence: 1, sent: 25, received: 15,
  });
  assert.deepEqual(await f.readStore().read(), [[tick, 170, 100, 0, 0]]);
  await assert.rejects(fs.access(pendingFile), { code: 'ENOENT' });

  await assert.rejects(
    f.core.report(staleGenWin.makeRequest(), staleGenWin.grant, 'direct-link:host:traffic', {
      source: captureReporterKey(staleRec), time: now, sequence: 1, sent: 999, received: 999,
    }),
    /PERMISSION_DENIED/,
  );
  assert.deepEqual(await f.readStore().read(), [[tick, 170, 100, 0, 0]]);
});

test('device traffic isolates owners across account switch, rejects cross-window and pending boundary, and drains on close', async t => {
  const f = await setup(t);
  const winA = f.makeWindow('capture-owner-a');
  const crossWin = f.makeWindow('capture-cross-window');
  const recA = f.registerReporter(winA.documentId, 'agent-net-rtc', { generation: 1, stream: 'a-1' });
  const keyA = captureReporterKey(recA);
  const now = Math.floor(Date.now() / 15_000) * 15_000;
  const tick = Math.floor(now / 15_000);

  await f.core.report(winA.makeRequest(), winA.grant, 'agent-net-rtc:host:traffic', {
    source: keyA, time: now, sequence: 1, sent: 50, received: 60,
  });

  f.registerReporter(crossWin.documentId, 'agent-net-rtc', {
    reporter: recA.reporter, generation: recA.generation, stream: recA.stream,
  });
  await assert.rejects(
    f.core.report(crossWin.makeRequest(), crossWin.grant, 'agent-net-rtc:host:traffic', {
      source: keyA, time: now, sequence: 2, sent: 70, received: 80,
    }),
    /PERMISSION_DENIED/,
  );

  f.state.pending = true;
  await assert.rejects(
    f.core.report(winA.makeRequest(), winA.grant, 'agent-net-rtc:host:traffic', {
      source: keyA, time: now, sequence: 2, sent: 70, received: 80,
    }),
    /PRECONDITION_FAILED/,
  );
  f.state.pending = false;

  const staleRequestFromA = winA.makeRequest();
  f.switchOwner('traffic-owner-b');
  await assert.rejects(
    f.core.report(staleRequestFromA, winA.grant, 'agent-net-rtc:host:traffic', {
      source: keyA, time: now, sequence: 2, sent: 70, received: 80,
    }),
    /PRECONDITION_FAILED/,
  );

  const winB = f.makeWindow('capture-owner-b');
  const recB = f.registerReporter(winB.documentId, 'agent-net-rtc', { generation: 1, stream: 'b-1' });
  await f.core.report(winB.makeRequest(), winB.grant, 'agent-net-rtc:host:traffic', {
    source: captureReporterKey(recB), time: now, sequence: 1, sent: 12, received: 34,
  });

  assert.deepEqual(await f.readStore('traffic-owner-a').read(), [[tick, 0, 0, 50, 60]]);
  assert.deepEqual(await f.readStore('traffic-owner-b').read(), [[tick, 0, 0, 12, 34]]);

  await f.core.close();
  assert.equal(f.core.hasActiveReporter(), false);
  await assert.rejects(
    f.core.report(winB.makeRequest(), winB.grant, 'agent-net-rtc:host:traffic', {
      source: captureReporterKey(recB), time: now, sequence: 2, sent: 20, received: 40,
    }),
    /PRECONDITION_FAILED/,
  );
});

test('independent transports do not interfere and reject unknown final retirement without active permission', async t => {
  const f = await setup(t);
  const directWin = f.makeWindow('capture-direct-ind');
  const filesWin = f.makeWindow('capture-files-ind');
  const channels: DeviceTrafficChannel[] = ['direct-link:host:traffic', 'agent-net-rtc:host:traffic', 'file-peer:host:traffic'];
  const rDirect = f.registerReporter(directWin.documentId, 'direct-link', { generation: 1 });
  const rRtc = f.registerReporter(directWin.documentId, 'agent-net-rtc', { generation: 1 });
  const rFiles = f.registerReporter(filesWin.documentId, 'file-peer', { generation: 1 });
  const now = Math.floor(Date.now() / 15_000) * 15_000;

  await assert.rejects(
    f.core.report(directWin.makeRequest(), directWin.grant, channels[0], {
      source: captureReporterKey(rDirect), final: true,
    }),
    /PERMISSION_DENIED/,
  );

  await f.core.report(directWin.makeRequest(), directWin.grant, channels[0], {
    source: captureReporterKey(rDirect), time: now, sequence: 1, sent: 11, received: 22,
  });
  await f.core.report(directWin.makeRequest(), directWin.grant, channels[1], {
    source: captureReporterKey(rRtc), time: now, sequence: 1, sent: 33, received: 44,
  });
  await f.core.report(filesWin.makeRequest(), filesWin.grant, channels[2], {
    source: captureReporterKey(rFiles), time: now, sequence: 1, sent: 55, received: 66,
  });

  rDirect.retiring = true;
  await f.core.report(directWin.makeRequest(), directWin.grant, channels[0], {
    source: captureReporterKey(rDirect), final: true,
  });
  assert.equal(f.core.hasActiveReporter('direct-link'), false);
  assert.equal(f.core.hasActiveReporter('agent-net-rtc'), true);
  assert.equal(f.core.hasActiveReporter('file-peer'), true);
});

test('concurrent conflicting final frames settle exactly one winner and keep identical retry idempotent', async t => {
  const f = await setup(t);
  const win = f.makeWindow('capture-direct-concurrent-final');
  const rec = f.registerReporter(win.documentId, 'direct-link', { generation: 1, stream: 'cf-1' });
  const key = captureReporterKey(rec);
  const now = Math.floor(Date.now() / 15_000) * 15_000;
  const tick = Math.floor(now / 15_000);

  await f.core.report(win.makeRequest(), win.grant, 'direct-link:host:traffic', {
    source: key, time: now, sequence: 1, sent: 16, received: 19,
  });
  rec.retiring = true;

  const sampleFinal = { source: key, time: now, sequence: 2, sent: 28, received: 31, final: true };
  const emptyFinal = { source: key, final: true };
  const [first, second] = await Promise.allSettled([
    f.core.report(win.makeRequest(), win.grant, 'direct-link:host:traffic', sampleFinal),
    f.core.report(win.makeRequest(), win.grant, 'direct-link:host:traffic', emptyFinal),
  ]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.match(String(second.reason), /PERMISSION_DENIED/);
  assert.equal(f.core.hasActiveReporter('direct-link'), false);
  assert.deepEqual(await f.readStore().read(), [[tick, 28, 31, 0, 0]]);

  await f.core.report(win.makeRequest(), win.grant, 'direct-link:host:traffic', sampleFinal);
  await assert.rejects(
    f.core.report(win.makeRequest(), win.grant, 'direct-link:host:traffic', emptyFinal),
    /PERMISSION_DENIED/,
  );
  assert.deepEqual(await f.readStore().read(), [[tick, 28, 31, 0, 0]]);
});

test('concurrent empty-first final rejects conflicting sample final and identical concurrent finals converge idempotently', async t => {
  const f = await setup(t);
  const winA = f.makeWindow('capture-empty-first');
  const recA = f.registerReporter(winA.documentId, 'direct-link', { generation: 1, stream: 'ef-1' });
  const keyA = captureReporterKey(recA);
  const now = Math.floor(Date.now() / 15_000) * 15_000;
  const tick = Math.floor(now / 15_000);

  await f.core.report(winA.makeRequest(), winA.grant, 'direct-link:host:traffic', {
    source: keyA, time: now, sequence: 1, sent: 16, received: 19,
  });
  recA.retiring = true;

  const emptyFinal = { source: keyA, final: true };
  const sampleFinal = { source: keyA, time: now, sequence: 2, sent: 28, received: 31, final: true };
  const [r1, r2] = await Promise.allSettled([
    f.core.report(winA.makeRequest(), winA.grant, 'direct-link:host:traffic', emptyFinal),
    f.core.report(winA.makeRequest(), winA.grant, 'direct-link:host:traffic', sampleFinal),
  ]);
  assert.equal(r1.status, 'fulfilled');
  assert.equal(r2.status, 'rejected');
  assert.match(String(r2.reason), /PERMISSION_DENIED/);
  assert.deepEqual(await f.readStore().read(), [[tick, 16, 19, 0, 0]]);
  await f.core.report(winA.makeRequest(), winA.grant, 'direct-link:host:traffic', emptyFinal);
  await assert.rejects(
    f.core.report(winA.makeRequest(), winA.grant, 'direct-link:host:traffic', sampleFinal),
    /PERMISSION_DENIED/,
  );

  const winB = f.makeWindow('capture-identical-concurrent');
  const recB = f.registerReporter(winB.documentId, 'direct-link', { generation: 2, stream: 'ic-2' });
  const keyB = captureReporterKey(recB);
  await f.core.report(winB.makeRequest(), winB.grant, 'direct-link:host:traffic', {
    source: keyB, time: now, sequence: 1, sent: 10, received: 12,
  });
  recB.retiring = true;
  const sameFinal = { source: keyB, time: now, sequence: 2, sent: 18, received: 20, final: true };
  const [same1, same2] = await Promise.allSettled([
    f.core.report(winB.makeRequest(), winB.grant, 'direct-link:host:traffic', sameFinal),
    f.core.report(winB.makeRequest(), winB.grant, 'direct-link:host:traffic', sameFinal),
  ]);
  assert.equal(same1.status, 'fulfilled');
  assert.equal(same2.status, 'fulfilled');
  assert.equal(f.core.hasActiveReporter('direct-link'), false);
  assert.deepEqual(await f.readStore().read(), [[tick, 34, 39, 0, 0]]);
});

test('retiring drains cross-hour pending backlog and empty final via m10CaptureReports while blocking takeover until confirmed', async t => {
  const f = await setup(t);
  const win1 = f.makeWindow('capture-cross-hour-1');
  const win2 = f.makeWindow('capture-cross-hour-2');
  const rec1 = f.registerReporter(win1.documentId, 'direct-link', { generation: 1, stream: 'ch-1' });
  const rec2 = f.registerReporter(win2.documentId, 'direct-link', { generation: 2, stream: 'ch-2' });

  const nowHourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const hour1Time = nowHourStart - 2 * 3_600_000 + 30_000;
  const hour2Time = nowHourStart - 3_600_000 + 30_000;
  const tick1 = Math.floor(hour1Time / 15_000);
  const tick2 = Math.floor(hour2Time / 15_000);
  let clock = hour1Time;
  let captureRetiring = false;
  let dropFirst = true;

  const frame = {};
  const fakeContents = { isDestroyed: () => false, mainFrame: frame } as unknown as CaptureSender;
  const fakeEvent = { sender: fakeContents, senderFrame: frame } as unknown as CaptureInvokeEvent;
  const seenFrames: Array<{ final?: boolean; sequence?: number; sent?: number; received?: number }> = [];

  const port = {
    identity: Object.freeze({
      owner: rec1.owner,
      ownerGeneration: rec1.ownerGeneration,
      transport: rec1.transport,
      reporter: rec1.reporter,
      generation: rec1.generation,
      stream: rec1.stream,
    }),
    async report(payload: { source: string; time?: number; sequence?: number; sent?: number; received?: number; final?: boolean }) {
      seenFrames.push({ final: payload.final, sequence: payload.sequence, sent: payload.sent, received: payload.received });
      if (dropFirst) {
        dropFirst = false;
        throw new Error('disconnected');
      }
      await f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', payload);
      if (payload.final !== true) {
        assert.equal(f.core.hasActiveReporter('direct-link'), true);
        await assert.rejects(
          f.core.report(win2.makeRequest(), win2.grant, 'direct-link:host:traffic', {
            source: captureReporterKey(rec2), time: hour2Time, sequence: 1, sent: 1, received: 1,
          }),
          /PRECONDITION_FAILED/,
        );
      }
    },
  };

  const reports = bindCaptureReports(
    fakeEvent,
    {
      direct: {
        assertSender: () => { if (captureRetiring) throw new Error('retiring'); },
        retiringSender: () => captureRetiring,
      },
      files: {
        assertSender: () => { throw new Error('wrong window'); },
        retiringSender: () => false,
      },
    },
    () => port,
    () => clock,
  );

  await assert.rejects(reports.sample(fakeEvent, 'direct-link', 100, 40), /disconnected/);
  clock = hour2Time;
  captureRetiring = true;
  rec1.retiring = true;
  const flushFinal = reports.takeFinal(fakeContents);
  await flushFinal(135, 65);
  await flushFinal(135, 65);

  assert.equal(f.core.hasActiveReporter('direct-link'), false);
  assert.deepEqual(seenFrames, [
    { final: undefined, sequence: 1, sent: 100, received: 40 },
    { final: undefined, sequence: 1, sent: 100, received: 40 },
    { final: true, sequence: 2, sent: 35, received: 25 },
  ]);
  assert.deepEqual((await f.readStore().read()).sort((a, b) => a[0] - b[0]), [
    [tick1, 100, 40, 0, 0],
    [tick2, 35, 25, 0, 0],
  ]);

  let emptyRetiring = false;
  const frame2 = {};
  const fakeContents2 = { isDestroyed: () => false, mainFrame: frame2 } as unknown as CaptureSender;
  const fakeEvent2 = { sender: fakeContents2, senderFrame: frame2 } as unknown as CaptureInvokeEvent;
  const emptySent: CaptureReportFrame[] = [];
  const port2 = {
    identity: Object.freeze({
      owner: rec2.owner,
      ownerGeneration: rec2.ownerGeneration,
      transport: rec2.transport,
      reporter: rec2.reporter,
      generation: rec2.generation,
      stream: rec2.stream,
    }),
    async report(payload: CaptureReportFrame) {
      emptySent.push(payload);
      await f.core.report(win2.makeRequest(), win2.grant, 'direct-link:host:traffic', payload);
    },
  };
  const reports2 = bindCaptureReports(
    fakeEvent2,
    {
      direct: {
        assertSender: () => { if (emptyRetiring) throw new Error('retiring'); },
        retiringSender: () => emptyRetiring,
      },
      files: {
        assertSender: () => { throw new Error('wrong window'); },
        retiringSender: () => false,
      },
    },
    () => port2,
    () => hour2Time,
  );
  await reports2.sample(fakeEvent2, 'direct-link', 10, 5);
  emptyRetiring = true;
  rec2.retiring = true;
  const flushEmpty = reports2.takeFinal(fakeContents2);
  await flushEmpty(10, 5);
  assert.equal(f.core.hasActiveReporter('direct-link'), false);
  assert.deepEqual(emptySent.map(item => item.final), [undefined, true]);
  assert.equal('sent' in emptySent[1]!, false);
  assert.deepEqual((await f.readStore().read()).sort((a, b) => a[0] - b[0]), [
    [tick1, 100, 40, 0, 0],
    [tick2, 45, 30, 0, 0],
  ]);
});

test('window loss before final reply blocks takeover and recovers safely on lost-request retry without double counting', async t => {
  const f = await setup(t);
  const win1 = f.makeWindow('capture-loss-1');
  const win2 = f.makeWindow('capture-loss-2');
  const rec1 = f.registerReporter(win1.documentId, 'direct-link', { generation: 1, stream: 'wl-1' });
  const rec2 = f.registerReporter(win2.documentId, 'direct-link', { generation: 2, stream: 'wl-2' });
  const key1 = captureReporterKey(rec1);
  const key2 = captureReporterKey(rec2);
  const now = Math.floor(Date.now() / 15_000) * 15_000;
  const tick = Math.floor(now / 15_000);

  await f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 1, sent: 20, received: 30,
  });

  rec1.retiring = true;
  const reqAbort = new AbortController();
  let writes = 0;
  f.state.beforeWrite = () => {
    writes += 1;
    if (writes === 9) reqAbort.abort();
  };
  const droppedReq = win1.makeRequest({ signal: reqAbort.signal });
  await assert.rejects(
    f.core.report(droppedReq, win1.grant, 'direct-link:host:traffic', {
      source: key1, time: now, sequence: 2, sent: 44, received: 55, final: true,
    }),
  );
  f.state.beforeWrite = undefined;
  assert.equal(f.core.hasActiveReporter('direct-link'), true);

  await assert.rejects(
    f.core.report(win2.makeRequest(), win2.grant, 'direct-link:host:traffic', {
      source: key2, time: now, sequence: 1, sent: 5, received: 5,
    }),
    /PRECONDITION_FAILED/,
  );

  await f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 2, sent: 44, received: 55, final: true,
  });
  assert.equal(f.core.hasActiveReporter('direct-link'), false);
  assert.deepEqual(await f.readStore().read(), [[tick, 44, 55, 0, 0]]);

  const win3 = f.makeWindow('capture-loss-live-exit-failure');
  const win4 = f.makeWindow('capture-loss-next');
  const rec3 = f.registerReporter(win3.documentId, 'direct-link', { generation: 3, stream: 'wl-3' });
  const rec4 = f.registerReporter(win4.documentId, 'direct-link', { generation: 4, stream: 'wl-4' });
  const key3 = captureReporterKey(rec3);
  await f.core.report(win3.makeRequest(), win3.grant, 'direct-link:host:traffic', {
    source: key3, time: now, sequence: 1, sent: 10, received: 10,
  });
  rec3.retiring = true;
  let capturedWriteCalls = 0;
  f.state.beforeWrite = () => {
    capturedWriteCalls += 1;
    if (capturedWriteCalls >= 2) {
      f.state.held = true;
    }
  };
  await assert.rejects(
    f.core.report(win3.makeRequest(), win3.grant, 'direct-link:host:traffic', {
      source: key3, time: now, sequence: 2, sent: 15, received: 15, final: true,
    }),
  );
  f.state.beforeWrite = undefined;
  f.state.held = false;
  assert.equal(f.core.hasActiveReporter('direct-link'), true);
  await assert.rejects(
    f.core.report(win4.makeRequest(), win4.grant, 'direct-link:host:traffic', {
      source: captureReporterKey(rec4), time: now, sequence: 1, sent: 1, received: 1,
    }),
    /PRECONDITION_FAILED/,
  );
});

test('authoritative document revocation drains in-flight writes, blocks old generation permanently without forging a final receipt, and allows valid replacement under same owner and lease', async t => {
  const f = await setup(t);
  const win1 = f.makeWindow('capture-crash-1');
  const win2 = f.makeWindow('capture-crash-2');
  const rec1 = f.registerReporter(win1.documentId, 'direct-link', { generation: 1, stream: 'cr-1' });
  const rec2 = f.registerReporter(win2.documentId, 'direct-link', { generation: 2, stream: 'cr-2' });
  const key1 = captureReporterKey(rec1);
  const key2 = captureReporterKey(rec2);
  const now = Math.floor(Date.now() / 15_000) * 15_000 - 30_000;
  const tick = Math.floor(now / 15_000);
  const hourSlot = Math.floor(tick / TICKS_PER_HOUR) % 25;

  await f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 1, sent: 20, received: 30,
  });

  await assert.rejects(
    f.core.report(win2.makeRequest(), win2.grant, 'direct-link:host:traffic', {
      source: key2, time: now, sequence: 1, sent: 5, received: 5,
    }),
    /PRECONDITION_FAILED/,
  );

  const cancelledReq = new AbortController();
  cancelledReq.abort();
  await assert.rejects(
    f.core.report(win1.makeRequest({ signal: cancelledReq.signal }), win1.grant, 'direct-link:host:traffic', {
      source: key1, time: now, sequence: 2, sent: 25, received: 35,
    }),
  );
  await assert.rejects(
    f.core.report(win2.makeRequest(), win2.grant, 'direct-link:host:traffic', {
      source: key2, time: now, sequence: 1, sent: 5, received: 5,
    }),
    /PRECONDITION_FAILED/,
  );

  rec1.alive = false;
  win1.abort.abort();

  for (let i = 1; i <= 3; i += 1) {
    await f.core.report(win2.makeRequest(), win2.grant, 'direct-link:host:traffic', {
      source: key2, time: now, sequence: i, sent: 5 * i, received: 5 * i,
    });
  }
  assert.deepEqual(await f.readStore().read(), [[tick, 35, 45, 0, 0]]);

  const resurrectedWin = f.makeWindow('capture-crash-stale');
  const staleRec = f.registerReporter(resurrectedWin.documentId, 'direct-link', { generation: 1, stream: 'cr-stale' });
  await assert.rejects(
    f.core.report(resurrectedWin.makeRequest(), resurrectedWin.grant, 'direct-link:host:traffic', {
      source: captureReporterKey(staleRec), time: now, sequence: 1, sent: 1, received: 1,
    }),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.core.report(win1.makeRequest(), win1.grant, 'direct-link:host:traffic', {
      source: key1, final: true,
    }),
  );
  assert.deepEqual(await f.readStore().read(), [[tick, 35, 45, 0, 0]]);

  const win3 = f.makeWindow('capture-crash-inflight-next');
  const rec3 = f.registerReporter(win3.documentId, 'direct-link', { generation: 3, stream: 'cr-3' });
  const key3 = captureReporterKey(rec3);
  const lockFile = path.join(f.trafficDir(), `${hourSlot}.json.lock`);
  const lockAcquired = Promise.withResolvers<void>();
  const releaseLock = Promise.withResolvers<void>();
  const lockHolder = withCrossProcessLock(lockFile, { label: 'test-hold' }, async status => {
    assert.equal(status.held, true);
    lockAcquired.resolve();
    await releaseLock.promise;
  });
  await lockAcquired.promise;

  const oldWriteEntered = Promise.withResolvers<void>();
  f.state.beforeWrite = () => {
    oldWriteEntered.resolve();
  };
  const inFlightOld = f.core.report(win2.makeRequest(), win2.grant, 'direct-link:host:traffic', {
    source: key2, time: now, sequence: 4, sent: 99, received: 99,
  });
  const inFlightOutcome = inFlightOld.then(
    () => ({ ok: true as const }),
    error => ({ ok: false as const, error }),
  );
  await oldWriteEntered.promise;
  f.state.beforeWrite = undefined;
  await new Promise<void>(resolve => setImmediate(resolve));

  rec2.alive = false;
  win2.abort.abort();

  await assert.rejects(
    f.core.report(win3.makeRequest(), win3.grant, 'direct-link:host:traffic', {
      source: key3, time: now, sequence: 1, sent: 2, received: 3,
    }),
    /PRECONDITION_FAILED.*still draining/,
  );

  releaseLock.resolve();
  await lockHolder;
  const settledOld = await inFlightOutcome;
  assert.equal(settledOld.ok, false);
  assert.deepEqual(await f.readStore().read(), [[tick, 35, 45, 0, 0]]);
  assert.equal(f.core.hasActiveReporter('direct-link'), false);

  await f.core.report(win3.makeRequest(), win3.grant, 'direct-link:host:traffic', {
    source: key3, time: now, sequence: 1, sent: 2, received: 3,
  });
  assert.deepEqual(await f.readStore().read(), [[tick, 37, 48, 0, 0]]);
});

test('stream disconnect rebinds same key only on strictly newer connectionGeneration after draining in-flight writes and blocks stale, hijacked, or un-retired rebind', async t => {
  const f = await setup(t);
  const now = Math.floor(Date.now() / 15_000) * 15_000 - 30_000;
  const tick = Math.floor(now / 15_000);
  const hourSlot = Math.floor(tick / TICKS_PER_HOUR) % 25;

  const doc1 = f.makeWindow('capture-sse-doc-1');
  const rec1 = f.registerReporter(doc1.documentId, 'direct-link', {
    reporter: 'capture-direct:live-1',
    generation: 1,
    stream: 'dl-live-1',
    connectionGeneration: 1,
    streamDisconnectOnly: false,
  });
  const key1 = captureReporterKey(rec1);

  await f.core.report(doc1.makeRequest(), doc1.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 1, sent: 40, received: 42,
  });

  const lockFile = path.join(f.trafficDir(), `${hourSlot}.json.lock`);
  const lockAcquired = Promise.withResolvers<void>();
  const releaseLock = Promise.withResolvers<void>();
  const lockHolder = withCrossProcessLock(lockFile, { label: 'test-sse-drain' }, async status => {
    assert.equal(status.held, true);
    lockAcquired.resolve();
    await releaseLock.promise;
  });
  await lockAcquired.promise;

  const writeEntered = Promise.withResolvers<void>();
  f.state.beforeWrite = () => { writeEntered.resolve(); };
  const inFlightOld = f.core.report(doc1.makeRequest(), doc1.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 2, sent: 80, received: 84,
  });
  const oldOutcome = inFlightOld.then(() => ({ ok: true as const }), error => ({ ok: false as const, error }));
  await writeEntered.promise;
  f.state.beforeWrite = undefined;
  await new Promise<void>(resolve => setImmediate(resolve));

  rec1.streamDisconnectOnly = true;
  rec1.alive = false;
  doc1.abort.abort();

  const doc2 = f.makeWindow('capture-sse-doc-2');
  const rec2 = f.registerReporter(doc2.documentId, 'direct-link', {
    reporter: 'capture-direct:live-1',
    generation: 1,
    stream: 'dl-live-1',
    connectionGeneration: 2,
    streamDisconnectOnly: false,
  });
  assert.equal(captureReporterKey(rec2), key1);

  await assert.rejects(
    f.core.report(doc2.makeRequest(), doc2.grant, 'direct-link:host:traffic', {
      source: key1, time: now, sequence: 2, sent: 80, received: 84,
    }),
    /PRECONDITION_FAILED.*still draining/,
  );

  releaseLock.resolve();
  await lockHolder;
  assert.equal((await oldOutcome).ok, false);
  assert.deepEqual(await f.readStore().read(), [[tick, 40, 42, 0, 0]]);

  const docStaleConn = f.makeWindow('capture-sse-stale-conn');
  f.registerReporter(docStaleConn.documentId, 'direct-link', {
    reporter: 'capture-direct:live-1',
    generation: 1,
    stream: 'dl-live-1',
    connectionGeneration: 1,
    streamDisconnectOnly: false,
  });
  await assert.rejects(
    f.core.report(docStaleConn.makeRequest(), docStaleConn.grant, 'direct-link:host:traffic', {
      source: key1, time: now, sequence: 2, sent: 80, received: 84,
    }),
    /PERMISSION_DENIED/,
  );

  const docHijackSameGen = f.makeWindow('capture-sse-hijack');
  const hijackRec = f.registerReporter(docHijackSameGen.documentId, 'direct-link', {
    reporter: 'capture-direct:other',
    generation: 1,
    stream: 'dl-other',
    connectionGeneration: 2,
    streamDisconnectOnly: false,
  });
  await assert.rejects(
    f.core.report(docHijackSameGen.makeRequest(), docHijackSameGen.grant, 'direct-link:host:traffic', {
      source: captureReporterKey(hijackRec), time: now, sequence: 1, sent: 1, received: 1,
    }),
    /PERMISSION_DENIED/,
  );

  await f.core.report(doc2.makeRequest(), doc2.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 2, sent: 80, received: 84,
  });
  assert.deepEqual(await f.readStore().read(), [[tick, 80, 84, 0, 0]]);

  rec2.retiring = true;
  await f.core.report(doc2.makeRequest(), doc2.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 3, sent: 90, received: 96,
  });
  rec2.streamDisconnectOnly = true;
  rec2.alive = false;
  doc2.abort.abort();

  const doc3 = f.makeWindow('capture-sse-doc-3');
  const rec3 = f.registerReporter(doc3.documentId, 'direct-link', {
    reporter: 'capture-direct:live-1',
    generation: 1,
    stream: 'dl-live-1',
    connectionGeneration: 3,
    retiring: false,
    streamDisconnectOnly: false,
  });
  await assert.rejects(
    f.core.report(doc3.makeRequest(), doc3.grant, 'direct-link:host:traffic', {
      source: key1, time: now, sequence: 4, sent: 100, received: 106,
    }),
    /PERMISSION_DENIED.*retiring/,
  );

  rec3.retiring = true;
  await f.core.report(doc3.makeRequest(), doc3.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 4, sent: 100, received: 106, final: true,
  });
  assert.deepEqual(await f.readStore().read(), [[tick, 100, 106, 0, 0]]);

  const doc4 = f.makeWindow('capture-sse-doc-4');
  f.registerReporter(doc4.documentId, 'direct-link', {
    reporter: 'capture-direct:live-1',
    generation: 1,
    stream: 'dl-live-1',
    connectionGeneration: 4,
    retiring: true,
    streamDisconnectOnly: false,
  });
  await f.core.report(doc4.makeRequest(), doc4.grant, 'direct-link:host:traffic', {
    source: key1, time: now, sequence: 4, sent: 100, received: 106, final: true,
  });
  await assert.rejects(
    f.core.report(doc4.makeRequest(), doc4.grant, 'direct-link:host:traffic', {
      source: key1, final: true,
    }),
    /PERMISSION_DENIED/,
  );
  assert.deepEqual(await f.readStore().read(), [[tick, 100, 106, 0, 0]]);
});

test('deviceTrafficCore scopes generations and detached slots per desktop windowKey and retires superseded keys', async (context: TestContext) => {
  const f = await setup(context);
  const now = Date.now();
  const tick = Math.floor(now / 15_000);

  const a1Doc = f.makeWindow('desktop-a-gen-1');
  const a1 = f.registerReporter(a1Doc.documentId, 'direct-link', {
    windowKey: 'desktop-key-a',
    reporter: 'capture-direct:a-1',
    generation: 1,
    stream: 'dl-a-1',
    connectionGeneration: 1,
  });
  await f.core.report(a1Doc.makeRequest(), a1Doc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(a1), time: now, sequence: 1, sent: 10, received: 12,
  });
  a1.retiring = true;
  await f.core.report(a1Doc.makeRequest(), a1Doc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(a1), time: now, sequence: 1, sent: 10, received: 12, final: true,
  });

  const a2Doc = f.makeWindow('desktop-a-gen-2');
  const a2 = f.registerReporter(a2Doc.documentId, 'direct-link', {
    windowKey: 'desktop-key-a',
    reporter: 'capture-direct:a-2',
    generation: 2,
    stream: 'dl-a-2',
    connectionGeneration: 1,
  });
  await f.core.report(a2Doc.makeRequest(), a2Doc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(a2), time: now, sequence: 1, sent: 20, received: 22,
  });
  a2.retiring = true;
  await f.core.report(a2Doc.makeRequest(), a2Doc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(a2), time: now, sequence: 1, sent: 20, received: 22, final: true,
  });

  const aStaleDoc = f.makeWindow('desktop-a-stale-gen-1');
  const aStale = f.registerReporter(aStaleDoc.documentId, 'direct-link', {
    windowKey: 'desktop-key-a',
    reporter: 'capture-direct:a-stale',
    generation: 1,
    stream: 'dl-a-stale',
    connectionGeneration: 1,
  });
  await assert.rejects(
    f.core.report(aStaleDoc.makeRequest(), aStaleDoc.grant, 'direct-link:host:traffic', {
      source: captureReporterKey(aStale), time: now, sequence: 1, sent: 5, received: 5,
    }),
    /PERMISSION_DENIED.*Stale capture traffic generation/,
  );

  const bReplayFinalDoc = f.makeWindow('desktop-b-replay-a2-final');
  f.registerReporter(bReplayFinalDoc.documentId, 'direct-link', {
    windowKey: 'desktop-key-b',
    reporter: a2.reporter,
    generation: a2.generation,
    stream: a2.stream,
    connectionGeneration: 2,
    retiring: true,
  });
  await assert.rejects(
    f.core.report(bReplayFinalDoc.makeRequest(), bReplayFinalDoc.grant, 'direct-link:host:traffic', {
      source: captureReporterKey(a2), time: now, sequence: 1, sent: 20, received: 22, final: true,
    }),
    /PERMISSION_DENIED.*already retired/,
  );

  const b1Doc = f.makeWindow('desktop-b-gen-1');
  const b1 = f.registerReporter(b1Doc.documentId, 'direct-link', {
    windowKey: 'desktop-key-b',
    reporter: 'capture-direct:b-1',
    generation: 1,
    stream: 'dl-b-1',
    connectionGeneration: 1,
  });
  await f.core.report(b1Doc.makeRequest(), b1Doc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(b1), time: now, sequence: 1, sent: 30, received: 33,
  });
  b1.retiring = true;
  await f.core.report(b1Doc.makeRequest(), b1Doc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(b1), time: now, sequence: 1, sent: 30, received: 33, final: true,
  });

  const aReturnDoc = f.makeWindow('desktop-a-return-gen-3');
  const aReturn = f.registerReporter(aReturnDoc.documentId, 'direct-link', {
    windowKey: 'desktop-key-a',
    reporter: 'capture-direct:a-3',
    generation: 3,
    stream: 'dl-a-3',
    connectionGeneration: 1,
  });
  await assert.rejects(
    f.core.report(aReturnDoc.makeRequest(), aReturnDoc.grant, 'direct-link:host:traffic', {
      source: captureReporterKey(aReturn), time: now, sequence: 1, sent: 5, received: 5,
    }),
    /PERMISSION_DENIED.*Stale capture traffic window key/,
  );

  const bZeroDoc = f.makeWindow('desktop-b-zero-gen-2');
  const bZero = f.registerReporter(bZeroDoc.documentId, 'direct-link', {
    windowKey: 'desktop-key-b',
    reporter: 'capture-direct:b-2',
    generation: 2,
    stream: 'dl-b-2',
    connectionGeneration: 1,
    retiring: true,
  });
  await f.core.report(bZeroDoc.makeRequest(), bZeroDoc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(bZero), final: true,
  });

  const bCrashDoc = f.makeWindow('desktop-b-crash-gen-3');
  const bCrash = f.registerReporter(bCrashDoc.documentId, 'direct-link', {
    windowKey: 'desktop-key-b',
    reporter: 'capture-direct:b-3',
    generation: 3,
    stream: 'dl-b-3',
    connectionGeneration: 1,
    streamDisconnectOnly: true,
  });
  await f.core.report(bCrashDoc.makeRequest(), bCrashDoc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(bCrash), time: now, sequence: 1, sent: 15, received: 16,
  });
  bCrash.alive = false;
  bCrashDoc.abort.abort();

  const cHijackDoc = f.makeWindow('desktop-c-hijack-b-detached');
  f.registerReporter(cHijackDoc.documentId, 'direct-link', {
    windowKey: 'desktop-key-c',
    reporter: bCrash.reporter,
    generation: bCrash.generation,
    stream: bCrash.stream,
    connectionGeneration: 2,
  });
  await assert.rejects(
    f.core.report(cHijackDoc.makeRequest(), cHijackDoc.grant, 'direct-link:host:traffic', {
      source: captureReporterKey(bCrash), time: now, sequence: 2, sent: 25, received: 26,
    }),
    /PERMISSION_DENIED.*rebind across connection/,
  );

  const bResumeDoc = f.makeWindow('desktop-b-resume-after-hijack');
  const bResume = f.registerReporter(bResumeDoc.documentId, 'direct-link', {
    windowKey: 'desktop-key-b',
    reporter: bCrash.reporter,
    generation: bCrash.generation,
    stream: bCrash.stream,
    connectionGeneration: 2,
  });
  await f.core.report(bResumeDoc.makeRequest(), bResumeDoc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(bCrash), time: now, sequence: 2, sent: 19, received: 21,
  });
  bResume.retiring = true;
  await f.core.report(bResumeDoc.makeRequest(), bResumeDoc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(bCrash), time: now, sequence: 2, sent: 19, received: 21, final: true,
  });

  const c1Doc = f.makeWindow('desktop-c-gen-1');
  const c1 = f.registerReporter(c1Doc.documentId, 'direct-link', {
    windowKey: 'desktop-key-c',
    reporter: 'capture-direct:c-1',
    generation: 1,
    stream: 'dl-c-1',
    connectionGeneration: 1,
    streamDisconnectOnly: true,
  });
  await f.core.report(c1Doc.makeRequest(), c1Doc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(c1), time: now, sequence: 1, sent: 7, received: 9,
  });
  c1.alive = false;
  c1Doc.abort.abort();

  const d1Doc = f.makeWindow('desktop-d-gen-1-after-crash');
  const d1 = f.registerReporter(d1Doc.documentId, 'direct-link', {
    windowKey: 'desktop-key-d',
    reporter: 'capture-direct:d-1',
    generation: 1,
    stream: 'dl-d-1',
    connectionGeneration: 1,
  });
  await f.core.report(d1Doc.makeRequest(), d1Doc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(d1), time: now, sequence: 1, sent: 8, received: 11,
  });
  d1.retiring = true;
  await f.core.report(d1Doc.makeRequest(), d1Doc.grant, 'direct-link:host:traffic', {
    source: captureReporterKey(d1), time: now, sequence: 1, sent: 8, received: 11, final: true,
  });

  assert.deepEqual(await f.readStore().read(), [[tick, 10 + 20 + 30 + 19 + 7 + 8, 12 + 22 + 33 + 21 + 9 + 11, 0, 0]]);
});
