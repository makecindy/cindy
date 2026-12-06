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

  // Invariant (bounded fairness): while the peer is writable, a pending task patch is sent
  // within one pass over the other pending tasks, however often those tasks are updated.
  // Before the fix a task updated during its own send stayed at the head of the map and was
  // re-sent forever, so another task's deletion waited behind it indefinitely.
  // tier: unit (fake timers, in-memory send).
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

  // Model-based property (fast-check): arbitrary enqueue bursts issued while sends are in
  // flight, over four tasks. Checked: (1) once a task is pending, at most one send attempt per
  // other pending task happens before its own next attempt (round-robin bound);
  // (2) every task's final merged fields are delivered exactly once the stage goes quiet.
  it('serves every task within one round under arbitrary concurrent updates', async () => {
    const keys = ['a', 'b', 'c', 'd'];
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(fc.record({ key: fc.constantFrom(...keys), value: fc.nat(99) }), { maxLength: 3 }), { minLength: 1, maxLength: 30 }),
        async (bursts) => {
          let step = 0;
          const latest = new Map<string, Record<string, unknown>>();
          const delivered = new Map<string, Record<string, unknown>>();
          // Sends of other tasks since each task's oldest undelivered enqueue.
          const waited = new Map<string, number>();
          const starved: string[] = [];
          let stage!: SessionPatchStage;
          const put = (key: string, value: number) => {
            latest.set(key, { ...latest.get(key), [`f${value % 3}`]: value });
            if (!waited.has(key)) waited.set(key, 0);
            stage.enqueue({ sessionId: key, patch: { [`f${value % 3}`]: value } });
          };
          const send = async (item: SessionPatch, isCurrent: () => boolean) => {
            // Every send attempt spends a slot, superseded or not: count it against the others.
            // Recorded, not thrown: the stage reports send errors to `failed` and carries on.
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
});
