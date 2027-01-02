// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileQuestionJumpOutcome } from '../session/useMobileQuestionJump';
import { ROUTE_FOCUS_HISTORY_WAIT_MS, ROUTE_FOCUS_LEGACY_DEADLINE_MS, useRouteFocusForeground, useRouteFocusJump, type RouteFocusStep } from '../session/useRouteFocusJump';

type Props = Parameters<typeof useRouteFocusJump>[0];

let root: Root;
let host: HTMLDivElement;
let latest: { step: RouteFocusStep; cancel: () => void; finishLegacy: (outcome: string) => void };

function Probe(props: Props) {
  latest = useRouteFocusJump(props);
  return null;
}

function ScreenProbe({ appActive, ...props }: Props & { appActive: boolean }) {
  const foreground = useRouteFocusForeground(props.focusKey, appActive);
  latest = useRouteFocusJump({ ...props, active: props.active && foreground });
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

  it('counts the old lookup as done when a sync brings the target on screen, and never says it could not locate it', async () => {
    const { calls, render } = harness();
    await render({ historyFailed: true });
    expect(latest.step).toBe('legacy');
    await render({ historyFailed: true, inTimeline: true });
    expect(latest.step).toBe('done');
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_LEGACY_DEADLINE_MS * 2); });
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
    expect(calls.jump).not.toHaveBeenCalled();
  });

  it('does not jump to a target that turns up after the user was already told it could not be found or located', async () => {
    for (const [outcomes, notice] of [[['notFound'], null], [['failed'], null], [['unavailable', 'unavailable'], 'onUnavailable']] as const) {
      const { calls, render } = harness([...outcomes]);
      await render({ focusKey: `s1:early:${outcomes.join('-')}`, historyReady: true });
      expect(latest.step).toBe('expired');
      if (notice) expect(calls[notice]).toHaveBeenCalledOnce();
      await render({ historyReady: true, inTimeline: true });
      expect(latest.step).toBe('expired');
    }
    const legacy = harness();
    await legacy.render({ focusKey: 's1:early:legacy', historyFailed: true });
    act(() => latest.finishLegacy('notFound'));
    await legacy.render({ historyFailed: true, inTimeline: true });
    expect(latest.step).toBe('expired');
  });

  it('stays quiet after the user acts during the old lookup, even when its answer or the deadline arrives later', async () => {
    const { calls, render } = harness();
    await render({ historyFailed: true });
    act(() => latest.cancel());
    expect(latest.step).toBe('cancelled');
    act(() => latest.finishLegacy('focused'));
    await render({ historyFailed: true, inTimeline: true });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_LEGACY_DEADLINE_MS * 2); });
    expect(latest.step).toBe('cancelled');
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
  });

  it('drops the old lookup of the previous link when a new link arrives, without its deadline notice', async () => {
    const { calls, render } = harness();
    await render({ historyFailed: true });
    expect(latest.step).toBe('legacy');
    await render({ focusKey: 's1:other:2', clientId: 'other', historyFailed: false, historyReady: true });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_LEGACY_DEADLINE_MS * 2); });
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
    expect(calls.jump).toHaveBeenCalledExactlyOnceWith('other');
    expect(latest.step).toBe('done');
  });

  it('fires nothing after the page goes away, whether it was waiting or in the old lookup', async () => {
    for (const patch of [{}, { historyFailed: true }]) {
      const { calls, render } = harness();
      await render(patch);
      act(() => root.unmount());
      await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS + ROUTE_FOCUS_LEGACY_DEADLINE_MS * 2); });
      expect(calls.jump).not.toHaveBeenCalled();
      expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
      expect(calls.onUnavailable).not.toHaveBeenCalled();
      root = createRoot(host);
    }
  });

  it('stops the old-lookup deadline once that lookup ends with a result', async () => {
    const { calls, render } = harness();
    await render({ historyFailed: true });
    act(() => latest.finishLegacy('notFound'));
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_LEGACY_DEADLINE_MS * 2); });
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
    expect(latest.step).toBe('expired');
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
    expect(latest.step).toBe('expired');
  });
});

describe('pausing for the app being away only after this link has seen the app in front', () => {
  function screen() {
    const { calls } = harness();
    let props: Props & { appActive: boolean } = {
      focusKey: 's1:early:1', clientId: 'early', inTimeline: false, historyReady: false, historyFailed: false, active: true,
      appActive: false, ...calls,
    };
    const render = async (patch: Partial<Props & { appActive: boolean }> = {}) => {
      props = { ...props, ...patch };
      await act(async () => root.render(<ScreenProbe {...props} />));
    };
    return { calls, render };
  }

  it('still falls back to the old lookup after about 15 seconds when the system keeps saying the app is away', async () => {
    const { calls, render } = screen();
    await render();
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS); });
    expect(latest.step).toBe('legacy');
    act(() => latest.finishLegacy('focused'));
    expect(latest.step).toBe('done');
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
  });

  it('keeps counting before the app first comes to the front, then pauses only once it has been in front and leaves', async () => {
    const { calls, render } = screen();
    await render();
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS / 3); });
    await render({ appActive: true });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS / 3); });
    await render({ appActive: false });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS * 3); });
    expect(latest.step).toBe('waiting');
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
    await render({ appActive: true, historyReady: true });
    expect(calls.jump).toHaveBeenCalledExactlyOnceWith('early');
    expect(latest.step).toBe('done');
  });

  it('carries on and jumps after a brief inactive moment once the app has been in front', async () => {
    const { calls, render } = screen();
    await render({ appActive: true });
    await render({ appActive: false });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS * 2); });
    expect(latest.step).toBe('waiting');
    await render({ appActive: true });
    await render({ historyReady: true });
    expect(calls.jump).toHaveBeenCalledExactlyOnceWith('early');
    expect(latest.step).toBe('done');
    expect(calls.onUnavailable).not.toHaveBeenCalled();
  });

  it('holds the old-lookup deadline while the app is away after having been in front, then finishes normally', async () => {
    const { calls, render } = screen();
    await render({ appActive: true, historyFailed: true });
    expect(latest.step).toBe('legacy');
    await render({ appActive: false });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_LEGACY_DEADLINE_MS * 3); });
    expect(latest.step).toBe('legacy');
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
    await render({ appActive: true });
    act(() => latest.finishLegacy('focused'));
    expect(latest.step).toBe('done');
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_LEGACY_DEADLINE_MS * 2); });
    expect(calls.onLegacyTimeout).not.toHaveBeenCalled();
  });

  it('tries again after a jump made stale by going to the background, once the app is back', async () => {
    const { calls, render } = screen();
    calls.jump.mockImplementationOnce(async () => 'stale').mockImplementationOnce(async () => 'focused');
    await render({ appActive: true, historyReady: true });
    expect(latest.step).toBe('retrying');
    await render({ appActive: false });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS * 2); });
    expect(calls.jump).toHaveBeenCalledOnce();
    await render({ appActive: true });
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(calls.jump).toHaveBeenCalledTimes(2);
    expect(latest.step).toBe('done');
    expect(calls.onUnavailable).not.toHaveBeenCalled();
  });

  it('starts over for a new link target instead of reusing the earlier one having been in front', async () => {
    const { render } = screen();
    await render({ appActive: true });
    await render({ appActive: false });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS * 2); });
    expect(latest.step).toBe('waiting');
    await render({ focusKey: 's2:other:1', clientId: 'other' });
    await act(async () => { vi.advanceTimersByTime(ROUTE_FOCUS_HISTORY_WAIT_MS); });
    expect(latest.step).toBe('legacy');
  });
});
