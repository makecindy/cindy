import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostTurnEvidence } from './groupTurnEvidenceCore.ts';

const signals = { message: 'Selected model is at capacity', reason: 'upstream-overload', errorStatus: 529 } as never;

function build(options: { pool?: boolean; binding?: boolean } = {}) {
  const session = { generation: 1, getTurnGeneration() { return this.generation; } } as { generation: number; getTurnGeneration(): number; agentDeviceId?: unknown };
  const evidence = createHostTurnEvidence({
    getSession: () => session, isLocalAccountPoolTurn: () => options.pool === true,
    hasLocalAccountGroupBinding: () => options.binding === true,
    isTerminalError: event => event.type === 'error',
  });
  return { session, evidence };
}

test('turns that never use a local account group retry freely', () => {
  assert.equal(build().evidence.canRetry('s', signals, false), true);
});

test('a group turn retries only with evidence from this turn, and a delivered reply blocks a plain retry', () => {
  const h = build({ binding: true });
  assert.equal(h.evidence.canRetry('s', signals, false), false);
  h.evidence.record(h.session, { type: 'status', source: 'codex' });
  assert.equal(h.evidence.canRetry('s', signals, false), true);
  h.evidence.record(h.session, { type: 'text', source: 'codex' });
  assert.equal(h.evidence.canRetry('s', signals, false), false);
  h.session.generation++;
  assert.equal(h.evidence.canRetry('s', signals, false), false);
  const fresh = build({ binding: true });
  fresh.evidence.record(fresh.session, { type: 'status', source: 'codex' });
  assert.equal(fresh.evidence.canRetry('s', signals, false), true);
  fresh.session.generation++;
  assert.equal(fresh.evidence.canRetry('s', signals, false), false);
});

test('a worker pool turn may continue after delivered output but other turns may not', () => {
  const pool = build({ pool: true });
  pool.evidence.record(pool.session, { type: 'tool_use', source: 'pi' });
  assert.equal(pool.evidence.canRetry('s', signals, true), true);
  assert.equal(pool.evidence.canRetry('s', signals, false), false);
});

test('background, remote and foreign-source events are not evidence', () => {
  const h = build({ binding: true });
  h.evidence.record(h.session, { type: 'status', source: 'codex', turnScope: 'background' });
  h.evidence.record(h.session, { type: 'status', source: 'claude-code' });
  h.evidence.record(h.session, { type: 'status', source: 'codex', sessionTurnGeneration: 0 });
  h.session.agentDeviceId = 'device';
  h.evidence.record(h.session, { type: 'status', source: 'codex' });
  const remote = build({ binding: true });
  (remote.session as { remoteHostId?: string }).remoteHostId = 'host';
  remote.evidence.record(remote.session, { type: 'status', source: 'codex' });
  assert.equal(remote.evidence.canRetry('s', signals, false), false);
  assert.equal(h.evidence.canRetry('s', signals, false), false);
});
