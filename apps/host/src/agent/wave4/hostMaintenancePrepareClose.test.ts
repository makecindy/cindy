import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { openMaintenanceDirectory } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import { createEventHub } from '../../events.mjs';
import { MAINTENANCE_PREPARE_TIMEOUT_MS, pinMaintenanceControl, publishHostEndpoint } from '../../control.mjs';
import { createMaintenanceDrain, type MaintenanceActivity } from '../../maintenance-drain.js';
import {
  createMaintenanceEvidenceStore,
  type MaintenanceGeneration,
  type MaintenanceMachine,
} from '../../maintenance-exit-proof.js';
import type { MaintenanceTarget } from '../../maintenance-restart.js';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import {
  createHostMaintenanceBridge,
  type SupervisedHostMaintenanceSession,
} from './hostMaintenanceBootstrapCore.js';

const TOKEN = 'test-maint-prepare-close-token-0123456789';
const OWNER_ID = 'local-v1';

function createIdleActivity(overrides: Partial<MaintenanceActivity> = {}): MaintenanceActivity {
  return {
    turn: () => 0,
    'queue-write': () => 0,
    interaction: () => 0,
    scheduler: () => 0,
    terminal: () => 0,
    background: () => 0,
    pi: () => 0,
    collaboration: () => 0,
    ghost: () => 0,
    slot: () => 0,
    remote: () => 0,
    ...overrides,
  };
}

function createFakeClock() {
  let now = 1_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; cb: () => void }>();
  return {
    now: () => now,
    schedule(cb: () => void, ms: number) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, ms), cb });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clear(handle: ReturnType<typeof setTimeout>) {
      timers.delete(handle as unknown as number);
    },
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        let earliestId: number | undefined;
        let earliestAt = Infinity;
        for (const [id, entry] of timers) {
          if (entry.at <= target && entry.at < earliestAt) {
            earliestAt = entry.at;
            earliestId = id;
          }
        }
        if (earliestId === undefined) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        now = entry.at;
        entry.cb();
      }
      now = target;
    },
  };
}

