// Standard tier: the startup "waiting to continue" registry that Desktop main installs for
// session serialization, the interrupted-pending query and turn-ended patches.
// Rule: 2026-12-05 owner request — after a restart, tasks Cindy is resuming must not show the red
// error; red returns only when the automatic continuation fails or gives up
// (docs/product-rules/network-outage-auto-recovery.md).
import { describe, expect, it, vi } from 'vitest';
import {
  STARTUP_AUTO_CONTINUE_DECISION_MAX_MS,
  STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS,
  StartupAutoContinuePending,
  type StartupAutoContinuePendingDeps,
  type StartupBootInterruption,
} from '../startupAutoContinuePending.js';

interface FakeTimer {
  fn: () => void;
  fireAt: number;
  cleared: boolean;
}

function createHarness(interruptions: StartupBootInterruption[], overrides: Partial<StartupAutoContinuePendingDeps> = {}) {
  let now = 0;
  let scope = 'owner-a';
  const timers: FakeTimer[] = [];
  const patches: [string, Record<string, unknown>][] = [];
  const deps: StartupAutoContinuePendingDeps = {
    currentScope: () => scope,
    isEnabled: () => true,
    listBootInterruptions: vi.fn(async (sessionId?: string) =>
      sessionId ? interruptions.filter((row) => row.sessionId === sessionId) : interruptions),
    broadcastPatch: (sessionId, patch) => patches.push([sessionId, patch]),
    setTimer: (fn, delayMs) => {
      const timer: FakeTimer = { fn, fireAt: now + delayMs, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      if (handle) (handle as FakeTimer).cleared = true;
    },
    log: () => {},
    ...overrides,
  };
  const registry = new StartupAutoContinuePending(deps);
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };
  const advanceBy = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter((t) => !t.cleared && t.fireAt <= target).sort((a, b) => a.fireAt - b.fireAt)[0];
      if (!due) break;
      due.cleared = true;
      now = due.fireAt;
      due.fn();
      await flush();
    }
    now = target;
  };
  return { registry, patches, flush, advanceBy, deps, switchOwner: (next: string) => { scope = next; } };
}

