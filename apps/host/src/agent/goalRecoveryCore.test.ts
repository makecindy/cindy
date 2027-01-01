import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type { GoalAttempt, GoalAttemptPorts, RestoredGoalQueue } from '../../../desktop/src/main/goal-host/goalRecoveryCore.ts';
import type { SessionActivityPayload } from '@cindy/device-link';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { createRestoredGoalHandoff, dispatchGoalAttempt, recoverGoalAttempt, stopReservedGoalTurn }
  from '../../../desktop/src/main/goal-host/goalRecoveryCore.ts';
import { createHostSessionActivityTracker } from './session-status-activity.ts';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps, type AgentInputSendResult } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { CONTINUE_AFTER_APP_EXIT_PROMPT, INTERRUPTED_TOOL_RESULT_GUIDANCE } from '@cindy/maker-shared/synthetic-trigger';

const attempt = {
  databaseId: 'db', sessionId: 's', lifecycleId: 'life', operationId: 'op',
  interruptedAt: 10, turnStartedAt: 20,
};

test('two restarts reconcile the receipt independently of whether the vendor saw the send', () => {
  const worker = fileURLToPath(new URL('../test-support/goal-attempt-process.ts', import.meta.url));
  for (const [point, exit, sends, status, writes, retained, error] of [
    ['before-send', 71, [], 'paused', [], 'edit-1'], ['after-send', 72, ['goal'], 'paused', [], 'edit-1'],
    ['after-receipt', 73, ['goal'], 'active', ['activated', 'cleaned'], null],
    ['after-activation', 74, ['goal'], 'active', ['activated', 'cleaned'], null],
    ['untouched', 0, ['ordinary'], 'active', ['activated'], null],
    ['replace-before-receipt', 1, ['goal'], 'paused', [], 'new-operation', /Error: receipt lost ownership/],
    ['replace-before-cleanup', 1, ['goal'], 'paused', ['activated'], 'new-operation', /Error: cleanup lost ownership/],
    ['replace-before-active', 1, ['goal'], 'paused', [], 'edit-1', /Error: activation lost ownership/],
  ] satisfies [string, number, string[], string, string[], string | null, RegExp?][]) {
    const root = mkdtempSync(path.join(tmpdir(), 'goal-cold-'));
    try {
      for (const [phase, expected] of [[point, exit], ['restart', 0], ['restart', 0]] as const) {
        const run = spawnSync(process.execPath, ['--experimental-strip-types', worker, root, phase],
          { encoding: 'utf8', timeout: 5000 });
        assert.equal(run.status, expected, run.error?.message ?? run.stderr);
        if (phase === point && error) assert.match(run.stderr, error);
      }
      const db = new Database(path.join(root, 'owner.db'), { readonly: true });
      const vendor = new Database(path.join(root, 'vendor.db'), { readonly: true });
      try {
        assert.equal(db.prepare('SELECT status FROM goal').pluck().get(), status, point);
        assert.deepEqual(db.prepare('SELECT action FROM audit ORDER BY rowid').pluck().all(), writes, point);
        assert.equal(db.prepare("SELECT json_extract(record,'$.operationId') FROM goal").pluck().get(), retained, point);
        assert.deepEqual(vendor.prepare('SELECT kind FROM sends').pluck().all(), sends, point);
      } finally { db.close(); vendor.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('a replaced goal, database or interruption cannot inherit an accepted turn', () => {
  const accepted = { ...attempt, version: 1, phase: 'accepted' };
  for (const change of [{ databaseId: 'other' }, { sessionId: 'other' },
    { lifecycleId: 'recreated' }, { interruptedAt: 21 }]) {
    assert.equal(recoverGoalAttempt({ ...attempt, ...change }, accepted), 'obsolete');
  }
  for (const corrupt of [undefined, false, {}, { ...accepted, phase: 'future' }, { ...accepted, operationId: '' }]) {
    assert.equal(recoverGoalAttempt(attempt, corrupt), 'manual');
  }
});

test('only a definite refusal or a revoked admission before send releases a pending attempt', async () => {
  for (const fault of ['claim', 'before', 'unknown', 'refused', 'receipt', 'active', 'success']) {
    let record: GoalAttempt | null = null;
    let sent = 0, active = false;
    const ports: GoalAttemptPorts = {
      async claim(value) { if (fault === 'claim') throw Error(fault); record = value; },
      assertCurrent() { if (record && fault === 'before') throw Error(fault); },
      async send() {
        sent++;
        if (fault === 'unknown') throw Error(fault);
        return fault === 'refused' ? 'rejected' : 'accepted';
      },
      async markAccepted(id) {
        assert.ok(record);
        assert.equal(record.operationId, id);
        if (fault === 'receipt') throw Error(fault);
        record.phase = 'accepted';
      },
      async activate(id) {
        assert.ok(record);
        assert.equal(record.operationId, id);
        if (fault === 'active') throw Error(fault);
        active = true;
      },
      async remove(id) {
        assert.ok(record);
        assert.equal(record.operationId, id);
        record = null;
      },
    };
    const dispatch = dispatchGoalAttempt(attempt, ports);
    if (['refused', 'success'].includes(fault)) await dispatch;
    else await assert.rejects(dispatch, new RegExp(fault));
    assert.equal(sent, ['claim', 'before'].includes(fault) ? 0 : 1);
    assert.equal(active, fault === 'success');
    const expected: Record<string, string> = { unknown: 'manual', receipt: 'manual', active: 'settle-accepted' };
    assert.equal(recoverGoalAttempt(attempt, record), expected[fault] ?? 'ordinary');
  }
});

test('manual resume and startup release the same restored queue head once in either order', async () => {
  for (const manualFirst of [true, false]) {
    const item: AgentInputQueuedMessage = {
      clientId: 'receipt', text: CONTINUE_AFTER_APP_EXIT_PROMPT, persistedContent: CONTINUE_AFTER_APP_EXIT_PROMPT,
      originalSyntheticTrigger: 'continue', chatMessage: { role: 'user', content: CONTINUE_AFTER_APP_EXIT_PROMPT, clientId: 'receipt' },
      workingDir: '/project', model: 'fixture', effort: 'medium', permissionMode: 'default',
      hostAcceptedAtMs: Date.now(), createOpts: { agentKind: 'codex', workingDir: '/project', model: 'fixture' },
    };
    const sent = Promise.withResolvers<Parameters<AgentInputCoordinatorDeps['sendToAgent']>[1]>();
    const completion = Promise.withResolvers<AgentInputSendResult>();
    let releaseCount = 0, resumeCount = 0, sendCount = 0, receiptSettled = false, idle = false;
    let listener: (() => void) | undefined;
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      emitProjection() {}, isTurnRunning: () => false, hasPendingInteraction: () => false,
      getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
      createUserMessage: async () => assert.fail('restored message was persisted again'),
      touchUserSend: async () => {}, steerToAgent: async () => {}, abortSession: async () => {},
      loadQueueSnapshot: async () => [item],
      sendToAgent: async (_id, wire) => { sendCount++; sent.resolve(wire); return completion.promise; },
    });
    await coordinator.ensureQueueRestored('s');
    const queue: RestoredGoalQueue = {
      state(id) {
        if (receiptSettled) return 'settled';
        if (releaseCount) return 'in-flight';
        return coordinator.getProjection('s').pendingQueue[0]?.clientId === id ? 'restored-head' : 'unavailable';
      },
      head: () => coordinator.getProjection('s').pendingQueue[0],
      canRelease: () => coordinator.canResumeStartupInterruptedTurn('s'),
      release(id, canSend) {
        assert.equal(id, item.clientId);
        assert.ok(canSend(item.clientId));
        assert.equal(canSend('replacement'), false);
        releaseCount++;
        return coordinator.resumeRestoredQueueForStartup('s');
      },
      isIdle: () => idle,
      onChange(fn) { listener = fn; return () => { listener = undefined; }; },
    };
    const handoff = createRestoredGoalHandoff(item.clientId, queue, () => true);
    const resume = () => { resumeCount++; };
    assert.ok(handoff.take(manualFirst ? resume : undefined));
    assert.ok(handoff.take(manualFirst ? undefined : resume));
    // real-wait: Bound a missing vendor receipt; the coordinator’s actual send resolves the gate.
    const timeout = setTimeout(() => sent.reject(new Error('restored continuation never sent')), 1500);
    try {
      const wire = await sent.promise;
      assert.ok(typeof wire === 'object');
      assert.equal(wire.content, `${item.text}\n\n---\n${INTERRUPTED_TOOL_RESULT_GUIDANCE}`);
    } finally { clearTimeout(timeout); }
    assert.equal(releaseCount, 1);
    assert.equal(sendCount, 1);
    receiptSettled = true;
    completion.resolve({ kind: 'session-dispatch', source: 'codex', dispatched: true });
    listener!();
    assert.equal(resumeCount, 0);
    idle = true;
    listener!();
    idle = false;
    await Promise.resolve();
    assert.equal(resumeCount, 0);
    idle = true;
    listener!();
    await Promise.resolve();
    assert.ok(handoff.take(resume));
    assert.equal(resumeCount, 1);
  }
});

test('cancel before the queued dispatch, or before the deferred goal callback, supersedes it', async () => {
  for (const cancelAt of ['drain', 'resume', 'user-pause', 'wrong-head', 'ordinary']) {
    let state: ReturnType<RestoredGoalQueue['state']> = 'restored-head';
    let canSend: ((id: string) => boolean) | undefined;
    let notify: () => void;
    let goals = 0;
    const handoff = createRestoredGoalHandoff('C', {
      head: () => ({ clientId: cancelAt === 'wrong-head' ? 'other' : 'C',
        originalSyntheticTrigger: cancelAt === 'ordinary' ? undefined : 'continue' }),
      state: () => state, canRelease: () => cancelAt !== 'user-pause', isIdle: () => true,
      onChange(fn) { notify = fn; return () => {}; },
      release(_id, valid) { canSend = valid; return true; },
    }, () => true);
    const admitted = handoff.take(() => goals++);
    if (cancelAt === 'resume' || cancelAt === 'drain') {
      assert.ok(admitted);
      if (cancelAt === 'resume') { state = 'settled'; notify!(); }
      handoff.cancel();
      assert.equal(canSend!('C'), false);
    } else {
      assert.equal(admitted, false);
      assert.equal(canSend, undefined);
    }
    await Promise.resolve();
    assert.equal(goals, 0);
  }
});

test('old stop completion or rejection leaves the replacement projection intact', async t => {
  for (const fail of [true, false]) for (const replaced of [true, false]) {
    const gate = Promise.withResolvers<void>();
    const updates: string[] = [];
    const activity: SessionActivityPayload[] = [];
    const tracker = createHostSessionActivityTracker({
      emit: event => activity.push(event), minIntervalMs: 0, isSessionMuted: () => false, isOrcaWorker: () => false,
    });
    t.after(() => tracker.dispose());
    const running = () => tracker.handleEvent({ sessionId: 's', event: { type: 'status', data: { isRunning: true } } });
    running();
    let latest = 'A';
    const stop = stopReservedGoalTurn(() => latest === 'A', () => latest === 'A',
      () => gate.promise, outcome => {
        updates.push(outcome);
        tracker.handleEvent({ sessionId: 's', type: outcome === 'stopped' ? 'turn_stopped' : 'turn_stop_failed' });
      });
    if (replaced) {
      tracker.handleEvent({ sessionId: 's', event: { type: 'done', data: {} } });
      latest = 'B';
      running();
    }
    if (fail) { gate.reject(Error('vendor')); await assert.rejects(stop, /vendor/); }
    else { gate.resolve(); await stop; }
    if (replaced) assert.equal(activity.at(-1)?.phase, 'running');
    assert.deepEqual(updates, replaced ? [] : [fail ? 'failed' : 'stopped']);
    await stopReservedGoalTurn(() => false, () => true, assert.fail, assert.fail);
  }
});

test('after a refused handoff the original startup owner can release the restored item', () => {
  let ready = false;
  let sends = 0;
  const handoff = createRestoredGoalHandoff('C', {
    head: () => ({ clientId: 'C', originalSyntheticTrigger: 'continue' }),
    state: () => 'restored-head', canRelease: () => ready, isIdle: () => false,
    onChange: () => () => {},
    release(_id, valid) { if (valid('C')) sends++; return true; },
  }, () => true);
  assert.equal(handoff.take(assert.fail), false);
  ready = true;
  assert.ok(handoff.take());
  assert.equal(sends, 1);
});