async function createBridgeHarness(options: {
  t: ReturnType<typeof lifoCleanup>;
  busyRef: { count: number };
  drainClock?: ReturnType<typeof createFakeClock>;
  onRequirePending?: () => Promise<void>;
  isCurrentOwner?: () => boolean;
  generation?: () => number;
}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-maint-prepare-close-')));
  options.t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileDir = path.join(root, 'profile');
  const evidenceDir = path.join(root, 'evidence');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(ownerScopedPath(profileDir, OWNER_ID), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(profileDir, 'host-api-token'), TOKEN, { mode: 0o600 });

  const instanceId = randomUUID();
  const observerId = randomUUID();
  const registrarToken = `reg-${randomUUID()}`;
  const machine: MaintenanceMachine = {
    bootId: `boot-${randomUUID()}`,
    machineId: `machine-${randomUUID()}`,
  };
  const baseStore = createMaintenanceEvidenceStore(evidenceDir, async () => {
    const st = await fs.promises.lstat(evidenceDir, { bigint: true });
    if (!st.isDirectory()) throw new Error('Evidence dir missing');
  });
  const store = options.onRequirePending
    ? {
        ...baseStore,
        async requirePending(stamp: MaintenanceGeneration, target: MaintenanceTarget) {
          await options.onRequirePending!();
          return baseStore.requirePending(stamp, target);
        },
      }
    : baseStore;
  const host = {
    instanceId,
    pid: process.pid,
    startedAtMs: Date.now(),
    executablePath: process.execPath,
  };
  const profileHandle = openMaintenanceDirectory(profileDir);
  const profileIdentity = profileHandle.identity;
  profileHandle.close();

  let stops = 0;
  let wakes = 0;
  const drain = createMaintenanceDrain(
    createIdleActivity({ terminal: () => options.busyRef.count }),
    () => { wakes += 1; },
    options.drainClock,
  );

  const receipts = new Map<string, { target: MaintenanceTarget; stamp: MaintenanceGeneration }>();

  const supervised: SupervisedHostMaintenanceSession = {
    instanceId,
    observerId,
    evidenceDir,
    registrarToken,
    boundRegistrarTokens: {},
    store,
    machine,
    boundReceipts: [],
    async registerReceipt(input) {
      const target: MaintenanceTarget = {
        ownerGeneration: input.ownerGeneration,
        host,
        receipt: {
          profileIdentity: input.profileIdentity,
          receiptId: input.receiptId,
          botId: input.botId,
          ownerId: input.ownerId,
          registrar: host,
        },
      };
      const stamp = await store.register(target, machine, observerId, input.registrarToken);
      receipts.set(input.receiptId, { target, stamp });
      return { target, stamp };
    },
    async discardReceipt(receiptId) {
      const entry = receipts.get(receiptId);
      if (!entry) return false;
      const forgotten = await store.discardUnpublished(entry.stamp, () => true);
      if (forgotten) receipts.delete(receiptId);
      return forgotten;
    },
    async prepareRestart() {
      return { ticket: `sup-${randomUUID()}` };
    },
    async cancelRestart() {},
    async commitRestart() {},
  };

  const bridge = createHostMaintenanceBridge({
    instanceId,
    profileDir,
    drain,
    supervised,
    readOwnerStamp: () => ({ dataOwnerId: OWNER_ID, ownerGeneration: options.generation?.() ?? 1 }),
    isCurrentOwner: options.isCurrentOwner ?? (() => true),
    stopThisInstance: () => { stops += 1; },
  });
  options.t.after(() => bridge.dispose());

  const server = createHostServer({
    token: TOKEN,
    instanceId,
    events: createEventHub(),
    probe: () => ({ status: 'ok', service: 'cindy-host', instanceId }),
    readOwnerStamp: () => ({ dataOwnerId: OWNER_ID, ownerGeneration: options.generation?.() ?? 1 }),
    maintenanceControl: bridge.maintenanceControl,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  options.t.after(() => server.stopAccepting());
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  publishHostEndpoint(profileDir, baseUrl, instanceId, process.pid);

  async function seedPendingWorkspace(botId: string) {
    const receiptId = randomUUID();
    const processToken = `maintenance-v1:${randomUUID()}`;
    const ownerRoot = ownerScopedPath(profileDir, OWNER_ID);
    const sourceDir = path.join(ownerRoot, 'bots', botId, 'workspace');
    const targetParent = path.join(root, `dst-parent-${botId}`);
    fs.mkdirSync(sourceDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
    const sourcePin = openMaintenanceDirectory(sourceDir);
    const sourceIdentity = sourcePin.identity;
    sourcePin.close();
    const parentPin = openMaintenanceDirectory(targetParent);
    const parentIdentity = parentPin.identity;
    parentPin.close();
    const migrationsDir = path.join(ownerRoot, 'workspace-migrations');
    fs.mkdirSync(migrationsDir, { recursive: true, mode: 0o700 });
    const journalName = `${createHash('sha256').update(botId).digest('hex')}.json`;
    fs.writeFileSync(
      path.join(migrationsDir, journalName),
      JSON.stringify({
        version: 1,
        id: receiptId,
        botId,
        target: path.join(targetParent, botId),
        parentIdentity,
        sourceIdentity,
        processToken,
        pid: process.pid,
        phase: 'pending',
      }),
    );
    await bridge.registerWorkspaceReceipt(OWNER_ID, options.generation?.() ?? 1, {
      id: receiptId,
      botId,
      processToken,
    } as Parameters<typeof bridge.registerWorkspaceReceipt>[2]);
    return { receiptId, botId };
  }

  async function postControl(body: Record<string, unknown>, signal?: AbortSignal) {
    const response = await fetch(`${baseUrl}/control/maintenance-restart`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-cindy-host-instance': instanceId,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });
    const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: response.status, body: parsed };
  }

  return {
    root,
    profileDir,
    profileIdentity,
    instanceId,
    observerId,
    baseUrl,
    store,
    drain,
    bridge,
    supervised,
    seedPendingWorkspace,
    postControl,
    get stops() { return stops; },
    get wakes() { return wakes; },
  };
}

async function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for condition');
}

test('pinMaintenanceControl raises timeout budget only for prepare while keeping non-prepare control requests on the 5s default', async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-maint-timeout-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'host-api-token'), TOKEN, { mode: 0o600 });

  const clock = createFakeClock();
  context.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController();
    clock.schedule(
      () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      ms,
    );
    return controller.signal;
  });

  const instanceId = randomUUID();
  let arrived = Promise.withResolvers<() => void>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { action?: string };
      arrived.resolve(() => {
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, action: parsed.action }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  publishHostEndpoint(root, `http://127.0.0.1:${addr.port}`, instanceId, process.pid);

  const defaultControl = pinMaintenanceControl(root, instanceId);
  const isTimeout = (error: unknown) => {
    const name = error instanceof Error ? error.name : '';
    return name === 'TimeoutError' || name === 'AbortError';
  };
  const sendAfter = async (body: Record<string, unknown>, elapsedMs: number) => {
    arrived = Promise.withResolvers<() => void>();
    const pending = defaultControl(body);
    const respond = await arrived.promise;
    clock.advance(elapsedMs);
    return { pending, respond };
  };

  const prepareOver5s = await sendAfter({ action: 'prepare', receiptId: randomUUID() }, 5_300);
  prepareOver5s.respond();
  const prepared = await prepareOver5s.pending;
  assert.equal(prepared.ok, true);
  assert.equal(prepared.action, 'prepare');

  const prepareOverBudget = await sendAfter(
    { action: 'prepare', receiptId: randomUUID() },
    MAINTENANCE_PREPARE_TIMEOUT_MS + 1,
  );
  await assert.rejects(prepareOverBudget.pending, isTimeout);

  const commitOver5s = await sendAfter({ action: 'commit', receiptId: randomUUID(), ticket: 't-1' }, 5_300);
  await assert.rejects(commitOver5s.pending, isTimeout);

  const cancelOver5s = await sendAfter({ action: 'cancel', receiptId: randomUUID(), ticket: 't-1' }, 5_300);
  await assert.rejects(cancelOver5s.pending, isTimeout);
});

