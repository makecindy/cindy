import { describe, expect, it, vi } from 'vitest';
import type { TurnEndRecord } from '@cindy/maker-shared/turn-end';

import { createOrderedTurnEndSaver, createTurnEndRecorder, readTurnStopNote, type EndedTurnEvent } from '../turnEndRecorder.js';
import { summarizeTurnEnd } from '../turnEndSummary.js';

const macbook = { deviceId: 'macbook', platform: 'desktop', name: 'MacBook Pro' } as const;
const barrier = Promise.resolve();

function setup(live = true) {
  const session = { instanceId: 'instance', generation: 3, getTurnGeneration: () => session.generation };
  const saved: TurnEndRecord[] = [];
  const anchors: number[] = [];
  const log = vi.fn();
  const recorder = createTurnEndRecorder({
    getSession: () => (live ? session : null),
    save: (_sessionId, record, _barrier, anchorAt) => { saved.push(record); anchors.push(anchorAt); },
    log,
    now: () => 1_000,
  });
  const end = (event: Partial<EndedTurnEvent> = {}) => recorder.recordEnd('task', {
    type: 'done',
    data: {},
    sessionInstanceId: 'instance',
    sessionTurnGeneration: session.generation,
    ...event,
  }, barrier);
  return { session, saved, anchors, log, recorder, end };
}

describe('turn end recorder', () => {
  it('records an Escape stop sent from another computer', () => {
    const { recorder, saved, end } = setup();
    recorder.noteStop('task', readTurnStopNote({ stopTrigger: 'escape-key', stopRequestId: '20d22a63' }, macbook));
    end({ data: { replyInterrupted: true } });
    expect(saved).toEqual([{
      reason: 'stopped', endedAt: 1_000, trigger: 'escape-key', device: macbook, requestId: '20d22a63',
    }]);
    expect(summarizeTurnEnd(saved[0])).toBe('上次运行被停止（按了 Esc，来自MacBook Pro）');
  });

  it('marks stops from clients that do not report a trigger as unspecified', () => {
    const { recorder, saved, end } = setup();
    recorder.noteStop('task', readTurnStopNote({ stopTrigger: 'made-up', stopRequestId: 'private text' }));
    end();
    expect(saved).toEqual([{ reason: 'stopped', endedAt: 1_000, trigger: 'unspecified' }]);
    expect(summarizeTurnEnd(saved[0])).toBe('上次运行被停止');
  });

  it('separates normal completion, errors and unexplained interruptions', () => {
    const { session, saved, end } = setup();
    end();
    session.generation += 1;
    end({ type: 'error', data: { message: 'private detail', reason: 'stream_disconnected', isTerminal: true } });
    session.generation += 1;
    end({ data: { status: 'interrupted' } });
    expect(saved.map(({ reason }) => reason)).toEqual(['completed', 'error', 'interrupted']);
    expect(JSON.stringify(saved)).not.toContain('private detail');
  });

  it.each([
    [{ silentStop: true }, { reason: 'interrupted', errorCode: 'silent_stop' }, '上次运行提前结束，没有给出结果'],
    [{ reason: 'stream_end' }, { reason: 'interrupted', errorCode: 'stream_end' }, '上次运行被中断，模型连接提前断开'],
    [{ is_error: true, result: 'private detail' }, { reason: 'error' }, '上次运行出错'],
  ])('does not call an unfinished turn completed: %j', (data, expected, summary) => {
    const { saved, end } = setup();
    end({ data });
    expect(saved).toEqual([{ endedAt: 1_000, ...expected }]);
    expect(summarizeTurnEnd(saved[0])).toBe(summary);
  });

  it('keeps the first ending when a turn reports more than one', () => {
    const { saved, end, recorder } = setup();
    end({ type: 'error', data: { message: 'failed' } });
    end();
    recorder.recordEnd('task', { sessionInstanceId: 'instance', sessionTurnGeneration: 3 }, barrier);
    expect(saved.map(({ reason }) => reason)).toEqual(['error']);
  });

  it('never blames a later turn for a stop that arrived after the previous one ended', () => {
    const { session, recorder, saved, end } = setup();
    end();
    recorder.noteStop('task', { trigger: 'stop-button' });
    session.generation += 1;
    end();
    expect(saved.map(({ reason }) => reason)).toEqual(['completed', 'completed']);
  });

  it('treats a reply delivered before the stop landed as completed', () => {
    const { recorder, saved, end } = setup();
    recorder.noteStop('task', { trigger: 'stop-button' });
    end({ data: { status: 'cancelled', replyDelivered: true } });
    expect(saved.map(({ reason }) => reason)).toEqual(['completed']);
  });

  it('ignores background work and sessions without a known turn', () => {
    const running = setup();
    running.end({ turnScope: 'background' });
    expect(running.saved).toEqual([]);
    const missing = setup(false);
    missing.recorder.recordEnd('task', undefined, barrier);
    expect(missing.saved).toEqual([]);
  });

  it('logs codes without the task id or device name', () => {
    const { recorder, log, end } = setup();
    recorder.noteStop('task-private', { trigger: 'stop-button', device: macbook });
    recorder.recordEnd('task-private', undefined, barrier);
    end();
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain('"trigger":"stop-button"');
    expect(output).not.toContain('task-private');
    expect(output).not.toContain('MacBook Pro');
  });

  it('lets the real terminal event replace a provisional idle status, keeping the stop note', () => {
    const { recorder, saved, end } = setup();
    end({ type: 'status', data: { status: 'idle' } });
    end({ data: { silentStop: true } });
    end();
    expect(saved.map(({ reason, errorCode }) => [reason, errorCode])).toEqual([
      ['completed', undefined],
      ['interrupted', 'silent_stop'],
    ]);
    const stopped = setup();
    stopped.recorder.noteStop('task', { trigger: 'stop-button' });
    stopped.end({ type: 'status', data: {} });
    stopped.end({ data: { replyInterrupted: true } });
    expect(stopped.saved.map(({ reason, trigger }) => [reason, trigger])).toEqual([
      ['stopped', 'stop-button'],
      ['stopped', 'stop-button'],
    ]);
    expect(recorder).toBeDefined();
  });

  it('stamps a delayed replay with the time the turn really ended', () => {
    const { saved, end } = setup();
    end({ type: 'error', data: { message: 'x', isTerminal: true }, endedAt: 500 });
    expect(saved).toEqual([{ reason: 'error', endedAt: 500 }]);
  });

  it('withdraws a stop note that turned out not to apply', () => {
    const { recorder, saved, end } = setup();
    const withdraw = recorder.noteStop('task', { trigger: 'agent-request' });
    withdraw();
    end();
    expect(saved.map(({ reason }) => reason)).toEqual(['completed']);
  });

  it('keeps settling the turn when saving the record throws', () => {
    const recorder = createTurnEndRecorder({
      getSession: () => ({ instanceId: 'instance', getTurnGeneration: () => 1 }),
      save: () => { throw new Error('no database'); },
      log: vi.fn(),
    });
    expect(() => recorder.recordEnd('task', { type: 'done' }, barrier)).not.toThrow();
  });

  it('still honours a stop that arrives after the provisional idle status', () => {
    const { recorder, saved, end } = setup();
    end({ type: 'status', data: {} });
    recorder.noteStop('task', { trigger: 'escape-key' });
    end({ data: { replyInterrupted: true } });
    expect(saved.map(({ reason, trigger }) => [reason, trigger])).toEqual([
      ['completed', undefined],
      ['stopped', 'escape-key'],
    ]);
  });

  it('does not let an identity-only report replace a provisional ending', () => {
    const { saved, end } = setup();
    end({ type: 'status', data: {} });
    end({ type: undefined, data: undefined });
    end({ data: { silentStop: true } });
    expect(saved.map(({ reason }) => reason)).toEqual(['completed', 'interrupted']);
  });

  it('lets a session close settle a provisional idle status and still honours a later stop', () => {
    const { recorder, saved, end } = setup();
    end({ type: 'status', data: {} });
    recorder.noteStop('task', { trigger: 'stop-button' });
    end({ type: undefined, data: undefined, closed: true });
    end({ data: { silentStop: true } });
    expect(saved.map(({ reason, trigger }) => [reason, trigger])).toEqual([
      ['completed', undefined],
      ['stopped', 'stop-button'],
    ]);
  });

  it('records an unconfirmed ending when a close finds no terminal event', () => {
    const { saved, end } = setup();
    end({ type: undefined, data: undefined, closed: true });
    expect(saved.map(({ reason }) => reason)).toEqual(['unconfirmed']);
  });

  it('saves the replacement of a provisional ending on the same message even when it ended earlier', () => {
    const { saved, anchors, end } = setup();
    end({ type: 'status', data: {}, endedAt: 900 });
    end({ type: 'error', data: { message: 'x', isTerminal: true }, endedAt: 500 });
    expect(saved.map(({ reason, endedAt }) => [reason, endedAt])).toEqual([['completed', 900], ['error', 500]]);
    expect(anchors).toEqual([900, 900]);
  });

  it('keeps a concurrent stop when the first stop note is withdrawn', () => {
    const { recorder, saved, end } = setup();
    const withdraw = recorder.noteStop('task', { trigger: 'agent-request' });
    recorder.noteStop('task', { trigger: 'stop-button' });
    withdraw();
    end();
    expect(saved.map(({ reason, trigger }) => [reason, trigger])).toEqual([['stopped', 'stop-button']]);
  });
});

