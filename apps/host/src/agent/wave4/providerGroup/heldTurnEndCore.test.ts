import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostHeldTurnEnd, type HostHeldTurnMarker } from './heldTurnEndCore.ts';

function harness() {
  let owner = 'owner-a';
  let active = false;
  let paused = false;
  let pending = false;
  let deferred = false;
  let queuedAuto = false;
  let holdId: number | null = null;
  let continuation = false;
  let marker: HostHeldTurnMarker | null = { activeTurnStartedAt: 100, lastTurnEndedAt: null };
  const marks: Array<{ sessionId: string; endedAt: number }> = [];
  const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  let readGate: PromiseWithResolvers<void> | null = null;
  const turnEnd = createHostHeldTurnEnd({
    coordinator: () => ({
      hasActiveDispatchedTurn: () => active,
      isExecutionPaused: () => paused,
      isAutoResumePending: () => pending,
      isAutoResumeDeferred: () => deferred,
      hasQueuedInMemoryAutoResume: () => queuedAuto,
      getProviderGroupSwitchHoldId: () => holdId,
    }),
    hasPendingContinuation: () => continuation,
    ownerKey: () => owner,
    readMarker: async () => {
      if (readGate) await readGate.promise;
      return marker;
    },
    markEnded: async (sessionId, endedAt, assertCurrent) => {
      assertCurrent();
      marks.push({ sessionId, endedAt });
    },
    log: { warn: (message, meta) => { warnings.push({ message, meta }); } },
  });
  return {
    turnEnd,
    marks,
    warnings,
    setOwner: (next: string) => { owner = next; },
    setActive: (next: boolean) => { active = next; },
    setPaused: (next: boolean) => { paused = next; },
    setPending: (next: boolean) => { pending = next; },
    setDeferred: (next: boolean) => { deferred = next; },
    setQueuedAuto: (next: boolean) => { queuedAuto = next; },
    setHoldId: (next: number | null) => { holdId = next; },
    setContinuation: (next: boolean) => { continuation = next; },
    setMarker: (next: HostHeldTurnMarker | null) => { marker = next; },
    setReadGate: (gate: PromiseWithResolvers<void> | null) => { readGate = gate; },
  };
}

test('heldTurnEnd closes an open marker once the held error lands and nothing recovers the session', async () => {
  const h = harness();
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 250);
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, [{ sessionId: 's1', endedAt: 250 }]);
});

test('heldTurnEnd waits while recovery or continuation is pending and closes once reconciled', async () => {
  const h = harness();
  h.setHoldId(3);
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 300);
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, []);

  h.setHoldId(null);
  h.setContinuation(true);
  h.turnEnd.reconcile('s1');
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, []);

  h.setContinuation(false);
  h.turnEnd.reconcile('s1');
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, [{ sessionId: 's1', endedAt: 300 }]);
});

test('heldTurnEnd skips closing when row did not land, turn moved ahead, owner changed, or clear ran', async () => {
  const h = harness();
  h.turnEnd.noteLanded('s1', Promise.resolve(false), 200);
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, []);

  h.setMarker({ activeTurnStartedAt: 500, lastTurnEndedAt: null });
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 300);
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, []);

  h.setMarker({ activeTurnStartedAt: 100, lastTurnEndedAt: null });
  const gate = Promise.withResolvers<void>();
  h.setReadGate(gate);
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 400);
  await new Promise<void>(resolve => setImmediate(resolve));
  h.setOwner('owner-b');
  gate.resolve();
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, []);

  const clearGate = Promise.withResolvers<void>();
  h.setReadGate(clearGate);
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 450);
  await new Promise<void>(resolve => setImmediate(resolve));
  h.turnEnd.clear();
  clearGate.resolve();
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, []);
});
