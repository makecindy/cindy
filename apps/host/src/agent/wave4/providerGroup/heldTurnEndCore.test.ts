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
  let markGate: PromiseWithResolvers<void> | null = null;
  let markError: Error | null = null;
  let readCalls = 0;
  let markCalls = 0;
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
      readCalls++;
      if (readGate) await readGate.promise;
      return marker;
    },
    markEnded: async (sessionId, endedAt, assertCurrent) => {
      markCalls++;
      if (markGate) await markGate.promise;
      assertCurrent();
      if (markError) throw markError;
      marks.push({ sessionId, endedAt });
    },
    log: { warn: (message, meta) => { warnings.push({ message, meta }); } },
  });
  return {
    turnEnd,
    marks,
    warnings,
    get readCalls() { return readCalls; },
    get markCalls() { return markCalls; },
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
    setMarkGate: (gate: PromiseWithResolvers<void> | null) => { markGate = gate; },
    setMarkError: (error: Error | null) => { markError = error; },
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

test('heldTurnEnd retains the note when recovery turns pending during readMarker and closes on the next reconcile', async () => {
  const h = harness();
  const gate = Promise.withResolvers<void>();
  h.setReadGate(gate);
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 300);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(h.readCalls, 1);

  h.setPending(true);
  gate.resolve();
  h.setReadGate(null);
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, []);

  h.setPending(false);
  h.turnEnd.reconcile('s1');
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, [{ sessionId: 's1', endedAt: 300 }]);

  h.turnEnd.reconcile('s1');
  await h.turnEnd.drain();
  assert.equal(h.markCalls, 1);
});

test('heldTurnEnd retains the note when markEnded throws without looping and succeeds on a later reconcile', async () => {
  const h = harness();
  h.setMarkError(new Error('sqlite busy'));
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 320);
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, []);
  assert.equal(h.warnings.length, 1);
  assert.equal(h.markCalls, 1);

  h.setMarkError(null);
  h.turnEnd.reconcile('s1');
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, [{ sessionId: 's1', endedAt: 320 }]);
  assert.equal(h.markCalls, 2);

  h.turnEnd.reconcile('s1');
  await h.turnEnd.drain();
  assert.equal(h.markCalls, 2);
});

test('heldTurnEnd avoids concurrent closes, preserves newer notes landed mid-flight, and rechecks queued reconciles', async () => {
  const h = harness();
  const markGate = Promise.withResolvers<void>();
  h.setMarkGate(markGate);
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 300);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(h.markCalls, 1);

  h.turnEnd.noteLanded('s1', Promise.resolve(true), 450);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(h.markCalls, 1);

  h.setMarkGate(null);
  markGate.resolve();
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, [
    { sessionId: 's1', endedAt: 300 },
    { sessionId: 's1', endedAt: 450 },
  ]);

  const readGate = Promise.withResolvers<void>();
  let failOnce = true;
  const h2Marks: Array<{ sessionId: string; endedAt: number }> = [];
  const h2Warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  let h2Reads = 0;
  let h2MarkCalls = 0;
  const turnEnd2 = createHostHeldTurnEnd({
    coordinator: () => ({
      hasActiveDispatchedTurn: () => false,
      isExecutionPaused: () => false,
      isAutoResumePending: () => false,
      isAutoResumeDeferred: () => false,
      hasQueuedInMemoryAutoResume: () => false,
      getProviderGroupSwitchHoldId: () => null,
    }),
    hasPendingContinuation: () => false,
    ownerKey: () => 'owner-a',
    readMarker: async () => {
      h2Reads++;
      if (h2Reads === 1) await readGate.promise;
      return { activeTurnStartedAt: 100, lastTurnEndedAt: null };
    },
    markEnded: async (sessionId, endedAt, assertCurrent) => {
      h2MarkCalls++;
      assertCurrent();
      if (failOnce) {
        failOnce = false;
        throw new Error('transient');
      }
      h2Marks.push({ sessionId, endedAt });
    },
    log: { warn: (message, meta) => { h2Warnings.push({ message, meta }); } },
  });
  turnEnd2.noteLanded('s1', Promise.resolve(true), 500);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(h2Reads, 1);

  turnEnd2.reconcile('s1');
  assert.equal(h2Reads, 1);

  readGate.resolve();
  await turnEnd2.drain();
  assert.deepEqual(h2Marks, [{ sessionId: 's1', endedAt: 500 }]);
  assert.equal(h2Warnings.length, 1);
  assert.equal(h2MarkCalls, 2);
});