test('real HTTP disconnect cancels undelivered prepare immediately for retry, while finished prepare stays committable once and wrong-ticket cancel/commit never drops active drain', async (context) => {
  const t = lifoCleanup(context);
  const busyRef = { count: 1 };
  const h = await createBridgeHarness({ t, busyRef });
  const { receiptId } = await h.seedPendingWorkspace('bot-disconnect-retry');
  const competing = await h.seedPendingWorkspace('bot-disconnect-competing');

  const abort1 = new AbortController();
  const disconnectedPrepare = h.postControl({ action: 'prepare', receiptId }, abort1.signal);
  await until(() => h.drain.closed);

  abort1.abort();
  await assert.rejects(disconnectedPrepare);
  await until(() => !h.drain.closed, 2_000);
  assert.equal(h.drain.closed, false);
  assert.deepEqual(
    (await h.store.listObserverReceipts(h.observerId)).map((entry) => entry.receiptId).sort(),
    [receiptId, competing.receiptId].sort(),
  );

  busyRef.count = 0;
  const retriedPrepare = await h.postControl({ action: 'prepare', receiptId });
  assert.equal(retriedPrepare.status, 200, JSON.stringify(retriedPrepare));
  const ticket = retriedPrepare.body?.ticket;
  assert.equal(typeof ticket, 'string');
  assert.equal(h.drain.closed, true);

  const statusAfterFinish = await h.postControl({ action: 'status', receiptId, ticket });
  assert.equal(statusAfterFinish.status, 200, JSON.stringify(statusAfterFinish));
  assert.equal(statusAfterFinish.body?.phase, 'draining');
  assert.equal(h.drain.closed, true);

  const wrongCancel = await h.postControl({ action: 'cancel', receiptId, ticket: 'wrong-ticket' });
  assert.equal(wrongCancel.status, 409);
  assert.equal(h.drain.closed, true);

  const wrongCommit = await h.postControl({ action: 'commit', receiptId, ticket: 'wrong-ticket' });
  assert.equal(wrongCommit.status, 409);
  assert.equal(h.drain.closed, true);
  assert.equal(h.stops, 0);

  const concurrentPrepare = await h.postControl({ action: 'prepare', receiptId });
  assert.equal(concurrentPrepare.status, 409);
  assert.equal(h.drain.closed, true);

  const competingPrepare = await h.postControl({ action: 'prepare', receiptId: competing.receiptId });
  assert.equal(competingPrepare.status, 409);
  assert.equal(h.drain.closed, true);

  const committed = await h.postControl({ action: 'commit', receiptId, ticket });
  assert.equal(committed.status, 202, JSON.stringify(committed));
  await until(() => h.stops === 1);
  assert.equal(h.stops, 1);

  const secondCommit = await h.postControl({ action: 'commit', receiptId, ticket });
  assert.equal(secondCommit.status, 409);
  assert.equal(h.stops, 1);
  assert.deepEqual(
    (await h.store.listObserverReceipts(h.observerId)).map((entry) => entry.receiptId).sort(),
    [receiptId, competing.receiptId].sort(),
  );
});

