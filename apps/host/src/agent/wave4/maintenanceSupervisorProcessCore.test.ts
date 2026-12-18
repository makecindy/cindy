import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { assembleHostMaintenanceRuntime, bootHostMaintenanceRuntime } from '../../assembly/host-maintenance-runtime.js';
import { pinMaintenanceControl, readHostEndpoint, readHostProcessStatus } from '../../control.mjs';
import { createMaintenanceDrain } from '../../maintenance-drain.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { createHostMaintenanceSupervisor } from './maintenanceSupervisorProcessCore.js';
import { HOST_TREE_OBSERVER_BIN_ENV } from './maintenanceTreeObserverCore.js';
import { treeObserverTargetSupported } from './maintenanceTreeObserverExecutableCore.js';

const nativeObserver = treeObserverTargetSupported({ platform: process.platform, arch: process.arch });
const needsObserver = !nativeObserver && 'requires native process-tree observation';
const hostDir = fileURLToPath(new URL('../../../', import.meta.url));
const childEntry = fileURLToPath(new URL('../../test-support/supervised-maintenance-child.ts', import.meta.url));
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

function startSupervised(context: TestContext, options: { allowDevCompilerFallback?: boolean } = {}) {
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
  const supervisor = createHostMaintenanceSupervisor({
    ...options,
    profileDir,
    ownerId: OWNER_ID,
    args: [
      '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
      ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', slowFsLoader] : []),
      childEntry,
    ],
    cwd: hostDir,
    env: {
      ...env,
      CINDY_HOST_DATA_DIR: profileDir,
      CINDY_HOST_OWNER: OWNER_ID,
      CINDY_TEST_SUPERVISED_CHILD_DIR: markerDir,
    },
    timeoutMs: 60_000,
    onEvent: event => { events.push(event); },
  });
  let disposed = false;
  t.after(async () => { if (!disposed) await supervisor.dispose(); });
  return {
    root,
    profileDir,
    supervisor,
    events,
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