describe('ordered turn end saving', () => {
  it('writes a session\'s records in the order they were recorded even when an earlier one is slow', async () => {
    const written: string[] = [];
    let releaseFirst = () => {};
    const firstBarrier = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const save = createOrderedTurnEndSaver(() => undefined, async (_owner, _id, record) => { written.push(record.reason); }, vi.fn());
    save('task', { reason: 'completed', endedAt: 1 }, firstBarrier, 1);
    save('task', { reason: 'stopped', endedAt: 2 }, Promise.resolve(), 2);
    save('other', { reason: 'error', endedAt: 3 }, Promise.resolve(), 3);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toEqual(['error']);
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toEqual(['error', 'completed', 'stopped']);
  });

  it('keeps saving after a failed write and reports it', async () => {
    const written: string[] = [];
    const failed = vi.fn();
    const save = createOrderedTurnEndSaver(() => undefined, async (_owner, _id, record) => {
      if (record.reason === 'completed') throw new Error('locked');
      written.push(record.reason);
    }, failed);
    save('task', { reason: 'completed', endedAt: 1 }, Promise.resolve(), 1);
    save('task', { reason: 'stopped', endedAt: 2 }, Promise.resolve(), 2);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toEqual(['stopped']);
    expect(failed).toHaveBeenCalledTimes(1);
  });
});
