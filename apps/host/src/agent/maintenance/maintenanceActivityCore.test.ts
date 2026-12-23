import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { IPty } from 'node-pty';
import { HostTerminalService } from '../../../../desktop/src/main/terminal/hostTerminalService.js';
import type { PtySpawnFn } from '../../../../desktop/src/main/terminal/ptyFactory.js';
import { assembleHostMaintenanceDrain } from '../../assembly/maintenance-drain.js';
import { createHostWindowTerminal } from '../../window-terminal.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import {
  createHostMaintenanceActivityController,
  type MaintenanceScopeState,
} from './maintenanceActivityCore.js';

interface FakePty extends Pick<IPty, 'pid' | 'onData' | 'onExit' | 'write' | 'resize' | 'kill'> {
  killed: boolean;
  killMode: 'immediate-exit' | 'deferred-exit' | 'throw';
  exit(code?: number, signal?: number): void;
}

function createFakePtyHarness() {
  const spawned: FakePty[] = [];
  let nextPid = 41000;
  const spawn: PtySpawnFn = () => {
    const data = new Set<Parameters<IPty['onData']>[0]>();
    const exits = new Set<Parameters<IPty['onExit']>[0]>();
    const pty: FakePty = {
      pid: nextPid++,
      killed: false,
      killMode: 'deferred-exit',
      onData(listener) {
        data.add(listener);
        return { dispose: () => { data.delete(listener); } };
      },
      onExit(listener) {
        exits.add(listener);
        return { dispose: () => { exits.delete(listener); } };
      },
      write() {},
      resize() {},
      kill() {
        pty.killed = true;
        if (pty.killMode === 'throw') throw new Error('EPERM');
        if (pty.killMode === 'immediate-exit') {
          for (const listener of [...exits]) listener({ exitCode: 0, signal: 15 });
        }
      },
      exit(code = 0, signal = 0) {
        for (const listener of [...exits]) listener({ exitCode: code, signal });
      },
    };
    spawned.push(pty);
    return pty as unknown as IPty;
  };
  return { spawn, spawned };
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

function makeScope(overrides: Partial<MaintenanceScopeState> = {}): MaintenanceScopeState {
  return {
    ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    sessionMode: 'cloud',
    boundaryPending: false,
    profileHeld: false,
    runtimeReady: true,
    startupSettled: true,
    shuttingDown: false,
    ...overrides,
  };
}

test('maintenanceActivityCore fails closed across scope boundaries, owner generation drift, daemon transitions, and unmeasured cindySlot', async () => {
  let scope = makeScope();
  let daemonTransitioning = false;
  let cindySlotHolder: { hasModelRequestHandler(): boolean; activeCount?(): number | null } | null = null;
  let wakes = 0;

  const { maintenance, activity } = assembleHostMaintenanceDrain({
    readScope: () => scope,
    windowTerminal: () => ({ maintenanceActiveCount: () => 0 }),
    isRemoteDaemonTransitioning: () => daemonTransitioning,
    cindySlot: () => cindySlotHolder,
    baseSources: idleBaseSources(),
    confirmations: zeroConfirmations(),
    wakeQueues: () => { wakes += 1; },
  });

  const stampA1 = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  activity.setHostTerminal({ maintenanceActiveCount: () => 0 }, stampA1);
  activity.setPluginRuntime({
    maintenanceActivity: () => ({ ownerStamp: stampA1, ghost: 0, slot: 0, settled: false }),
  }, stampA1);
  activity.setPluginGateway({ maintenanceActiveCount: () => 0 }, stampA1);
  activity.setDeviceLink({
    maintenanceActivity: () => ({ ownerStamp: stampA1, count: 0, settled: false }),
  }, stampA1);

  assert.equal(activity.probes.terminal(), 0);
  assert.equal(activity.probes.ghost(), 0);
  assert.equal(activity.probes.slot(), 0);
  assert.equal(activity.probes.remote(), 0);

  const deniedScopes: Partial<MaintenanceScopeState>[] = [
    { shuttingDown: true },
    { boundaryPending: true },
    { profileHeld: true },
    { runtimeReady: false },
    { startupSettled: false },
    { sessionMode: 'signed-out' },
    { ownerStamp: null },
    { ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 2 } },
    { ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 1 } },
  ];
  for (const patch of deniedScopes) {
    scope = makeScope(patch);
    assert.equal(activity.probes.terminal(), null);
    assert.equal(activity.probes.ghost(), null);
    assert.equal(activity.probes.slot(), null);
    assert.equal(activity.probes.remote(), null);
  }

  scope = makeScope();
  daemonTransitioning = true;
  assert.equal(activity.probes.remote(), null);
  daemonTransitioning = false;
  assert.equal(activity.probes.remote(), 0);

  cindySlotHolder = { hasModelRequestHandler: () => true };
  assert.equal(activity.probes.slot(), null);
  cindySlotHolder = { hasModelRequestHandler: () => true, activeCount: () => 2 };
  assert.equal(activity.probes.slot(), 2);
  cindySlotHolder = { hasModelRequestHandler: () => false };
  assert.equal(activity.probes.slot(), 0);

  activity.setDeviceLink(null, null);
  assert.equal(activity.probes.remote(), null);
  scope = makeScope({ sessionMode: 'local' });
  assert.equal(activity.probes.remote(), 0);

  const drained = maintenance.prepare(new AbortController().signal);
  assert.equal(await drained.result, 'drained');
  assert.equal(maintenance.closed, true);
  activity.noteBoundaryOrHold();
  assert.equal(maintenance.closed, false);
  assert.equal(wakes, 1);
  assert.equal(drained.commitIfDrained(() => true), false);
});

