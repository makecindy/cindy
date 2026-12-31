import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { clearDbSlimmingRequest, writeDbSlimmingRequest } from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import { assembleHostMaintenanceRuntime, bootHostMaintenanceRuntime } from '../../assembly/host-maintenance-runtime.js';
import { pinMaintenanceControl, readHostEndpoint, readHostProcessStatus, requestHostStop } from '../../control.mjs';
import { createMaintenanceDrain } from '../../maintenance-drain.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { watchReleaseProbe, writeFakeTreeObserverHelper } from '../../test-support/fake-tree-observer.js';
import { createHostMaintenanceSupervisor } from './maintenanceSupervisorProcessCore.js';
import { DB_SLIMMING_MAINTENANCE_BOT_ID } from './maintenanceReceiptKindsCore.js';
import {
  createHelperBinaryTreeObserver,
  HOST_TREE_OBSERVER_BIN_ENV,
  resolvePlatformMaintenanceTreeObserver,
  type MaintenanceTreeObserverBackend,
  type ObservedSpawnedChild,
} from './maintenanceTreeObserverCore.js';
import { treeObserverTargetSupported } from './maintenanceTreeObserverExecutableCore.js';

const nativeObserver = treeObserverTargetSupported({ platform: process.platform, arch: process.arch });
const needsObserver = !nativeObserver && 'requires native process-tree observation';
const posixFixture = process.platform === 'win32' && 'fake observer helper is a POSIX shell script';
const hostDir = fileURLToPath(new URL('../../../', import.meta.url));
const childEntry = fileURLToPath(new URL('../../test-support/supervised-maintenance-child.ts', import.meta.url));
const probeEntry = fileURLToPath(new URL('../../test-support/maintenance-release-probe.ts', import.meta.url));
const slowFsLoader = fileURLToPath(new URL('../../loaders/test-slow-fs.ts', import.meta.url));
const OWNER_ID = 'local-v1';

interface ChildMarker {
  pid: number;
  instanceId: string;
  supervised: boolean;
  observerId: string | null;
  maintenanceControl: boolean;
  boundReceipts: string[];
  recovery: { ok: boolean; error?: string } | null;
  controlUrl: string;
  controlToken: string;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function startSupervised(context: TestContext, options: {
  allowDevCompilerFallback?: boolean;
  preparedRestartTtlMs?: number;
  captureObserved?: boolean;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  treeObserver?: (root: string) => MaintenanceTreeObserverBackend;
} = {}) {
  const { captureObserved, treeObserver, args, env: extraEnv, ...supervisorOptions } = options;
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-maint-supervisor-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = path.join(root, 'profile');
  const markerDir = path.join(root, 'markers');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(profileDir, 'host-api-token'), 'test-supervisor-token-0123456789abcdef', { mode: 0o600 });
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('CINDY_HOST_MAINTENANCE_') || key === 'NODE_TEST_CONTEXT') delete env[key];
  }
  delete env[HOST_TREE_OBSERVER_BIN_ENV];
  const events: Array<{ type: string; [key: string]: unknown }> = [];
  const waiters: Array<{ type: string; resolve: (event: { type: string; [key: string]: unknown }) => void }> = [];
  const observed: ObservedSpawnedChild[] = [];
  let backend = treeObserver?.(root);
  if (captureObserved) {
    const native = resolvePlatformMaintenanceTreeObserver({ cacheDir: path.join(root, 'observer-cache'), env });
    assert.ok(native, 'native process-tree observer');
    backend = {
      kind: native.kind,
      async spawnObserved(input) {
        const handle = await native.spawnObserved(input);
        observed.push(handle);
        return handle;
      },
    };
  }
  const supervisor = createHostMaintenanceSupervisor({
    ...supervisorOptions,
    ...(backend && { treeObserver: backend }),
    profileDir,
    ownerId: OWNER_ID,
    args: args ?? [
      '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
      ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', slowFsLoader] : []),
      childEntry,
    ],
    cwd: hostDir,
    env: {
      ...env,
      ...extraEnv,
      CINDY_HOST_DATA_DIR: profileDir,
      CINDY_HOST_OWNER: OWNER_ID,
      CINDY_TEST_SUPERVISED_CHILD_DIR: markerDir,
    },
    timeoutMs: 60_000,
    onEvent: event => {
      events.push(event);
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        if (waiters[index]!.type === event.type) waiters.splice(index, 1)[0]!.resolve(event);
      }
    },
  });
  let disposed = false;
  t.after(async () => { if (!disposed) await supervisor.dispose(); });
  return {
    root,
    profileDir,
    supervisor,
    events,
    observed,
    nextEvent(type: string) {
      return new Promise<{ type: string; [key: string]: unknown }>(resolve => { waiters.push({ type, resolve }); });
    },
    marker(instanceId: string): ChildMarker {
      return JSON.parse(fs.readFileSync(path.join(markerDir, `${instanceId}.json`), 'utf8')) as ChildMarker;
    },
    tickets(instanceId: string): Array<{ receiptId: string; ticket: string }> {
      const file = path.join(markerDir, `${instanceId}.tickets.jsonl`);
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    async dispose() {
      await supervisor.dispose();
      disposed = true;
    },
  };
}

