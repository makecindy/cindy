import type { ViewInstance, ScrollViewInstance } from 'react-native';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref } from 'react';
import { Animated, Platform, type ScrollViewProps } from 'react-native';
import { measure, runOnJS, useAnimatedReaction, useAnimatedRef, useSharedValue, type AnimatedRef, type SharedValue } from 'react-native-reanimated';
import { Gesture, GestureDetector } from '@/platform/gestureHandler';
import { getMobileVoiceHistoryRun, registerMobileVoiceHistoryViewport, subscribeMobileVoiceOverlay, type MobileVoiceHistoryScope } from './mobileVoiceOverlayStore';
import { useMessageHistoryActive } from './messageHistoryActivity';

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

const dictationScrollContent = { pointerEvents: 'box-only' } as const;

const PHASE_IDLE = 0;
const PHASE_TRACKING = 1;
const PHASE_HANDED_OFF = 2;

type PullThroughScrollViewProps = ScrollViewProps & {
  bridge: ComposerPullThroughBridge;
  dictationHistoryScope?: MobileVoiceHistoryScope;
  historyTopInset?: number;
  historyBottomInset?: number;
  historyWindowWidth?: number;
  historyWindowHeight?: number;
  ref?: Ref<ScrollViewInstance>;
};

export function ComposerPullThroughScrollView({ bridge, dictationHistoryScope, historyTopInset = 0, historyBottomInset = 0, historyWindowWidth = 0, historyWindowHeight = 0, ref, ...props }: PullThroughScrollViewProps) {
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
  const historyActive = useMessageHistoryActive();
  const readDictationRun = useCallback(() => android && historyActive && props.scrollEnabled !== false
    ? getMobileVoiceHistoryRun(dictationHistoryScope) : null, [android, historyActive, dictationHistoryScope, props.scrollEnabled]);
  const dictationRun = useSyncExternalStore(subscribeMobileVoiceOverlay, readDictationRun, readDictationRun);
  const scrollOnly = dictationRun !== null;
  const measureDictationRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!dictationRun || !dictationHistoryScope) return;
    const lease = registerMobileVoiceHistoryViewport(dictationHistoryScope, dictationRun);
    if (!lease) return;
    let scheduled: number | null = null;
    const measure = () => {
      const version = lease.beginMeasure();
      if (scheduled !== null) cancelAnimationFrame(scheduled);
      scheduled = version === null ? null : requestAnimationFrame(() => {
        scheduled = null;
        const node = scrollRef.current?.getNativeScrollRef?.();
        node?.measureInWindow((x, y, width, height) => lease.publish(version, {
          frame: { x, y, width, height },
          topInset: historyTopInset,
          bottomInset: historyBottomInset,
          windowWidth: historyWindowWidth,
          windowHeight: historyWindowHeight,
        }));
      });
    };
    measureDictationRef.current = measure;
    measure();
    return () => {
      measureDictationRef.current = null;
      if (scheduled !== null) cancelAnimationFrame(scheduled);
      lease.release();
    };
  }, [dictationRun, dictationHistoryScope, historyTopInset, historyBottomInset, historyWindowWidth, historyWindowHeight]);
  const onLayout = useCallback<NonNullable<ScrollViewProps['onLayout']>>((event) => {
    props.onLayout?.(event);
    measureDictationRef.current?.();
  }, [props.onLayout]);
  const tracksComposer = attach && !scrollOnly;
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
      .enabled(tracksComposer)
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
    return Gesture.Simultaneous(Gesture.Native().enabled(tracksComposer), tracker);
  }, [tracksComposer, bridge, composerTop, phase, previousY, setFrozen]);

  return (
    <GestureDetector gesture={gesture}>
      <Animated.ScrollView {...props} ref={setRef} onLayout={scrollOnly ? onLayout : props.onLayout}
        contentContainerStyle={scrollOnly ? [props.contentContainerStyle, dictationScrollContent] : props.contentContainerStyle} />
    </GestureDetector>
  );
}
