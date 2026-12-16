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
