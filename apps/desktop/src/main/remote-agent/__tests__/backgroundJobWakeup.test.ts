import { TaskEventInbox } from '../../maker-ipc/task-event-inbox.js';
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  countCommandsHoldingWake,
  type RemoteExecBackgroundDispatchInput,
  DEFAULT_BACKGROUND_WAKE_SETTLE_MS,
  MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS,
  DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS,
  formatBackgroundJobContinuationMessage,
  noteBackgroundWakeQueued,
  noteBackgroundWakeWaiting,
  RemoteExecBackgroundNotifier,
  type BackgroundJobExitEvent,
  type RemoteExecBackgroundContinuation,
} from '../controller/backgroundJobWakeup';
import {
  admitTaskAction,
  assertTaskActionCurrent,
  hasTaskActionAuthorization,
  TaskActionAuthorizationError,
} from '../../maker-ipc/taskActionAuthorization';
import { formatReconnectLocalBackgroundJobsNote } from '../controller/startRemote';
import { RemoteExecutor } from '../executor/executor';
import type { LocalBackgroundTaskLifecycleUpdate } from '../executor/shell';
import { ExecutorGate } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn() };
});

const realSetTimeout = globalThis.setTimeout;

const text = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((item) => item.text ?? '').join('\n');

describe('RemoteExecBackgroundNotifier', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces concurrent job exits into one continuation message after debounce', async () => {
    vi.useFakeTimers();
    const dispatched: Array<{ sessionId: string; clientId: string; message: string }> = [];
    const continuation: RemoteExecBackgroundContinuation = {
      dispatch: vi.fn(async (input) => {
        input.assertDispatchCurrent?.();
        dispatched.push({ sessionId: input.sessionId, clientId: input.clientId, message: input.message });
        return { ok: true, queuedMessageId: input.clientId };
      }),
    };
    let seq = 0;
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-1',
      continuation,
      newId: () => `id-${++seq}`,
    });

    const epoch = notifier.currentEpoch();
    notifier.onJobExited({ id: 'bash_aaaa1111', exitCode: 0, errored: false }, epoch);
    vi.advanceTimersByTime(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS - 200);
    notifier.onJobExited({ id: 'bash_bbbb2222', exitCode: 1, errored: false }, epoch);
    expect(dispatched).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(200);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toEqual({
      sessionId: 'sess-1',
      clientId: 'remote-exec-bg:id-1',
      message: formatBackgroundJobContinuationMessage([
        { id: 'bash_aaaa1111', exitCode: 0, errored: false },
        { id: 'bash_bbbb2222', exitCode: 1, errored: false },
      ]),
    });
    expect(dispatched[0]!.message).toContain('bash_aaaa1111 (exit code 0)');
    expect(dispatched[0]!.message).toContain('bash_bbbb2222 (exit code 1)');
  });

  it('skips dispatch when the job is observed before debounce fires', async () => {
    vi.useFakeTimers();
    const dispatch = vi.fn(async () => ({ ok: true }));
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-obs-early',
      continuation: { dispatch },
      newId: () => 'id-1',
    });

    notifier.onJobExited({ id: 'bash_11112222', exitCode: 0, errored: false }, notifier.currentEpoch());
    notifier.onJobObserved('bash_11112222');

    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS * 2);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('cancels a queued continuation once all jobs in the batch are observed', async () => {
    vi.useFakeTimers();
    const withdrawQueued = vi.fn(() => 'withdrawn' as const);
    const continuation: RemoteExecBackgroundContinuation = {
      dispatch: vi.fn(async (input) => {
        input.assertDispatchCurrent?.();
        return { ok: true, queuedMessageId: `q-${input.clientId}` };
      }),
      withdrawQueued,
    };
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-queued',
      continuation,
      newId: () => 'batch-1',
    });

    const epoch = notifier.currentEpoch();
    notifier.onJobExited({ id: 'bash_1', exitCode: 0, errored: false }, epoch);
    notifier.onJobExited({ id: 'bash_2', exitCode: 0, errored: false }, epoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);

    notifier.onJobObserved('bash_1');
    expect(withdrawQueued).not.toHaveBeenCalled();

    notifier.onJobObserved('bash_2');
    expect(withdrawQueued).toHaveBeenCalledOnce();
    expect(withdrawQueued).toHaveBeenCalledWith('sess-queued', 'q-remote-exec-bg:batch-1');
  });

  it('aborts in-flight dispatch via assertDispatchCurrent and cancels post-enqueue race on observe/dispose', async () => {
    vi.useFakeTimers();
    const withdrawQueued = vi.fn(() => 'withdrawn' as const);
    let releaseDispatch!: () => void;
    let fenceThrew = false;
    const continuation: RemoteExecBackgroundContinuation = {
      dispatch: vi.fn(async (input) => {
        await new Promise<void>((resolve) => {
          releaseDispatch = resolve;
        });
        try {
          input.assertDispatchCurrent?.();
        } catch (error) {
          fenceThrew = true;
          throw error;
        }
        return { ok: true, queuedMessageId: input.clientId };
      }),
      withdrawQueued,
    };
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-race',
      continuation,
      newId: () => 'race-1',
    });

    notifier.onJobExited({ id: 'bash_race', exitCode: 0, errored: false }, notifier.currentEpoch());
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);

    notifier.onJobObserved('bash_race');
    releaseDispatch();
    await Promise.resolve();
    await Promise.resolve();

    expect(fenceThrew).toBe(true);
    expect(withdrawQueued).not.toHaveBeenCalled();
  });

  it('suppresses pre-abort jobs after onAbort() while allowing post-abort jobs to wake normally', async () => {
    vi.useFakeTimers();
    const withdrawQueued = vi.fn(() => 'withdrawn' as const);
    const dispatched: string[] = [];
    const continuation: RemoteExecBackgroundContinuation = {
      dispatch: vi.fn(async (input) => {
        input.assertDispatchCurrent?.();
        dispatched.push(input.message);
        return { ok: true, queuedMessageId: input.clientId };
      }),
      withdrawQueued,
    };
    let seq = 0;
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-abort',
      continuation,
      newId: () => `id-${++seq}`,
    });

    const preAbortEpoch = notifier.currentEpoch();
    notifier.onJobExited({ id: 'bash_old_enqueued', exitCode: 0, errored: false }, preAbortEpoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    expect(dispatched).toHaveLength(1);

    notifier.onAbort();
    expect(withdrawQueued).toHaveBeenCalledWith('sess-abort', 'remote-exec-bg:id-1');

    notifier.onJobExited({ id: 'bash_old_late', exitCode: 0, errored: false }, preAbortEpoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    expect(dispatched).toHaveLength(1);

    const postAbortEpoch = notifier.currentEpoch();
    expect(postAbortEpoch).toBeGreaterThan(preAbortEpoch);
    notifier.onJobExited({ id: 'bash_new', exitCode: 2, errored: false }, postAbortEpoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]).toContain('bash_new');
    expect(dispatched[1]).toContain('exit code 2');
  });

  it('cancels pending and queued continuations on dispose() and ignores subsequent exits', async () => {
    vi.useFakeTimers();
    const withdrawQueued = vi.fn(() => 'withdrawn' as const);
    const dispatch = vi.fn(async (input: { clientId: string; assertDispatchCurrent?: () => void }) => {
      input.assertDispatchCurrent?.();
      return { ok: true, queuedMessageId: input.clientId };
    });
    let seq = 0;
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-dispose',
      continuation: { dispatch, withdrawQueued },
      newId: () => `id-${++seq}`,
    });

    const epoch = notifier.currentEpoch();
    notifier.onJobExited({ id: 'bash_1', exitCode: 0, errored: false }, epoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    notifier.onJobExited({ id: 'bash_2', exitCode: 0, errored: false }, epoch);

    notifier.dispose();
    expect(withdrawQueued).toHaveBeenCalledWith('sess-dispose', 'remote-exec-bg:id-1');

    notifier.onJobExited({ id: 'bash_3', exitCode: 0, errored: false }, notifier.currentEpoch());
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS * 2);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('coalesces still-queued batches across >32 flushes without losing cancellation and skips already-consumed batches', async () => {
    vi.useFakeTimers();
    const queued = new Map<string, string>();
    const continuation: RemoteExecBackgroundContinuation = {
      dispatch: vi.fn(async (input) => {
        input.assertDispatchCurrent?.();
        queued.set(input.clientId, input.message);
        return { ok: true, queuedMessageId: input.clientId };
      }),
      withdrawQueued: vi.fn((_sessionId, clientId) => queued.delete(clientId) ? 'withdrawn' as const : 'absent' as const),
    };
    let seq = 0;
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-many-batches',
      continuation,
      newId: () => `b-${++seq}`,
    });

    const epoch = notifier.currentEpoch();
    for (let i = 1; i <= 40; i += 1) {
      notifier.onJobExited({ id: `bash_${i}`, exitCode: 0, errored: false }, epoch);
      await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    }

    expect(queued.size).toBe(1);
    const [coalescedMessage] = [...queued.values()];
    expect(coalescedMessage).toContain('bash_1 (exit code 0)');
    expect(coalescedMessage).toContain('bash_40 (exit code 0)');

    for (let i = 1; i <= 39; i += 1) {
      notifier.onJobObserved(`bash_${i}`);
    }
    expect(queued.size).toBe(1);
    notifier.onJobObserved('bash_40');
    expect(queued.size).toBe(0);

    notifier.onJobExited({ id: 'bash_consumed', exitCode: 0, errored: false }, epoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    expect(queued.size).toBe(1);
    queued.clear();

    notifier.onJobExited({ id: 'bash_fresh', exitCode: 1, errored: false }, epoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    expect(queued.size).toBe(1);
    const [freshMessage] = [...queued.values()];
    expect(freshMessage).toContain('bash_fresh');
    expect(freshMessage).not.toContain('bash_consumed');
  });

  it('dispatches background continuations without inheriting an expired ambient task-action context', async () => {
    let current = true;
    const decision = await admitTaskAction(
      { sessionId: 'other-session', server: 'cindy_helper', tool: 'send_to_session', args: { targetSessionId: 'other' } },
      {
        key: 'expired-input',
        ownerInput: true,
        delegated: true,
        assertCurrent: async () => {
          if (!current) throw new TaskActionAuthorizationError('The active input changed.');
        },
      },
    );
    if (!decision.ok || !decision.run) throw new Error('expected ambient task action to be admitted');

    const warn = vi.fn();
    let dispatchSawAuth: boolean | undefined;
    let timerSawStore: boolean | undefined;
    const dispatched: string[] = [];
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-bg-isolated',
      continuation: {
        dispatch: vi.fn(async (input) => {
          dispatchSawAuth = hasTaskActionAuthorization();
          await assertTaskActionCurrent();
          input.assertDispatchCurrent?.();
          dispatched.push(input.message);
          return { ok: true, queuedMessageId: input.clientId };
        }),
      },
      newId: () => 'id-isolated',
      coalesceMs: 0,
      log: { warn },
    });

    await decision.run(async () => {
      setTimeout(() => {
        timerSawStore = hasTaskActionAuthorization();
      }, 0);
      notifier.onJobExited({ id: 'bash_after_expiry', exitCode: 0, errored: false }, notifier.currentEpoch());
    });
    current = false;

    await vi.waitFor(() => {
      expect(timerSawStore).toBe(true);
      expect(dispatched).toHaveLength(1);
    });

    expect(dispatchSawAuth).toBe(false);
    expect(dispatched[0]).toContain('bash_after_expiry completed (exit code 0)');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('TaskEventInbox (remote background events)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(opts?: {
    beforeEnqueue?: (state: { ready: boolean; runningCommands: number }) => void | Promise<void>;
    beforeSend?: (input: RemoteExecBackgroundDispatchInput) => Promise<void>;
    rejectSends?: number;
    beforeReject?: () => void;
    throwSends?: number;
    unrestored?: boolean;
    failLogs?: boolean;
    failSampling?: boolean;
    withdrawable?: boolean;
  }) {
    vi.useFakeTimers();
    const state = { ready: false, runningCommands: 0 };
    const logged: Array<[string, Record<string, unknown> | undefined]> = [];
    const sent: string[] = [];
    let rejectionsLeft = opts?.rejectSends ?? 0;
    let throwsLeft = opts?.throwSends ?? 0;
    let restored = !opts?.unrestored;
    const log = {
      info: (message: string, meta?: Record<string, unknown>) => {
        if (opts?.failLogs) throw new Error('log unavailable');
        logged.push([message, meta]);
      },
    };
    const commandsHoldingWake = () => {
      if (opts?.failSampling) throw new TypeError('unexpected task snapshot');
      return state.runningCommands > 0 ? { engine: 'codex', running: state.runningCommands } : null;
    };
    const deferral = new TaskEventInbox<RemoteExecBackgroundDispatchInput>({
      settleMs: DEFAULT_BACKGROUND_WAKE_SETTLE_MS,
      maxAttempts: MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS,
      log: { warn: () => undefined },
      policy: {
        eligible: () => state.ready && restored,
        prepare: async () => {
          restored = true;
        },
        onWaiting: (input) => noteBackgroundWakeWaiting(input, commandsHoldingWake, log),
        onDelivered: (input) => noteBackgroundWakeQueued(input, log),
        removeDelivered: () => opts?.withdrawable === true && sent.pop() !== undefined,
        deliver: async (input) => {
          if (rejectionsLeft > 0) {
            rejectionsLeft -= 1;
            opts?.beforeReject?.();
            return { ok: false };
          }
          if (throwsLeft > 0) {
            throwsLeft -= 1;
            throw new Error('host temporarily unavailable');
          }
          await opts?.beforeSend?.(input);
          await opts?.beforeEnqueue?.(state);
          input.assertDispatchCurrent?.();
          sent.push(input.message);
          return { ok: true, queuedMessageId: input.clientId };
        },
      },
    });
    let seq = 0;
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-wake',
      continuation: deferral,
      newId: () => `w-${++seq}`,
    });
    const exit = async (id: string) => {
      notifier.onJobExited({ id, exitCode: 0, errored: false }, notifier.currentEpoch());
      await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    };
    const signal = async () => {
      deferral.notifyAvailability('sess-wake');
      await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKE_SETTLE_MS);
    };
    return { state, sent, logged, notifier, exit, signal };
  }

  it('holds the wake while the turn runs and delivers it once when the session can start a new turn', async () => {
    const t = setup();
    await t.exit('bash_install');
    expect(t.sent).toEqual([]);

    await t.signal();
    expect(t.sent).toEqual([]);

    t.state.ready = true;
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_install');

    await t.signal();
    expect(t.sent).toHaveLength(1);
  });

  it('delivers right away when the session is already idle', async () => {
    const t = setup();
    t.state.ready = true;
    await t.exit('bash_ci');
    expect(t.sent).toHaveLength(1);
  });

  it.each([
    { name: 'the model already read the result', drop: (n: RemoteExecBackgroundNotifier) => n.onJobObserved('bash_tests') },
    { name: 'the user stopped the turn', drop: (n: RemoteExecBackgroundNotifier) => n.onAbort() },
    { name: 'the task was closed', drop: (n: RemoteExecBackgroundNotifier) => n.dispose() },
  ])('sends nothing later when $name while the wake was held', async ({ drop }) => {
    const t = setup();
    await t.exit('bash_tests');
    drop(t.notifier);
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toEqual([]);
  });

  it('does not invalidate a still-delivering retained batch when a newer result arrives', async () => {
    let release!: () => void;
    const t = setup({
      beforeSend: async (input) => {
        if (input.message.includes('bash_first')) await new Promise<void>(resolve => { release = resolve; });
      },
    });
    await t.exit('bash_first');
    t.state.ready = true;
    await t.signal();
    expect(release).toBeTypeOf('function');
    await t.exit('bash_second');
    expect(t.sent).toEqual([]);
    release();
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKE_SETTLE_MS + 1);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[0]).toContain('bash_first');
    expect(t.sent[1]).toContain('bash_second');
  });

  it('rebuilds the payload when a result is observed during asynchronous handoff', async () => {
    let release!: () => void;
    const t = setup({
      beforeSend: async (input) => {
        if (input.message.includes('bash_observed')) await new Promise<void>(resolve => { release = resolve; });
      },
    });
    t.notifier.onJobExited({ id: 'bash_observed', exitCode: 0, errored: false }, t.notifier.currentEpoch());
    await t.exit('bash_remaining');
    t.state.ready = true;
    await t.signal();
    expect(release).toBeTypeOf('function');
    t.notifier.onJobObserved('bash_observed');
    release();
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKE_SETTLE_MS + 1);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_remaining');
    expect(t.sent[0]).not.toContain('bash_observed');
  });

  it('renders only still-unobserved results when a retained batch is finally dispatched', async () => {
    const t = setup();
    await t.exit('bash_read');
    await t.exit('bash_unread');
    t.notifier.onJobObserved('bash_read');
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_unread');
    expect(t.sent[0]).not.toContain('bash_read');
  });

  it('preserves a delivering batch when coalescing cannot retract it', async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const beforeEnqueue = vi.fn().mockImplementationOnce(() => blocked);
    const t = setup({ beforeEnqueue });
    await t.exit('bash_read');
    await t.exit('bash_first');
    t.state.ready = true;
    await t.signal();
    expect(beforeEnqueue).toHaveBeenCalledTimes(1);
    await t.exit('bash_second');
    t.notifier.onJobObserved('bash_read');
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_first');
    expect(t.sent[0]).not.toContain('bash_read');
    await t.signal();
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]).toContain('bash_second');
  });

  it('does not retry a rejected wake invalidated during delivery', async () => {
    let notifier: RemoteExecBackgroundNotifier;
    const beforeEnqueue = vi.fn();
    const t = setup({ rejectSends: 1, beforeReject: () => notifier.onAbort(), beforeEnqueue });
    notifier = t.notifier;
    await t.exit('bash_old');
    t.state.ready = true;
    await t.signal();
    await t.signal();
    expect(beforeEnqueue).not.toHaveBeenCalled();
    await t.exit('bash_new');
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_new');
  });

  it('restores the session queue before deciding, so an unrestored session still gets its wake', async () => {
    const t = setup({ unrestored: true });
    t.state.ready = true;
    await t.exit('bash_cold');
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_cold');
  });

  it('retries a held wake on the next idle when its delivery is rejected', async () => {
    const t = setup({ rejectSends: 1 });
    await t.exit('bash_deploy');
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toEqual([]);

    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_deploy');
  });

  it('re-holds a wake whose immediate delivery is rejected', async () => {
    const t = setup({ rejectSends: 1 });
    t.state.ready = true;
    await t.exit('bash_reconnect');
    expect(t.sent).toEqual([]);

    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_reconnect');
  });

  it.each([
    { name: 'held until the turn ends', readyAtExit: false },
    { name: 'delivered right away', readyAtExit: true },
  ])('re-holds a wake whose delivery throws ($name)', async ({ readyAtExit }) => {
    const t = setup({ throwSends: 1 });
    t.state.ready = readyAtExit;
    await t.exit('bash_flaky');
    t.state.ready = true;
    await t.signal();
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_flaky');
  });

  it('drops a wake whose job is read while its delivery is in flight', async () => {
    let notifier: RemoteExecBackgroundNotifier | undefined;
    const t = setup({ beforeEnqueue: () => notifier?.onJobObserved('bash_read') });
    notifier = t.notifier;
    await t.exit('bash_read');
    t.state.ready = true;
    await t.signal();
    await t.signal();
    expect(t.sent).toEqual([]);
  });

  it('carries the jobs of a wake abandoned after repeated rejections into the next batch', async () => {
    const t = setup({ rejectSends: MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS });
    await t.exit('bash_first');
    t.state.ready = true;
    for (let attempt = 0; attempt <= MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS; attempt += 1) await t.signal();
    expect(t.sent).toEqual([]);

    await t.exit('bash_second');
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_first');
    expect(t.sent[0]).toContain('bash_second');
  });

  it('keeps holding when a new turn starts between the readiness check and the enqueue', async () => {
    let flipped = false;
    const t = setup({
      beforeEnqueue: (state) => {
        if (flipped) return;
        flipped = true;
        state.ready = false;
      },
    });
    t.state.ready = true;
    await t.exit('bash_build');
    expect(t.sent).toEqual([]);

    t.state.ready = true;
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_build');
  });

  it('logs once that running commands hold a wake back, and once how long it waited after merging', async () => {
    const t = setup();
    t.state.runningCommands = 2;
    await t.exit('bash_first');
    await t.signal();
    expect(t.logged).toEqual([
      ['remote-exec background wake waits for other commands', { engine: 'codex', finishedCommands: 1, runningCommands: 2 }],
    ]);

    t.state.runningCommands = 1;
    await t.exit('bash_second');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.logged).toHaveLength(1);

    t.state.runningCommands = 0;
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.logged).toHaveLength(2);
    expect(t.logged[1]).toEqual(['remote-exec background wake queued after waiting for other commands',
      { engine: 'codex', finishedCommands: 2, waitedMs: DEFAULT_BACKGROUND_WAKE_SETTLE_MS * 2 + DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS + 60_000 }]);

    await t.exit('bash_third');
    expect(t.sent).toHaveLength(2);
    expect(t.logged).toHaveLength(2);
  });

  it.each([
    { name: 'sampling the running commands', failure: { failSampling: true } },
    { name: 'writing the log', failure: { failLogs: true } },
  ])('keeps delivery and cancellation intact when $name fails', async ({ failure }) => {
    const t = setup(failure);
    t.state.runningCommands = 1;
    await t.exit('bash_read');
    t.notifier.onJobObserved('bash_read');
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toEqual([]);

    t.state.ready = false;
    await t.exit('bash_unread');
    t.state.ready = true;
    await t.signal();
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_unread');
  });

  it('logs the wait of a batch once when it is withdrawn from the queue and merged again', async () => {
    const t = setup({ withdrawable: true });
    t.state.runningCommands = 1;
    await t.exit('bash_first');
    t.state.ready = true;
    await t.signal();
    expect(t.logged).toHaveLength(2);

    t.state.ready = false;
    await t.exit('bash_second');
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_first');
    expect(t.sent[0]).toContain('bash_second');
    expect(t.logged).toHaveLength(2);
  });

  it('logs the wait when a command starts between the readiness check and the enqueue', async () => {
    let flipped = false;
    const t = setup({
      beforeEnqueue: (state) => {
        if (flipped) return;
        flipped = true;
        state.ready = false;
        state.runningCommands = 1;
      },
    });
    t.state.ready = true;
    await t.exit('bash_build');
    t.state.runningCommands = 0;
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.logged.map(([message]) => message)).toEqual([
      'remote-exec background wake waits for other commands',
      'remote-exec background wake queued after waiting for other commands',
    ]);
  });

  it('does not blame running commands while another wake is being delivered', async () => {
    let release!: () => void;
    const t = setup({ beforeEnqueue: () => new Promise<void>((resolve) => { release = resolve; }) });
    t.state.ready = true;
    await t.exit('bash_first');
    t.state.runningCommands = 1;
    await t.exit('bash_second');
    expect(t.logged).toEqual([]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent).toHaveLength(1);
  });

  it('ignores malformed task snapshots when attributing the wait', () => {
    expect(countCommandsHoldingWake({
      agentKind: 'codex',
      isTurnRunning: () => false,
      listBackgroundTasks: () => [{ backgroundCommandKind: 'work' } as never],
      countPendingWakeContinuations: () => 0,
    }, { canDispatchImmediately: true, hasPendingInteraction: false })).toBeNull();
  });

  it('logs nothing when a wake only waits for the current turn or is dropped while commands run', async () => {
    const t = setup();
    await t.exit('bash_turn');
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.logged).toEqual([]);

    t.state.ready = false;
    t.state.runningCommands = 1;
    await t.exit('bash_stopped');
    t.notifier.onAbort();
    t.state.runningCommands = 0;
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.logged).toHaveLength(1);
  });

  it.each([
    { name: 'only local commands', change: {}, tasks: ['bash_a', 'bash_b'], held: { engine: 'pi', running: 2 } },
    { name: 'no command', change: {}, tasks: [], held: null },
    { name: 'also a task of the agent', change: {}, tasks: ['bash_a', 'agent-task'], held: null },
    { name: 'a running turn', change: { turn: true }, tasks: ['bash_a'], held: null },
    { name: 'a pending question', change: { question: true }, tasks: ['bash_a'], held: null },
    { name: 'a queued message', change: { queued: true }, tasks: ['bash_a'], held: null },
    { name: 'a pending native wake', change: { nativeWakes: 1 }, tasks: ['bash_a'], held: null },
  ])('attributes the wait to other commands only when nothing else blocks: $name', ({ change, tasks, held }) => {
    const c: { turn?: boolean; question?: boolean; queued?: boolean; nativeWakes?: number } = change;
    expect(countCommandsHoldingWake({
      agentKind: 'pi',
      isTurnRunning: () => c.turn === true,
      listBackgroundTasks: () => tasks.map((taskId) => ({ taskId,
        ...(taskId.startsWith('bash_') ? { taskType: 'local_bash', backgroundCommandKind: 'service' as const } : { taskType: 'local_agent' }) })),
      countPendingWakeContinuations: () => c.nativeWakes ?? 0,
    }, { canDispatchImmediately: c.queued !== true, hasPendingInteraction: c.question === true })).toEqual(held);
  });
});

