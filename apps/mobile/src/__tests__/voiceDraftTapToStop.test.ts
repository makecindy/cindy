// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useVoiceDraftTapToStop } from '@/session/voiceDraftTapToStop';

const point = (identifier: number, pageY: number, pageX = 100) => ({ identifier, pageX, pageY });
const a = point(1, 100);
const touch = (changed: ReturnType<typeof point>, touches = [changed]) => ({
  nativeEvent: { ...changed, changedTouches: [changed], touches },
});
const activation = { nativeEvent: {} };
const touchList = (...points: ReturnType<typeof point>[]): ArrayLike<ReturnType<typeof point>> => ({
  ...Object.fromEntries(points.entries()), length: points.length,
});
const webTouch = (
  changed: ReturnType<typeof point>, targetTouches = [changed], touches = targetTouches,
) => ({
  nativeEvent: { changedTouches: touchList(changed), targetTouches: touchList(...targetTouches), touches: touchList(...touches) },
});

function setup() {
  const onTap = vi.fn();
  const hook = renderHook(({ listening, sessionId }) => useVoiceDraftTapToStop(onTap, listening, sessionId), {
    initialProps: { listening: true, sessionId: 's1' },
  });
  return { ...hook, onTap, handlers: hook.result.current };
}

describe('useVoiceDraftTapToStop', () => {
  it('accepts an immediate new tap at the 10pt boundary after a drag', () => {
    const { onTap, handlers } = setup();
    handlers.onTouchStart(touch(a));
    handlers.onTouchMove(touch(point(1, 111)));
    handlers.onTouchEnd(touch(a, []));
    handlers.onPress(touch(a, []));
    expect(onTap).not.toHaveBeenCalled();
    handlers.onTouchStart(touch(a));
    handlers.onPress(touch(point(1, 110), []));
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('compares each finger with its own start regardless of touch-array order', () => {
    const { onTap, handlers } = setup();
    const b = point(2, 123);
    const moved = point(2, 106);
    handlers.onTouchStart(touch(a));
    handlers.onTouchStart(touch(b, [b, a]));
    handlers.onTouchMove({ nativeEvent: { ...a, changedTouches: [a, moved], touches: [a, moved] } });
    handlers.onTouchEnd(touch(moved, [a]));
    handlers.onPress(touch(a, []));
    expect(onTap).not.toHaveBeenCalled();
  });

  it('tracks an overlay touch with another finger held outside the overlay', () => {
    const { onTap, handlers } = setup();
    const outside = point(2, 40);
    const moved = point(1, 115);
    handlers.onTouchStart(touch(a, [outside, a]));
    handlers.onTouchMove(touch(moved, [moved, outside]));
    handlers.onPress(touch(moved, [outside]));
    expect(onTap).not.toHaveBeenCalled();
    handlers.onTouchStart(touch(a, [outside, a]));
    handlers.onPress(touch(a, [outside]));
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('ignores a concurrent outside finger even if Fabric batches both starts', () => {
    const { onTap, handlers } = setup();
    const outside = point(2, 40);
    handlers.onTouchStart({ nativeEvent: {
      ...outside,
      changedTouches: [outside, a],
      targetTouches: [a],
      touches: [outside, a],
    } });
    handlers.onTouchMove(touch(point(2, 60), [a, outside]));
    handlers.onPress(touch(a, [outside]));
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('tracks a drag and a subsequent tap from DOM-style touch lists', () => {
    const { onTap, handlers } = setup();
    const b = point(2, 123);
    const moved = point(2, 106);
    handlers.onTouchStart(webTouch(a));
    handlers.onTouchStart(webTouch(b, [a, b]));
    handlers.onTouchMove(webTouch(moved, [a, moved]));
    handlers.onTouchEnd(webTouch(moved, [a]));
    handlers.onPress(webTouch(a, []));
    expect(onTap).not.toHaveBeenCalled();
    handlers.onTouchStart(webTouch(a));
    handlers.onPress(webTouch(a, []));
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it.each([['mouse', 100], ['keyboard', 0]] as const)(
    'accepts a %s click carrying coordinates but no touch identity', (_input, clientX) => {
      const { onTap, handlers } = setup();
      handlers.onTouchStart(touch(a));
      handlers.onTouchMove(touch(point(1, 115)));
      handlers.onPress({ nativeEvent: new MouseEvent('click', { clientX }) });
      expect(onTap).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['pointerType', 'sourceCapabilities'] as const)(
    'uses the tracked release for a touch-generated click identified by %s', (signal) => {
      const { onTap, handlers } = setup();
      const click = { nativeEvent: { pageX: 100, pageY: 100, ...(signal === 'pointerType'
        ? { pointerType: 'touch' } : { sourceCapabilities: { firesTouchEvents: true } }) } };
      handlers.onPress(click);
      expect(onTap).not.toHaveBeenCalled();
      handlers.onTouchStart(webTouch(a));
      handlers.onTouchEnd(webTouch(point(1, 115), []));
      handlers.onPress(click);
      expect(onTap).not.toHaveBeenCalled();
      handlers.onTouchStart(webTouch(a));
      handlers.onTouchEnd(webTouch(a, []));
      handlers.onPress(click);
      handlers.onPress(click);
      expect(onTap).toHaveBeenCalledTimes(1);
    },
  );

  it('does not treat an empty touch payload as a non-touch activation', () => {
    const { onTap, handlers } = setup();
    handlers.onPress({ nativeEvent: { changedTouches: [], touches: [] } });
    expect(onTap).not.toHaveBeenCalled();
  });

  it.each([undefined, NaN, Infinity])('does not accept a drag with invalid start coordinate %s', (pageX) => {
    const { onTap, handlers } = setup();
    handlers.onTouchStart(touch({ ...a, pageX: pageX as number }));
    handlers.onPress(touch(point(1, 115), []));
    expect(onTap).not.toHaveBeenCalled();
  });

  it('checks final displacement even if responder release precedes touch end and no move arrives', () => {
    const { onTap, handlers } = setup();
    handlers.onTouchStart(touch(a));
    handlers.onPress(touch(point(1, 115), []));
    expect(onTap).not.toHaveBeenCalled();
  });

  it.each([false, true])('accepts the first non-touch activation after an unfinished drag (cancelled=%s)', (cancelled) => {
    const { onTap, handlers } = setup();
    handlers.onTouchStart(touch(a));
    handlers.onTouchMove(touch(point(1, 115)));
    if (cancelled) handlers.onTouchCancel();
    handlers.onPress(activation);
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('starts fresh after an external stop, rejects stale presses after a switch and unmount', () => {
    const { onTap, handlers, result, rerender, unmount } = setup();
    handlers.onTouchStart(touch(a));
    handlers.onTouchMove(touch(point(1, 115)));
    rerender({ listening: false, sessionId: 's1' });
    result.current.onPress(activation);
    rerender({ listening: true, sessionId: 's1' });
    handlers.onPress(activation);
    expect(onTap).not.toHaveBeenCalled();
    result.current.onPress(activation);
    expect(onTap).toHaveBeenCalledTimes(1);
    const previous = result.current;
    rerender({ listening: true, sessionId: 's2' });
    previous.onPress(activation);
    const afterSwitch = result.current;
    unmount();
    afterSwitch.onPress(activation);
    expect(onTap).toHaveBeenCalledTimes(1);
  });
});
