import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { eq } from 'drizzle-orm';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { listInterruptedResumeCandidateRows } from '../../../desktop/src/main/localDb/interruptedResumeCandidates.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import {
  createStartupResumeCore, hostStartupResumePorts,
  type StartupResumeDispatcher, type StartupResumeOutcome, type StartupResumeReceipt,
} from './startupResumeCore.js';

const quiet = { info() {} };

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-resume-'));
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app'));
  const layout = hostRuntimeLayout();
  const clients: DbClient[] = [];
  const open = async (ownerId: string) => {
    const opened = await openOwnerDatabase({
      userDataDir: root, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
    });
    const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
    clearCurrentDbClient();
    setCurrentDbClient(client, ownerId);
    clients.push(client);
    return client;
  };
  t.after(async () => {
    clearCurrentDbClient();
    for (const client of clients) await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, open };
}

function seed(client: DbClient, id: string, startedAt: number, tool?: string) {
  client.drizzle.insert(sessions).values({
    id, source: 'desktop', status: 'active', title: id, workingDir: '/project',
    activeTurnStartedAt: startedAt, createdAt: 1, updatedAt: 1,
  }).run();
  client.drizzle.insert(messages).values({
    id: `${id}-user`, clientId: `${id}-user`, sessionId: id, role: 'user', content: JSON.stringify('go'), createdAt: startedAt,
  }).run();
  if (tool) {
    client.drizzle.insert(messages).values({
      id: `${id}-tool`, clientId: `${id}-tool`, sessionId: id, role: 'tool_use',
      content: JSON.stringify({ toolName: tool, input: {} }), createdAt: startedAt + 1,
    }).run();
  }
}

async function drain() {
  for (let round = 0; round < 5; round += 1) await new Promise<void>(resolve => setImmediate(resolve));
}

