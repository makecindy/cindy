import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  markKnownOrcaWorkerSession,
  clearOrcaManualInterruptTestingState,
} from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHostProductTurn } from './product-turn.ts';
import { createHostAutoResume } from './auto-resume.ts';
import { createTurnExecutor } from './turn-executor.mjs';
import { CONTEXT_OVERFLOW_REASON } from '../../../../packages/maker-core/src/agents/shared/context-overflow-error.ts';

function fakeSession(id) {
  return { id, instanceId: 'instance-1', getTurnGeneration: () => 3 };
}

function harness() {
  const revoked = [];
  const restored = [];
  const team = {
    captureWorkerTerminalTurn: (sessionId) => ({
      sessionId,
      manualInterrupt: null,
      autoBridgeIdentity: null,
      outOfTurnTargetIdentity: { target: sessionId },
    }),
    revokeOutOfTurnWorkerTarget: (sessionId, capture) => { revoked.push({ sessionId, capture }); },
    restoreOutOfTurnWorkerTarget: (capture) => { restored.push(capture); },
    noteWorkerProductTerminal: () => {},
    handleWorkerTerminalTurn: async () => {},
  };
  const productTurn = createHostProductTurn({
    getBoundSession: () => undefined,
    getOrcaTeam: () => team,
    log: { warn: () => {} },
  });
  return { productTurn, revoked, restored };
}

test('a held Worker terminal revokes the out-of-turn report target its capture registered', () => {
  clearOrcaManualInterruptTestingState();
  markKnownOrcaWorkerSession('worker-session-1');
  const { productTurn, revoked } = harness();

  const owner = productTurn.capture(fakeSession('worker-session-1'), { type: 'done', data: { result: '好了' } });
  productTurn.revokeOutOfTurnTarget(owner);

  assert.equal(revoked.length, 1);
  assert.equal(revoked[0].sessionId, 'worker-session-1');
  assert.deepEqual(revoked[0].capture.outOfTurnTargetIdentity, { target: 'worker-session-1' });
  clearOrcaManualInterruptTestingState();
});

test('a session that is not an Orca Worker has no out-of-turn target to revoke', () => {
  clearOrcaManualInterruptTestingState();
  const { productTurn, revoked } = harness();

  const owner = productTurn.capture(fakeSession('plain-session'), { type: 'done', data: { result: '好了' } });
  productTurn.revokeOutOfTurnTarget(owner);

  assert.deepEqual(revoked, []);
});

test('a held Worker terminal puts its out-of-turn report target back when the recovery gave up', () => {
  clearOrcaManualInterruptTestingState();
  markKnownOrcaWorkerSession('worker-session-1');
  const { productTurn, revoked, restored } = harness();

  const owner = productTurn.capture(fakeSession('worker-session-1'), { type: 'done', data: { result: '好了' } });
  productTurn.revokeOutOfTurnTarget(owner);
  productTurn.restoreOutOfTurnTarget(owner);

  assert.equal(revoked.length, 1);
  assert.equal(restored.length, 1);
  assert.deepEqual(restored[0].outOfTurnTargetIdentity, { target: 'worker-session-1' });
  clearOrcaManualInterruptTestingState();
});

test('a session that is not an Orca Worker has no out-of-turn target to restore', () => {
  clearOrcaManualInterruptTestingState();
  const { productTurn, restored } = harness();

  const owner = productTurn.capture(fakeSession('plain-session'), { type: 'done', data: { result: '好了' } });
  productTurn.restoreOutOfTurnTarget(owner);

  assert.deepEqual(restored, []);
});

