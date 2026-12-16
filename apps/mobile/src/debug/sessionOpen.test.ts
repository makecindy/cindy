import { expect, it, vi } from 'vitest';
import { MessageListVisibility } from '@/session/messageListVisibility';
import { setMobileDebugSink } from './mobileDebugLog';
import { observeSessionTail, sessionOpenFor, startSessionOpen } from './sessionOpen';

it('counts the visible remote tail only after a matching frame, ignoring stale views and late responses', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const events: unknown[] = [];
  setMobileDebugSink((_level, _scope, [event, fields]) => {
    if (event === 'session open') events.push(fields);
  });
  const target = { deviceId: 'private-host', sessionId: 'private-session' };
  const visibility = new MessageListVisibility();
  try {
    startSessionOpen(target);
    const previous = sessionOpenFor(target.deviceId, target.sessionId)!;
    const late = previous.request()!;
    previous.leave();
    startSessionOpen(target);
    late.response();
    const trace = sessionOpenFor(target.deviceId, target.sessionId)!;
    const cached = observeSessionTail(target.deviceId, target.sessionId, 'row', undefined, visibility);
    visibility.update([{ key: 'row', isViewable: true }]);
    await vi.advanceTimersByTimeAsync(16);
    cached?.();
    const request = trace.request()!;
    request.queued();
    await vi.advanceTimersByTimeAsync(34);
    request.dispatch();
    await vi.advanceTimersByTimeAsync(500);
    request.response();
    const receipt = {};
    trace.published(receipt);
    const detach = observeSessionTail(target.deviceId, target.sessionId, 'row', receipt, visibility);
    visibility.update([]);
    await vi.advanceTimersByTimeAsync(16);
    expect(events).toHaveLength(4);
    visibility.update([{ key: 'row', isViewable: true }]);
    await vi.advanceTimersByTimeAsync(16);
    detach?.();
    expect(events).toEqual([
      expect.objectContaining({ stage: 'tap' }), expect.objectContaining({ stage: 'left' }),
      expect.objectContaining({ stage: 'tap' }), expect.objectContaining({ stage: 'visible', elapsedMs: 16 }),
      expect.objectContaining({ stage: 'latest', elapsedMs: 582, dispatchAtMs: 50, responseAtMs: 550 }),
    ]);
    expect(JSON.stringify(events)).not.toContain('private');
  } finally {
    sessionOpenFor(target.deviceId, target.sessionId)?.leave();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setMobileDebugSink(undefined);
  }
});

it.each([false, true])('times the read whose tail appeared when the ACK read has finished = %s', async secondFinished => {
  vi.useFakeTimers();
  const events: unknown[] = [];
  setMobileDebugSink((_level, _scope, [event, fields]) => {
    if (event === 'session open') events.push(fields);
  });
  try {
    startSessionOpen({ deviceId: 'a', sessionId: 's' });
    const trace = sessionOpenFor('a', 's')!;
    const first = {};
    const second = {};
    const early = trace.request()!;
    early.queued();
    early.dispatch();
    await vi.advanceTimersByTimeAsync(100);
    early.response();
    trace.published(first);
    await vi.advanceTimersByTimeAsync(10);
    const followUp = trace.request();
    followUp?.queued();
    await vi.advanceTimersByTimeAsync(30);
    followUp?.dispatch();
    await vi.advanceTimersByTimeAsync(150);
    if (secondFinished) {
      followUp?.response();
      trace.published(second);
      trace.shown(first);
      expect(events).toHaveLength(2);
    }
    trace.shown(secondFinished ? second : first);
    expect(events.at(-1)).toMatchObject({
      stage: 'latest', elapsedMs: 290, queuedAtMs: secondFinished ? 110 : 0,
      dispatchAtMs: secondFinished ? 140 : 0, responseAtMs: secondFinished ? 290 : 100,
      snapshotAtMs: secondFinished ? 290 : 100,
    });
  } finally {
    sessionOpenFor('a', 's')?.leave();
    vi.useRealTimers();
    setMobileDebugSink(undefined);
  }
});

it('includes oversized tails in timing without admitting the entire row for heavy rendering', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const events: unknown[] = [];
  setMobileDebugSink((_level, _scope, [event, fields]) => {
    if (event === 'session open') events.push(fields);
  });
  const visibility = new MessageListVisibility();
  try {
    startSessionOpen({ deviceId: 'a', sessionId: 's' });
    const receipt = {};
    const trace = sessionOpenFor('a', 's')!;
    trace.request()!.response();
    trace.published(receipt);
    const cleanup = observeSessionTail('a', 's', 'long', receipt, visibility);
    visibility.updateOversized('long', true);
    visibility.updateOversized('long', false);
    await vi.advanceTimersByTimeAsync(16);
    expect(events).toHaveLength(1);
    visibility.updateOversized('long', true);
    expect(visibility.isVisible('long')).toBe(false);
    await vi.advanceTimersByTimeAsync(16);
    expect(events.at(-1)).toMatchObject({ stage: 'latest', elapsedMs: 32 });
    cleanup?.();
  } finally {
    sessionOpenFor('a', 's')?.leave();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setMobileDebugSink(undefined);
  }
});