test('heldTurnEnd drops the note when readMarker returns null or when isCurrent turns false', async () => {
  const h = harness();
  h.setMarker(null);
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 300);
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, []);

  h.setMarker({ activeTurnStartedAt: 100, lastTurnEndedAt: null });
  h.turnEnd.reconcile('s1');
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, []);

  const h2 = harness();
  let stillCurrent = true;
  const gate = Promise.withResolvers<void>();
  h2.setReadGate(gate);
  h2.turnEnd.noteLanded('s1', Promise.resolve(true), 350, () => stillCurrent);
  await new Promise<void>(resolve => setImmediate(resolve));
  stillCurrent = false;
  h2.setReadGate(null);
  gate.resolve();
  await h2.turnEnd.drain();
  assert.deepEqual(h2.marks, []);

  stillCurrent = true;
  h2.turnEnd.reconcile('s1');
  await h2.turnEnd.drain();
  assert.deepEqual(h2.marks, []);

  const h3 = harness();
  h3.setMarker({ activeTurnStartedAt: null, lastTurnEndedAt: null });
  h3.turnEnd.noteLanded('s1', Promise.resolve(true), 300);
  await h3.turnEnd.drain();
  h3.setMarker({ activeTurnStartedAt: 100, lastTurnEndedAt: null });
  h3.turnEnd.reconcile('s1');
  await h3.turnEnd.drain();
  assert.deepEqual(h3.marks, []);

  const h4 = harness();
  h4.setMarker({ activeTurnStartedAt: 100, lastTurnEndedAt: 150 });
  h4.turnEnd.noteLanded('s1', Promise.resolve(true), 300);
  await h4.turnEnd.drain();
  h4.setMarker({ activeTurnStartedAt: 100, lastTurnEndedAt: null });
  h4.turnEnd.reconcile('s1');
  await h4.turnEnd.drain();
  assert.deepEqual(h4.marks, []);
});

test('heldTurnEnd retries after readMarker failure, handles clear mid-flight with a fresh note, and ignores stale landed callbacks', async () => {
  let failRead = true;
  const marks: Array<{ sessionId: string; endedAt: number }> = [];
  const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  let owner = 'owner-a';
  let readGate: PromiseWithResolvers<void> | null = null;
  const turnEnd = createHostHeldTurnEnd({
    coordinator: () => ({
      hasActiveDispatchedTurn: () => false,
      isExecutionPaused: () => false,
      isAutoResumePending: () => false,
      isAutoResumeDeferred: () => false,
      hasQueuedInMemoryAutoResume: () => false,
      getProviderGroupSwitchHoldId: () => null,
    }),
    hasPendingContinuation: () => false,
    ownerKey: () => owner,
    readMarker: async () => {
      if (readGate) await readGate.promise;
      if (failRead) {
        failRead = false;
        throw new Error('read failed');
      }
      return { activeTurnStartedAt: 100, lastTurnEndedAt: null };
    },
    markEnded: async (sessionId, endedAt, assertCurrent) => {
      assertCurrent();
      marks.push({ sessionId, endedAt });
    },
    log: { warn: (message, meta) => { warnings.push({ message, meta }); } },
  });

  turnEnd.noteLanded('s1', Promise.resolve(true), 300);
  await turnEnd.drain();
  assert.deepEqual(marks, []);
  assert.equal(warnings.length, 1);

  turnEnd.reconcile('s1');
  await turnEnd.drain();
  assert.deepEqual(marks, [{ sessionId: 's1', endedAt: 300 }]);

  readGate = Promise.withResolvers<void>();
  turnEnd.noteLanded('s1', Promise.resolve(true), 400);
  await new Promise<void>(resolve => setImmediate(resolve));
  turnEnd.clear();
  turnEnd.noteLanded('s1', Promise.resolve(true), 500);
  await new Promise<void>(resolve => setImmediate(resolve));
  const gate = readGate;
  readGate = null;
  gate.resolve();
  await turnEnd.drain();
  assert.deepEqual(marks, [
    { sessionId: 's1', endedAt: 300 },
    { sessionId: 's1', endedAt: 500 },
  ]);

  const staleOwnerLanded = Promise.withResolvers<boolean>();
  const staleCurrentLanded = Promise.withResolvers<boolean>();
  let oldRuntimeCurrent = true;
  const h = harness();
  h.setPending(true);
  h.turnEnd.noteLanded('s1', staleOwnerLanded.promise, 900);
  h.setOwner('owner-b');
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 600);
  h.turnEnd.noteLanded('s1', Promise.resolve(true), 550);
  h.turnEnd.noteLanded('s1', staleCurrentLanded.promise, 800, () => oldRuntimeCurrent);
  await new Promise<void>(resolve => setImmediate(resolve));

  staleOwnerLanded.resolve(true);
  oldRuntimeCurrent = false;
  staleCurrentLanded.resolve(true);
  await h.turnEnd.drain();

  h.setPending(false);
  h.turnEnd.reconcile('s1');
  await h.turnEnd.drain();
  assert.deepEqual(h.marks, [{ sessionId: 's1', endedAt: 600 }]);

  const hStalePrior = harness();
  hStalePrior.setPending(true);
  const earlier = Promise.withResolvers<boolean>();
  const later = Promise.withResolvers<boolean>();
  hStalePrior.turnEnd.noteLanded('s1', earlier.promise, 100, () => true);
  hStalePrior.turnEnd.noteLanded('s1', later.promise, 200, () => false);
  later.resolve(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  earlier.resolve(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  hStalePrior.setPending(false);
  hStalePrior.turnEnd.reconcile('s1');
  await hStalePrior.turnEnd.drain();
  assert.equal(hStalePrior.readCalls, 0);
  assert.deepEqual(hStalePrior.marks, []);
});
