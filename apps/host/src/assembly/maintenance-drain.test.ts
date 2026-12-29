import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { DeviceLinkClient, PROTOCOL_VERSION } from '@cindy/device-link';
import WebSocket from 'ws';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { GhostGrantConfirmBridge } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import { trackPluginEngineSession } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginGateway } from '../plugins/gateway.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { assembleHostMaintenanceDrain } from './maintenance-drain.js';
import { HostTerminalService } from '../../../desktop/src/main/terminal/hostTerminalService.js';
import { createHostWindowTerminal } from '../window-terminal.js';

const silentLog = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() { return silentLog; },
};

async function until(condition: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (condition()) return;
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Condition was not reached');
}

function idleBaseSources() {
  return {
    turn: () => 0,
    'queue-write': () => 0,
    interaction: () => 0,
    scheduler: () => 0,
    background: () => 0,
    pi: () => 0,
    collaboration: () => 0,
  };
}

function zeroConfirmations() {
  return { orca: () => 0, files: () => 0, plugins: () => 0 };
}

async function createPluginMaintenanceFixture(t: TestContext, ownerId: string) {
  const cleanup = lifoCleanup(t);
  const profileDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'maint-plugin-drain-')));
  cleanup.after(() => fs.rm(profileDir, { recursive: true, force: true }));
  const workDir = path.join(profileDir, 'task-workspace');
  await fs.mkdir(workDir, { recursive: true });

  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('local', ownerId, true);
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  configureAppDataDir(path.join(profileDir, 'app-data'));

  let held = false;
  let wakes = 0;
  const { maintenance, activity } = assembleHostMaintenanceDrain({
    readScope: () => ({
      ownerStamp: getActiveDataOwnerPushStamp(),
      sessionMode: 'local',
      boundaryPending: false,
      profileHeld: held,
      runtimeReady: true,
      startupSettled: true,
      shuttingDown: false,
    }),
    windowTerminal: () => ({ maintenanceActiveCount: () => 0 }),
    baseSources: idleBaseSources(),
    confirmations: zeroConfirmations(),
    wakeQueues: () => { wakes += 1; },
  });

  const stamp = getActiveDataOwnerPushStamp();
  activity.setHostTerminal({ maintenanceActiveCount: () => 0 }, stamp);

  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profileDir, ownerId });
  cleanup.after(() => manager.disposeNotificationIndex());

  const pkgPath = await writeTestCindyPackage(
    path.join(profileDir, 'plug-lib.cindy'),
    {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'plug-lib',
      name: 'Plug Lib',
      kind: 'chip',
      version: '1.0.0',
      entry: 'main.js',
      library: true,
    },
    { 'main.js': '' },
  );
  const installedLib = await manager.install(pkgPath, { namespace: null, uiCapabilityApproved: true });
  assert.ok('ghost' in installedLib);
  const libGhostId = installedGhostStoragePart(installedLib.ghost);

  const runtime = await createHostPluginRuntime({
    maintenance,
    profileDir,
    ownerId,
    manager,
    log: silentLog,
    isProfileHeld: () => held,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write() {}, remove: () => true },
    getLoginEmail: () => null,
    getUser: () => null,
    getSession: () => undefined,
    invalidateFileConfirmations() {},
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish() {},
  });
  cleanup.after(() => runtime.close());
  activity.setPluginRuntime(runtime, stamp);

  const fileConfirmation = new GhostGrantConfirmBridge({ broadcast() {} });
  cleanup.after(() => fileConfirmation.cleanupAll('session_closed'));

  const gateway = createHostPluginGateway({
    maintenance,
    runtime,
    profileDir,
    ownerId,
    version: '1.0.0-test',
    credentials: {
      encrypt: value => value,
      decrypt: value => value,
      read: () => null,
    },
    getSession: () => undefined,
    restoreSession: async () => { throw new Error('SESSION_NOT_FOUND'); },
    fileConfirmation,
    requestHostPermission: async () => null,
    pluginDevices: {
      getLocalDeviceId: () => 'local',
      deviceLabel: id => id,
      captureCaller: () => () => {},
      captureTarget: () => () => {},
      invoke: async () => { throw new Error('DEVICE_UNAVAILABLE'); },
      withAccountAccess: async (_sessionId, work) => work(),
    },
    cards: {
      writeMessage: async () => ({ id: 'msg-1' }) as never,
      publishMessage() {},
      request: async () => ({ outcome: 'cancelled' }) as never,
      review: async () => ({ verdict: 'block' as const }),
      allowPendingPage: () => false,
      captureNewInput: maintenance.captureAdmission,
      send: async () => ({ ok: true }) as never,
    },
    isProfileHeld: () => held,
  });
  cleanup.after(() => gateway.close());
  activity.setPluginGateway(gateway, stamp);

  return {
    profileDir,
    workDir,
    libGhostId,
    maintenance,
    activity,
    runtime,
    gateway,
    get wakes() { return wakes; },
    setHeld(next: boolean) {
      held = next;
      if (next) activity.noteBoundaryOrHold();
    },
  };
}