test('a context recovery that gave up puts the held Worker terminal\'s out-of-turn target back', async () => {
  clearOrcaManualInterruptTestingState();
  markKnownOrcaWorkerSession('worker-session-1');
  const { productTurn, revoked, restored } = harness();
  const listeners = new Set();
  const session = {
    id: 'worker-session-1', instanceId: 'instance-1', agentKind: 'claude-code', remoteHostId: null,
    getTurnGeneration: () => 3, isTurnRunning: () => false,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    holdEventStream() {}, async abort() {},
  };
  const executor = createTurnExecutor({
    getMaker: () => ({ getSession: id => (id === 'worker-session-1' ? session : null), async closeSession() {} }),
    assertCurrent() {}, isCurrent: () => true, isStoppingRuntime: () => false,
    hub: { publish() {} }, persistMessage: async () => {}, onPersistenceError: () => {}, onTerminal() {},
    markStarted: async () => {}, markEnded: async () => {},
    getRecoveryRollover: () => ({ claim: () => 'claimed', tryRecover: async () => false }),
    productTurn,
  });
  await executor.beginHostTurn('worker-session-1');
  for (const listener of [...listeners]) {
    listener({ type: 'error', data: { message: 'prompt is too long', reason: CONTEXT_OVERFLOW_REASON, isTerminal: true } });
  }
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));

  assert.equal(revoked.length, 1, 'the claim revoked the out-of-turn target');
  assert.equal(restored.length, 1, 'the failed recovery put it back');
  assert.deepEqual(restored[0].outOfTurnTargetIdentity, { target: 'worker-session-1' });
  clearOrcaManualInterruptTestingState();
});

function autoResumeHarness(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-restore-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = { restored: [], handled: [] };
  const team = {
    noteWorkerProductTerminal: () => {},
    restoreOutOfTurnWorkerTarget: (capture) => { calls.restored.push(capture); },
    handleWorkerTerminalTurn: async (params) => { calls.handled.push(params); },
  };
  const autoResume = createHostAutoResume({
    userDataDir: () => home,
    coordinator: () => { throw new Error('no coordinator in this test'); },
    history: () => ({ onTurnErrorEvent: () => {}, markAutoResumeOutcome: async () => true }),
    getSession: () => null,
    createDbMessage: async () => undefined,
    getOrcaTeam: () => team,
    isProfileHeld: () => false,
    log: { debug: () => {}, info: () => {}, warn: () => {} },
  });
  return { autoResume, calls };
}

const SUPPRESSED_CAPTURE = {
  sessionId: 'worker-session-1',
  manualInterrupt: null,
  autoBridgeIdentity: null,
  outOfTurnTargetIdentity: { target: 'worker-session-1' },
};

test('a suppressed Worker terminal puts its out-of-turn report target back when it surfaces', t => {
  const { autoResume, calls } = autoResumeHarness(t);
  autoResume.autoResumeBookkeeping.stashSuppressedError('worker-session-1', { message: 'HTTP 502' }, 7, null);
  assert.equal(autoResume.autoResumeBookkeeping.stashOrcaSuppressedTerminal('worker-session-1', {
    status: 'error', finalText: '', diagnostic: 'HTTP 502', capture: SUPPRESSED_CAPTURE,
  }), true);

  autoResume.autoResumeBookkeeping.surfaceSuppressedError('worker-session-1', { attemptToken: 7 });

  assert.equal(calls.restored.length, 1);
  assert.equal(calls.restored[0], SUPPRESSED_CAPTURE);
  assert.equal(calls.handled.length, 1);
  assert.equal(calls.handled[0].capture, SUPPRESSED_CAPTURE);
});

test('a suppressed Worker terminal that is only flushed into history is not put back', t => {
  const { autoResume, calls } = autoResumeHarness(t);
  autoResume.autoResumeBookkeeping.stashSuppressedError('worker-session-1', { message: 'HTTP 502' }, 7, null);
  autoResume.autoResumeBookkeeping.stashOrcaSuppressedTerminal('worker-session-1', {
    status: 'error', finalText: '', diagnostic: 'HTTP 502', capture: SUPPRESSED_CAPTURE,
  });

  autoResume.autoResumeBookkeeping.flushSuppressedError('worker-session-1', { attemptToken: 7 });

  assert.deepEqual(calls.restored, []);
  assert.deepEqual(calls.handled, []);
});
