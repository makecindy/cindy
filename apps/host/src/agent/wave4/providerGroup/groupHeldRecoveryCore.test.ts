import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostGroupHeldRecovery } from './groupHeldRecoveryCore.ts';

type Terminal = { orcaTerminal: { id: string } | null; groupTerminal: { id: string } | null };

function build() {
  const state = { owner: 'a', generation: 1 };
  const calls: string[] = [];
  const held = createHostGroupHeldRecovery<{ message: string }, Terminal>({
    capture: (_id, data) => ({ message: String((data as { message?: unknown }).message) }),
    persist: (id, row) => { calls.push(`persist:${id}:${row.message}`); },
    surface: (id, detail) => { calls.push(`surface:${id}:${detail.message}`); },
    settleFailure: id => { calls.push(`settle:${id}`); },
    releaseHold: (id, holdId) => { calls.push(`hold:${id}:${holdId}`); return true; },
    deliverTerminal: (id, terminal, restored) => { calls.push(`terminal:${id}:${terminal.orcaTerminal?.id}:${restored === true}`); },
    bookkeeping: {
      stashSuppressedError: (id, detail, token) => { calls.push(`adopt-error:${id}:${detail.message}:${token}`); },
      stashOrcaSuppressedTerminal: (id, terminal) => { calls.push(`adopt-orca:${id}:${terminal.id}`); },
      stashBotGroupSuppressedTerminal: (id, terminal) => { calls.push(`adopt-group:${id}:${terminal.id}`); },
    },
    noteUserAction: id => { calls.push(`user:${id}`); },
    ownerKey: () => state.owner,
    holdGeneration: () => state.generation,
    log: { info() {} },
  });
  return { held, calls, state };
}
const stash = (h: ReturnType<typeof build>, holdId = 1, withTerminal = false) => {
  h.held.errors.stash('s', holdId, { message: 'limit' });
  if (withTerminal) h.held.terminals.stash('s', holdId, { orcaTerminal: { id: 'w' }, groupTerminal: null });
};

test('a held error is shown exactly once when its hold is released, and never again', () => {
  const h = build();
  stash(h);
  h.held.held.release('s', 1);
  h.held.settleAll();
  h.held.held.release('s', 1);
  assert.deepEqual(h.calls.filter(call => !call.startsWith('hold:')), ['persist:s:limit', 'surface:s:limit', 'settle:s']);
  assert.equal(h.held.pendingCount(), 0);
});

test('a resumed hold drops the error silently and a handed-over error reaches the bookkeeping once', () => {
  const h = build();
  stash(h, 1);
  h.held.held.discard('s', 1);
  stash(h, 2, true);
  h.held.held.adopt('s', 2, 7);
  h.held.settleAll();
  assert.deepEqual(h.calls.filter(call => !call.startsWith('hold:')), ['adopt-error:s:limit:7', 'adopt-orca:s:w', 'settle:s']);
  assert.equal(h.held.pendingCount(), 0);
});

test('an account change or hold generation change drops held errors and reports instead of writing the old session', () => {
  for (const change of ['owner', 'generation'] as const) {
    const h = build();
    stash(h, 1, true);
    if (change === 'owner') h.state.owner = 'b'; else h.state.generation++;
    h.held.settleAll();
    assert.deepEqual(h.calls.filter(call => !call.startsWith('hold:')), [], change);
    assert.equal(h.held.pendingCount(), 0, change);
  }
});

test('closing settles every hold that is still waiting, one outcome each', () => {
  const h = build();
  stash(h, 1, true);
  h.held.errors.stash('t', 2, { message: 'other' });
  h.held.settleAll();
  h.held.settleAll();
  const outcomes = h.calls.filter(call => !call.startsWith('hold:'));
  assert.deepEqual(outcomes.sort(), ['persist:s:limit', 'persist:t:other', 'settle:s', 'settle:t', 'surface:s:limit', 'surface:t:other', 'terminal:s:w:false'].sort());
});

test('a worker terminal waits for the continuation outcome: dropped when dispatched, delivered when not', () => {
  for (const dispatched of [true, false]) {
    const h = build();
    stash(h, 1, true);
    h.held.held.discard('s', 1);
    assert.equal(h.held.hasPendingContinuation('s'), true);
    h.held.settleContinuation('s', dispatched, true);
    h.held.settleAll();
    const delivered = h.calls.filter(call => call.startsWith('terminal:'));
    assert.deepEqual(delivered, dispatched ? [] : ['terminal:s:w:true']);
    assert.equal(h.held.pendingCount(), 0);
  }
});

test('a hold that timed out reports the worker and the user action path', () => {
  const h = build();
  stash(h, 1, true);
  assert.equal(h.held.held.hasWorkerTerminal('s', 1), true);
  h.held.held.noteUserAction('s');
  assert.deepEqual(h.calls.filter(call => call.startsWith('user:')), ['user:s']);
});
