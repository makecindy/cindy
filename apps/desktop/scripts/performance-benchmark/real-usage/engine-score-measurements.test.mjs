import test from 'node:test';
import assert from 'node:assert/strict';
import { extractEngineScoreMeasurements as extract } from './engine-score-measurements.mjs';
const token = 'a'.repeat(64);
const event = (eventName, at, attributes, attemptId = 'send') => ({
  schemaVersion: 'collection-v1',
  eventName,
  monotonicMs: at,
  clockDomain: 'main-clock',
  runId: 'run',
  operationId: 'op',
  attemptId,
  processInstanceId: 'main',
  attributes,
});
function raw() {
  return {
    runId: 'run',
    operationId: 'op',
    attemptId: 'send',
    processInstanceId: 'main',
    ownerId: 'owner',
    accepted: true,
    confirmed: true,
    outcome: 'success',
    expected: 'success',
    stepKind: 'project-read',
    stepProof: { confirmed: true },
    native: {
      rendererOwnerToken: token,
      terminal: { rendererOwnerToken: token, type: 'done', cancelled: false },
    },
    scoreEvidence: {
      schemaVersion: 1,
      renderer: {
        ownerId: 'owner',
        turnToken: token,
        timeOrigin: 1000,
        clockDomain: 'renderer:1000',
        dispatchAt: 10,
        firstVisibleDomAt: 40,
        visibleMessageId: 'new-message',
        cancelAt: 50,
        terminalAt: 60,
      },
      sdkEvents: [
        event('turn.renderer-terminal', 70, {
          turnToken: token,
          ownerSessionId: 'owner',
          eventType: 'done',
          boundary: 'native-runtime-turn-v1',
        }),
        event('turn.prepare', 10, {
          stage: 'input_acceptance',
          outcome: 'start',
          ownerSessionId: 'owner',
        }),
        event('turn.prepare', 20, {
          stage: 'input_acceptance',
          outcome: 'success',
          ownerSessionId: 'owner',
        }),
        event('turn.prepare', 15, {
          stage: 'pi_input_conversion',
          outcome: 'start',
          ownerSessionId: 'owner',
        }),
        event('turn.prepare', 25, {
          stage: 'pi_input_conversion',
          outcome: 'success',
          ownerSessionId: 'owner',
        }),
        event(
          'tool.request',
          30,
          { callId: 'call', boundary: 'native-tool-request-to-host-result' },
          'inner',
        ),
        event('tool.result', 50, { callId: 'call', outcome: 'completed' }, 'inner'),
      ],
    },
  };
}
const values = (r, j) =>
  Object.fromEntries(extract(r, j).measurements.map((m) => [m.metricId, m.value]));