test('maintenanceActivityCore keeps retiring holders blocking across owner handoff until settled', async () => {
  const stamp1 = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const stamp2 = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
  let scope = makeScope({ ownerStamp: stamp1 });
  let oldTermCount: number | null = 1;
  let oldPluginSnap: { ownerStamp: typeof stamp1; ghost: number | null; slot: number | null; settled: boolean } = {
    ownerStamp: stamp1,
    ghost: 1,
    slot: 1,
    settled: false,
  };
  let oldGatewayCount: number | null = 1;
  let oldLinkSnap: { ownerStamp: typeof stamp1; count: number | null; settled: boolean } = {
    ownerStamp: stamp1,
    count: 1,
    settled: false,
  };

  const { maintenance, activity } = assembleHostMaintenanceDrain({
    readScope: () => scope,
    windowTerminal: () => ({ maintenanceActiveCount: () => 0 }),
    baseSources: idleBaseSources(),
    confirmations: zeroConfirmations(),
    wakeQueues: () => {},
  });

  activity.setHostTerminal({ maintenanceActiveCount: () => oldTermCount }, stamp1);
  activity.setPluginRuntime({ maintenanceActivity: () => oldPluginSnap }, stamp1);
  activity.setPluginGateway({ maintenanceActiveCount: () => oldGatewayCount }, stamp1);
  activity.setDeviceLink({ maintenanceActivity: () => oldLinkSnap }, stamp1);

  scope = makeScope({ ownerStamp: stamp2 });
  activity.setHostTerminal({ maintenanceActiveCount: () => 0 }, stamp2);
  activity.setPluginRuntime({
    maintenanceActivity: () => ({ ownerStamp: stamp2, ghost: 0, slot: 0, settled: false }),
  }, stamp2);
  activity.setPluginGateway({ maintenanceActiveCount: () => 0 }, stamp2);
  activity.setDeviceLink({
    maintenanceActivity: () => ({ ownerStamp: stamp2, count: 0, settled: false }),
  }, stamp2);

  assert.deepEqual(activity.retiringCounts(), { terminal: 1, plugins: 1, gateways: 1, deviceLinks: 1 });
  assert.equal(activity.probes.terminal(), 1);
  assert.equal(activity.probes.ghost(), 2);
  assert.equal(activity.probes.slot(), 1);
  assert.equal(activity.probes.remote(), 1);

  oldTermCount = 0;
  oldGatewayCount = 0;
  oldPluginSnap = { ownerStamp: stamp1, ghost: 0, slot: 0, settled: false };
  oldLinkSnap = { ownerStamp: stamp1, count: 0, settled: false };
  assert.equal(activity.probes.terminal(), 0);
  assert.equal(activity.probes.ghost(), 0);
  assert.equal(activity.probes.slot(), 0);
  assert.equal(activity.probes.remote(), 0);
  assert.deepEqual(activity.retiringCounts(), { terminal: 0, plugins: 1, gateways: 0, deviceLinks: 1 });

  oldPluginSnap = { ownerStamp: stamp1, ghost: null, slot: null, settled: false };
  assert.equal(activity.probes.ghost(), null);
  assert.equal(activity.probes.slot(), null);

  oldPluginSnap = { ownerStamp: stamp1, ghost: 0, slot: 0, settled: true };
  oldLinkSnap = { ownerStamp: stamp1, count: 0, settled: true };
  assert.equal(activity.probes.ghost(), 0);
  assert.equal(activity.probes.slot(), 0);
  assert.equal(activity.probes.remote(), 0);
  assert.deepEqual(activity.retiringCounts(), { terminal: 0, plugins: 0, gateways: 0, deviceLinks: 0 });

  const attempt = maintenance.prepare(new AbortController().signal);
  assert.equal(await attempt.result, 'drained');
  let commits = 0;
  assert.equal(attempt.commitIfDrained(() => { commits += 1; return true; }), true);
  assert.equal(attempt.commitIfDrained(() => { commits += 1; return true; }), false);
  assert.equal(commits, 1);
});

