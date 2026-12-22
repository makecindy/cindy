import { describe, expect, it, vi } from 'vitest';
import Swipeable from '@/platform/ClassicSwipeable';
import { Platform } from 'react-native';
import { State } from 'react-native-gesture-handler';

const spring = vi.hoisted(() => ({ defer: false, completions: [] as Array<() => void> }));

vi.mock('react-native', () => {
  class Value {
    constructor(public value = 0) {}
    setValue(value: number) { this.value = value; }
    interpolate() { return this; }
  }
  return {
    Platform: { OS: 'android' }, I18nManager: { isRTL: false }, View: 'view',
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
    Animated: { Value, View: 'animated-view', add: () => new Value(), event: () => () => {},
      spring: (value: Value, config: { toValue: number }) => ({
        start: (complete: (result: { finished: boolean }) => void) => {
          const finish = () => { value.setValue(config.toValue); complete({ finished: true }); };
          if (spring.defer) spring.completions.push(finish);
          else finish();
        },
      }),
    },
  };
});
vi.mock('react-native-gesture-handler', () => ({
  PanGestureHandler: 'pan', TapGestureHandler: 'tap',
  State: { UNDETERMINED: 0, FAILED: 1, BEGAN: 2, CANCELLED: 3, ACTIVE: 4, END: 5 },
}));

function row(extra = {}) {
  const opened = vi.fn();
  const willOpen = vi.fn();
  const closed = vi.fn();
  const willClose = vi.fn();
  const started = vi.fn();
  const swipe = new Swipeable({ ...Swipeable.defaultProps, onSwipeableOpen: opened,
    onSwipeableWillOpen: willOpen, onSwipeableClose: closed, onSwipeableWillClose: willClose,
    onSwipeableOpenStartDrag: started, ...extra });
  swipe.setState = ((state: object) => Object.assign(swipe.state, state)) as typeof swipe.setState;
  Object.assign(swipe.state, { leftWidth: 80, rowWidth: 400, rightOffset: 320 });
  return { swipe, opened, willOpen, closed, willClose, started, pan: swipe.render().props };
}

describe('shared classic swipe recognition boundary', () => {
  it('gives vertical-first Android gestures to scrolling without exposing actions', () => {
    Platform.OS = 'android';
    const { swipe, pan, opened, started } = row();
    expect(pan.activeOffsetX).toEqual([-16, 16]);
    expect(pan.failOffsetY).toEqual([-16, 16]);
    pan.onHandlerStateChange({ nativeEvent: {
      oldState: State.BEGAN, state: State.FAILED, translationX: 24, translationY: 90, velocityX: 0,
    } });
    expect(swipe.state.rowState).toBe(0);
    expect(started).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
  });

  it.each([[-60, 'right', -1], [60, 'left', 1]] as const)(
    'still opens actions on deliberate horizontal release %s', (translationX, direction, position) => {
      Platform.OS = 'android';
      const { swipe, pan, opened, started } = row();
      const nativeEvent = { translationX, translationY: 3, velocityX: 0 };
      pan.onHandlerStateChange({ nativeEvent: { ...nativeEvent, oldState: State.BEGAN, state: State.ACTIVE } });
      pan.onHandlerStateChange({ nativeEvent: { ...nativeEvent, oldState: State.ACTIVE, state: State.END } });
      expect(started).toHaveBeenCalledWith(direction);
      expect(opened).toHaveBeenCalledWith(direction, swipe);
      expect(swipe.state.rowState).toBe(position);
    },
  );

  it.each([
    [240, 'left', State.CANCELLED],
    [-240, 'right', State.CANCELLED],
    [240, 'left', State.FAILED],
  ] as const)(
    'closes without triggering open callbacks when active swipe %s ends in %s (%s)',
    (translationX, expectedCloseDirection, terminalState) => {
      Platform.OS = 'android';
      const { swipe, pan, opened, willOpen, closed, willClose } = row();
      const nativeEvent = { translationX, translationY: 2, velocityX: translationX * 2 };
      pan.onHandlerStateChange({ nativeEvent: { ...nativeEvent, oldState: State.BEGAN, state: State.ACTIVE } });
      pan.onHandlerStateChange({ nativeEvent: { ...nativeEvent, oldState: State.ACTIVE, state: terminalState } });
      expect(swipe.state.rowState).toBe(0);
      expect(willOpen).not.toHaveBeenCalled();
      expect(opened).not.toHaveBeenCalled();
      expect(willClose).toHaveBeenCalledWith(expectedCloseDirection);
      expect(closed).toHaveBeenCalledWith(expectedCloseDirection, swipe);
    },
  );

  it('closes an already-open row without re-firing open callbacks when a subsequent drag is cancelled', () => {
    Platform.OS = 'android';
    const { swipe, pan, opened, willOpen, closed, willClose } = row();
    swipe.setState({ rowState: 1 });
    const nativeEvent = { translationX: 180, translationY: 0, velocityX: 300 };
    pan.onHandlerStateChange({ nativeEvent: { ...nativeEvent, oldState: State.BEGAN, state: State.ACTIVE } });
    pan.onHandlerStateChange({ nativeEvent: { ...nativeEvent, oldState: State.ACTIVE, state: State.CANCELLED } });
    expect(swipe.state.rowState).toBe(0);
    expect(willOpen).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(willClose).toHaveBeenCalledWith('left');
    expect(closed).toHaveBeenCalledWith('left', swipe);
  });

  it('preserves iOS defaults and explicit caller gesture overrides', () => {
    Platform.OS = 'ios';
    expect(row().pan.activeOffsetX).toEqual([-10, 10]);
    expect(row().pan.failOffsetY).toBeUndefined();
    Platform.OS = 'android';
    const { pan } = row({ dragOffsetFromLeftEdge: 24, dragOffsetFromRightEdge: 20, failOffsetY: [-8, 8] });
    expect(pan.activeOffsetX).toEqual([-20, 24]);
    expect(pan.failOffsetY).toEqual([-8, 8]);
  });
});

it.each([
  [true, 0],
  [false, 1],
] as const)('keeps close callbacks scoped to their own drag only when opted in (%s)', (ignoreStaleCloseAfterDragStart, priorCloses) => {
  Platform.OS = 'android';
  spring.defer = true;
  try {
    const { pan, closed, willClose } = row({ ignoreStaleCloseAfterDragStart });
    const begin = () => pan.onHandlerStateChange({ nativeEvent: {
      oldState: State.BEGAN, state: State.ACTIVE, translationX: -70, translationY: 0, velocityX: 0,
    } });
    const cancel = () => pan.onHandlerStateChange({ nativeEvent: {
      oldState: State.ACTIVE, state: State.CANCELLED, translationX: -70, translationY: 0, velocityX: 0,
    } });
    begin();
    cancel();
    expect(willClose).toHaveBeenCalledTimes(1);
    expect(spring.completions).toHaveLength(1);
    begin();
    spring.completions.shift()!();
    expect(closed).toHaveBeenCalledTimes(priorCloses);
    cancel();
    expect(willClose).toHaveBeenCalledTimes(2);
    spring.completions.shift()!();
    expect(closed).toHaveBeenCalledTimes(priorCloses + 1);
    expect(pan.ignoreStaleCloseAfterDragStart).toBeUndefined();
  } finally {
    spring.defer = false;
    spring.completions.length = 0;
  }
});