test('fixed engine extraction unions overlapping local host stages and pairs inner native tool attempts', () => {
  const r = raw();
  assert.deepEqual(values(r, 'engine-project'), {
    'project.firstFeedback': 30,
    'project.hostOverhead': 15,
    'project.toolRoundTrip': 20,
  });
  assert.equal(extract(r, 'engine-project').correctness.status, 'passed');
  for (const mutate of [
    (x) => x.scoreEvidence.sdkEvents.pop(),
    (x) => (x.scoreEvidence.sdkEvents.at(-1).attemptId = 'other'),
    (x) => (x.scoreEvidence.sdkEvents.at(-1).clockDomain = 'foreign'),
    (x) => (x.scoreEvidence.sdkEvents.at(-1).monotonicMs = 29),
  ]) {
    const bad = raw();
    mutate(bad);
    assert.equal(values(bad, 'engine-project')['project.toolRoundTrip'], undefined);
  }
  const incomplete = raw();
  incomplete.scoreEvidence.sdkEvents.splice(4, 1);
  assert.equal(values(incomplete, 'engine-project')['project.hostOverhead'], undefined);
});
test('renderer timing requires opaque exact terminal mapping; stale generation, hidden missing endpoint and reversed clocks cannot score', () => {
  for (const mutate of [
    (x) => (x.scoreEvidence.renderer.turnToken = 'b'.repeat(64)),
    (x) => (x.scoreEvidence.sdkEvents[0].operationId = 'old'),
    (x) => (x.native.terminal.rendererOwnerToken = 'old'),
    (x) => (x.scoreEvidence.renderer.clockDomain = 'other'),
    (x) => (x.scoreEvidence.renderer.firstVisibleDomAt = null),
    (x) => (x.scoreEvidence.renderer.firstVisibleDomAt = 9),
    (x) => (x.scoreEvidence.renderer.visibleMessageId = null),
  ]) {
    const bad = raw();
    mutate(bad);
    assert.equal(values(bad, 'engine-project')['project.firstFeedback'], undefined);
  }
  const cancelled = raw();
  cancelled.kind = 'fault-hang';
  cancelled.native.terminal.cancelled = true;
  cancelled.outcome = cancelled.expected = 'cancelled';
  assert.equal(values(cancelled, 'engine-concurrent')['concurrent.cancel'], 10);
  assert.equal(values(cancelled, 'fault-recovery')['fault.stop'], 10);
  cancelled.native.terminal.rendererOwnerToken = 'stale';
  assert.equal(values(cancelled, 'engine-concurrent')['concurrent.cancel'], undefined);
});
test('concurrent input consumes trusted actual visible edit feedback only for its streaming owner', () => {
  const r = raw();
  r.interaction = {
    input: {
      ownerId: 'owner',
      committedTextMatches: true,
      overlapsStream: true,
      dropped: 0,
      start: 12,
      end: 30,
      stream: [{ at: 16 }],
      inputTimings: [
        {
          confirmed: true,
          trusted: true,
          endpoint: 'beforeinput-to-visible-editor-dom',
          timeOrigin: 1000,
          clockDomain: 'renderer:1000',
          start: 13,
          end: 17,
        },
      ],
    },
  };
  assert.equal(values(r, 'engine-concurrent')['concurrent.input'], 4);
  for (const field of ['committedTextMatches', 'overlapsStream']) {
    const b = structuredClone(r);
    b.interaction.input[field] = false;
    assert.equal(values(b, 'engine-concurrent')['concurrent.input'], undefined);
  }
  const other = structuredClone(r);
  other.ownerId = 'other';
  assert.equal(values(other, 'engine-concurrent')['concurrent.input'], undefined);
  const missing = structuredClone(r);
  missing.interaction.input.inputTimings.push({ confirmed: false });
  assert.equal(values(missing, 'engine-concurrent')['concurrent.input'], undefined);
});
test('queue residence never comes from queue length or absent samples and rejects cross-owner/client/clock receipt', () => {
  const r = raw(),
    attributes = {
      ownerSessionId: 'owner',
      clientId: 'second',
      boundary: 'coordinator-queue-mutation',
    };
  r.scoreEvidence.queueInput = {
    ownerId: 'owner',
    clientId: 'second',
    queuedWhileBusy: true,
    pendingConfirmed: true,
    settledReady: { confirmed: true },
    sdkEvents: [
      event('input.queue', 100, { ...attributes, phase: 'enqueued' }),
      event('input.queue', 180, { ...attributes, phase: 'dequeued' }),
    ],
  };
  assert.equal(values(r, 'engine-concurrent')['concurrent.queueResidence'], 80);
  for (const mutate of [
    (q) => q.sdkEvents.pop(),
    (q) => (q.sdkEvents[1].attributes.clientId = 'other'),
    (q) => (q.sdkEvents[1].clockDomain = 'other'),
    (q) => (q.queuedWhileBusy = false),
    (q) => q.sdkEvents.push(q.sdkEvents[1]),
  ]) {
    const b = structuredClone(r);
    mutate(b.scoreEvidence.queueInput);
    assert.equal(values(b, 'engine-concurrent')['concurrent.queueResidence'], undefined);
  }
});
test('recovery scores restore-to-input-ready only after real busy state, never next full task completion', () => {
  const r = raw(),
    ready = {
      ownerId: 'owner',
      turnInProgress: false,
      pendingCount: 0,
      queueHost: 'host',
      dispatchClientId: null,
      abortPending: false,
      recovery: false,
      credentialSwitchWait: false,
      error: false,
      autoResume: false,
      queuePaused: false,
    };
  r.restoration = { confirmed: true, clockDomain: 'driver', monotonicMs: 20 };
  r.scoreEvidence.recoveryReady = {
    boundary: 'restore-clear-error-to-owned-input-ready-v1',
    ownerId: 'owner',
    clockDomain: 'driver',
    start: 10,
    end: 40,
    confirmed: true,
    before: { ...ready, turnInProgress: true, abortPending: null },
    after: ready,
  };
  assert.equal(values(r, 'fault-recovery')['fault.recover'], 30);
  for (const mutate of [
    (q) => (q.before = q.after),
    (q) => (q.after = { ...q.after, turnInProgress: true }),
    (q) => (q.after = { ...q.after, recovery: true }),
    (q) => (q.after = { ...q.after, dispatchClientId: 'other' }),
    (q) => (q.clockDomain = 'wrong'),
    (q) => (q.end = 9),
  ]) {
    const b = structuredClone(r);
    mutate(b.scoreEvidence.recoveryReady);
    assert.equal(values(b, 'fault-recovery')['fault.recover'], undefined);
  }
});