test('busy refusal preserves original receipt and leaves drain open; early close after rawControl ticket cancels undelivered ticket for immediate retry', async (context) => {
  const t = lifoCleanup(context);
  const clock = createFakeClock();
  const busyRef = { count: 1 };
  const h = await createBridgeHarness({ t, busyRef, drainClock: clock });
  const { receiptId } = await h.seedPendingWorkspace('bot-busy-and-undelivered');

  const busyPreparePromise = h.postControl({ action: 'prepare', receiptId });
  await until(() => h.drain.closed);
  clock.advance(15_000);
  const busyPrepare = await busyPreparePromise;
  assert.equal(busyPrepare.status, 409);
  assert.equal(h.drain.closed, false);
  assert.equal((await h.store.listObserverReceipts(h.observerId)).length, 1);

  busyRef.count = 0;
  const listeners = new Map<string, Set<() => void>>([
    ['close', new Set()],
    ['finish', new Set()],
  ]);
  const mockResponse = {
    destroyed: false,
    writableFinished: false,
    once(event: 'close' | 'finish', cb: () => void) {
      listeners.get(event)?.add(cb);
    },
    off(event: 'close' | 'finish', cb: () => void) {
      listeners.get(event)?.delete(cb);
    },
    emit(event: 'close' | 'finish') {
      if (event === 'finish') this.writableFinished = true;
      for (const cb of [...(listeners.get(event) ?? [])]) {
        listeners.get(event)?.delete(cb);
        cb();
      }
    },
  };

  const undelivered = await h.bridge.maintenanceControl!(
    { action: 'prepare', receiptId },
    h.instanceId,
    mockResponse,
    () => true,
    () => {},
  );
  assert.equal(undelivered?.status, 200);
  const droppedTicket = (undelivered?.body as { ticket?: string } | undefined)?.ticket;
  assert.equal(typeof droppedTicket, 'string');
  assert.equal(h.drain.closed, true);

  mockResponse.destroyed = true;
  mockResponse.emit('close');
  await until(() => !h.drain.closed, 2_000);
  assert.equal(h.drain.closed, false);

  const staleCommit = await h.postControl({ action: 'commit', receiptId, ticket: droppedTicket });
  assert.equal(staleCommit.status, 409);
  assert.equal(h.stops, 0);

  const freshPrepare = await h.postControl({ action: 'prepare', receiptId });
  assert.equal(freshPrepare.status, 200, JSON.stringify(freshPrepare));
  const freshTicket = freshPrepare.body?.ticket;
  assert.equal(typeof freshTicket, 'string');
  assert.notEqual(freshTicket, droppedTicket);

  const commitFresh = await h.postControl({ action: 'commit', receiptId, ticket: freshTicket });
  assert.equal(commitFresh.status, 202);
  await until(() => h.stops === 1);
  assert.equal(h.stops, 1);
});

