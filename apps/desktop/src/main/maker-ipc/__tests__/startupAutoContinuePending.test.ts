import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { noteHostAutoContinueSessionPatch, setHostAutoContinuePendingRegistry } from '../../localDb/sessionInterruptionBoot.js';
import {
  STARTUP_AUTO_CONTINUE_DECISION_MAX_MS,
  STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS,
  StartupAutoContinuePending,
  type StartupAutoContinuePendingDeps,
} from '../startupAutoContinuePending.js';

interface FakeTimer {
  fn: () => void;
  fireAt: number;
  cleared: boolean;
}

function createHarness(interruptions: { sessionId: string; startedAt: number }[], overrides: Partial<StartupAutoContinuePendingDeps> = {}) {
  let now = 0;
  let scope = 'owner-a';
  const timers: FakeTimer[] = [];
  const patches: [string, Record<string, unknown>][] = [];
  const deps: StartupAutoContinuePendingDeps = {
    currentScope: () => scope,
    isEnabled: () => true,
    readBootInterruption: vi.fn(async (sessionId) => interruptions.find((row) => row.sessionId === sessionId)?.startedAt ?? null),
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
  const isPending = (sessionId: string, startedAt = interruptions.find((row) => row.sessionId === sessionId)?.startedAt ?? 1000) =>
    registry.isPending(sessionId, startedAt);
  return { registry, isPending, patches, flush, advanceBy, deps, switchOwner: (next: string) => { scope = next; } };
}

describe('StartupAutoContinuePending', () => {
  it('shows every interruption as waiting until the decision, then reveals only tasks outside the batch', async () => {
    const h = createHarness([
      { sessionId: 'resumed', startedAt: 1000 },
      { sessionId: 'ineligible', startedAt: 900 },
    ]);
    expect(h.isPending('resumed')).toBe(true);
    expect(h.isPending('ineligible')).toBe(true);

    h.registry.decide('owner-a', ['resumed']);
    await h.flush();
    expect(h.isPending('resumed')).toBe(true);
    expect(h.isPending('ineligible')).toBe(false);
    expect(h.patches).toEqual([['ineligible', { interruptedTurnStartedAt: 900, autoContinuePending: false }]]);
    expect(h.deps.readBootInterruption).not.toHaveBeenCalled();

    h.registry.decide('owner-a', []);
    await h.flush();
    expect(h.isPending('resumed')).toBe(true);
    expect(h.patches).toHaveLength(1);
  });

  it('keeps a dispatched task waiting until the turn-ended ack, without ever showing red', async () => {
    const h = createHarness([{ sessionId: 'resumed', startedAt: 1000 }]);
    h.registry.decide('owner-a', ['resumed']);
    h.registry.noteDispatched('resumed');
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS - 1);
    expect(h.isPending('resumed')).toBe(true);

    expect(h.registry.noteTurnEnded('resumed')).toBe(true);
    expect(h.isPending('resumed')).toBe(false);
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
    expect(h.isPending('superseded')).toBe(true);
    expect(h.isPending('stuck')).toBe(true);
    h.registry.release('superseded');
    await h.flush();
    expect(h.patches).toEqual([['superseded', { interruptedTurnStartedAt: 1000, autoContinuePending: false }]]);

    h.registry.noteDispatched('stuck');
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS);
    expect(h.isPending('stuck')).toBe(false);
    expect(h.patches.at(-1)).toEqual(['stuck', { interruptedTurnStartedAt: 1100, autoContinuePending: false }]);
    expect(vi.mocked(h.deps.readBootInterruption).mock.calls).toEqual([['superseded'], ['stuck']]);
  });

  it('reveals an interrupted Worker as soon as its own dispatch is refused', async () => {
    const h = createHarness([{ sessionId: 'worker', startedAt: 1000 }]);
    h.registry.decide('owner-a', ['worker']);
    h.registry.noteDispatchStarting('worker', 1000, 'startup');
    h.registry.noteDispatched('worker');
    h.registry.noteWorkerDispatchRefused('worker', 'other-input', () => true);
    expect(h.deps.readBootInterruption).not.toHaveBeenCalled();
    h.registry.noteWorkerDispatchRefused('worker', 'startup', () => true);
    await h.flush();

    expect(h.patches).toEqual([['worker', { interruptedTurnStartedAt: 1000, autoContinuePending: false }]]);
    expect(h.isPending('worker')).toBe(false);
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS);
    expect(h.deps.readBootInterruption).toHaveBeenCalledExactlyOnceWith('worker');
    expect(h.patches).toHaveLength(1);
  });

  it('does not mark a new turn interrupted if it starts before a refusal finishes restoring the old marker', async () => {
    const h = createHarness([{ sessionId: 'worker', startedAt: 1000 }]);
    h.registry.decide('owner-a', ['worker']);
    h.registry.noteDispatchStarting('worker', 1000, 'startup');
    let current = true;
    h.registry.noteWorkerDispatchRefused('worker', 'startup', () => current);
    current = false;
    await h.flush();
    expect(h.patches).toEqual([['worker', { autoContinuePending: false }]]);
  });

  it('reveals a cancelled Worker during the initial probe without reading storage', () => {
    const h = createHarness([{ sessionId: 'worker', startedAt: 1000 }]);
    expect(h.isPending('worker')).toBe(true);
    h.registry.release('worker');
    expect(h.isPending('worker')).toBe(false);
    expect(h.patches).toEqual([['worker', { interruptedTurnStartedAt: 1000, autoContinuePending: false }]]);
    expect(h.deps.readBootInterruption).not.toHaveBeenCalled();
    h.registry.decide('owner-a', []);
    expect(h.patches).toHaveLength(1);
  });

  it('does not restore a provisional interruption acknowledged before the decision', () => {
    const h = createHarness([{ sessionId: 'task', startedAt: 1000 }]);
    expect(h.isPending('task')).toBe(true);
    expect(h.registry.noteTurnEnded('task')).toBe(true);
    h.registry.decide('owner-a', []);
    expect(h.patches).toEqual([]);
  });

  it.each(['before any projection', 'after the batch decision'] as const)(
    'does not re-register an acknowledged interruption from a delayed read (%s)', async (timing) => {
      const h = createHarness([{ sessionId: 'task', startedAt: 1000 }]);
      setHostAutoContinuePendingRegistry(h.registry);
      onTestFinished(() => setHostAutoContinuePendingRegistry(null));
      if (timing === 'after the batch decision') h.registry.decide('owner-a', ['task']);
      expect(noteHostAutoContinueSessionPatch('task', { lastTurnEndedAt: 1000 })).toBe(false);
      expect(noteHostAutoContinueSessionPatch('task', { clearedAt: new Date(900).toISOString() })).toBe(false);
      expect(h.isPending('task')).toBe(false);
      if (timing === 'before any projection') h.registry.decide('owner-a', []);
      h.registry.noteDispatchStarting('task', 1000);
      h.registry.noteDispatched('task');
      await h.advanceBy(STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS);
      expect(h.patches).toEqual([]);
    },
  );

  it('admits an interruption newer than an early acknowledgement and forgets it on owner change', () => {
    const h = createHarness([{ sessionId: 'task', startedAt: 1000 }]);
    expect(h.registry.noteTurnEnded('task', 1000)).toBe(false);
    expect(h.isPending('task')).toBe(false);
    expect(h.isPending('task', 1100)).toBe(true);
    expect(h.isPending('task')).toBe(false);
    h.registry.decide('owner-a', []);
    expect(h.patches).toEqual([['task', { interruptedTurnStartedAt: 1100, autoContinuePending: false }]]);
    h.switchOwner('owner-b');
    expect(h.isPending('task')).toBe(true);
  });

  it('does not restore alerts outside the visible list at decision, dispatch failure or timeout', async () => {
    const visible = ['excluded', 'timed-out', 'failed'].map((sessionId) => ({ sessionId, startedAt: 1000 }));
    const h = createHarness(visible);
    setHostAutoContinuePendingRegistry(h.registry);
    onTestFinished(() => setHostAutoContinuePendingRegistry(null));
    for (const { sessionId } of visible) expect(h.isPending(sessionId)).toBe(true);
    expect(noteHostAutoContinueSessionPatch('timed-out', { lastTurnEndedAt: 999 })).toBe(false);
    expect(noteHostAutoContinueSessionPatch('timed-out', { lastTurnEndedAt: null })).toBe(false);
    visible.shift();
    expect(noteHostAutoContinueSessionPatch('excluded', { status: 'archived' })).toBe(true);
    h.registry.decide('owner-a', ['timed-out', 'failed']);
    expect(h.patches).toEqual([]);

    h.registry.noteDispatched('timed-out');
    visible.shift();
    expect(noteHostAutoContinueSessionPatch('timed-out', { status: 'archived' })).toBe(false);
    h.registry.release('failed');
    visible.shift();
    expect(noteHostAutoContinueSessionPatch('failed', { hiddenAt: new Date(1100).toISOString() })).toBe(true);
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS);
    expect(h.patches).toEqual([['timed-out', { autoContinuePending: false }]]);
    expect(h.isPending('timed-out')).toBe(false);
  });

  it('does not re-show an interruption acknowledged while a dispatch release is reading it', async () => {
    const h = createHarness([{ sessionId: 'task', startedAt: 1000 }]);
    h.registry.decide('owner-a', ['task']);
    expect(h.isPending('task')).toBe(true);
    h.registry.release('task');
    setHostAutoContinuePendingRegistry(h.registry);
    onTestFinished(() => setHostAutoContinuePendingRegistry(null));
    expect(noteHostAutoContinueSessionPatch('task', { lastTurnEndedAt: 1000 })).toBe(true);
    await h.flush();
    expect(h.patches).toEqual([]);
  });

  it('only drops the flag when a released task is no longer interrupted (it already started)', async () => {
    const h = createHarness([]);
    h.registry.decide('owner-a', ['running']);
    expect(h.isPending('running')).toBe(true);
    h.registry.release('running');
    await h.flush();
    expect(h.patches).toEqual([['running', { autoContinuePending: false }]]);
  });

  it('reveals interruptions when no decision arrives, and decides afresh for a new owner', async () => {
    const h = createHarness([{ sessionId: 'a', startedAt: 1000 }]);
    expect(h.isPending('a')).toBe(true);
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DECISION_MAX_MS);
    expect(h.isPending('a')).toBe(false);
    expect(h.patches).toEqual([['a', { interruptedTurnStartedAt: 1000, autoContinuePending: false }]]);

    h.switchOwner('owner-b');
    expect(h.isPending('a')).toBe(true);
    h.registry.decide('owner-a', ['a']);
    expect(h.isPending('other')).toBe(true);
  });

  it('never hides interruptions while automatic continuation is turned off', () => {
    const h = createHarness([{ sessionId: 'a', startedAt: 1000 }], { isEnabled: () => false });
    expect(h.isPending('a')).toBe(false);
    expect(h.registry.noteTurnEnded('a')).toBe(false);
  });

  it('switches a slow startup batch back to waiting before dispatch and ends it on acceptance', async () => {
    const h = createHarness([{ sessionId: 'late', startedAt: 1000 }, { sessionId: 'skipped', startedAt: 900 }]);
    expect(h.isPending('late')).toBe(true);
    expect(h.isPending('skipped')).toBe(true);
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DECISION_MAX_MS);
    expect(h.patches[0]).toEqual(['late', { interruptedTurnStartedAt: 1000, autoContinuePending: false }]);

    h.registry.decide('owner-a', ['late', 'skipped']);
    expect(h.isPending('late')).toBe(false);
    expect(h.isPending('skipped')).toBe(false);
    h.registry.release('skipped');
    h.registry.noteDispatchStarting('skipped', 900);
    await h.flush();
    h.registry.noteDispatchStarting('late', 1000);
    expect(h.isPending('late')).toBe(true);
    h.registry.noteDispatched('late');
    expect(h.patches.at(-1)).toEqual(['late', { interruptedTurnStartedAt: null, autoContinuePending: true }]);
    expect(h.registry.noteTurnEnded('late')).toBe(true);
    await h.advanceBy(STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS);
    expect(h.patches).toEqual([
      ['late', { interruptedTurnStartedAt: 1000, autoContinuePending: false }],
      ['skipped', { interruptedTurnStartedAt: 900, autoContinuePending: false }],
      ['late', { interruptedTurnStartedAt: null, autoContinuePending: true }],
    ]);
  });

  it('drops waiting without inventing a red alert when a release cannot verify visibility', async () => {
    const h = createHarness([
      { sessionId: 'failed', startedAt: 1000 }, { sessionId: 'acknowledged', startedAt: 900 },
    ], {
      readBootInterruption: vi.fn(async () => {
        throw new Error('database temporarily unavailable');
      }),
    });
    h.registry.decide('owner-a', ['failed', 'acknowledged']);
    expect(h.isPending('failed')).toBe(true);
    expect(h.isPending('acknowledged')).toBe(true);
    h.registry.release('failed');
    h.registry.release('acknowledged');
    expect(h.registry.noteTurnEnded('acknowledged')).toBe(true);
    await h.flush();
    expect(h.patches).toEqual([['failed', { autoContinuePending: false }]]);

    h.switchOwner('owner-b');
    h.registry.decide('owner-b', ['other']);
    expect(h.isPending('other', 1100)).toBe(true);
    h.registry.release('other');
    h.switchOwner('owner-c');
    await h.flush();
    expect(h.patches).toHaveLength(1);
  });

  it('reads the master switch once per owner, as of startup', async () => {
    const isEnabled = vi.fn(() => true);
    const h = createHarness([{ sessionId: 'a', startedAt: 1000 }], { isEnabled });
    h.registry.decide('owner-a', ['a']);
    for (let index = 0; index < 5; index += 1) h.isPending('a');
    isEnabled.mockReturnValue(false);
    expect(h.isPending('a')).toBe(true);
    expect(isEnabled).toHaveBeenCalledTimes(1);

    h.switchOwner('owner-b');
    expect(h.isPending('a')).toBe(false);
    expect(isEnabled).toHaveBeenCalledTimes(2);
  });
});