async function patchArrives(patches: Array<{ sessionId: string; patch: Record<string, unknown> }>, sessionId: string, patch: Record<string, unknown>) {
  const deadline = Date.now() + 2_000;
  while (!patches.some(event => event.sessionId === sessionId && isDeepStrictEqual(event.patch, patch))) {
    if (Date.now() > deadline) assert.fail(`missing session patch for ${sessionId}: ${JSON.stringify(patch)}`);
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
}

async function mainCandidates() {
  return (await listInterruptedResumeCandidateRows(() => false)).map(row => ({
    sessionId: row.sessionId, interruptedAt: row.interruptedAt, activity: row.lastToolUse?.toolName ?? null,
  }));
}

function manualTimers() {
  const due = new Set<{ fn: () => void; delayMs: number }>();
  return {
    setTimer: (fn: () => void, delayMs: number) => {
      const handle = { fn, delayMs };
      due.add(handle);
      return handle;
    },
    clearTimer: (handle: unknown) => { due.delete(handle as { fn: () => void; delayMs: number }); },
    flushStagger() {
      for (const handle of [...due]) {
        if (handle.delayMs >= 60_000) continue;
        due.delete(handle);
        handle.fn();
      }
    },
    pending(delayMs: number) {
      return [...due].filter(handle => handle.delayMs === delayMs).length;
    },
    flushDecisionTimeout() {
      for (const handle of [...due]) {
        if (handle.delayMs !== 60_000) continue;
        due.delete(handle);
        handle.fn();
      }
    },
    flushDispatchTimeouts() {
      for (const handle of [...due]) {
        if (handle.delayMs < 120_000) continue;
        due.delete(handle);
        handle.fn();
      }
    },
  };
}

function testDispatcher(store: Map<string, StartupResumeReceipt>) {
  const calls = { receipt: 0, probe: 0, resume: [] as string[], park: [] as string[], models: 0 };
  const control = {
    online: true,
    unreadable: new Set<string>(),
    ineligible: new Set<string>(),
    onReceipt: (_sessionId: string) => {},
    receiptGates: new Map<string, { reached: PromiseWithResolvers<void>; release: Promise<void> }>(),
    outcomes: new Map<string, StartupResumeOutcome | 'lost-reply'>(),
    probeGate: null as Promise<void> | null,
    resumeGate: null as { entered: PromiseWithResolvers<void>; release: Promise<void> } | null,
  };
  const settle = (sessionId: string, itemId: string, kind: StartupResumeReceipt['kind'], isCurrent: () => boolean) => {
    if (!isCurrent()) return 'superseded' as const;
    const outcome = control.outcomes.get(sessionId) ?? 'accepted';
    if (outcome === 'rejected' || outcome === 'superseded') return outcome;
    if (store.get(sessionId)?.id !== itemId) {
      store.set(sessionId, { kind, id: itemId });
      if (kind === 'queued') calls.models += 1;
    }
    if (outcome === 'lost-reply') throw new Error('reply lost after commit');
    return 'accepted' as const;
  };
  const dispatcher: StartupResumeDispatcher = {
    async receipt(sessionId) {
      calls.receipt += 1;
      if (control.unreadable.has(sessionId)) throw new Error('receipt store unavailable');
      const gate = control.receiptGates.get(sessionId);
      if (gate) {
        gate.reached.resolve();
        await gate.release;
      }
      control.onReceipt(sessionId);
      return store.get(sessionId) ?? null;
    },
    async isEligible(sessionId) { return !control.ineligible.has(sessionId); },
    async isStopped() { return false; },
    async probeConnectivity() {
      calls.probe += 1;
      await control.probeGate;
      return control.online;
    },
    async resume(sessionId, itemId, isCurrent) {
      calls.resume.push(`${sessionId}:${itemId}`);
      const gate = control.resumeGate;
      if (gate) {
        control.resumeGate = null;
        gate.entered.resolve();
        await gate.release;
      }
      return settle(sessionId, itemId, 'queued', isCurrent);
    },
    async park(sessionId, itemId, isCurrent) {
      calls.park.push(`${sessionId}:${itemId}`);
      return settle(sessionId, itemId, 'waiting', isCurrent);
    },
  };
  return { dispatcher, calls, control };
}

function harness(root: string, store: Map<string, StartupResumeReceipt>) {
  const state = {
    scope: 'owner-a:1', held: false, holdGeneration: 0,
    heldSeen: Promise.withResolvers<void>(),
    interruptionGates: new Map<string, { reached: PromiseWithResolvers<void>; release: Promise<void> }>(),
    failDispatchTimer: false,
    unreadableInterruption: new Set<string>(), publishFaults: new Set<string>(),
  };
  const timers = manualTimers();
  const patches: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];
  const { dispatcher, calls, control } = testDispatcher(store);
  const create = () => {
    const ports = hostStartupResumePorts({
      dispatcher: null,
      profileDir: root,
      isHeld: () => {
        if (state.held) state.heldSeen.resolve();
        return state.held;
      },
      holdGeneration: () => state.holdGeneration,
      publish: (event) => {
        if (state.publishFaults.has(event.sessionId)) throw new Error('session patch publish failed');
        patches.push(event);
      },
      log: quiet,
    });
    return createStartupResumeCore({
      ...ports,
      readInterruption: async (sessionId) => {
        if (state.unreadableInterruption.has(sessionId)) throw new Error('interruption row unreadable');
        const gate = state.interruptionGates.get(sessionId);
        if (gate) {
          state.interruptionGates.delete(sessionId);
          gate.reached.resolve();
          await gate.release;
        }
        return ports.readInterruption(sessionId);
      },
      dispatcher,
      scope: () => state.scope,
      setTimer: (fn, delayMs) => {
        if (state.failDispatchTimer && delayMs === 120_000) throw new Error('timer registration failed');
        return timers.setTimer(fn, delayMs);
      },
      clearTimer: timers.clearTimer,
    });
  };
  return { state, timers, patches, calls, control, create };
}

test('production assembly leaves candidates and the summary as on main and dispatches nothing', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'tool-task', 1_000, 'Bash');
  seed(client, 'plain-task', 2_000);
  const published: unknown[] = [];
  const core = createStartupResumeCore(hostStartupResumePorts({
    dispatcher: null, profileDir: root, isHeld: () => false, holdGeneration: () => 0, publish: event => published.push(event), log: quiet,
  }));
  core.start();
  core.resumeAfterHold();
  await core.settled();

  const expected = await mainCandidates();
  assert.deepEqual(expected.map(row => [row.sessionId, row.activity]).sort(), [['plain-task', null], ['tool-task', 'Bash']]);
  assert.deepEqual(await core.candidates(), expected);
  assert.deepEqual(await core.summary(), { mode: 'disabled', count: 0 });
  assert.equal(core.isAutoContinuePending('tool-task', 1_000), false);
  assert.deepEqual(published, []);
});

