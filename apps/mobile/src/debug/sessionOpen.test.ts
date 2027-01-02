import { expect, it, vi } from 'vitest';
import { measuredMessageRowVisible, MessageListVisibility } from '@/session/messageListVisibility';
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

it('rechecks real row exposure without a list token, and never counts a covered or recycled row', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const events: unknown[] = [];
  setMobileDebugSink((_level, _scope, [event, fields]) => {
    if (event === 'session open') events.push(fields);
  });
  const visibility = new MessageListVisibility(() => ({ top: 0, bottom: 951 }));
  const target = { deviceId: 'private-host', sessionId: 'private-session' };
  const rect = { top: 620, bottom: 790 };
  const state = { data: [{ key: 'tail' }], elementAtIndex: () => ({ getBoundingClientRect: () => rect }) };
  let bottomInset = 444;
  const measure = vi.fn((key: string) =>
    measuredMessageRowVisible(state, key, 0, visibility.viewport?.(), 82, bottomInset, 5));
  let dispose: (() => void) | undefined;
  try {
    startSessionOpen(target);
    const trace = sessionOpenFor(target.deviceId, target.sessionId)!;
    const receipt = {};
    trace.request()!.response();
    trace.published(receipt);
    visibility.update([{ key: 'tail', isViewable: true }]);
    dispose = observeSessionTail(target.deviceId, target.sessionId, 'tail', receipt, visibility, { measure });
    await vi.advanceTimersByTimeAsync(16);
    expect(events).toHaveLength(1);
    visibility.update([]);
    bottomInset = 153;
    state.data[0].key = 'recycled';
    visibility.viewportChanged();
    await vi.advanceTimersByTimeAsync(16);
    expect(events).toHaveLength(1);
    state.data[0].key = 'tail';
    for (let i = 0; i < 10; i++) visibility.viewportChanged();
    await vi.advanceTimersByTimeAsync(16);
    expect(events.at(-1)).toMatchObject({ stage: 'latest', elapsedMs: 48, measuredWithoutToken: true });
    expect(measure).toHaveBeenCalledTimes(3);
    expect(visibility.isVisible('tail')).toBe(false);
    expect(JSON.stringify(events)).not.toContain('private');
    visibility.viewportChanged();
    await vi.advanceTimersByTimeAsync(32);
    expect(measure).toHaveBeenCalledTimes(3);
  } finally {
    dispose?.();
    sessionOpenFor(target.deviceId, target.sessionId)?.leave();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setMobileDebugSink(undefined);
  }
});

it('keeps the visible opening of a split reply separate from the final row and clears it on a newer receipt', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const events: unknown[] = [];
  setMobileDebugSink((_level, _scope, [event, fields]) => {
    if (event === 'session open') events.push(fields);
  });
  const visibility = new MessageListVisibility();
  let dispose: (() => void) | undefined;
  try {
    for (const replace of [false, true]) {
      events.length = 0;
      startSessionOpen({ deviceId: 'a', sessionId: 's' });
      const trace = sessionOpenFor('a', 's')!;
      const receipt = {};
      trace.request()!.response();
      trace.published(receipt);
      dispose = observeSessionTail('a', 's', 'end', receipt, visibility, {
        openingKey: 'opening', measure: () => undefined,
      });
      visibility.update([{ key: 'opening', isViewable: true }]);
      await vi.advanceTimersByTimeAsync(16);
      expect(events).toHaveLength(1);
      if (replace) {
        const other = {};
        trace.request()!.response();
        trace.published(other);
        dispose?.();
        dispose = observeSessionTail('a', 's', 'end', other, visibility);
      }
      await vi.advanceTimersByTimeAsync(18_000);
      visibility.update([{ key: 'end', isViewable: true }]);
      await vi.advanceTimersByTimeAsync(16);
      expect(events.at(-1)).toMatchObject({ stage: 'latest', elapsedMs: 18_032 });
      if (replace) expect(events.at(-1)).not.toHaveProperty('replyOpeningAtMs');
      else expect(events.at(-1)).toHaveProperty('replyOpeningAtMs', 16);
      dispose?.();
      visibility.update([]);
    }
  } finally {
    dispose?.();
    sessionOpenFor('a', 's')?.leave();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setMobileDebugSink(undefined);
  }
});