test('timeout retry via pinMaintenanceControl cancels timed-out prepare and concurrent duplicate commit preserves single-stop semantics', async (context) => {
  const t = lifoCleanup(context);
  const busyRef = { count: 1 };
  const h = await createBridgeHarness({ t, busyRef });
  const { receiptId } = await h.seedPendingWorkspace('bot-timeout-retry-single-stop');

  const shortPrepareControl = pinMaintenanceControl(h.profileDir, h.instanceId, { prepareTimeoutMs: 120 });
  await assert.rejects(
    shortPrepareControl({ action: 'prepare', receiptId }),
    (error: unknown) => {
      const name = error instanceof Error ? error.name : '';
      return name === 'TimeoutError' || name === 'AbortError';
    },
  );
  await until(() => !h.drain.closed, 2_000);
  assert.equal(h.drain.closed, false);

  busyRef.count = 0;
  const standardControl = pinMaintenanceControl(h.profileDir, h.instanceId);
  const retried = (await standardControl({ action: 'prepare', receiptId })) as { ticket?: string };
  assert.equal(typeof retried.ticket, 'string');
  assert.equal(h.drain.closed, true);

  const [c1, c2] = await Promise.all([
    h.postControl({ action: 'commit', receiptId, ticket: retried.ticket }),
    h.postControl({ action: 'commit', receiptId, ticket: retried.ticket }),
  ]);
  const statuses = [c1.status, c2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [202, 409]);
  await until(() => h.stops === 1);
  assert.equal(h.stops, 1);
  assert.equal((await h.store.listObserverReceipts(h.observerId)).length, 1);
});