test('with the resume switch off a test dispatcher is never consulted', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'task', 1_000);
  fs.writeFileSync(path.join(root, 'interrupted-turn-auto-resume-settings.json'), JSON.stringify({ enabled: false }));
  const h = harness(root, new Map());
  const core = h.create();
  core.start();
  assert.deepEqual(await core.summary(), { mode: 'disabled', count: 0 });
  assert.deepEqual(await core.candidates(), await mainCandidates());
  h.timers.flushStagger();
  await core.settled();

  assert.deepEqual(h.calls, { receipt: 0, probe: 0, resume: [], park: [], models: 0 });
  assert.deepEqual(h.patches, []);
});

test('one batch result drives the summary, the pending marker and the manual candidates', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'accepted-task', 1_000);
  seed(client, 'failed-task', 2_000, 'Edit');
  const h = harness(root, new Map());
  h.control.outcomes.set('failed-task', 'rejected');
  const probe = Promise.withResolvers<void>();
  h.control.probeGate = probe.promise;
  const core = h.create();
  core.start();

  assert.deepEqual(await core.candidates(), []);
  assert.equal(core.isAutoContinuePending('failed-task', 2_000), true);
  probe.resolve();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  h.timers.flushStagger();
  await core.settled();

  assert.deepEqual(await core.candidates(), [{ sessionId: 'failed-task', interruptedAt: 2_001, activity: 'Edit' }]);
  assert.equal(core.isAutoContinuePending('accepted-task', 1_000), true);
  assert.equal(core.isAutoContinuePending('failed-task', 2_000), false);
  await patchArrives(h.patches, 'failed-task', { interruptedTurnStartedAt: 2_000, autoContinuePending: false });
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  assert.equal(h.calls.models, 1);
  assert.equal(h.calls.resume.length, 2);
  assert.equal(h.calls.resume.find(call => call.startsWith('accepted-task:')), `accepted-task:${core.receiptId('accepted-task')}`);
  assert.deepEqual(h.patches, [{
    type: 'session_changed', sessionId: 'failed-task', patch: { interruptedTurnStartedAt: 2_000, autoContinuePending: false },
  }]);
});

test('a registered network wait counts once across hold release, restart and A→B→A', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-b'), 'other-owner-task', 1_000);
  seed(await open('owner-a'), 'waiting-task', 1_000);
  const store = new Map<string, StartupResumeReceipt>();
  const h = harness(root, store);
  h.control.online = false;
  h.state.held = true;
  h.state.holdGeneration = 1;
  const first = h.create();
  first.start();
  await h.state.heldSeen.promise;

  assert.equal(h.calls.park.length, 0);
  assert.deepEqual(await first.candidates(), []);
  h.state.held = false;
  first.resumeAfterHold();
  assert.deepEqual(await first.summary(), { mode: 'waiting-network', count: 1 });
  const waitId = store.get('waiting-task')?.id;
  assert.deepEqual(h.calls.park, [`waiting-task:${waitId}`]);
  assert.deepEqual(await first.candidates(), []);
  first.cancel();

  await open('owner-a');
  const restarted = h.create();
  restarted.start();
  assert.deepEqual(await restarted.summary(), { mode: 'waiting-network', count: 1 });
  assert.equal(restarted.receiptId('waiting-task'), waitId);
  assert.deepEqual(await restarted.candidates(), []);

  h.state.scope = 'owner-b:2';
  await open('owner-b');
  restarted.start();
  assert.deepEqual(await restarted.summary(), { mode: 'waiting-network', count: 1 });
  assert.equal(restarted.receiptId('waiting-task'), null);
  assert.notEqual(restarted.receiptId('other-owner-task'), null);
  h.state.scope = 'owner-a:3';
  await open('owner-a');
  restarted.start();
  assert.deepEqual(await restarted.summary(), { mode: 'waiting-network', count: 1 });
  assert.equal(restarted.receiptId('waiting-task'), waitId);
  assert.deepEqual(await restarted.candidates(), []);
  assert.deepEqual(h.calls.park.filter(call => call.startsWith('waiting-task:')), [`waiting-task:${waitId}`]);
  assert.equal(h.calls.models, 0);
});