it('rejects stale rows before falling back to a token when native measurement is unavailable', () => {
  const viewport = { top: 50, bottom: 1001 };
  const state = { data: [{ key: 'new' }], elementAtIndex: () => undefined };
  expect(measuredMessageRowVisible(undefined, 'old', 0, viewport, 82, 153, 5)).toBeUndefined();
  expect(measuredMessageRowVisible(state, 'old', 0, undefined, 82, 153, 5)).toBe(false);
  expect(measuredMessageRowVisible(state, 'new', 0, undefined, 82, 153, 5)).toBe(false);
  expect(measuredMessageRowVisible({ data: state.data }, 'new', 0, viewport, 82, 153, 5)).toBeUndefined();
  expect(measuredMessageRowVisible({ ...state, elementAtIndex: () => ({}) }, 'new', 0, viewport, 82, 153, 5)).toBeUndefined();
});

it('uses both insets and a viewport-relative minimum for very tall reply rows', () => {
  const viewport = { top: 50, bottom: 1001 };
  const rect = { top: -30000, bottom: 1001 };
  const state = { data: [{ key: 'reply' }], elementAtIndex: () => ({ getBoundingClientRect: () => rect }) };
  expect(measuredMessageRowVisible(state, 'reply', 0, viewport, 82, 835, 5)).toBe(false);
  expect(measuredMessageRowVisible(state, 'reply', 0, viewport, 82, 444, 5)).toBe(true);
  rect.bottom = 132;
  expect(measuredMessageRowVisible(state, 'reply', 0, viewport, 82, 153, 5)).toBe(false);
});

it.each(['settled', 'covered', 'detached'] as const)('checks a late layout without another scroll event (%s)', async state => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const events: unknown[] = [];
  setMobileDebugSink((_level, _scope, [event, fields]) => {
    if (event === 'session open') events.push(fields);
  });
  let dispose: (() => void) | undefined;
  try {
    startSessionOpen({ deviceId: 'a', sessionId: 's' });
    const receipt = {};
    const trace = sessionOpenFor('a', 's')!;
    trace.request()!.response();
    trace.published(receipt);
    let exposed = false;
    const measure = vi.fn(() => exposed);
    dispose = observeSessionTail('a', 's', 'tail', receipt, new MessageListVisibility(), { measure });
    await vi.advanceTimersByTimeAsync(16);
    expect(events).toHaveLength(1);
    if (state === 'detached') dispose?.();
    exposed = state !== 'covered';
    await vi.advanceTimersByTimeAsync(1000);
    if (state === 'settled') expect(events.at(-1)).toMatchObject({ stage: 'latest', elapsedMs: 32, measuredWithoutToken: true });
    else expect(events).toHaveLength(1);
    expect(measure.mock.calls.length).toBeLessThanOrEqual(state === 'detached' ? 1 : 3);
  } finally {
    dispose?.();
    sessionOpenFor('a', 's')?.leave();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setMobileDebugSink(undefined);
  }
});

it.each([true, false])('records whether a link open was observed by the latest frame (opened=%s)', opened => {
  const events: unknown[] = [];
  setMobileDebugSink((_level, _scope, [event, fields]) => { if (event === 'session open') events.push(fields); });
  const target = { deviceId: 'private-host', sessionId: 'private-session' };
  try {
    startSessionOpen(target);
    const trace = sessionOpenFor(target.deviceId, target.sessionId)!;
    if (opened) trace.linkOpened();
    const receipt = {};
    trace.request()!.response();
    trace.published(receipt);
    trace.shown(receipt);
    trace.linkOpened();
    expect(events).toHaveLength(3);
    if (opened) {
      expect(events.at(-1)).toHaveProperty('linkOpenAtMs');
      expect(events.at(-1)).not.toHaveProperty('linkPendingAtLatest');
    } else {
      expect(events.at(-1)).toMatchObject({ stage: 'latest', linkPendingAtLatest: true });
      expect(events.at(-1)).not.toHaveProperty('linkOpenAtMs');
    }
  } finally { setMobileDebugSink(undefined); }
});

it.each([true, false])('records a pending link on exit only without an open callback (opened=%s)', opened => {
  const events: unknown[] = [];
  setMobileDebugSink((_level, _scope, [event, fields]) => { if (event === 'session open') events.push(fields); });
  try {
    startSessionOpen({ deviceId: 'test-device', sessionId: 'test-view' });
    const trace = sessionOpenFor('test-device', 'test-view')!;
    if (opened) trace.linkOpened();
    trace.leave();
    expect(events.at(-1)).toMatchObject({ stage: 'left' });
    if (opened) expect(events.at(-1)).not.toHaveProperty('linkPendingAtLeft');
    else expect(events.at(-1)).toHaveProperty('linkPendingAtLeft', true);
  } finally { setMobileDebugSink(undefined); }
});