async function call(marker: ChildMarker, action: string, body: Record<string, unknown> = {}) {
  const response = await fetch(`${marker.controlUrl}/test/${action}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${marker.controlToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test('without a process-tree observer the supervisor refuses startup before launching a Host', async context => {
  const h = startSupervised(context, nativeObserver ? { allowDevCompilerFallback: false } : {});
  await assert.rejects(h.supervisor.startInitialHost(), /process-tree observer is unavailable/);
  assert.equal(h.supervisor.activeProcess(), null);
  assert.equal(h.supervisor.currentHost(), null);
  assert.equal(h.events.some(event => event.type === 'host-ready'), false);
  assert.deepEqual(fs.readdirSync(path.join(h.root, 'markers')), []);
});

test('supervisor boots a minimal Host child through the bootstrap handshake and stops it on dispose', { skip: needsObserver, timeout: 120_000 }, async (context) => {
  const h = startSupervised(context);
  const host = await h.supervisor.startInitialHost();
  const marker = h.marker(host.instanceId);
  const endpoint = readHostEndpoint(h.profileDir);
  const status = await readHostProcessStatus(h.profileDir);
  assert.deepEqual(
    {
      supervised: marker.supervised,
      maintenanceControl: marker.maintenanceControl,
      observer: typeof marker.observerId === 'string' && marker.observerId.length > 0,
      instance: marker.instanceId === host.instanceId && endpoint?.instanceId === host.instanceId,
      pid: marker.pid === host.pid && status.pid === host.pid,
      running: status.running,
      generation: host.generation,
      bound: marker.boundReceipts,
      ready: h.events.some(event => event.type === 'host-ready'),
    },
    { supervised: true, maintenanceControl: true, observer: true, instance: true, pid: true, running: true, generation: 1, bound: [], ready: true },
  );
  assert.equal((await call({ ...marker, controlToken: 'invalid' }, 'accepting')).status, 403);
  assert.deepEqual(await call(marker, 'unknown'), { status: 404, body: { error: 'not_found' } });
  assert.deepEqual(await call(marker, 'accepting'), { status: 200, body: { closed: false, accepting: true } });
  await h.dispose();
  assert.equal(alive(host.pid), false);
});

test('a real workspace receipt hands over through a supervised restart: replaced journal and timed-out drain refuse, retry succeeds, successor retires the move and old tickets stay dead', { skip: needsObserver, timeout: 180_000 }, async (context) => {
  const h = startSupervised(context);
  const first = await h.supervisor.startInitialHost();
  const gen1 = h.marker(first.instanceId);
  const source = path.join(ownerScopedPath(h.profileDir, OWNER_ID), 'bots', 'bot-a', 'workspace');
  fs.mkdirSync(source, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(source, 'note.txt'), 'kept across handover');
  const destinations = path.join(h.root, 'destinations');
  fs.mkdirSync(destinations, { recursive: true, mode: 0o700 });

  const replaced = await call(gen1, 'schedule', { botId: 'bot-a', target: path.join(destinations, 'ws-a-1') });
  assert.equal(replaced.status, 200, JSON.stringify(replaced));
  assert.equal((await call(gen1, 'cancel', { botId: 'bot-a' })).status, 200);
  const current = await call(gen1, 'schedule', { botId: 'bot-a', target: path.join(destinations, 'ws-a-2') });
  assert.equal(current.status, 200, JSON.stringify(current));
  const replacedId = String(replaced.body.receiptId);
  const currentId = String(current.body.receiptId);
  assert.notEqual(replacedId, currentId);

  const stale = await call(gen1, 'restart', { receiptId: replacedId });
  await call(gen1, 'busy', { count: 1, timeScale: 50 });
  const busySince = performance.now();
  const timedOut = await call(gen1, 'restart', { receiptId: currentId });
  const busyWaitMs = performance.now() - busySince;
  await call(gen1, 'busy', { count: 0, timeScale: 1 });
  assert.deepEqual(
    {
      stale: stale.status,
      timedOut: timedOut.status,
      waitedForScaledDrainDeadline: busyWaitMs >= 15_000 / 50,
      alive: alive(first.pid),
      active: h.supervisor.currentHost()?.instanceId,
      prepared: h.events.filter(event => event.type === 'restart-prepared').length,
    },
    { stale: 409, timedOut: 409, waitedForScaledDrainDeadline: true, alive: true, active: first.instanceId, prepared: 0 },
  );

  const accepted = await call(gen1, 'restart', { receiptId: currentId });
  assert.equal(accepted.status, 200, JSON.stringify(accepted));
  const outcome = await h.supervisor.waitForRestart();
  assert.ok(outcome?.ok, JSON.stringify(outcome));
  const gen2 = h.marker(outcome.instanceId);
  const moved = await call(gen2, 'status', { botId: 'bot-a' });
  const oldTickets = h.tickets(first.instanceId).filter(item => item.receiptId === currentId);
  assert.equal(oldTickets.length, 1);
  const replayed = await call(gen2, 'replayCommit', { receiptId: currentId, ticket: oldTickets[0]!.ticket });
  const replayedOnHost = await pinMaintenanceControl(h.profileDir, gen2.instanceId)({
    action: 'commit', receiptId: currentId, ticket: oldTickets[0]!.ticket,
  }).then(() => 'accepted', () => 'refused');
  assert.deepEqual(
    {
      predecessorExited: alive(first.pid),
      successor: outcome.instanceId !== first.instanceId,
      bound: gen2.boundReceipts,
      recovery: gen2.recovery,
      phase: moved.body.phase,
      currentTarget: moved.body.currentTarget,
      contents: fs.readFileSync(path.join(destinations, 'ws-a-2', 'note.txt'), 'utf8'),
      neverMovedToReplaced: fs.existsSync(path.join(destinations, 'ws-a-1')),
      replayed: replayed.status,
      replayedOnHost,
      successorAlive: alive(gen2.pid),
      active: h.supervisor.currentHost()?.instanceId,
    },
    {
      predecessorExited: false,
      successor: true,
      bound: [currentId],
      recovery: { ok: true },
      phase: 'completed',
      currentTarget: path.join(destinations, 'ws-a-2'),
      contents: 'kept across handover',
      neverMovedToReplaced: false,
      replayed: 409,
      replayedOnHost: 'refused',
      successorAlive: true,
      active: outcome.instanceId,
    },
  );
});

test('a real supervisor never registers a workspace receipt under the database id and refuses a workspace stop while a database marker claims the same receipt', { skip: needsObserver, timeout: 180_000 }, async (context) => {
  const h = startSupervised(context);
  const first = await h.supervisor.startInitialHost();
  const gen1 = h.marker(first.instanceId);
  const reservedSource = path.join(ownerScopedPath(h.profileDir, OWNER_ID), 'bots', DB_SLIMMING_MAINTENANCE_BOT_ID, 'workspace');
  fs.mkdirSync(reservedSource, { recursive: true, mode: 0o700 });
  const reserved = await call(gen1, 'schedule', {
    botId: DB_SLIMMING_MAINTENANCE_BOT_ID,
    target: path.join(h.root, 'reserved-target'),
  });
  const reservedStatus = await call(gen1, 'status', { botId: DB_SLIMMING_MAINTENANCE_BOT_ID });
  assert.deepEqual(
    {
      refused: reserved.status !== 200,
      registered: h.events.filter(event => event.type === 'receipt-registered').length,
      phase: reservedStatus.body.phase,
    },
    { refused: true, registered: 0, phase: 'none' },
  );

  const receiptId = await scheduleMove(h, gen1, 'bot-d');
  writeDbSlimmingRequest(h.profileDir, {
    version: 1,
    id: receiptId,
    ownerId: OWNER_ID,
    createdAt: 2_000,
    scannedAt: 2_000,
    archivedBeforeMs: 1_000,
    archiveAgeMonths: 3,
    deletedTaskCount: 0,
    archivedTaskCount: 0,
    messageCount: 0,
    beforeBytes: 8,
    backupEnabled: false,
    phase: 'scheduled',
  });
  const ambiguous = await call(gen1, 'restart', { receiptId });
  assert.deepEqual(
    {
      refused: ambiguous.status !== 200,
      alive: alive(first.pid),
      active: h.supervisor.currentHost()?.instanceId,
      inFlight: h.supervisor.isRestartInFlight(),
      phase: (await call(gen1, 'status', { botId: 'bot-d' })).body.phase,
    },
    { refused: true, alive: true, active: first.instanceId, inFlight: false, phase: 'pending' },
  );

  clearDbSlimmingRequest(h.profileDir);
  const retry = await call(gen1, 'restart', { receiptId });
  assert.equal(retry.status, 200, JSON.stringify(retry));
  const outcome = await h.supervisor.waitForRestart();
  assert.ok(outcome?.ok, JSON.stringify(outcome));
  const gen2 = h.marker(outcome.instanceId);
  assert.deepEqual(
    {
      predecessorAlive: alive(first.pid),
      bound: gen2.boundReceipts,
      recovery: gen2.recovery,
      phase: (await call(gen2, 'status', { botId: 'bot-d' })).body.phase,
      prepared: h.events.filter(event => event.type === 'restart-prepared').length,
    },
    { predecessorAlive: false, bound: [receiptId], recovery: { ok: true }, phase: 'completed', prepared: 1 },
  );
});

async function scheduleMove(h: ReturnType<typeof startSupervised>, marker: ChildMarker, botId: string): Promise<string> {
  const source = path.join(ownerScopedPath(h.profileDir, OWNER_ID), 'bots', botId, 'workspace');
  fs.mkdirSync(source, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(source, 'note.txt'), botId);
  const destinations = path.join(h.root, 'destinations');
  fs.mkdirSync(destinations, { recursive: true, mode: 0o700 });
  const scheduled = await call(marker, 'schedule', { botId, target: path.join(destinations, botId) });
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled));
  return String(scheduled.body.receiptId);
}

test('a manual restart neither overtakes an in-flight prepare nor drops a prepared ticket', { skip: needsObserver, timeout: 180_000 }, async (context) => {
  const h = startSupervised(context);
  const first = await h.supervisor.startInitialHost();
  const gen1 = h.marker(first.instanceId);
  const receiptId = await scheduleMove(h, gen1, 'bot-c');

  await call(gen1, 'busy', { count: 1, timeScale: 1 });
  const preparing = h.nextEvent('restart-preparing');
  const prepare = call(gen1, 'prepare', { receiptId });
  await preparing;
  const duringPrepare = await h.supervisor.restartCurrentHost().then(() => 'restarted', (error: Error) => error.message);
  const inFlightDuringPrepare = h.supervisor.isRestartInFlight();
  await call(gen1, 'busy', { count: 0, timeScale: 1 });
  const prepared = await prepare;
  const whilePrepared = await h.supervisor.restartCurrentHost().then(() => 'restarted', (error: Error) => error.message);
  assert.deepEqual(
    {
      duringPrepare,
      inFlightDuringPrepare,
      prepared: prepared.status === 200 && prepared.body.prepared,
      whilePrepared,
      alive: alive(first.pid),
      active: h.supervisor.currentHost()?.instanceId,
      stillPrepared: h.supervisor.isRestartInFlight(),
    },
    {
      duringPrepare: 'Maintenance restart already prepared',
      inFlightDuringPrepare: true,
      prepared: true,
      whilePrepared: 'Maintenance restart already prepared',
      alive: true,
      active: first.instanceId,
      stillPrepared: true,
    },
  );

  assert.equal((await call(gen1, 'commit')).status, 200);
  const outcome = await h.supervisor.waitForRestart();
  assert.ok(outcome?.ok, JSON.stringify(outcome));
  const gen2 = h.marker(outcome.instanceId);
  assert.deepEqual(
    { predecessorAlive: alive(first.pid), bound: gen2.boundReceipts, recovery: gen2.recovery, phase: (await call(gen2, 'status', { botId: 'bot-c' })).body.phase },
    { predecessorAlive: false, bound: [receiptId], recovery: { ok: true }, phase: 'completed' },
  );
});

test('losing continuous observation after prepare refuses the commit before any stop, revokes the ticket and reopens the Host', { skip: needsObserver, timeout: 180_000 }, async (context) => {
  const h = startSupervised(context, { captureObserved: true });
  const first = await h.supervisor.startInitialHost();
  const gen1 = h.marker(first.instanceId);
  const receiptId = await scheduleMove(h, gen1, 'bot-d');
  const prepared = await call(gen1, 'prepare', { receiptId });
  assert.equal(prepared.status, 200, JSON.stringify(prepared));
  const closedWhilePrepared = (await call(gen1, 'accepting')).body;

  const lost = h.nextEvent('observation-lost');
  h.observed[0]!.killHelper('SIGKILL');
  await lost;
  const settled = h.supervisor.waitForRestart();
  assert.equal((await call(gen1, 'commit')).status, 200);
  const outcome = await settled;
  const survived = { alive: alive(first.pid), active: h.supervisor.currentHost()?.instanceId, outcome };
  assert.deepEqual(
    survived,
    {
      alive: true,
      active: first.instanceId,
      outcome: { ok: false, error: 'Continuous process-tree observation lost before commit' },
    },
  );

  const ticket = h.tickets(first.instanceId).filter(item => item.receiptId === receiptId).at(-1)!.ticket;
  const replayed = await call(gen1, 'replayCommit', { receiptId, ticket });
  const replayedOnHost = await pinMaintenanceControl(h.profileDir, first.instanceId)({
    action: 'commit', receiptId, ticket,
  }).then(() => 'accepted', () => 'refused');
  const reprepare = await call(gen1, 'prepare', { receiptId });
  assert.deepEqual(
    {
      closedWhilePrepared,
      accepting: (await call(gen1, 'accepting')).body,
      replayed: replayed.status,
      replayedOnHost,
      reprepare: reprepare.status,
      inFlight: h.supervisor.isRestartInFlight(),
      refused: h.events.some(event => event.type === 'restart-refused' && event.reason === 'observation_lost'),
      stopped: h.events.some(event => event.type === 'restart-failed'),
      alive: alive(first.pid),
    },
    {
      closedWhilePrepared: { closed: true, accepting: false },
      accepting: { closed: false, accepting: true },
      replayed: 409,
      replayedOnHost: 'refused',
      reprepare: 409,
      inFlight: false,
      refused: true,
      stopped: false,
      alive: true,
    },
  );
});

test('a prepared ticket that is never committed expires and one whose Host exits is released, so the supervisor never stays stuck', { skip: needsObserver, timeout: 180_000 }, async (context) => {
  const h = startSupervised(context, { preparedRestartTtlMs: 1_500 });
  const first = await h.supervisor.startInitialHost();
  const gen1 = h.marker(first.instanceId);
  const stale = await scheduleMove(h, gen1, 'bot-e');
  assert.equal((await call(gen1, 'prepare', { receiptId: stale })).status, 200);
  const expired = h.nextEvent('restart-prepare-expired');
  const abandoned = h.supervisor.waitForRestart();
  await expired;
  assert.deepEqual(
    { outcome: await abandoned, inFlight: h.supervisor.isRestartInFlight(), accepting: (await call(gen1, 'accepting')).body },
    { outcome: null, inFlight: false, accepting: { closed: false, accepting: true } },
  );
  const manual = await h.supervisor.restartCurrentHost();
  assert.ok(manual.ok, JSON.stringify(manual));

  const gen2 = h.marker(manual.instanceId);
  const pending = await scheduleMove(h, gen2, 'bot-f');
  assert.equal((await call(gen2, 'prepare', { receiptId: pending })).status, 200);
  const released = h.supervisor.waitForRestart();
  await requestHostStop(h.profileDir);
  assert.deepEqual(
    { outcome: await released, inFlight: h.supervisor.isRestartInFlight(), expiredAgain: h.events.filter(event => event.type === 'restart-prepare-expired').length },
    { outcome: null, inFlight: false, expiredAgain: 1 },
  );
});

test('a Host whose identity cannot be confirmed after observed spawn is abandoned through its release channel, never signalled by PID', { skip: posixFixture, timeout: 60_000 }, async (context) => {
  const nonce = 'identity-missing';
  const probe = await watchReleaseProbe();
  context.after(() => probe.close());
  const h = startSupervised(context, {
    treeObserver: root => createHelperBinaryTreeObserver(writeFakeTreeObserverHelper(root), 'external-helper'),
    args: ['--import', 'tsx', probeEntry],
    env: { FAKE_MODE: 'wrong-pid', CINDY_TEST_RELEASE_PROBE_NONCE: nonce, CINDY_TEST_RELEASE_PROBE_PORT: probe.port },
  });
  const probeDir = path.join(h.root, 'markers');
  const failure = await h.supervisor.startInitialHost().then(() => null, (error: Error) => error.message);
  const exited = await probe.exited(probeDir, 15_000);
  assert.deepEqual(
    { failure, exited, active: h.supervisor.activeProcess() },
    { failure: 'Supervised Host process identity unavailable', exited: { nonce, exit: { code: 1 } }, active: null },
  );
});

test('supervisor launches a successor when a newer unrelated process reuses a dead launch claim pid', { skip: posixFixture, timeout: 60_000 }, async (context) => {
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
  context.after(() => {
    if (unrelated.exitCode === null && !unrelated.signalCode) unrelated.kill('SIGKILL');
  });
  assert.ok(unrelated.pid);
  const h = startSupervised(context);
  fs.writeFileSync(
    path.join(h.profileDir, 'host-maintenance-launch.json'),
    JSON.stringify({ instanceId: 'dead-prior-instance', pid: unrelated.pid, startedAtMs: Date.now() - 60_000 }),
    { mode: 0o600 },
  );
  const host1 = await h.supervisor.startInitialHost();
  assert.notEqual(host1.instanceId, 'dead-prior-instance');
  assert.notEqual(host1.pid, unrelated.pid);
  assert.doesNotThrow(() => process.kill(unrelated.pid!, 0));
});

test('an unsupervised Host refuses workspace receipt registration and supervised restart without exposing maintenance control', async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-maint-unsupervised-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const idle = () => 0;
  const bootstrap = await bootHostMaintenanceRuntime({});
  const runtime = assembleHostMaintenanceRuntime({
    bootstrap,
    profileDir: root,
    drain: createMaintenanceDrain({
      turn: idle, 'queue-write': idle, interaction: idle, scheduler: idle, terminal: idle, background: idle,
      pi: idle, collaboration: idle, ghost: idle, slot: idle, remote: idle,
    }, () => {}),
    readOwnerStamp: () => ({ dataOwnerId: OWNER_ID, ownerGeneration: 1 }),
    isCurrentOwner: () => true,
    stopThisInstance: () => assert.fail('unsupervised Host must not stop itself'),
  });
  t.after(() => runtime.dispose());

  const receipt = { id: 'r-1', botId: 'bot-1', processToken: 'maintenance-v1:token' } as Parameters<typeof runtime.bridge.registerWorkspaceReceipt>[2];
  const outcomes = await Promise.allSettled([
    runtime.bridge.registerWorkspaceReceipt(OWNER_ID, 1, receipt),
    runtime.bridge.prepareSupervisedRestart('r-1'),
  ]);
  assert.deepEqual(
    { supervised: runtime.bridge.isSupervised(), hooks: Object.keys(runtime.serverHooks()), outcomes: outcomes.map(o => o.status) },
    { supervised: false, hooks: [], outcomes: ['rejected', 'rejected'] },
  );
});