test('a hold during an online dispatch retries the same item after release', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'held-task', 1_000);
  const h = harness(root, new Map());
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  h.control.resumeGate = { entered, release: release.promise };
  const core = h.create();
  core.start();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  h.timers.flushStagger();
  await entered.promise;
  h.state.held = true;
  h.state.holdGeneration += 1;
  release.resolve();
  await h.state.heldSeen.promise;

  assert.equal(h.calls.resume.length, 1);
  assert.deepEqual(await core.candidates(), []);
  h.state.held = false;
  core.resumeAfterHold();
  await core.settled();

  const itemId = core.receiptId('held-task');
  assert.deepEqual(h.calls.resume, [`held-task:${itemId}`, `held-task:${itemId}`]);
  assert.equal(h.calls.models, 1);
  assert.deepEqual(await core.candidates(), []);
});

test('an unknown dispatch receipt stays covered and pending until the restart reconciles it', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'lost-reply-task', 1_000);
  const store = new Map<string, StartupResumeReceipt>();
  const h = harness(root, store);
  h.control.outcomes.set('lost-reply-task', 'lost-reply');
  const first = h.create();
  first.start();
  await first.summary();
  h.timers.flushStagger();
  await first.settled();

  assert.deepEqual(await first.candidates(), []);
  assert.equal(first.isAutoContinuePending('lost-reply-task', 1_000), true);
  first.cancel();
  seed(await open('owner-a'), 'later-task', 3_000);
  const restarted = h.create();
  restarted.start();

  assert.deepEqual(await restarted.summary(), { mode: 'resumed', count: 2 });
  assert.equal(restarted.receiptId('lost-reply-task'), store.get('lost-reply-task')?.id);
  assert.equal(restarted.isAutoContinuePending('lost-reply-task', 1_000), true);
  assert.deepEqual(await restarted.candidates(), []);
  assert.equal(h.calls.resume.length, 1);
  assert.equal(h.calls.models, 1);
});

test('a database replaced under the same owner scope retires the batch until a new start reconciles it', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'swapped-task', 1_000);
  const h = harness(root, new Map());
  const core = h.create();
  core.start();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  h.timers.flushStagger();
  await core.settled();
  const itemId = core.receiptId('swapped-task');
  assert.notEqual(itemId, null);
  assert.deepEqual(await core.candidates(), []);

  await open('owner-a');
  assert.equal(core.receiptId('swapped-task'), null);
  assert.deepEqual(await core.summary(), { mode: 'none', count: 0 });
  assert.deepEqual(await core.candidates(), await mainCandidates());
  core.resumeAfterHold();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  assert.equal(core.receiptId('swapped-task'), itemId);
  assert.equal(core.isAutoContinuePending('swapped-task', 1_000), true);
  assert.deepEqual(await core.candidates(), []);
  assert.equal(h.calls.models, 1);
});

test('an unreadable receipt keeps the task hidden and undispatched until a later start reads it', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'unreadable-task', 1_000);
  const store = new Map<string, StartupResumeReceipt>([['unreadable-task', { kind: 'queued', id: 'queued-1' }]]);
  const h = harness(root, store);
  h.control.unreadable.add('unreadable-task');
  const core = h.create();
  core.start();

  assert.deepEqual(await core.summary(), { mode: 'none', count: 0 });
  h.timers.flushStagger();
  await core.settled();
  assert.deepEqual(await core.candidates(), []);
  assert.equal(core.receiptId('unreadable-task'), null);
  assert.deepEqual(h.calls.resume, []);
  core.cancel();
  h.control.unreadable.clear();
  await open('owner-a');
  const restarted = h.create();
  restarted.start();

  assert.deepEqual(await restarted.summary(), { mode: 'resumed', count: 1 });
  assert.equal(restarted.receiptId('unreadable-task'), 'queued-1');
  assert.equal(restarted.isAutoContinuePending('unreadable-task', 1_000), true);
  assert.deepEqual(await restarted.candidates(), []);
  assert.deepEqual(h.calls.resume, []);
  assert.equal(h.calls.models, 0);
});

