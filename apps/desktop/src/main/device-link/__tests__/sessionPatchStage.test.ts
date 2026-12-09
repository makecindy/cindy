import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { DeviceLinkError } from '@cindy/device-link';
import { SessionPatchStage, type SessionPatch } from '../sessionPatchStage';

describe('session patch backpressure', () => {
  const stages: SessionPatchStage[] = [];
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { stages.splice(0).forEach((stage) => stage.dispose()); vi.useRealTimers(); });
  function make(writable = () => true, send = vi.fn(async (_item: SessionPatch, _current: () => boolean) => {})) {
    const stage = new SessionPatchStage(undefined, writable, send, vi.fn());
    stages.push(stage);
    return { stage, send };
  }

  it('merges fields and explicit nulls while retaining every task terminal state', async () => {
    const { stage, send } = make();
    for (let i = 0; i < 2026; i++) stage.enqueue({ sessionId: 'a', patch: { title: String(i) } });
    stage.enqueue({ sessionId: 'a', patch: { model: null } });
    stage.enqueue({ sessionId: 'b', patch: { status: 'deleted' } });
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(send.mock.calls.map(([item]) => item)).toEqual([
      { sessionId: 'a', patch: { title: '2025', model: null } },
      { sessionId: 'b', patch: { status: 'deleted' } },
    ]);
  });

  it('pauses a silent peer while another peer progresses, then paces its backlog', async () => {
    let writable = false;
    const slow = make(() => writable);
    const fast = make();
    for (let i = 0; i < 40; i++) slow.stage.enqueue({ sessionId: String(i), patch: { status: 'archived' } });
    fast.stage.enqueue({ sessionId: 'healthy', patch: { title: 'latest' } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(slow.send).not.toHaveBeenCalled();
    expect(fast.send).toHaveBeenCalledOnce();
    writable = true;
    await vi.advanceTimersByTimeAsync(250);
    expect(slow.send).toHaveBeenCalledTimes(8);
    await vi.advanceTimersByTimeAsync(1000);
    expect(slow.send).toHaveBeenCalledTimes(40);
  });

  it('retains a patch rejected by queue admission', async () => {
    const { stage, send } = make();
    send.mockRejectedValueOnce(new DeviceLinkError('BACKPRESSURE', 'full'));
    stage.enqueue({ sessionId: 'a', patch: { status: 'deleted' } });
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not deliver an older authorized patch after a newer update or unsubscribe', async () => {
    let release!: () => void;
    const sent: SessionPatch[] = [];
    const send = vi.fn(async (item: SessionPatch, current: () => boolean) => {
      await new Promise<void>((resolve) => { release = resolve; });
      if (current()) sent.push(item);
    });
    const { stage } = make(() => true, send);
    stage.enqueue({ sessionId: 'a', patch: { title: 'old' } });
    await vi.advanceTimersByTimeAsync(250);
    stage.enqueue({ sessionId: 'a', patch: { title: 'new' } });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    stage.dispose();
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual([]);
  });

  it('does not let a task updated during its own send starve another task', async () => {
    const sentIds: string[] = [];
    let stage!: SessionPatchStage;
    let n = 0;
    const send = vi.fn(async (item: SessionPatch) => {
      sentIds.push(item.sessionId);
      if (item.sessionId === 'busy') stage.enqueue({ sessionId: 'busy', patch: { title: String(n++) } });
    });
    ({ stage } = make(() => true, send));
    stage.enqueue({ sessionId: 'busy', patch: { title: 'start' } });
    stage.enqueue({ sessionId: 'b', patch: { status: 'deleted' } });
    await vi.advanceTimersByTimeAsync(250);
    expect(sentIds.slice(0, 2)).toEqual(['busy', 'b']);
  });

  it('serves every task within one round under arbitrary concurrent updates', async () => {
    const keys = ['a', 'b', 'c', 'd'];
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(fc.record({ key: fc.constantFrom(...keys), value: fc.nat(99) }), { maxLength: 3 }), { minLength: 1, maxLength: 30 }),
        async (bursts) => {
          let step = 0;
          const latest = new Map<string, Record<string, unknown>>();
          const delivered = new Map<string, Record<string, unknown>>();
          const waited = new Map<string, number>();
          const starved: string[] = [];
          let stage!: SessionPatchStage;
          const put = (key: string, value: number) => {
            latest.set(key, { ...latest.get(key), [`f${value % 3}`]: value });
            if (!waited.has(key)) waited.set(key, 0);
            stage.enqueue({ sessionId: key, patch: { [`f${value % 3}`]: value } });
          };
          const send = async (item: SessionPatch, isCurrent: () => boolean) => {
            for (const [key, count] of waited) {
              if (key === item.sessionId) continue;
              if (count + 1 > keys.length - 1) starved.push(`${key} after ${count + 1} other sends`);
              waited.set(key, count + 1);
            }
            waited.delete(item.sessionId);
            for (const { key, value } of bursts[step++] ?? []) put(key, value);
            if (isCurrent()) delivered.set(item.sessionId, { ...delivered.get(item.sessionId), ...item.patch });
          };
          ({ stage } = make(() => true, vi.fn(send)));
          for (const { key, value } of bursts[step++] ?? []) put(key, value);
          await vi.advanceTimersByTimeAsync(250 * (bursts.length + 4));
          expect(starved).toEqual([]);
          for (const [key, fields] of latest) expect(delivered.get(key)).toMatchObject(fields);
          stage.dispose();
        },
      ),
      { seed: Number(process.env.INVARIANT_SEED ?? 0x4c50), numRuns: Number(process.env.INVARIANT_RUNS ?? 100) },
    );
  });

  it('parks stalled patches when progress notifications exist, wakes on nudge, and keeps bounded polling otherwise', async () => {
    let parkedWritable = false;
    const parkedSend = vi.fn(async (_item: SessionPatch, _current: () => boolean) => {});
    const parked = new SessionPatchStage(undefined, () => parkedWritable, parkedSend, vi.fn(), () => true);
    stages.push(parked);

    let polledWritable = false;
    const polledSend = vi.fn(async (_item: SessionPatch, _current: () => boolean) => {});
    const polled = new SessionPatchStage(undefined, () => polledWritable, polledSend, vi.fn(), () => false);
    stages.push(polled);

    parked.enqueue({ sessionId: 'a', patch: { title: 'wait' } });
    polled.enqueue({ sessionId: 'b', patch: { title: 'poll' } });
    expect(parked.hasActiveTimer).toBe(true);
    expect(polled.hasActiveTimer).toBe(true);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(parkedSend).not.toHaveBeenCalled();
    expect(polledSend).not.toHaveBeenCalled();
    expect(parked.hasActiveTimer).toBe(false);
    expect(polled.hasActiveTimer).toBe(true);

    parkedWritable = true;
    parked.nudge();
    await vi.advanceTimersByTimeAsync(250);
    expect(parkedSend).toHaveBeenCalledExactlyOnceWith({ sessionId: 'a', patch: { title: 'wait' } }, expect.any(Function));
    expect(parked.hasActiveTimer).toBe(false);

    polledWritable = true;
    await vi.advanceTimersByTimeAsync(5_500);
    expect(polledSend).toHaveBeenCalledExactlyOnceWith({ sessionId: 'b', patch: { title: 'poll' } }, expect.any(Function));
    expect(polled.hasActiveTimer).toBe(false);
  });

  it('retains patches on LINK_NOT_OPEN and NOT_CONNECTED and clears timers when take empties the queue', async () => {
    const { stage, send } = make();
    send
      .mockRejectedValueOnce(new DeviceLinkError('LINK_NOT_OPEN', 'control link is closed'))
      .mockRejectedValueOnce(new DeviceLinkError('NOT_CONNECTED', 'relay offline'));
    stage.enqueue({ sessionId: 'a', patch: { title: 'keep' } });
    await vi.advanceTimersByTimeAsync(250);
    expect(stage.size).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(stage.size).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(send).toHaveBeenCalledTimes(3);
    expect(stage.size).toBe(0);
    expect(stage.hasActiveTimer).toBe(false);

    const stalled = make(() => false);
    stalled.stage.enqueue({ sessionId: 'only', patch: { title: 'taken' } });
    expect(stalled.stage.hasActiveTimer).toBe(true);
    expect(stalled.stage.take('only')).toEqual({ sessionId: 'only', patch: { title: 'taken' } });
    expect(stalled.stage.hasActiveTimer).toBe(false);
  });

  it('resumes bounded polling on nudge when stall-parking eligibility is lost while still unwritable, then drains silently once writable', async () => {
    let writable = false;
    let canPark = true;
    const send = vi.fn(async (_item: SessionPatch, _current: () => boolean) => {});
    const stage = new SessionPatchStage(undefined, () => writable, send, vi.fn(), () => canPark);
    stages.push(stage);

    stage.enqueue({ sessionId: 'a', patch: { title: 'handoff' } });
    expect(stage.hasActiveTimer).toBe(true);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(send).not.toHaveBeenCalled();
    expect(stage.size).toBe(1);
    expect(stage.hasActiveTimer).toBe(false);

    stage.nudge();
    expect(stage.hasActiveTimer).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).not.toHaveBeenCalled();
    expect(stage.size).toBe(1);
    expect(stage.hasActiveTimer).toBe(false);

    canPark = false;
    stage.nudge();
    expect(stage.hasActiveTimer).toBe(true);
    await vi.advanceTimersByTimeAsync(5_500);
    expect(send).not.toHaveBeenCalled();
    expect(stage.size).toBe(1);
    expect(stage.hasActiveTimer).toBe(true);

    writable = true;
    await vi.advanceTimersByTimeAsync(5_500);
    expect(send).toHaveBeenCalledExactlyOnceWith({ sessionId: 'a', patch: { title: 'handoff' } }, expect.any(Function));
    expect(stage.size).toBe(0);
    expect(stage.hasActiveTimer).toBe(false);
  });

  it('does not schedule timers when writable or canParkOnStall disposes a parked stage during nudge', async () => {
    let disposeInWritable = false;
    let disposeInCanPark = false;
    const sendA = vi.fn(async (_item: SessionPatch, _current: () => boolean) => {});
    let stageA!: SessionPatchStage;
    stageA = new SessionPatchStage(
      undefined,
      () => {
        if (disposeInWritable) stageA.dispose();
        return false;
      },
      sendA,
      vi.fn(),
      () => true,
    );
    stages.push(stageA);
    stageA.enqueue({ sessionId: 'a', patch: { title: 'gone-in-writable' } });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(stageA.hasActiveTimer).toBe(false);
    disposeInWritable = true;
    stageA.nudge();
    expect(stageA.hasActiveTimer).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sendA).not.toHaveBeenCalled();

    const sendB = vi.fn(async (_item: SessionPatch, _current: () => boolean) => {});
    let stageB!: SessionPatchStage;
    stageB = new SessionPatchStage(
      undefined,
      () => false,
      sendB,
      vi.fn(),
      () => {
        if (disposeInCanPark) {
          stageB.dispose();
          return false;
        }
        return true;
      },
    );
    stages.push(stageB);
    stageB.enqueue({ sessionId: 'b', patch: { title: 'gone-in-can-park' } });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(stageB.hasActiveTimer).toBe(false);
    disposeInCanPark = true;
    stageB.nudge();
    expect(stageB.hasActiveTimer).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sendB).not.toHaveBeenCalled();
  });
});