test('real Host plugin runtime and gateway prove ghost and slot idle, block on in-flight work, reject new calls during drain, and fail closed on pause/owner change', { timeout: 30_000 }, async t => {
  const f = await createPluginMaintenanceFixture(t, 'maint-plugin-owner');

  assert.equal(f.activity.probes.ghost(), 0);
  assert.equal(f.activity.probes.slot(), 0);

  const idleAttempt = f.maintenance.prepare(new AbortController().signal);
  assert.equal(await idleAttempt.result, 'drained');
  const blockedTool = await f.runtime.dispatcher.callGhostTool({
    ghostId: 'missing-ghost',
    tool: 'echo',
    args: {},
  });
  assert.equal(blockedTool.ok, false);
  assert.equal(blockedTool.errorCode, 'PRECONDITION_FAILED');
  assert.match(blockedTool.message ?? '', /MAINTENANCE_RETRY/);
  assert.throws(
    () => f.gateway.invoke('local', 'sess-1', { action: 'list' }),
    /MAINTENANCE_RETRY/,
  );
  await assert.rejects(
    () => f.runtime.openPage('plug-a', 'index.html'),
    /MAINTENANCE_RETRY/,
  );
  await assert.rejects(
    () => f.runtime.readGithubConnection(),
    /MAINTENANCE_RETRY/,
  );
  idleAttempt.cancel();
  assert.equal(f.maintenance.closed, false);
  assert.equal(idleAttempt.commitIfDrained(() => true), false);

  const fsGate = Promise.withResolvers<void>();
  const fsEntered = Promise.withResolvers<void>();
  f.runtime.fsSlot.setSessionSnapshotResolver(async () => {
    fsEntered.resolve();
    await fsGate.promise;
    return {
      remoteHostId: null,
      workingDir: f.workDir,
      permissionMode: 'bypassPermissions',
      planModeEnabled: false,
      isCurrent: () => true,
    };
  });
  const fsOp = f.runtime.fsSlot.handleTaskFsRequest(
    'sess-fs',
    'inst-fs',
    { op: 'write', path: 'probe.txt', content: 'slow-fs-verified' },
    () => true,
  );
  await fsEntered.promise;
  assert.ok((f.activity.probes.slot() ?? 0) >= 1);

  const slotAttempt = f.maintenance.prepare(new AbortController().signal);
  assert.equal(slotAttempt.blockers.some(b => b.category === 'slot' && (b.count ?? 0) >= 1), true);
  fsGate.resolve();
  const fsResult = await fsOp;
  assert.equal(fsResult.ok, true);
  assert.equal(await fs.readFile(path.join(f.workDir, 'probe.txt'), 'utf8'), 'slow-fs-verified');
  assert.equal(await slotAttempt.result, 'drained');
  slotAttempt.cancel();
  assert.equal(f.activity.probes.slot(), 0);

  const releaseHold = f.runtime.handoff.hold('plug-handoff');
  assert.ok(releaseHold);
  assert.ok((f.activity.probes.slot() ?? 0) >= 1);
  const imported = await f.runtime.handoff.import(
    'plug-handoff',
    [{ name: 'handoff-input.txt', bytes: Buffer.from('handoff-payload', 'utf8') }],
    () => {},
  );
  assert.equal(imported.length, 1);
  releaseHold();
  assert.equal(f.activity.probes.slot(), 0);

  const stagingBytes = Buffer.from('staged-library-body', 'utf8');
  const stagingSha = createHash('sha256').update(stagingBytes).digest('hex');
  const beginRes = await f.runtime.library.handleLibraryRequest(f.libGhostId, {
    op: 'staging.begin',
    taskId: 'task-1',
    sourceRevision: 'rev-1',
    totalBytes: stagingBytes.length,
    sha256: stagingSha,
    mime: 'text/plain',
    recovery: { kind: 'maintenance-probe' },
  });
  assert.equal(beginRes.ok, true, JSON.stringify(beginRes));
  const stagingId = (beginRes as { stagingId: string }).stagingId;
  const chunkRes = await f.runtime.library.handleLibraryRequest(f.libGhostId, {
    op: 'staging.chunk',
    stagingId,
    seq: 1,
    content: stagingBytes.toString('base64'),
    encoding: 'base64',
  });
  assert.equal(chunkRes.ok, true, JSON.stringify(chunkRes));
  const commitRes = await f.runtime.library.handleLibraryRequest(f.libGhostId, {
    op: 'staging.commit',
    stagingId,
  });
  assert.equal(commitRes.ok, true, JSON.stringify(commitRes));
  assert.equal(f.activity.probes.slot(), 0);

  let engineTurnRunning = true;
  const releaseEngineTurn = trackPluginEngineSession('plug-engine', {
    isTurnRunning: () => engineTurnRunning,
  });
  assert.ok((f.activity.probes.ghost() ?? 0) >= 1);
  const ghostAttempt = f.maintenance.prepare(new AbortController().signal);
  assert.equal(ghostAttempt.blockers.some(b => b.category === 'ghost' && (b.count ?? 0) >= 1), true);
  engineTurnRunning = false;
  releaseEngineTurn();
  assert.equal(await ghostAttempt.result, 'drained');
  ghostAttempt.cancel();
  assert.equal(f.activity.probes.ghost(), 0);

  await f.runtime.pauseForDesktop('desktop-hold');
  assert.equal(f.activity.probes.ghost(), null);
  assert.equal(f.activity.probes.slot(), null);
  await f.runtime.resumeAfterDesktop();
  assert.equal(f.activity.probes.ghost(), 0);
  assert.equal(f.activity.probes.slot(), 0);

  const beforeHold = f.maintenance.prepare(new AbortController().signal);
  assert.equal(await beforeHold.result, 'drained');
  f.setHeld(true);
  assert.equal(f.maintenance.closed, false);
  assert.equal(f.activity.probes.ghost(), null);
  assert.equal(f.activity.probes.slot(), null);
  f.setHeld(false);
  assert.equal(f.activity.probes.ghost(), 0);
  assert.equal(f.activity.probes.slot(), 0);

  commitVolatileAppSession('local', 'maint-plugin-owner', true);
  assert.equal(f.activity.probes.ghost(), null);
  assert.equal(f.activity.probes.slot(), null);

  const closingPromise = f.runtime.close();
  const midClose = f.runtime.maintenanceActivity();
  assert.equal(midClose.settled, false);
  assert.equal(midClose.ghost, null);
  assert.equal(midClose.slot, null);
  await closingPromise;
  const settledClose = f.runtime.maintenanceActivity();
  assert.equal(settledClose.settled, true);
  assert.equal(settledClose.ghost, 0);
  assert.equal(settledClose.slot, 0);

  const gatewayClose = f.gateway.close();
  assert.equal(f.gateway.maintenanceActiveCount(), null);
  await gatewayClose;
  assert.equal(f.gateway.maintenanceActiveCount(), 0);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
    assert.ok(slow && slow.first.length > 0 && slow.first.some(ms => ms > 0));
    t.diagnostic(`slow-fs plugin seed=${slow.seed} sampleOps=${slow.first.length} sampleSumMs=${slow.first.reduce((a, b) => a + b, 0)}`);
  }
});