describe('RemoteExecutor background exit notifications', () => {
  let root: string;
  let project: string;
  let children: ChildProcess[];

  beforeEach(() => {
    children = [];
    vi.mocked(spawn).mockImplementation(() => {
      const child = new ChildProcess();
      children.push(child);
      return child;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-bg-wakeup-'));
    project = path.join(root, 'project');
    fs.mkdirSync(project, { recursive: true });
  });

  afterAll(async () => {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }).catch(() => undefined);
  });

  async function closeExecutor(executor: RemoteExecutor): Promise<void> {
    if (!vi.isFakeTimers() || process.platform !== 'win32') {
      await executor.close();
      return;
    }
    let done = false;
    const closing = executor.close().finally(() => {
      done = true;
    });
    while (!done) {
      await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
      if (!done) await vi.advanceTimersByTimeAsync(30);
    }
    await closing;
  }

  function makeExecutor(hooks: {
    epoch?: () => number;
    onExit?: (event: BackgroundJobExitEvent, startedEpoch: number) => void;
    onObserved?: (id: string) => void;
    onWork?: (workingCount: number) => void;
    onTaskUpdate?: (update: LocalBackgroundTaskLifecycleUpdate) => void;
    beforeWorktreeAccess?: () => Promise<void>;
    backgroundWorkTimeoutMs?: number;
    compactToolCatalog?: boolean;
  }) {
    const workspace = new ExecutorWorkspace({ workingDir: project });
    const gate = new ExecutorGate(workspace, 'full');
    return new RemoteExecutor({
      workspace,
      gate,
      rgPath: 'rg',
      tempDir: path.join(root, `tmp-${Math.random().toString(16).slice(2)}`),
      ...(hooks.compactToolCatalog !== undefined ? { compactToolCatalog: hooks.compactToolCatalog } : {}),
      ...(hooks.backgroundWorkTimeoutMs !== undefined
        ? { backgroundWorkTimeoutMs: hooks.backgroundWorkTimeoutMs }
        : {}),
      ...(hooks.epoch ? { backgroundNotificationEpoch: hooks.epoch } : {}),
      ...(hooks.onExit ? { onBackgroundJobExit: hooks.onExit } : {}),
      ...(hooks.onObserved ? { onBackgroundJobObserved: hooks.onObserved } : {}),
      ...(hooks.onWork ? { onBackgroundWorkChanged: hooks.onWork } : {}),
      ...(hooks.onTaskUpdate ? { onBackgroundTaskUpdate: hooks.onTaskUpdate } : {}),
      ...(hooks.beforeWorktreeAccess ? { beforeWorktreeAccess: hooks.beforeWorktreeAccess } : {}),
    });
  }

  it('notifies on work command exit, skips service commands, and suppresses on KillShell / close', async () => {
    vi.useFakeTimers();
    const exits: Array<{ event: BackgroundJobExitEvent; epoch: number }> = [];
    const observed: string[] = [];
    const epoch = 3;
    const executor = makeExecutor({
      epoch: () => epoch,
      onExit: (event, startedEpoch) => exits.push({ event, epoch: startedEpoch }),
      onObserved: (id) => observed.push(id),
    });

    try {
      const bashDef = executor.toolDefinitions().find((tool) => tool.name === 'Bash');
      expect(bashDef?.description).toContain('notify you automatically when they finish');

      const workStarted = text(await executor.callTool('Bash', {
        command: 'echo work-done; exit 7',
        run_in_background: true,
      }));
      const workId = /ID: (bash_[0-9a-f]+)/.exec(workStarted)?.[1];
      expect(workId).toBeTruthy();
      expect(workStarted).toContain('notified automatically when it finishes');

      expect(children).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(exits).toEqual([]);
      expect(text(await executor.callTool('BashOutput', { bash_id: workId }))).toContain('<status>running</status>');
      children[0]!.emit('exit', 7, null);
      expect(exits).toEqual([{
        event: { id: workId!, exitCode: 7, errored: false },
        epoch: 3,
      }]);

      const readRes = text(await executor.callTool('BashOutput', { bash_id: workId }));
      expect(readRes).toContain('<status>completed</status>');
      expect(readRes).toContain('<exit_code>7</exit_code>');
      expect(observed).toContain(workId);

      const serviceStarted = text(await executor.callTool('Bash', {
        command: 'false && pnpm dev',
        run_in_background: true,
      }));
      const serviceId = /ID: (bash_[0-9a-f]+)/.exec(serviceStarted)?.[1];
      expect(serviceId).toBeTruthy();
      expect(serviceStarted).not.toContain('notified automatically');

      expect(children).toHaveLength(2);
      children[1]!.emit('exit', 1, null);
      const serviceOutput = text(await executor.callTool('BashOutput', { bash_id: serviceId }));
      expect(serviceOutput).toContain('<status>completed</status>');
      expect(exits.some((item) => item.event.id === serviceId)).toBe(false);

      const killedStarted = text(await executor.callTool('Bash', {
        command: 'sleep 30',
        run_in_background: true,
      }));
      const killedId = /ID: (bash_[0-9a-f]+)/.exec(killedStarted)?.[1];
      expect(killedId).toBeTruthy();
      const killRes = text(await executor.callTool('KillShell', { shell_id: killedId }));
      expect(killRes).toContain('Successfully killed');
      expect(observed).toContain(killedId);
      expect(children).toHaveLength(3);
      children[2]!.emit('exit', 1, null);
      expect(text(await executor.callTool('BashOutput', { bash_id: killedId }))).toContain('<status>killed</status>');
      expect(exits.some((item) => item.event.id === killedId)).toBe(false);

      const closedStarted = text(await executor.callTool('Bash', {
        command: 'sleep 30',
        run_in_background: true,
      }));
      const closedId = /ID: (bash_[0-9a-f]+)/.exec(closedStarted)?.[1];
      expect(closedId).toBeTruthy();
      await closeExecutor(executor);
      expect(children).toHaveLength(4);
      children[3]!.emit('exit', 1, null);
      expect(exits.some((item) => item.event.id === closedId)).toBe(false);
    } finally {
      await closeExecutor(executor);
    }
  });

  it('reports how many running background commands will still wake the session as they start, exit, are killed, are orphaned by a stop, or the executor closes', async () => {
    const work: number[] = [];
    let epoch = 1;
    const executor = makeExecutor({
      epoch: () => epoch,
      onExit: () => undefined,
      onWork: (count) => work.push(count),
    });
    const start = async (command: string) =>
      /ID: (bash_[0-9a-f]+)/.exec(text(await executor.callTool('Bash', { command, run_in_background: true })))?.[1];

    try {
      await start('pnpm test');
      await start('pnpm dev');
      expect(work).toEqual([1]);
      const buildId = await start('pnpm build');
      expect(work).toEqual([1, 2]);
      await executor.callTool('KillShell', { shell_id: buildId });
      expect(work).toEqual([1, 2, 1]);
      children[2]!.emit('exit', 143, null);
      children[0]!.emit('exit', 0, null);
      expect(work).toEqual([1, 2, 1, 0]);

      await start('pnpm test');
      epoch += 1;
      executor.syncBackgroundWork();
      await start('pnpm lint');
      expect(work).toEqual([1, 2, 1, 0, 1, 0, 1]);
      await executor.close();
      expect(work).toEqual([1, 2, 1, 0, 1, 0, 1, 0]);
    } finally {
      await executor.close();
    }
  });

  it('tells the model that the notification waits for the other background commands still running', async () => {
    const executor = makeExecutor({ epoch: () => 1, onExit: () => undefined });
    const start = async (command: string) => text(await executor.callTool('Bash', { command, run_in_background: true }));
    const id = (started: string) => /ID: (bash_[0-9a-f]+)/.exec(started)?.[1];
    const waits = 'only be notified after all of them finish';
    const alone = 'notified automatically when it finishes';
    const service = 'you will not be notified when other background commands finish';

    try {
      const firstService = await start('pnpm dev');
      expect(firstService).not.toContain(service);
      const tests = await start('pnpm test');
      expect(tests).toContain(waits);
      expect(tests).toContain('BashOutput before ending your turn');
      expect(tests).toContain('do not start it again or poll in a loop');
      expect(tests).not.toContain('foreground');
      expect(tests).not.toContain('no need to poll');

      await executor.callTool('KillShell', { shell_id: id(firstService) });
      children[1]!.emit('exit', 0, null);
      expect(await start('pnpm build')).toContain(alone);
      expect(await start('pnpm start')).toContain(service);

      children[2]!.emit('exit', 0, null);
      await executor.callTool('BashOutput', { bash_id: id(tests) });
      await executor.callTool('KillShell', { shell_id: [...executor.listActiveBackgroundTasks()][0]!.taskId });
      expect(await start('pnpm dev')).toContain(service);
    } finally {
      await executor.close();
    }
  });

  it('does not mention notifications for a service when nothing is waiting to be reported or nothing can notify', async () => {
    const notifying = makeExecutor({ epoch: () => 1, onExit: () => undefined });
    const silent = makeExecutor({});
    const start = async (executor: RemoteExecutor, command: string) =>
      text(await executor.callTool('Bash', { command, run_in_background: true }));
    try {
      const tests = await start(notifying, 'pnpm test');
      children[0]!.emit('exit', 0, null);
      await notifying.callTool('BashOutput', { bash_id: /ID: (bash_[0-9a-f]+)/.exec(tests)?.[1] });
      expect(await start(notifying, 'pnpm dev')).not.toContain('notified');
      await start(silent, 'pnpm test');
      expect(await start(silent, 'pnpm build')).not.toContain('notified');
      expect(await start(silent, 'pnpm dev')).not.toContain('notified');
    } finally {
      await notifying.close();
      await silent.close();
    }
  });

  it('snapshots startedEpoch before async startup prep so an abort during launch suppresses exit wakeup', async () => {
    const exits: Array<{ event: BackgroundJobExitEvent; epoch: number }> = [];
    let epoch = 1;
    let releasePrep!: () => void;
    let prepReached!: () => void;
    const prepReachedPromise = new Promise<void>((resolve) => {
      prepReached = resolve;
    });
    const executor = makeExecutor({
      epoch: () => epoch,
      onExit: (event, startedEpoch) => exits.push({ event, epoch: startedEpoch }),
      beforeWorktreeAccess: async () => {
        prepReached();
        await new Promise<void>((resolve) => {
          releasePrep = resolve;
        });
      },
    });

    try {
      const startPromise = executor.callTool('Bash', {
        command: 'echo pre-abort-done',
        run_in_background: true,
      });
      await prepReachedPromise;
      epoch += 1;
      releasePrep();

      const startedText = text(await startPromise);
      const jobId = /ID: (bash_[0-9a-f]+)/.exec(startedText)?.[1];
      expect(jobId).toBeTruthy();
      expect(startedText).not.toContain('notified automatically');

      expect(children).toHaveLength(1);
      children[0]!.emit('exit', 0, null);
      expect(exits).toEqual([{
        event: { id: jobId!, exitCode: 0, errored: false },
        epoch: 1,
      }]);
    } finally {
      await executor.close();
    }
  });

  it('titles background commands with the agent description, reports the exit code, and keeps the output file after exit', async () => {
    const updates: LocalBackgroundTaskLifecycleUpdate[] = [];
    const executor = makeExecutor({ onTaskUpdate: (u) => updates.push(u) });
    try {
      const started = text(await executor.callTool('Bash', {
        command: 'pnpm test',
        description: '运行单测',
        run_in_background: true,
      }));
      const id = /ID: (bash_[0-9a-f]+)/.exec(started)?.[1]!;
      expect(updates[0]).toMatchObject({ taskId: id, status: 'running', title: '运行单测', command: 'pnpm test' });
      expect(updates[0]!.summary).toBeUndefined();
      expect(executor.listActiveBackgroundTasks()[0]).toMatchObject({ taskId: id, title: '运行单测' });
      const outputFile = executor.findBackgroundTaskOutputFile(id);
      expect(outputFile).toMatch(new RegExp(`${id}\\.output$`));

      children[0]!.emit('exit', 2, null);
      expect(updates.at(-1)).toMatchObject({ taskId: id, status: 'failed', summary: 'Exit code 2' });
      expect(executor.listActiveBackgroundTasks()).toEqual([]);
      expect(executor.findBackgroundTaskOutputFile(id)).toBe(outputFile);
      expect(executor.findBackgroundTaskOutputFile('bash_missing')).toBeUndefined();
    } finally {
      await executor.close();
    }
  });

  it('times out hung work background commands with timed_out wakeup while sparing service commands', async () => {
    vi.useFakeTimers();
    const exits: Array<{ event: BackgroundJobExitEvent; epoch: number }> = [];
    const observed: string[] = [];
    const work: number[] = [];
    const taskUpdates: Array<[string, LocalBackgroundTaskLifecycleUpdate['status'], 'work' | 'service']> = [];
    const executor = makeExecutor({
      backgroundWorkTimeoutMs: 5_000,
      epoch: () => 2,
      onExit: (event, startedEpoch) => exits.push({ event, epoch: startedEpoch }),
      onObserved: (id) => observed.push(id),
      onWork: (count) => work.push(count),
      onTaskUpdate: (u) => taskUpdates.push([u.taskId, u.status, u.backgroundCommandKind]),
    });

    try {
      const fullBash = executor.toolDefinitions().find((tool) => tool.name === 'Bash');
      expect(fullBash?.description).toContain('60 minutes');
      expect(fullBash?.description).toContain('7200000');
      const compactExecutor = makeExecutor({ compactToolCatalog: true });
      const compactBash = compactExecutor.toolDefinitions().find((tool) => tool.name === 'Bash');
      expect(compactBash?.description).toContain('bg work 60m, max 2h');
      await compactExecutor.close();

      const workStarted = text(await executor.callTool('Bash', {
        command: 'pnpm --filter @cindy/desktop typecheck',
        run_in_background: true,
        timeout: 1_000,
      }));
      const workId = /ID: (bash_[0-9a-f]+)/.exec(workStarted)?.[1]!;
      const serviceStarted = text(await executor.callTool('Bash', {
        command: 'pnpm dev',
        run_in_background: true,
      }));
      const serviceId = /ID: (bash_[0-9a-f]+)/.exec(serviceStarted)?.[1]!;

      expect(executor.listActiveBackgroundTasks().map((t) => [t.taskId, t.backgroundCommandKind])).toEqual([
        [workId, 'work'],
        [serviceId, 'service'],
      ]);
      expect(work).toEqual([1]);
      expect(taskUpdates).toEqual([
        [workId, 'running', 'work'],
        [serviceId, 'running', 'service'],
      ]);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(exits).toEqual([]);

      await vi.advanceTimersByTimeAsync(3_100);
      expect(text(await executor.callTool('BashOutput', { bash_id: workId }))).toContain('<status>running</status>');
      expect(observed).not.toContain(workId);

      await vi.advanceTimersByTimeAsync(2_600);
      expect(exits).toEqual([{
        event: { id: workId, exitCode: null, errored: false, timedOut: true },
        epoch: 2,
      }]);
      expect(work).toEqual([1, 0]);
      expect(taskUpdates).toContainEqual([workId, 'failed', 'work']);
      expect(formatBackgroundJobContinuationMessage([exits[0]!.event])).toContain(
        `Background command ${workId} timed out.`,
      );
      expect(formatBackgroundJobContinuationMessage([
        exits[0]!.event,
        { id: 'bash_ok', exitCode: 0, errored: false },
      ])).toContain(`- ${workId} (timed out)`);

      const out = text(await executor.callTool('BashOutput', { bash_id: workId }));
      expect(out).toContain('<status>timed_out</status>');
      expect(out).toContain('Background command timed out after 5s');
      expect(observed).toContain(workId);

      expect(executor.listActiveBackgroundTasks().map((t) => t.taskId)).toEqual([serviceId]);
      expect(executor.stopBackgroundTask('bash_missing')).toBe(false);
      expect(executor.stopBackgroundTask(serviceId)).toBe(true);
      expect(executor.listActiveBackgroundTasks()).toEqual([]);
      expect(taskUpdates).toContainEqual([serviceId, 'stopped', 'service']);

      Object.defineProperty(children[0]!, 'pid', { value: 999_999, configurable: true });
      const spawnMock = vi.mocked(spawn);
      const killsBeforeClose = spawnMock.mock.calls.filter(([cmd]) => cmd === 'taskkill').length;
      const processKillSpy = process.platform !== 'win32'
        ? vi.spyOn(process, 'kill').mockImplementation(() => true)
        : undefined;
      await closeExecutor(executor);
      if (process.platform === 'win32') {
        const killsAfterClose = spawnMock.mock.calls.filter(([cmd]) => cmd === 'taskkill').length;
        expect(killsAfterClose).toBeGreaterThan(killsBeforeClose);
      } else {
        expect(processKillSpy).toHaveBeenCalledWith(-999_999, 'SIGTERM');
      }
    } finally {
      await closeExecutor(executor);
    }
  });

  it('builds reconnect notice only for current-epoch running or unobserved local jobs without leaking commands', async () => {
    let epoch = 1;
    const executor = makeExecutor({
      epoch: () => epoch,
      onExit: () => undefined,
    });
    try {
      expect(formatReconnectLocalBackgroundJobsNote(executor.listLocalBackgroundJobsForReconnectNotice())).toBeUndefined();

      const oldText = text(await executor.callTool('Bash', { command: 'echo secret-old', run_in_background: true }));
      const oldId = /ID: (bash_[0-9a-f]+)/.exec(oldText)?.[1]!;
      epoch += 1;

      const runningText = text(await executor.callTool('Bash', { command: 'pnpm test --secret-token', run_in_background: true }));
      const runningId = /ID: (bash_[0-9a-f]+)/.exec(runningText)?.[1]!;
      const doneText = text(await executor.callTool('Bash', { command: 'echo done-secret', run_in_background: true }));
      const doneId = /ID: (bash_[0-9a-f]+)/.exec(doneText)?.[1]!;
      children[2]!.emit('exit', 0, null);

      const summary = executor.listLocalBackgroundJobsForReconnectNotice();
      expect(summary).toEqual([
        { id: runningId, status: 'running', exitCode: null },
        { id: doneId, status: 'completed', exitCode: 0 },
      ]);
      const note = formatReconnectLocalBackgroundJobsNote(summary)!;
      expect(note).toContain(`${runningId} (running)`);
      expect(note).toContain(`${doneId} (completed, exit code 0)`);
      expect(note).not.toContain(oldId);
      expect(note).not.toContain('secret');

      await executor.callTool('BashOutput', { bash_id: doneId });
      expect(executor.listLocalBackgroundJobsForReconnectNotice()).toEqual([
        { id: runningId, status: 'running', exitCode: null },
      ]);
    } finally {
      await executor.close();
    }
  });
});