test('late settling disconnected prepare never releases a newer prepare drain or cancels the newer ticket', async (context) => {
  const t = lifoCleanup(context);
  const busyRef = { count: 0 };
  let callIndex = 0;
  const firstEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const h = await createBridgeHarness({
    t,
    busyRef,
    async onRequirePending() {
      callIndex += 1;
      if (callIndex === 1) {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
    },
  });
  const { receiptId } = await h.seedPendingWorkspace('bot-late-stale-prepare');

  const staleListeners = new Map<string, Set<() => void>>([
    ['close', new Set()],
    ['finish', new Set()],
  ]);
  const staleResp = {
    destroyed: false,
    writableFinished: false,
    once(event: 'close' | 'finish', cb: () => void) {
      staleListeners.get(event)?.add(cb);
    },
    off(event: 'close' | 'finish', cb: () => void) {
      staleListeners.get(event)?.delete(cb);
    },
    emit(event: 'close' | 'finish') {
      if (event === 'finish') this.writableFinished = true;
      for (const cb of [...(staleListeners.get(event) ?? [])]) {
        staleListeners.get(event)?.delete(cb);
        cb();
      }
    },
  };

  const stalePromise = h.bridge.maintenanceControl!(
    { action: 'prepare', receiptId },
    h.instanceId,
    staleResp,
    () => true,
    () => {},
  );
  await firstEntered.promise;
  assert.equal(h.drain.closed, true);

  staleResp.destroyed = true;
  staleResp.emit('close');
  await until(() => !h.drain.closed, 2_000);

  const freshPrepare = await h.postControl({ action: 'prepare', receiptId });
  assert.equal(freshPrepare.status, 200, JSON.stringify(freshPrepare));
  const freshTicket = freshPrepare.body?.ticket;
  assert.equal(typeof freshTicket, 'string');
  assert.equal(h.drain.closed, true);

  releaseFirst.resolve();
  const staleResult = await stalePromise;
  assert.equal(staleResult, null);
  await new Promise<void>((resolve) => setImmediate(resolve));

  const liveStatus = await h.postControl({ action: 'status', receiptId, ticket: freshTicket });
  assert.equal(liveStatus.status, 200, JSON.stringify(liveStatus));
  assert.equal(liveStatus.body?.phase, 'draining');
  assert.equal(h.drain.closed, true);
  const committed = await h.postControl({ action: 'commit', receiptId, ticket: freshTicket });
  assert.equal(committed.status, 202, JSON.stringify(committed));
  await until(() => h.stops === 1);
  assert.equal(h.stops, 1);
});

test('non-200 HTTP finish on control prepare releases drain and cancels undelivered ticket', async (context) => {
  const t = lifoCleanup(context);
  const busyRef = { count: 0 };
  const h = await createBridgeHarness({ t, busyRef });
  const { receiptId } = await h.seedPendingWorkspace('bot-non-200-finish');

  const listeners = new Map<string, Set<() => void>>([
    ['close', new Set()],
    ['finish', new Set()],
  ]);
  const overriddenResp = {
    destroyed: false,
    writableFinished: false,
    statusCode: 200,
    once(event: 'close' | 'finish', cb: () => void) {
      listeners.get(event)?.add(cb);
    },
    off(event: 'close' | 'finish', cb: () => void) {
      listeners.get(event)?.delete(cb);
    },
    emit(event: 'close' | 'finish') {
      if (event === 'finish') this.writableFinished = true;
      for (const cb of [...(listeners.get(event) ?? [])]) {
        listeners.get(event)?.delete(cb);
        cb();
      }
    },
  };

  const result = await h.bridge.maintenanceControl!(
    { action: 'prepare', receiptId },
    h.instanceId,
    overriddenResp,
    () => true,
    () => {},
  );
  assert.equal(result?.status, 200);
  const undeliveredTicket = (result?.body as { ticket?: string } | undefined)?.ticket;
  assert.equal(typeof undeliveredTicket, 'string');
  assert.equal(h.drain.closed, true);

  overriddenResp.statusCode = 409;
  overriddenResp.emit('finish');
  await until(() => !h.drain.closed, 2_000);
  assert.equal(h.drain.closed, false);

  const retry = await h.postControl({ action: 'prepare', receiptId });
  assert.equal(retry.status, 200, JSON.stringify(retry));
  assert.notEqual(retry.body?.ticket, undeliveredTicket);
});

for (const phase of ['prepare', 'commit'] as const) {
  test('a workspace receipt cannot stop a later account generation at ' + phase, async context => {
    let generation = 1;
    const h = await createBridgeHarness({ t: lifoCleanup(context), busyRef: { count: 0 }, generation: () => generation });
    const { receiptId } = await h.seedPendingWorkspace('bot-owner-epoch');
    if (phase === 'prepare') generation++;
    const prepared = await h.postControl({ action: 'prepare', receiptId });
    if (phase === 'commit') {
      assert.equal(prepared.status, 200);
      generation++;
    }
    const reply = prepared.status === 200
      ? await h.postControl({ action: 'commit', receiptId, ticket: prepared.body?.ticket })
      : prepared;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual({ prepare: prepared.status, last: reply.status, stops: h.stops, closed: h.drain.closed },
      { prepare: phase === 'prepare' ? 409 : 200, last: 409, stops: 0, closed: false });
    const next = await h.seedPendingWorkspace('bot-next-generation');
    const ready = await h.postControl({ action: 'prepare', receiptId: next.receiptId });
    assert.equal(ready.status, 200);
    if (phase === 'commit') {
      const replay = await h.postControl({ action: 'commit', receiptId, ticket: prepared.body?.ticket });
      assert.equal(replay.status, 409);
      assert.equal(h.drain.closed, true);
      assert.equal(h.stops, 0);
    }
    const accepted = await h.postControl({ action: 'commit', receiptId: next.receiptId, ticket: ready.body?.ticket });
    assert.equal(accepted.status, 202);
    await until(() => h.stops === 1);
  });
}

test('a new owner generation can prepare even if the prior ticket is abandoned', async context => {
  let generation = 1;
  const h = await createBridgeHarness({ t: lifoCleanup(context), busyRef: { count: 0 }, generation: () => generation });
  const first = await h.seedPendingWorkspace('bot-abandoned');
  const old = await h.postControl({ action: 'prepare', receiptId: first.receiptId });
  assert.equal(old.status, 200);
  generation++;
  const next = await h.seedPendingWorkspace('bot-live');
  const ready = await h.postControl({ action: 'prepare', receiptId: next.receiptId });
  assert.equal(ready.status, 200);
  const replay = await h.postControl({ action: 'commit', receiptId: first.receiptId, ticket: old.body?.ticket });
  assert.equal(replay.status, 409);
  assert.equal(h.stops, 0);
  const accepted = await h.postControl({ action: 'commit', receiptId: next.receiptId, ticket: ready.body?.ticket });
  assert.equal(accepted.status, 202);
  await until(() => h.stops === 1);
});

test('a late commit before the drain timer runs cannot strand a later restart', async context => {
  const clock = createFakeClock();
  let lag = 0;
  const h = await createBridgeHarness({
    t: lifoCleanup(context),
    busyRef: { count: 0 },
    drainClock: { ...clock, now: () => clock.now() + lag },
  });
  const { receiptId } = await h.seedPendingWorkspace('bot-expired');
  const prepared = await h.postControl({ action: 'prepare', receiptId });
  assert.equal(prepared.status, 200);
  lag = 15_001;
  const late = await h.postControl({ action: 'commit', receiptId, ticket: prepared.body?.ticket });
  assert.equal(late.status, 409);
  assert.equal(h.stops, 0);
  assert.equal(h.drain.closed, false);
  const next = await h.seedPendingWorkspace('bot-after-expiry');
  const retry = await h.postControl({ action: 'prepare', receiptId: next.receiptId });
  assert.equal(retry.status, 200, JSON.stringify(retry));
  const committed = await h.postControl({ action: 'commit', receiptId: next.receiptId, ticket: retry.body?.ticket });
  assert.equal(committed.status, 202);
  await until(() => h.stops === 1);
});

for (const when of ['prepare', 'commit'] as const) {
  test('a superseded workspace journal cannot authorize a stop at ' + when, async context => {
    const h = await createBridgeHarness({ t: lifoCleanup(context), busyRef: { count: 0 } });
    const first = await h.seedPendingWorkspace('same-bot');
    const before = when === 'commit' ? await h.postControl({ action: 'prepare', receiptId: first.receiptId }) : null;
    if (before) assert.equal(before.status, 200);
    const next = await h.seedPendingWorkspace(first.botId);
    assert.notEqual(first.receiptId, next.receiptId);
    const stale = await h.postControl({ action: when, receiptId: first.receiptId, ticket: before?.body?.ticket });
    assert.equal(stale.status, 409, JSON.stringify(stale));
    assert.equal(h.stops, 0);
    assert.equal(h.drain.closed, false);
    const ready = await h.postControl({ action: 'prepare', receiptId: next.receiptId });
    assert.equal(ready.status, 200, JSON.stringify(ready));
    const done = await h.postControl({ action: 'commit', receiptId: next.receiptId, ticket: ready.body?.ticket });
    assert.equal(done.status, 202);
    await until(() => h.stops === 1);
  });
}

test('replacing the journal during the stop evidence check invalidates the old ticket', async context => {
  let replace: (() => Promise<void>) | undefined;
  const h = await createBridgeHarness({
    t: lifoCleanup(context), busyRef: { count: 0 },
    async onRequirePending() { await replace?.(); },
  });
  const { botId, receiptId } = await h.seedPendingWorkspace('bot-reregistered');
  const prepared = await h.postControl({ action: 'prepare', receiptId });
  assert.equal(prepared.status, 200);
  let successor: string | undefined;
  replace = async () => {
    replace = undefined;
    successor = (await h.seedPendingWorkspace(botId)).receiptId;
  };
  const stale = await h.postControl({ action: 'commit', receiptId, ticket: prepared.body?.ticket });
  assert.equal(stale.status, 409);
  assert.equal(h.stops, 0);
  assert.equal(h.drain.closed, false);
  assert.ok(successor);
  const retry = await h.postControl({ action: 'prepare', receiptId: successor });
  assert.equal(retry.status, 200);
  const committed = await h.postControl({ action: 'commit', receiptId: successor, ticket: retry.body?.ticket });
  assert.equal(committed.status, 202);
  await until(() => h.stops === 1);
});