test('real Host device link proves remote idle, fences inbound/outbound during drain, invalidates on reconnect/daemon/hold, and resumes after cancel', { timeout: 30_000 }, async t => {
  const cleanup = lifoCleanup(t);
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'maint-remote-drain-')));
  cleanup.after(() => fs.rm(base, { recursive: true, force: true }));
  const profileDir = path.join(base, 'CindyHost', resolveHostRegion());
  await fs.mkdir(profileDir, { recursive: true });

  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = base;
  cleanup.after(() => {
    if (process.platform === 'linux') {
      if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData;
    }
  });

  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'remote-owner' });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  await fs.mkdir(ownerScopedUserDataPath(), { recursive: true });

  let held = false;
  let wakes = 0;
  const { maintenance, activity } = assembleHostMaintenanceDrain({
    readScope: () => ({
      ownerStamp: getActiveDataOwnerPushStamp(),
      sessionMode: 'cloud',
      boundaryPending: false,
      profileHeld: held,
      runtimeReady: true,
      startupSettled: true,
      shuttingDown: false,
    }),
    windowTerminal: () => ({ maintenanceActiveCount: () => 0 }),
    baseSources: idleBaseSources(),
    confirmations: zeroConfirmations(),
    wakeQueues: () => { wakes += 1; },
  });

  const stamp = getActiveDataOwnerPushStamp();
  activity.setHostTerminal({ maintenanceActiveCount: () => 0 }, stamp);
  activity.setPluginRuntime({
    maintenanceActivity: () => ({ ownerStamp: stamp, ghost: 0, slot: 0, settled: false }),
  }, stamp);
  activity.setPluginGateway({ maintenanceActiveCount: () => 0 }, stamp);

  assert.equal(activity.probes.remote(), null);

  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'phone'] } as never);
  cleanup.after(() => relay.close());

  let invokeGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  let invokeEntered: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  let invokeCount = 0;

  const host = createHostDeviceLink({
    maintenance,
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    version: '1.0.0-test',
    sessionInTurn: () => false,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async (route: string) => {
      if (route === '/api/usage/model-pricing') {
        invokeCount += 1;
        invokeEntered?.resolve();
        if (invokeGate) await invokeGate.promise;
        return {
          status: 200,
          body: {
            xd: {
              'probe-model': {
                currency: 'USD',
                inputPerMtok: invokeCount,
                outputPerMtok: 2,
              },
            },
          },
        };
      }
      return { status: 404, body: { message: `unexpected ${route}` } };
    },
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => { throw new Error('unused'); },
    disableShareAvailability: async () => { throw new Error('unused'); },
    profileHold: () => (held ? 'desktop-hold' : null),
    profileHoldGeneration: () => 1,
    deviceDirectory: async () => ['host', 'phone'],
  } as never);
  cleanup.after(() => host.stop());
  cleanup.after(() => { invokeGate?.resolve(); });
  activity.setDeviceLink(host, stamp);

  assert.equal(activity.probes.remote(), 0);

  await host.setEnabled(true);
  await until(() => host.state().status === 'online');
  assert.equal(activity.probes.remote(), 0);

  const phone = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-phone',
    getHello: () => ({ deviceName: 'phone', platform: 'ios', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }),
  } as never);
  cleanup.after(() => phone.stop());
  phone.start();
  await until(() => phone.getStatus() === 'online');
  await phone.openLink('host', {
    controllerName: 'phone',
    protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test',
    capabilities: [],
  });

  invokeGate = Promise.withResolvers<void>();
  invokeEntered = Promise.withResolvers<void>();
  const inflightRemote = phone.invoke('host', { channel: 'maker:usage:model-pricing', args: [] });
  await Promise.race([
    invokeEntered.promise,
    inflightRemote.then(value => { throw new Error(`invoke returned before gate: ${JSON.stringify(value)}`); }),
  ]);
  assert.ok((activity.probes.remote() ?? 0) >= 1);

  const drainWhileBusy = maintenance.prepare(new AbortController().signal);
  assert.equal(drainWhileBusy.blockers.some(b => b.category === 'remote' && (b.count ?? 0) >= 1), true);
  assert.equal(maintenance.closed, true);

  const blockedInvoke = await phone.invoke(
    'host',
    { channel: 'maker:usage:model-pricing', args: [] },
    undefined,
    { noResultCache: true },
  );
  assert.equal(blockedInvoke.ok, false);
  const blockedMessage = typeof blockedInvoke.error === 'string'
    ? blockedInvoke.error
    : (blockedInvoke.error as { message?: string } | undefined)?.message ?? '';
  assert.match(blockedMessage, /MAINTENANCE_RETRY/);
  await assert.rejects(host.setEnabled(false), /MAINTENANCE_RETRY/);

  invokeGate.resolve();
  const firstResult = await inflightRemote;
  assert.equal(firstResult.ok, true);
  assert.equal(
    (firstResult.result as Record<string, { inputUsdPerMtok: number }>)['probe-model']?.inputUsdPerMtok,
    1,
  );
  invokeGate = null;
  invokeEntered = null;

  assert.equal(await drainWhileBusy.result, 'drained');
  assert.equal(activity.probes.remote(), 0);
  drainWhileBusy.cancel();
  assert.equal(maintenance.closed, false);

  const resumedResult = await phone.invoke(
    'host',
    { channel: 'maker:usage:model-pricing', args: [] },
    undefined,
    { noResultCache: true },
  );
  assert.equal(resumedResult.ok, true);
  assert.equal(
    (resumedResult.result as Record<string, { inputUsdPerMtok: number }>)['probe-model']?.inputUsdPerMtok,
    2,
  );

  const drainForDrop = maintenance.prepare(new AbortController().signal);
  assert.equal(await drainForDrop.result, 'drained');
  assert.equal(maintenance.closed, true);
  const hostSocket = relay.sockets.get('host');
  assert.ok(hostSocket);
  hostSocket.terminate();
  await until(() => !maintenance.closed);
  assert.equal(drainForDrop.commitIfDrained(() => true), false);
  assert.ok(wakes >= 1);
  if (host.state().status !== 'online') {
    assert.equal(activity.probes.remote(), null);
  }
  await until(() => host.state().status === 'online');
  assert.equal(activity.probes.remote(), 0);

  host.setDelegatedToDaemon(true, null, null);
  assert.equal(activity.probes.remote(), null);
  host.setDaemonEdgeStatus({ connected: true, issue: 'revocation-unresolved' });
  assert.equal(activity.probes.remote(), null);
  host.setDelegatedToDaemon(true, null, {
    isOnline: () => true,
    getConnectionEpoch: () => 1,
    getPeerLinkGeneration: () => 1,
    sendPush: () => {},
  });
  host.setDaemonEdgeStatus({ connected: true, issue: null });
  assert.equal(activity.probes.remote(), 0);
  const drainDaemon = maintenance.prepare(new AbortController().signal);
  assert.equal(await drainDaemon.result, 'drained');
  host.setDaemonEdgeStatus({ connected: false, issue: null });
  assert.equal(maintenance.closed, false);
  assert.equal(activity.probes.remote(), null);
  host.setDelegatedToDaemon(false, null, null);
  await until(() => host.state().status === 'online');
  assert.equal(activity.probes.remote(), 0);

  await host.setEnabled(false);
  await until(() => host.state().status === 'stopped');
  assert.equal(activity.probes.remote(), 0);

  const drainBeforeHold = maintenance.prepare(new AbortController().signal);
  assert.equal(await drainBeforeHold.result, 'drained');
  held = true;
  activity.noteBoundaryOrHold();
  assert.equal(maintenance.closed, false);
  assert.equal(activity.probes.remote(), null);
  held = false;
  assert.equal(activity.probes.remote(), 0);

  const finalDrain = maintenance.prepare(new AbortController().signal);
  assert.equal(await finalDrain.result, 'drained');
  let commits = 0;
  assert.equal(finalDrain.commitIfDrained(() => { commits += 1; return true; }), true);
  assert.equal(finalDrain.commitIfDrained(() => { commits += 1; return true; }), false);
  assert.equal(commits, 1);

  commitVolatileAppSession('cloud', 'remote-owner', true);
  assert.equal(activity.probes.remote(), null);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
    assert.ok(slow && slow.first.length > 0 && slow.first.some(ms => ms > 0));
    t.diagnostic(`slow-fs remote seed=${slow.seed} sampleOps=${slow.first.length} sampleSumMs=${slow.first.reduce((a, b) => a + b, 0)}`);
  }
});