test('a restored continuation whose interruption ends before its marker is read leaves no lasting pending marker', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'cleared-task', 1_000);
  seed(client, 'kept-task', 2_000);
  const store = new Map<string, StartupResumeReceipt>([
    ['cleared-task', { kind: 'queued', id: 'queued-cleared' }],
    ['kept-task', { kind: 'queued', id: 'queued-kept' }],
  ]);
  const h = harness(root, store);
  h.control.onReceipt = (sessionId) => {
    if (sessionId === 'cleared-task') client.drizzle.update(sessions).set({ lastTurnEndedAt: 1_000 }).where(eq(sessions.id, sessionId)).run();
  };
  const core = h.create();
  core.start();

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  assert.equal(core.receiptId('cleared-task'), 'queued-cleared');
  assert.equal(core.isAutoContinuePending('cleared-task', 5_000), false);
  assert.equal(core.isAutoContinuePending('kept-task', 2_000), true);
  h.timers.flushDispatchTimeouts();
  await patchArrives(h.patches, 'kept-task', { interruptedTurnStartedAt: 2_000, autoContinuePending: false });
  assert.equal(core.isAutoContinuePending('kept-task', 2_000), false);
  assert.deepEqual(h.patches, [{ type: 'session_changed', sessionId: 'kept-task', patch: { interruptedTurnStartedAt: 2_000, autoContinuePending: false } }]);
  assert.deepEqual(h.calls.resume, []);
});

test('an unreadable interruption on one restored continuation leaves the others and the manual candidates intact', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'unreadable-marker-task', 1_000);
  seed(client, 'restored-task', 2_000);
  seed(client, 'manual-task', 3_000);
  const store = new Map<string, StartupResumeReceipt>([
    ['unreadable-marker-task', { kind: 'queued', id: 'queued-unreadable' }],
    ['restored-task', { kind: 'queued', id: 'queued-restored' }],
  ]);
  const h = harness(root, store);
  h.state.unreadableInterruption.add('unreadable-marker-task');
  h.control.ineligible.add('manual-task');
  const core = h.create();
  core.start();

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  assert.deepEqual(await core.candidates(), (await mainCandidates()).filter(row => row.sessionId === 'manual-task'));
  assert.equal(core.receiptId('unreadable-marker-task'), 'queued-unreadable');
  assert.equal(core.isAutoContinuePending('unreadable-marker-task', 1_000), false);
  assert.equal(core.isAutoContinuePending('restored-task', 2_000), true);
  h.timers.flushStagger();
  await core.settled();
  assert.deepEqual(h.calls.resume, []);
});

test('a failed session patch while restored markers settle still ends the decision', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'restored-task', 2_000);
  seed(client, 'manual-task', 3_000);
  const h = harness(root, new Map([['restored-task', { kind: 'queued', id: 'queued-restored' }]]));
  h.state.publishFaults.add('manual-task');
  h.control.ineligible.add('manual-task');
  const core = h.create();
  core.start();
  assert.equal(core.isAutoContinuePending('manual-task', 3_000), true);

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  assert.deepEqual(await core.candidates(), (await mainCandidates()).filter(row => row.sessionId === 'manual-task'));
  assert.equal(core.isAutoContinuePending('manual-task', 3_000), false);
  assert.equal(core.isAutoContinuePending('restored-task', 2_000), true);
  h.timers.flushDispatchTimeouts();
  await patchArrives(h.patches, 'restored-task', { interruptedTurnStartedAt: 2_000, autoContinuePending: false });
  assert.equal(core.isAutoContinuePending('restored-task', 2_000), false);
});

test('a restored interruption that ends after the decision times out is not marked pending again', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'cleared-task', 2_000);
  seed(client, 'slow-task', 1_000);
  const h = harness(root, new Map<string, StartupResumeReceipt>([
    ['cleared-task', { kind: 'queued', id: 'queued-cleared' }],
    ['slow-task', { kind: 'queued', id: 'queued-slow' }],
  ]));
  const slow = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  h.control.receiptGates.set('slow-task', { reached: slow.reached, release: slow.release.promise });
  const core = h.create();
  core.start();
  assert.equal(core.isAutoContinuePending('cleared-task', 2_000), true);
  await slow.reached.promise;
  h.timers.flushDecisionTimeout();
  assert.equal(core.isAutoContinuePending('cleared-task', 2_000), false);
  client.drizzle.update(sessions).set({ lastTurnEndedAt: 2_000 }).where(eq(sessions.id, 'cleared-task')).run();
  slow.release.resolve();

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  assert.equal(core.isAutoContinuePending('cleared-task', 5_000), false);
  assert.equal(core.isAutoContinuePending('slow-task', 1_000), true);
  h.timers.flushDispatchTimeouts();
  await drain();
  assert.equal(core.isAutoContinuePending('slow-task', 1_000), false);
  assert.deepEqual(h.patches.filter(event => event.sessionId === 'cleared-task').map(event => event.patch), [
    { interruptedTurnStartedAt: 2_000, autoContinuePending: false },
  ]);
  assert.deepEqual(h.patches.filter(event => event.sessionId === 'slow-task').map(event => event.patch), [
    { interruptedTurnStartedAt: null, autoContinuePending: true },
    { interruptedTurnStartedAt: 1_000, autoContinuePending: false },
  ]);
  assert.deepEqual(h.calls.resume, []);
});

