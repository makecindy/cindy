// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileQuestionJumpOutcome } from '../session/useMobileQuestionJump';
import { ROUTE_FOCUS_HISTORY_WAIT_MS, ROUTE_FOCUS_LEGACY_DEADLINE_MS, useRouteFocusJump, type RouteFocusStep } from '../session/useRouteFocusJump';

type Props = Parameters<typeof useRouteFocusJump>[0];

let root: Root;
let host: HTMLDivElement;
let latest: { step: RouteFocusStep; cancel: () => void; finishLegacy: (outcome: string) => void };

function Probe(props: Props) {
  latest = useRouteFocusJump(props);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

function harness(outcomes: MobileQuestionJumpOutcome[] = ['focused']) {
  const jump = vi.fn(async () => outcomes.shift() ?? 'focused');
  const calls = { jump, cancelJump: vi.fn(), onUnavailable: vi.fn(), onLegacyTimeout: vi.fn() };
  let props: Props = {
    focusKey: 's1:early:1', clientId: 'early', inTimeline: false, historyReady: false, historyFailed: false, active: true,
    ...calls,
  };
  const render = async (patch: Partial<Props> = {}) => {
    props = { ...props, ...patch };
    await act(async () => root.render(<Probe {...props} />));
  };
  return { calls, render };
}

describe('opening a linked message before the history is ready', () => {
  it('neither reads nor finishes before the first history page, then jumps exactly once', async () => {
    const { calls, render } = harness();
    await render();
    await render({ inTimeline: false });
    expect(calls.jump).not.toHaveBeenCalled();
    expect(latest.step).toBe('waiting');
    await render({ historyReady: true });
    await render({ historyReady: true });
    await render({ historyReady: true, historyFailed: false });
    expect(calls.jump).toHaveBeenCalledExactlyOnceWith('early');
    expect(latest.step).toBe('done');
  });

  it('lets the screen focus a target that is already on screen without reading anything', async () => {
    const { calls, render } = harness();
    await render({ inTimeline: true });
    expect(latest.step).toBe('done');
    await render({ inTimeline: true, historyReady: true });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS); });
    expect(calls.jump).not.toHaveBeenCalled();
    expect(latest.step).toBe('done');
  });

  it('goes straight to the old lookup when the history view fails, without waiting or jumping', async () => {
    const { calls, render } = harness();
    await render({ historyFailed: true });
    expect(latest.step).toBe('legacy');
    await render({ historyFailed: false, historyReady: true });
    expect(calls.jump).not.toHaveBeenCalled();
    expect(latest.step).toBe('legacy');
  });

  it('falls back to the old lookup after waiting about 15 seconds', async () => {
    const { calls, render } = harness();
    await render();
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS - 1); });
    expect(latest.step).toBe('waiting');
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(latest.step).toBe('legacy');
    await render({ historyReady: true });
    expect(calls.jump).not.toHaveBeenCalled();
  });

  it('tells the user it could not locate the message when the old lookup gets no answer in time, and ignores a late answer', async () => {
    const { calls, render } = harness();
    await render({ historyFailed: true });
    expect(latest.step).toBe('legacy');
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_LEGACY_DEADLINE_MS - 1); });
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(calls.onLegacyTimeout).toHaveBeenCalledOnce();
    expect(latest.step).toBe('expired');
    act(() => latest.finishLegacy('focused'));
    expect(latest.step).toBe('expired');
  });

  it('says it could not locate the message only once when the old lookup fails early because the computer is unreachable', async () => {
    const { calls, render } = harness();
    await render({ historyFailed: true });
    act(() => latest.finishLegacy('timeout'));
    expect(latest.step).toBe('expired');
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_LEGACY_DEADLINE_MS * 2); });
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
    await render({ historyFailed: false, historyReady: true, inTimeline: true });
    expect(latest.step).toBe('expired');
    expect(calls.jump).not.toHaveBeenCalled();
  });

  it('stops the old-lookup deadline once that lookup ends with a result', async () => {
    const { calls, render } = harness();
    await render({ historyFailed: true });
    act(() => latest.finishLegacy('notFound'));
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_LEGACY_DEADLINE_MS * 2); });
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
    expect(latest.step).toBe('done');
  });

  it('gives up quietly once the user sends or scrolls, and never jumps later', async () => {
    const { calls, render } = harness();
    await render();
    act(() => latest.cancel());
    expect(latest.step).toBe('cancelled');
    await render({ historyReady: true });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS); });
    expect(calls.jump).not.toHaveBeenCalled();
    expect(latest.step).toBe('cancelled');
  });

  it('waits while the page is not in front, without counting that time, and jumps once it is', async () => {
    const { calls, render } = harness();
    await render({ active: false });
    await render({ active: false, historyReady: true });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS * 2); });
    expect(calls.jump).not.toHaveBeenCalled();
    expect(latest.step).toBe('waiting');
    await render({ active: true, historyReady: true });
    expect(calls.jump).toHaveBeenCalledExactlyOnceWith('early');
    expect(latest.step).toBe('done');
  });

  it('tries again after a jump comes back stale instead of ending silently', async () => {
    const { calls, render } = harness(['stale', 'focused']);
    await render({ historyReady: true });
    expect(latest.step).toBe('retrying');
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(calls.jump).toHaveBeenCalledTimes(2);
    expect(latest.step).toBe('done');
  });

  it('stops a jump that is already reading when the user scrolls', async () => {
    const { calls, render } = harness();
    calls.jump.mockImplementationOnce(() => new Promise(() => {}));
    await render({ historyReady: true });
    expect(latest.step).toBe('jumping');
    act(() => latest.cancel());
    expect(calls.cancelJump).toHaveBeenCalledOnce();
    expect(latest.step).toBe('cancelled');
  });

  it('retries once after the history recovers and tells the user when it is still unavailable', async () => {
    const recovered = harness(['unavailable', 'focused']);
    await recovered.render({ historyReady: true });
    expect(recovered.calls.jump).toHaveBeenCalledTimes(2);
    expect(recovered.calls.onUnavailable).not.toHaveBeenCalled();

    const stillDown = harness(['unavailable', 'unavailable']);
    await stillDown.render({ focusKey: 's1:early:3', historyReady: true });
    expect(stillDown.calls.jump).toHaveBeenCalledTimes(2);
    expect(stillDown.calls.onUnavailable).toHaveBeenCalledOnce();
    expect(latest.step).toBe('done');
  });
});