test('real PTYs keep terminal busy until the shell exits, drain once idle, and a late retirement cannot clear the successor', { timeout: 30_000 }, async t => {
  const cleanup = lifoCleanup(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'maint-real-pty-')));
  cleanup.after(() => fs.rm(root, { recursive: true, force: true }));
  const stamp = { dataOwnerId: 'owner-real-pty', ownerGeneration: 4 };
  let held = false;
  let boundaryPending = false;
  const { maintenance, lifecycle } = assembleHostMaintenanceDrain({
    readScope: () => ({
      ownerStamp: stamp,
      sessionMode: 'local',
      boundaryPending,
      profileHeld: held,
      runtimeReady: true,
      startupSettled: true,
      shuttingDown: false,
    }),
    baseSources: idleBaseSources(),
    confirmations: zeroConfirmations(),
    wakeQueues: () => {},
  });
  const windowTerm = createHostWindowTerminal({
    currentOwner: () => stamp.dataOwnerId,
    currentRevision: () => '1',
    held: () => held,
    assertNewWork: maintenance.assertAccepting,
    defaultCwd: () => root,
    prefsFile: path.join(root, 'terminal-prefs.json'),
    publish() {},
  });
  cleanup.after(() => windowTerm.service.disposeScoped());
  lifecycle.setWindowTerminal(windowTerm.service);
  const idlePlugins = { maintenanceActivity: () => ({ ownerStamp: stamp, ghost: 0, slot: 0, settled: false }) };
  lifecycle.registerPluginRuntime(idlePlugins, stamp);
  lifecycle.registerPluginGateway({ maintenanceActiveCount: () => 0 }, stamp);

  const hostTerm = new HostTerminalService({ assertNewWork: maintenance.assertAccepting, trackDisposedExits: true });
  cleanup.after(() => hostTerm.disposeScoped());
  const releaseOriginal = lifecycle.registerHostTerminal(hostTerm, stamp);
  const scope = {
    key: 'agent-real', revision: '1', pluginId: 'plug-real', defaultCwd: root,
    environment: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
    assertCurrent() {},
  };
  const waitForLine = { command: process.execPath, args: ['-e', "process.stdin.once('data', () => process.exit(0))"] };
  const lineEnd = process.platform === 'win32' ? '\r' : '\n';

  const idle = maintenance.prepare(new AbortController().signal);
  assert.equal(await idle.result, 'drained');
  idle.cancel();
  assert.equal(maintenance.closed, false);

  const job = await hostTerm.start(scope, { id: 'job-wait', program: waitForLine });
  assert.ok(job.pid > 0);
  assert.equal(hostTerm.maintenanceActiveCount(), 1);
  const busy = maintenance.prepare(new AbortController().signal);
  assert.deepEqual(busy.blockers, [{ category: 'terminal', count: 1 }]);
  await assert.rejects(hostTerm.start({ ...scope, key: 'agent-late' }, { id: 'job-late', program: waitForLine }), /MAINTENANCE_RETRY/);
  hostTerm.write(scope, job.id, `done${lineEnd}`);
  assert.equal(await busy.result, 'drained');
  assert.equal(hostTerm.maintenanceActiveCount(), 0);
  busy.cancel();

  const disposed = await hostTerm.start(scope, { id: 'job-disposed', program: waitForLine });
  assert.ok(disposed.pid > 0);
  hostTerm.disposePlugin('plug-real');
  const exiting = hostTerm.maintenanceActiveCount();
  assert.ok(exiting === 1 || exiting === 0);
  await until(() => hostTerm.maintenanceActiveCount() === 0);

  held = true;
  lifecycle.onBoundary();
  const heldAttempt = maintenance.prepare(new AbortController().signal);
  assert.equal(await heldAttempt.result, 'deferred');
  assert.deepEqual(heldAttempt.blockers.filter(blocker => blocker.count === null).map(blocker => blocker.category).sort(),
    ['ghost', 'remote', 'slot', 'terminal']);
  held = false;
  boundaryPending = true;
  const boundaryAttempt = maintenance.prepare(new AbortController().signal);
  assert.equal(await boundaryAttempt.result, 'deferred');
  boundaryPending = false;

  const successor = new HostTerminalService({ assertNewWork: maintenance.assertAccepting, trackDisposedExits: true });
  cleanup.after(() => successor.disposeScoped());
  lifecycle.registerHostTerminal(successor, stamp);
  const successorJob = await successor.start({ ...scope, key: 'agent-successor' }, { id: 'job-successor', program: waitForLine });
  releaseOriginal();
  const afterLateRelease = maintenance.prepare(new AbortController().signal);
  assert.deepEqual(afterLateRelease.blockers, [{ category: 'terminal', count: 1 }]);
  afterLateRelease.cancel();
  successor.write({ ...scope, key: 'agent-successor' }, successorJob.id, `done${lineEnd}`);
  await until(() => successor.maintenanceActiveCount() === 0);
  const finalAttempt = maintenance.prepare(new AbortController().signal);
  assert.equal(await finalAttempt.result, 'drained');
  assert.equal(finalAttempt.commitIfDrained(() => true), true);
  t.diagnostic(`real-pty pids=${[job.pid, disposed.pid, successorJob.pid].join(',')}`);
});