test('terminal probe counts stop-signaled unexited PTYs until exit, fails closed on kill throw, and resumes after mid-drain cancel', async t => {
  const cleanup = lifoCleanup(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'maint-terminal-probe-')));
  cleanup.after(() => fs.rm(root, { recursive: true, force: true }));

  const windowHarness = createFakePtyHarness();
  const hostHarness = createFakePtyHarness();
  const stamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const scope = makeScope({ ownerStamp: stamp, sessionMode: 'local' });
  let windowTerm: ReturnType<typeof createHostWindowTerminal> | null = null;

  const { maintenance, activity } = assembleHostMaintenanceDrain({
    readScope: () => scope,
    windowTerminal: () => windowTerm?.service ?? null,
    baseSources: idleBaseSources(),
    confirmations: zeroConfirmations(),
    wakeQueues: () => {},
  });

  windowTerm = createHostWindowTerminal({
    currentOwner: () => 'owner-a',
    currentRevision: () => '1',
    held: () => false,
    assertNewWork: maintenance.assertAccepting,
    defaultCwd: () => root,
    prefsFile: path.join(root, 'terminal-prefs.json'),
    publish() {},
    spawn: windowHarness.spawn,
  });
  cleanup.after(() => windowTerm?.service.disposeScoped());

  const hostTerm = new HostTerminalService({
    spawn: hostHarness.spawn,
    assertNewWork: maintenance.assertAccepting,
    trackDisposedExits: true,
  });
  cleanup.after(() => hostTerm.disposeScoped());

  activity.setHostTerminal(hostTerm, stamp);
  activity.setPluginRuntime({
    maintenanceActivity: () => ({ ownerStamp: stamp, ghost: 0, slot: 0, settled: false }),
  }, stamp);
  activity.setPluginGateway({ maintenanceActiveCount: () => 0 }, stamp);

  assert.equal(activity.probes.terminal(), 0);

  const agentScope = {
    key: 'agent-1',
    revision: '1',
    pluginId: 'plug-1',
    defaultCwd: path.join(root, 'agent-cwd'),
    createDefaultCwd: true,
    environment: { ...process.env },
    assertCurrent() {},
  };
  const started = await hostTerm.start(agentScope, { id: 'job-1' });
  const hostPty = hostHarness.spawned[0]!;
  assert.equal(activity.probes.terminal(), 1);

  hostTerm.stop(agentScope, started.id);
  assert.equal(hostPty.killed, true);
  assert.equal(hostTerm.maintenanceActiveCount(), 1);
  assert.equal(activity.probes.terminal(), 1);

  const attemptDuringExit = maintenance.prepare(new AbortController().signal);
  assert.deepEqual(attemptDuringExit.blockers, [{ category: 'terminal', count: 1 }]);
  assert.equal(maintenance.closed, true);

  const blockedDir = path.join(root, 'must-not-exist-during-drain');
  await assert.rejects(
    hostTerm.start({ ...agentScope, key: 'agent-2', defaultCwd: blockedDir }, { id: 'job-2' }),
    /MAINTENANCE_RETRY/,
  );
  await assert.rejects(fs.access(blockedDir));
  await assert.rejects(
    windowTerm.invoke('/api/terminal/set-default-shell-pref', { value: 'auto', owner: stamp }),
    /MAINTENANCE_RETRY/,
  );

  attemptDuringExit.cancel();
  assert.equal(await attemptDuringExit.result, 'deferred');
  assert.equal(maintenance.closed, false);

  await windowTerm.invoke('/api/terminal/set-default-shell-pref', { value: 'auto', owner: stamp });
  const prefsText = await fs.readFile(path.join(root, 'terminal-prefs.json'), 'utf8');
  assert.equal(JSON.parse(prefsText).defaultShellPref, 'auto');

  hostPty.exit(0, 15);
  assert.equal(hostTerm.maintenanceActiveCount(), 0);
  assert.equal(activity.probes.terminal(), 0);

  const retiringHostTerm = hostTerm;
  const replacementHostTerm = new HostTerminalService({
    spawn: hostHarness.spawn,
    assertNewWork: maintenance.assertAccepting,
    trackDisposedExits: true,
  });
  cleanup.after(() => replacementHostTerm.disposeScoped());

  await retiringHostTerm.start(agentScope, { id: 'job-retiring' });
  const retiringPty = hostHarness.spawned[1]!;
  retiringHostTerm.disposePlugin('plug-1');
  assert.equal(retiringPty.killed, true);
  assert.equal(retiringHostTerm.maintenanceActiveCount(), 1);

  activity.setHostTerminal(replacementHostTerm, stamp);
  assert.equal(activity.probes.terminal(), 1);
  retiringPty.exit(0, 15);
  assert.equal(activity.probes.terminal(), 0);

  const drainReady = maintenance.prepare(new AbortController().signal);
  assert.equal(await drainReady.result, 'drained');
  assert.equal(drainReady.commitIfDrained(() => true), true);
  assert.equal(drainReady.commitIfDrained(() => true), false);

  const failingHarness = createFakePtyHarness();
  const failingTerm = new HostTerminalService({
    spawn: failingHarness.spawn,
    trackDisposedExits: true,
  });
  cleanup.after(() => failingTerm.disposeScoped());
  await failingTerm.start({ ...agentScope, key: 'fail-scope', defaultCwd: root, createDefaultCwd: false }, { id: 'fail-job' });
  const failingPty = failingHarness.spawned[0]!;
  failingPty.killMode = 'throw';
  failingTerm.disposeScoped();
  assert.equal(failingTerm.maintenanceActiveCount(), null);
  failingPty.exit(1, 9);
  assert.equal(failingTerm.maintenanceActiveCount(), 0);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
    assert.ok(slow && slow.first.length > 0 && slow.first.some(ms => ms > 0));
    t.diagnostic(`slow-fs terminal seed=${slow.seed} sampleOps=${slow.first.length} sampleSumMs=${slow.first.reduce((a, b) => a + b, 0)}`);
  }
});