describe('StartupAutoContinuePending', () => {
  // Minimal failing input: two pre-boot interruptions, only `resumed` in the online batch. Before
  // the fix both rows were red from boot until provider acceptance; the ineligible one must turn
  // red at the decision, the resumed one only if its continuation fails.
  it('shows every interruption as waiting until the decision, then reveals only tasks outside the batch', async () => {
    const h = createHarness([
      { sessionId: 'resumed', startedAt: 1000 },
      { sessionId: 'ineligible', startedAt: 900 },
    ]);
    expect(h.registry.isPending('resumed')).toBe(true);
    expect(h.registry.isPending('ineligible')).toBe(true);

    h.registry.decide('owner-a', ['resumed']);
    await h.flush();
    expect(h.registry.isPending('resumed')).toBe(true);
    expect(h.registry.isPending('ineligible')).toBe(false);
    expect(h.patches).toEqual([['ineligible', { interruptedTurnStartedAt: 900, autoContinuePending: false }]]);

    // A later outcome (e.g. the runner's final summary) cannot widen the decided batch.
    h.registry.decide('owner-a', []);
    await h.flush();
    expect(h.registry.isPending('resumed')).toBe(true);
    expect(h.patches).toHaveLength(1);
  });

  it('keeps a dispatched task waiting until the turn-ended ack, without ever showing red', async () => {
    const h = createHarness([{ sessionId: 'resumed', startedAt: 1000 }]);
    h.registry.decide('owner-a', ['resumed']);
    h.registry.noteDispatched('resumed');
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS - 1);
    expect(h.registry.isPending('resumed')).toBe(true);

    expect(h.registry.noteTurnEnded('resumed')).toBe(true);
    expect(h.registry.isPending('resumed')).toBe(false);
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS);
    expect(h.patches).toEqual([]);
    expect(h.registry.noteTurnEnded('resumed')).toBe(false);
  });

  it('shows red again when a dispatch is released or is not accepted in time', async () => {
    const h = createHarness([
      { sessionId: 'superseded', startedAt: 1000 },
      { sessionId: 'stuck', startedAt: 1100 },
    ]);
    h.registry.decide('owner-a', ['superseded', 'stuck']);
    h.registry.release('superseded');
    await h.flush();
    expect(h.patches).toEqual([['superseded', { interruptedTurnStartedAt: 1000, autoContinuePending: false }]]);

    h.registry.noteDispatched('stuck');
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS);
    expect(h.registry.isPending('stuck')).toBe(false);
    expect(h.patches.at(-1)).toEqual(['stuck', { interruptedTurnStartedAt: 1100, autoContinuePending: false }]);
    expect(vi.mocked(h.deps.listBootInterruptions).mock.calls).toEqual([[undefined], ['superseded'], ['stuck']]);
  });

  it.each(['batch decision', 'dispatch release'])('does not re-show an interruption acknowledged while reading for %s', async (reason) => {
    const h = createHarness([{ sessionId: 'task', startedAt: 1000 }]);
    h.registry.decide('owner-a', reason === 'batch decision' ? [] : ['task']);
    if (reason === 'dispatch release') h.registry.release('task');
    expect(h.registry.noteTurnEnded('task')).toBe(true);
    await h.flush();
    expect(h.patches).toEqual([]);
  });

  it('only drops the flag when a released task is no longer interrupted (it already started)', async () => {
    const h = createHarness([]);
    h.registry.decide('owner-a', ['running']);
    h.registry.release('running');
    await h.flush();
    expect(h.patches).toEqual([['running', { autoContinuePending: false }]]);
  });

  it('reveals interruptions when no decision arrives, and decides afresh for a new owner', async () => {
    const h = createHarness([{ sessionId: 'a', startedAt: 1000 }]);
    expect(h.registry.isPending('a')).toBe(true);
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DECISION_MAX_MS);
    expect(h.registry.isPending('a')).toBe(false);
    expect(h.patches).toEqual([['a', { interruptedTurnStartedAt: 1000, autoContinuePending: false }]]);

    h.switchOwner('owner-b');
    expect(h.registry.isPending('a')).toBe(true);
    // A stale decision for the previous owner does not settle the new one.
    h.registry.decide('owner-a', ['a']);
    expect(h.registry.isPending('other')).toBe(true);
  });

  it('never hides interruptions while automatic continuation is turned off', () => {
    const h = createHarness([{ sessionId: 'a', startedAt: 1000 }], { isEnabled: () => false });
    expect(h.registry.isPending('a')).toBe(false);
    expect(h.registry.noteTurnEnded('a')).toBe(false);
  });

  it('switches a slow startup batch back to waiting before dispatch and ends it on acceptance', async () => {
    const h = createHarness([{ sessionId: 'late', startedAt: 1000 }]);
    expect(h.registry.isPending('late')).toBe(true);
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DECISION_MAX_MS);
    expect(h.patches).toEqual([['late', { interruptedTurnStartedAt: 1000, autoContinuePending: false }]]);

    h.registry.decide('owner-a', ['late']);
    h.registry.noteDispatchStarting('late');
    h.registry.noteDispatched('late');
    expect(h.patches.at(-1)).toEqual(['late', { interruptedTurnStartedAt: null, autoContinuePending: true }]);
    expect(h.registry.noteTurnEnded('late')).toBe(true);
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS);
    expect(h.patches).toHaveLength(2);
  });

  // Serialization asks once per interrupted row on every list read; the switch is a settings file.
  it('reads the master switch once per owner, as of startup', async () => {
    const isEnabled = vi.fn(() => true);
    const h = createHarness([{ sessionId: 'a', startedAt: 1000 }], { isEnabled });
    h.registry.decide('owner-a', ['a']);
    for (let i = 0; i < 5; i += 1) h.registry.isPending('a');
    // Turning the switch off later does not strand a continuation that is already queued.
    isEnabled.mockReturnValue(false);
    expect(h.registry.isPending('a')).toBe(true);
    expect(isEnabled).toHaveBeenCalledTimes(1);

    h.switchOwner('owner-b');
    expect(h.registry.isPending('a')).toBe(false);
    expect(isEnabled).toHaveBeenCalledTimes(2);
  });
});
