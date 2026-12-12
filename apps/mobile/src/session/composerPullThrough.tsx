import type { ViewInstance, ScrollViewInstance } from 'react-native';
import { useCallback, useMemo, useRef, useState, type Ref } from 'react';
import { Animated, Platform, type ScrollView, type ScrollViewProps } from 'react-native';
import { measure, runOnJS, useAnimatedReaction, useAnimatedRef, useSharedValue, type AnimatedRef, type SharedValue } from 'react-native-reanimated';
import { Gesture, GestureDetector } from '@/platform/gestureHandler';

export interface ComposerPullEvent {
  id: number;
  active: boolean;
  startY: number;
  y: number;
  successful: boolean;
}

export interface ComposerPullThroughBridge {
  armed: SharedValue<boolean>;
  event: SharedValue<ComposerPullEvent>;
  grabberRef: AnimatedRef<ViewInstance>;
}

export function useComposerPullThroughBridge(): ComposerPullThroughBridge {
  const armed = useSharedValue(false);
  const event = useSharedValue<ComposerPullEvent>({ id: 0, active: false, startY: 0, y: 0, successful: false });
  const grabberRef = useAnimatedRef<ViewInstance>();
  return useMemo(() => ({ armed, event, grabberRef }), [armed, event, grabberRef]);
}

export function shouldHandOffToComposer(input: { y: number; previousY: number; composerTop: number }): boolean {
  'worklet';
  return input.y > input.previousY && input.y >= input.composerTop;
}

export function composerPullTranslation(input: { y: number; startY: number }): number {
  'worklet';
  return Math.max(0, input.y - input.startY);
}

export function resolvePullThroughAttach(input: { android: boolean; armed: boolean; busy: boolean }): boolean {
  'worklet';
  return !input.android || input.armed || input.busy;
}

const PHASE_IDLE = 0;
const PHASE_TRACKING = 1;
const PHASE_HANDED_OFF = 2;

type PullThroughScrollViewProps = ScrollViewProps & {
  bridge: ComposerPullThroughBridge;
  ref?: Ref<ScrollViewInstance>;
};

export function ComposerPullThroughScrollView({ bridge, ref, ...props }: PullThroughScrollViewProps) {
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const scrollEnabledRef = useRef(props.scrollEnabled !== false);
  scrollEnabledRef.current = props.scrollEnabled !== false;
  const setRef = useCallback((node: ScrollViewInstance | null) => {
    scrollRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) (ref as { current: ScrollViewInstance | null }).current = node;
  }, [ref]);
  const setFrozen = useCallback((frozen: boolean) => {
    scrollRef.current?.setNativeProps({ scrollEnabled: frozen ? false : scrollEnabledRef.current });
  }, []);

  const phase = useSharedValue(PHASE_IDLE);
  const previousY = useSharedValue(0);
  const composerTop = useSharedValue(0);
  const android = Platform.OS === 'android';
  const [attach, setAttach] = useState(
    resolvePullThroughAttach({ android, armed: bridge.armed.value === true, busy: bridge.event.value.active === true }),
  );
  useAnimatedReaction(
    () => ({ armed: bridge.armed.value === true, busy: bridge.event.value.active === true }),
    (next, previous) => {
      if (previous && next.armed === previous.armed && next.busy === previous.busy) return;
      runOnJS(setAttach)(resolvePullThroughAttach({ android, armed: next.armed, busy: next.busy }));
    },
    [bridge, android],
  );
  const gesture = useMemo(() => {
    const { armed, event, grabberRef } = bridge;
    const end = (y: number, successful: boolean) => {
      'worklet';
      if (phase.value === PHASE_HANDED_OFF) {
        const current = event.value;
        event.value = { id: current.id, active: false, startY: current.startY, y: Number.isFinite(y) ? y : current.y, successful };
        runOnJS(setFrozen)(false);
      }
      phase.value = PHASE_IDLE;
    };
    const tracker = Gesture.Manual()
      .enabled(attach)
      .onTouchesDown((touches, manager) => {
        'worklet';
        phase.value = PHASE_IDLE;
        if (touches.numberOfTouches !== 1 || !armed.value) {
          manager.fail();
          return;
        }
        const frame = measure(grabberRef);
        const y = touches.allTouches[0]?.absoluteY;
        if (!frame || y === undefined || y >= frame.pageY) {
          manager.fail();
          return;
        }
        composerTop.value = frame.pageY;
        previousY.value = y;
        phase.value = PHASE_TRACKING;
      })
      .onTouchesMove((touches) => {
        'worklet';
        if (phase.value === PHASE_IDLE) return;
        const y = touches.allTouches[0]?.absoluteY;
        if (touches.numberOfTouches !== 1 || y === undefined) {
          end(NaN, false);
          return;
        }
        if (phase.value === PHASE_TRACKING) {
          if (armed.value && shouldHandOffToComposer({ y, previousY: previousY.value, composerTop: composerTop.value })) {
            phase.value = PHASE_HANDED_OFF;
            event.value = { id: event.value.id + 1, active: true, startY: composerTop.value, y, successful: false };
            runOnJS(setFrozen)(true);
          }
          previousY.value = y;
          return;
        }
        const current = event.value;
        event.value = { id: current.id, active: true, startY: current.startY, y, successful: false };
      })
      .onTouchesUp((touches, manager) => {
        'worklet';
        end(touches.changedTouches[0]?.absoluteY ?? NaN, true);
        manager.fail();
      })
      .onTouchesCancelled(() => {
        'worklet';
        end(NaN, false);
      })
      .onFinalize(() => {
        'worklet';
        end(NaN, false);
      });
    return Gesture.Simultaneous(Gesture.Native().enabled(attach), tracker);
  }, [attach, android, bridge, composerTop, phase, previousY, setFrozen]);

  return (
    <GestureDetector gesture={gesture}>
      <Animated.ScrollView {...props} ref={setRef} />
    </GestureDetector>
  );
}