test('controller fails closed when a holder probe throws unexpectedly', () => {
  const stamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const controller = createHostMaintenanceActivityController({
    readScope: () => makeScope({ ownerStamp: stamp }),
    windowTerminal: () => { throw new Error('window probe failed'); },
  });
  controller.setHostTerminal({ maintenanceActiveCount: () => 0 }, stamp);
  controller.setPluginRuntime({ maintenanceActivity: () => { throw new Error('plugin probe failed'); } }, stamp);
  controller.setPluginGateway({ maintenanceActiveCount: () => 0 }, stamp);
  controller.setDeviceLink({ maintenanceActivity: () => { throw new Error('link probe failed'); } }, stamp);

  assert.equal(controller.probes.terminal(), null);
  assert.equal(controller.probes.ghost(), null);
  assert.equal(controller.probes.slot(), null);
  assert.equal(controller.probes.remote(), null);
});

test('assembly lifecycle preserves retirement points, invalidates immediately on boundary/hold, cleans abnormal exits, and blocks late finally from clearing successors', async () => {
  const stamp1 = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const stamp2 = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
  let scope = makeScope({ ownerStamp: stamp1 });
  let wakes = 0;
  const sessionListeners = new Set<() => void>();
  const holdListeners = new Set<() => void>();

  const { maintenance, activity, lifecycle } = assembleHostMaintenanceDrain({
    readScope: () => scope,
    onSessionInvalidated: listener => {
      sessionListeners.add(listener);
      return () => { sessionListeners.delete(listener); };
    },
    onProfileHold: listener => {
      holdListeners.add(listener);
      return () => { holdListeners.delete(listener); };
    },
    baseSources: idleBaseSources(),
    confirmations: zeroConfirmations(),
    wakeQueues: () => { wakes += 1; },
  });

  lifecycle.setWindowTerminal({ maintenanceActiveCount: () => 0 });

  let term1Active = 0;
  let plugin1Snap = { ownerStamp: stamp1, ghost: 0 as number | null, slot: 0 as number | null, settled: false };
  let gw1Active: number | null = 0;
  let link1Snap = { ownerStamp: stamp1, count: 0 as number | null, settled: false };

  const term1 = { maintenanceActiveCount: () => term1Active };
  const plugin1 = { maintenanceActivity: () => plugin1Snap };
  const gw1 = { maintenanceActiveCount: () => gw1Active };
  const link1 = { maintenanceActivity: () => link1Snap };

  const releaseTerm1 = lifecycle.registerHostTerminal(term1, stamp1);
  lifecycle.registerPluginRuntime(plugin1, stamp1);
  lifecycle.registerPluginGateway(gw1, stamp1);
  lifecycle.registerDeviceLink(link1, stamp1);

  assert.equal(activity.probes.terminal(), 0);
  assert.equal(activity.probes.ghost(), 0);
  assert.equal(activity.probes.slot(), 0);
  assert.equal(activity.probes.remote(), 0);

  const d1 = maintenance.prepare(new AbortController().signal);
  assert.equal(await d1.result, 'drained');
  for (const fn of sessionListeners) fn();
  assert.equal(maintenance.closed, false);
  assert.equal(d1.commitIfDrained(() => true), false);

  const d2 = maintenance.prepare(new AbortController().signal);
  assert.equal(await d2.result, 'drained');
  for (const fn of holdListeners) fn();
  assert.equal(maintenance.closed, false);
  assert.equal(d2.commitIfDrained(() => true), false);

  const d3 = maintenance.prepare(new AbortController().signal);
  assert.equal(await d3.result, 'drained');
  lifecycle.onBoundary();
  assert.equal(maintenance.closed, false);
  assert.equal(wakes, 3);

  await assert.rejects(
    lifecycle.runDisposal(async retire => {
      retire('deviceLink');
      assert.equal(activity.probes.remote(), null);
      assert.equal(activity.probes.terminal(), 0);
      assert.equal(activity.probes.ghost(), 0);
      assert.equal(activity.probes.slot(), 0);
      throw new Error('abnormal-mid-disposal');
    }),
    /abnormal-mid-disposal/,
  );

  assert.equal(activity.probes.remote(), null);
  assert.equal(activity.probes.terminal(), null);
  assert.equal(activity.probes.ghost(), null);
  assert.equal(activity.probes.slot(), null);
  assert.deepEqual(activity.retiringCounts(), { terminal: 1, plugins: 1, gateways: 1, deviceLinks: 1 });

  term1Active = 0;
  gw1Active = 0;
  plugin1Snap = { ownerStamp: stamp1, ghost: 0, slot: 0, settled: true };
  link1Snap = { ownerStamp: stamp1, count: 0, settled: true };

  const term2 = { maintenanceActiveCount: () => 0 };
  const plugin2 = { maintenanceActivity: () => ({ ownerStamp: stamp2, ghost: 0, slot: 0, settled: false }) };
  const gw2 = { maintenanceActiveCount: () => 0 };
  const link2 = { maintenanceActivity: () => ({ ownerStamp: stamp2, count: 0, settled: false }) };

  scope = makeScope({ ownerStamp: stamp1 });
  lifecycle.registerHostTerminal(term1, stamp1);
  lifecycle.registerPluginRuntime(plugin1, stamp1);
  lifecycle.registerPluginGateway(gw1, stamp1);
  lifecycle.registerDeviceLink(link1, stamp1);
  plugin1Snap = { ownerStamp: stamp1, ghost: 0, slot: 0, settled: false };
  link1Snap = { ownerStamp: stamp1, count: 0, settled: false };

  const gate = Promise.withResolvers<void>();
  const oldDisposal = lifecycle.runDisposal(async retire => {
    retire('deviceLink');
    await gate.promise;
    throw new Error('late-old-disposal-failure');
  });

  scope = makeScope({ ownerStamp: stamp2 });
  lifecycle.registerHostTerminal(term2, stamp2);
  lifecycle.registerPluginRuntime(plugin2, stamp2);
  lifecycle.registerPluginGateway(gw2, stamp2);
  lifecycle.registerDeviceLink(link2, stamp2);

  plugin1Snap = { ownerStamp: stamp1, ghost: 0, slot: 0, settled: true };
  link1Snap = { ownerStamp: stamp1, count: 0, settled: true };

  gate.resolve();
  await assert.rejects(oldDisposal, /late-old-disposal-failure/);
  releaseTerm1();

  assert.equal(activity.probes.terminal(), 0);
  assert.equal(activity.probes.ghost(), 0);
  assert.equal(activity.probes.slot(), 0);
  assert.equal(activity.probes.remote(), 0);
  assert.deepEqual(activity.retiringCounts(), { terminal: 0, plugins: 0, gateways: 0, deviceLinks: 0 });

  const reRegRelease = lifecycle.registerHostTerminal(term2, stamp2);
  const lateSameRefDisposal = lifecycle.runDisposal(async () => {
    lifecycle.registerHostTerminal(term2, stamp2);
  });
  await lateSameRefDisposal;
  reRegRelease();
  assert.equal(activity.probes.terminal(), 0);

  lifecycle.dispose();
  assert.equal(sessionListeners.size, 0);
  assert.equal(holdListeners.size, 0);
});
