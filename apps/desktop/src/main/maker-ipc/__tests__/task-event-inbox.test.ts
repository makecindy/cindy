import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskEventInbox, notifyTaskInboxAvailability, type TaskEvent } from '../task-event-inbox.js';

describe('task event inbox', () => {
  let ready: boolean;
  let sent: string[];
  let inbox: TaskEventInbox<TaskEvent>;
  beforeEach(() => {
    vi.useFakeTimers();
    ready = false;
    sent = [];
    inbox = new TaskEventInbox({
      policy: {
        eligible: () => ready,
        deliver: async event => {
          event.assertDispatchCurrent?.();
          sent.push(event.clientId);
          return { ok: true };
        },
      },
      settleMs: 2000,
      availabilitySettleMs: 0,
      maxAttempts: 3,
      pollWhileBlocked: true,
    });
  });

  afterEach(() => {
    inbox.clear();
    vi.useRealTimers();
  });

  it('coalesces repeated eligibility registrations and reacts to the task signal before the fallback', async () => {
    const event = { sessionId: 'task', clientId: 'user-queue' };
    inbox.defer(event);
    inbox.defer(event);
    expect(vi.getTimerCount()).toBe(1);
    ready = true;
    notifyTaskInboxAvailability('elsewhere');
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([]);
    notifyTaskInboxAvailability('task');
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(['user-queue']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('owns distinct queued payloads, coalesces duplicate identity, and withdraws only matching messages', () => {
    const first = { sessionId: 'task', clientId: 'one', text: 'original' };
    const second = { sessionId: 'task', clientId: 'two', text: 'another message' };
    inbox.enqueue(first);
    const duplicate = { ...first, text: 'duplicate replay' };
    inbox.enqueue(duplicate);
    inbox.enqueue(second);
    inbox.enqueue({ sessionId: 'other', clientId: 'two' });
    expect(inbox.count('task')).toBe(2);
    expect(inbox.pending('task')).toEqual([first, second]);
    expect(inbox.removePending('task', event => event.clientId === 'two')).toEqual([second]);
    expect(inbox.pending('other')).toEqual([{ sessionId: 'other', clientId: 'two' }]);
    const accepted = vi.fn();
    expect(inbox.takeNext('task', accepted)).toBe(true);
    expect(accepted).toHaveBeenCalledExactlyOnceWith(first);
    expect(inbox.count('task')).toBe(0);
  });

  it('returns a rejected handoff to the head, preserving context and skipping stale messages', () => {
    const context = new AsyncLocalStorage<string>();
    const one = { sessionId: 'task', clientId: 'one' };
    context.run('first', () => inbox.enqueue(one));
    context.run('second', () => inbox.enqueue({ sessionId: 'task', clientId: 'two' }));
    inbox.enqueue({ sessionId: 'task', clientId: 'obsolete', isCurrent: () => false }, true);
    context.run('unrelated-terminal', () => {
      expect(inbox.takeNext('task', event => {
        expect(event).toBe(one);
        expect(context.getStore()).toBe('first');
        inbox.enqueue(event, true);
      })).toBe(true);
      expect(inbox.takeNext('task', event => {
        expect(event).toBe(one);
        expect(context.getStore()).toBe('first');
      })).toBe(true);
      expect(inbox.takeNext('task', event => {
        expect(event.clientId).toBe('two');
        expect(context.getStore()).toBe('second');
      })).toBe(true);
    });
    expect(inbox.pending('task')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('distinguishes withdrawn, in-flight and absent messages for safe merging', async () => {
    let release!: (receipt: { ok: boolean }) => void;
    inbox.clear();
    inbox = new TaskEventInbox({
      policy: {
        eligible: () => ready,
        deliver: () => new Promise(resolve => { release = resolve; }),
      },
      settleMs: 150,
      maxAttempts: 3,
    });
    ready = true;
    const active = inbox.dispatch({ sessionId: 'task', clientId: 'active' });
    await vi.advanceTimersByTimeAsync(0);
    await inbox.dispatch({ sessionId: 'task', clientId: 'waiting' });
    expect(inbox.withdrawQueued('task', 'active')).toBe('in-flight');
    expect(inbox.withdrawQueued('task', 'waiting')).toBe('withdrawn');
    expect(inbox.withdrawQueued('task', 'waiting')).toBe('absent');
    release({ ok: true });
    await active;
    expect(inbox.withdrawQueued('task', 'active')).toBe('absent');
  });

  it('does not let a newly arrived fact overtake an older retained fact', async () => {
    await inbox.dispatch({ sessionId: 'task', clientId: 'first' });
    ready = true;
    await inbox.dispatch({ sessionId: 'task', clientId: 'second' });
    await vi.advanceTimersByTimeAsync(2);
    expect(sent).toEqual(['first', 'second']);
  });

  it('leaves further source messages to the receiving turn terminal handoff, not unrelated idle signals', async () => {
    inbox.defer({ sessionId: 'task', clientId: 'first' });
    inbox.enqueue({ sessionId: 'task', clientId: 'second' });
    ready = true;
    notifyTaskInboxAvailability('task');
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(['first']);
    notifyTaskInboxAvailability('task');
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toEqual(['first']);
    expect(inbox.takeNext('task', event => sent.push(event.clientId))).toBe(true);
    expect(sent).toEqual(['first', 'second']);
  });

  it.each(['take', 'take-durable-first', 'timer'] as const)('keeps a durable wake armed when a volatile input is handed off by %s', async mode => {
    const volatile = { sessionId: 'task', clientId: 'volatile' };
    const durable = { sessionId: 'task', clientId: 'durable-wake' };
    if (mode === 'take-durable-first') inbox.defer(durable);
    inbox.enqueue(volatile);
    inbox.defer(durable);
    if (mode !== 'timer') {
      expect(inbox.takeNext('task', event => sent.push(event.clientId), event => event.clientId === 'volatile')).toBe(true);
    } else {
      ready = true;
      notifyTaskInboxAvailability('task');
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(sent).toEqual(['volatile']);
    ready = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toEqual(['volatile']);
    ready = true;
    notifyTaskInboxAvailability('task');
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(['volatile', 'durable-wake']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops expired registrations independently of whether the task becomes eligible', async () => {
    let valid = true;
    inbox.defer({ sessionId: 'task', clientId: 'expired', isCurrent: () => valid });
    valid = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(inbox.has('task', 'expired')).toBe(false);
    ready = true;
    notifyTaskInboxAvailability('task');
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not inherit the authorization context of an availability signal', async () => {
    const context = new AsyncLocalStorage<string>();
    let observed: string | undefined;
    const eligibilityContexts: Array<string | undefined> = [];
    inbox.clear();
    inbox = new TaskEventInbox({
      policy: {
        eligible: () => {
          eligibilityContexts.push(context.getStore());
          return ready;
        },
        deliver: async event => {
          event.assertDispatchCurrent?.();
          observed = context.getStore();
          return { ok: true };
        },
      },
      settleMs: 2000,
      availabilitySettleMs: 0,
      maxAttempts: 1,
      pollWhileBlocked: true,
    });
    context.run('source', () => inbox.defer({ sessionId: 'task', clientId: 'fact' }));
    ready = true;
    context.run('unrelated-waker', () => notifyTaskInboxAvailability('task'));
    await vi.advanceTimersByTimeAsync(1);
    expect(observed).toBe('source');
    expect(eligibilityContexts.length).toBeGreaterThan(0);
    expect(new Set(eligibilityContexts)).toEqual(new Set(['source']));
  });

  it('does not retain an event whose preparation finishes after an owner change', async () => {
    let finishPrepare!: () => void;
    const deliver = vi.fn(async () => ({ ok: true }));
    inbox.clear();
    inbox = new TaskEventInbox({
      policy: {
        prepare: () => new Promise(resolve => { finishPrepare = resolve; }),
        eligible: () => true,
        deliver,
      },
      settleMs: 150,
      maxAttempts: 3,
    });
    const pending = inbox.dispatch({ sessionId: 'task', clientId: 'old' });
    inbox.clear();
    finishPrepare();
    await expect(pending).resolves.toEqual({ ok: false });
    expect(deliver).not.toHaveBeenCalled();
    expect(inbox.has('task', 'old')).toBe(false);
  });

  it('does not re-retain a rejected in-flight event after the owner clears its inbox', async () => {
    let reject!: (result: { ok: boolean }) => void;
    inbox.clear();
    inbox = new TaskEventInbox({
      policy: {
        eligible: () => true,
        deliver: () => new Promise(resolve => { reject = resolve; }),
      },
      settleMs: 150,
      maxAttempts: 3,
    });
    const pending = inbox.dispatch({ sessionId: 'task', clientId: 'old' });
    await vi.advanceTimersByTimeAsync(0);
    inbox.clear();
    reject({ ok: false });
    await expect(pending).resolves.toEqual({ ok: false });
    expect(inbox.has('task', 'old')).toBe(false);
    notifyTaskInboxAvailability('task');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not unregister a replacement event when a retired delivery settles', async () => {
    let release!: (result: { ok: boolean }) => void;
    inbox.clear();
    const deliver = vi.fn(async (event: TaskEvent) => {
      event.assertDispatchCurrent?.();
      if (event.clientId === 'old') return new Promise<{ ok: boolean }>(resolve => { release = resolve; });
      sent.push(event.clientId);
      return { ok: true };
    });
    inbox = new TaskEventInbox({ policy: { eligible: () => ready, deliver }, settleMs: 150, maxAttempts: 3 });
    ready = true;
    const old = inbox.dispatch({ sessionId: 'task', clientId: 'old' });
    await vi.advanceTimersByTimeAsync(0);
    inbox.clear();
    ready = false;
    await inbox.dispatch({ sessionId: 'task', clientId: 'new' });
    release({ ok: false });
    await old;
    ready = true;
    notifyTaskInboxAvailability('task');
    await vi.advanceTimersByTimeAsync(150);
    expect(sent).toEqual(['new']);
  });

  it('wakes a follow-up event retained during an in-flight delivery even without an extra signal', async () => {
    let release!: (result: { ok: boolean }) => void;
    inbox.clear();
    const deliver = vi.fn(async (event: TaskEvent) => {
      event.assertDispatchCurrent?.();
      if (event.clientId === 'first') return new Promise<{ ok: boolean }>(resolve => { release = resolve; });
      sent.push(event.clientId);
      return { ok: true };
    });
    inbox = new TaskEventInbox({ policy: { eligible: () => true, deliver }, settleMs: 150, maxAttempts: 3 });
    const first = inbox.dispatch({ sessionId: 'task', clientId: 'first' });
    await vi.advanceTimersByTimeAsync(0);
    await inbox.dispatch({ sessionId: 'task', clientId: 'second' });
    release({ ok: true });
    await first;
    await vi.advanceTimersByTimeAsync(150);
    expect(sent).toEqual(['second']);
    expect(deliver).toHaveBeenCalledTimes(2);
  });
});