test('a failed clearing patch for an observed restored interruption is logged instead of escaping', async (t) => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on('unhandledRejection', onRejection);
  t.after(() => { process.off('unhandledRejection', onRejection); });
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'cleared-task', 2_000);
  seed(client, 'restored-task', 1_000);
  const h = harness(root, new Map<string, StartupResumeReceipt>([
    ['cleared-task', { kind: 'queued', id: 'queued-cleared' }],
    ['restored-task', { kind: 'queued', id: 'queued-restored' }],
  ]));
  h.control.onReceipt = (sessionId) => {
    if (sessionId === 'cleared-task') client.drizzle.update(sessions).set({ lastTurnEndedAt: 2_000 }).where(eq(sessions.id, sessionId)).run();
  };
  h.state.publishFaults.add('cleared-task');
  const core = h.create();
  core.start();
  assert.equal(core.isAutoContinuePending('cleared-task', 2_000), true);

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  await drain();
  assert.deepEqual(rejections, []);
  assert.equal(core.isAutoContinuePending('cleared-task', 5_000), false);
  assert.equal(core.isAutoContinuePending('restored-task', 1_000), true);
  assert.deepEqual(await core.candidates(), []);
  h.timers.flushDispatchTimeouts();
  await drain();
  assert.equal(core.isAutoContinuePending('restored-task', 1_000), false);
  assert.deepEqual(h.patches.filter(event => event.sessionId === 'restored-task').at(-1)?.patch, { interruptedTurnStartedAt: 1_000, autoContinuePending: false });
  assert.deepEqual(rejections, []);
  assert.deepEqual(h.calls.resume, []);
});

test('a superseded restore that finishes reading late leaves the new batch marker for the same task alone', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'same-task', 1_000);
  const store = new Map<string, StartupResumeReceipt>([['same-task', { kind: 'queued', id: 'queued-old' }]]);
  const h = harness(root, store);
  const stale = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  h.state.interruptionGates.set('same-task', { reached: stale.reached, release: stale.release.promise });
  const core = h.create();
  core.start();
  const staleSummary = core.summary();
  await stale.reached.promise;

  const swapped = await open('owner-a');
  swapped.drizzle.update(sessions).set({ activeTurnStartedAt: 2_000 }).where(eq(sessions.id, 'same-task')).run();
  store.set('same-task', { kind: 'queued', id: 'queued-new' });
  core.resumeAfterHold();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  assert.equal(core.receiptId('same-task'), 'queued-new');
  assert.equal(core.isAutoContinuePending('same-task', 2_000), true);
  assert.equal(h.timers.pending(120_000), 1);
  const patchesBefore = h.patches.length;

  stale.release.resolve();
  await staleSummary;
  await drain();
  assert.equal(core.receiptId('same-task'), 'queued-new');
  assert.equal(core.isAutoContinuePending('same-task', 2_000), true);
  assert.equal(h.timers.pending(120_000), 1);
  assert.equal(h.patches.length, patchesBefore);
  assert.deepEqual(h.calls.resume, []);
});

test('an unexpected failure while settling restored markers still returns the summary and the manual candidates', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'restored-task', 2_000);
  seed(client, 'manual-task', 3_000);
  const h = harness(root, new Map([['restored-task', { kind: 'queued', id: 'queued-restored' }]]));
  h.control.ineligible.add('manual-task');
  h.state.failDispatchTimer = true;
  const core = h.create();
  core.start();

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  assert.deepEqual(await core.candidates(), (await mainCandidates()).filter(row => row.sessionId === 'manual-task'));
  assert.equal(core.receiptId('restored-task'), 'queued-restored');
  assert.deepEqual(h.calls.resume, []);
});
