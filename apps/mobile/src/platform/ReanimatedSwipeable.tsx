// Local ReanimatedSwipeable built on public RNGH v3 hooks (`usePanGesture` /
// `useTapGesture` / `GestureDetector`). Adapted from react-native-gesture-handler
// 3.3.0 (Software Mansion, MIT license) so full-swipe thresholds and release
// exits (`hold` / `slideOut` / `close`) execute synchronously on the UI thread
// inside `handleRelease`, before any snap-back spring can shrink
// `appliedTranslation` or reverse row motion.
import React, {
  type ForwardedRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import {
  I18nManager,
  Platform,
  StyleSheet,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import {
  GestureDetector,
  usePanGesture,
  useTapGesture,
  type PanGestureActiveEvent,
} from 'react-native-gesture-handler';
import type {
  SwipeableMethods,
  SwipeableProps as BaseSwipeableProps,
} from 'react-native-gesture-handler/ReanimatedSwipeable';
import Animated, {
  Easing,
  ReduceMotion,
  cancelAnimation,
  interpolate,
  isSharedValue,
  measure,
  useAnimatedRef,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import {
  isWorkletRuntime,
  scheduleOnRN,
  scheduleOnUI,
} from 'react-native-worklets';

export enum SwipeDirection {
  LEFT = 'left',
  RIGHT = 'right',
}

export type FullSwipeExitMode = 'close' | 'hold' | 'slideOut';

const EXIT_MODE_CLOSE = 0;
const EXIT_MODE_HOLD = 1;
const EXIT_MODE_SLIDE_OUT = 2;

function encodeFullSwipeExitMode(mode: FullSwipeExitMode): number {
  if (mode === 'hold') return EXIT_MODE_HOLD;
  if (mode === 'slideOut') return EXIT_MODE_SLIDE_OUT;
  return EXIT_MODE_CLOSE;
}

export type SwipeableProps = Omit<
  BaseSwipeableProps,
  | 'onSwipeableOpen'
  | 'onSwipeableClose'
  | 'onSwipeableWillOpen'
  | 'onSwipeableWillClose'
  | 'onSwipeableOpenStartDrag'
  | 'onSwipeableCloseStartDrag'
> & {
  onSwipeableOpen?: (
    direction: SwipeDirection.LEFT | SwipeDirection.RIGHT
  ) => void;
  onSwipeableClose?: (
    direction: SwipeDirection.LEFT | SwipeDirection.RIGHT
  ) => void;
  /**
   * Called when an action panel starts animating open. `releaseTranslation` is
   * the exact UI-thread offset at release before the snap spring runs.
   */
  onSwipeableWillOpen?: (
    direction: SwipeDirection.LEFT | SwipeDirection.RIGHT,
    releaseTranslation?: number
  ) => void;
  onSwipeableWillClose?: (
    direction: SwipeDirection.LEFT | SwipeDirection.RIGHT
  ) => void;
  onSwipeableOpenStartDrag?: (
    direction: SwipeDirection.LEFT | SwipeDirection.RIGHT
  ) => void;
  onSwipeableCloseStartDrag?: (
    direction: SwipeDirection.LEFT | SwipeDirection.RIGHT
  ) => void;
  /**
   * Positive travel distance (in pt) at which releasing a left swipe commits a
   * full swipe synchronously on the UI thread.
   */
  fullSwipeLeftThreshold?: number;
  /**
   * Positive travel distance (in pt) at which releasing a right swipe commits a
   * full swipe synchronously on the UI thread.
   */
  fullSwipeRightThreshold?: number;
  /** How the row animates immediately on the UI thread after a full left swipe. */
  fullSwipeLeftExit?: FullSwipeExitMode;
  /** How the row animates immediately on the UI thread after a full right swipe. */
  fullSwipeRightExit?: FullSwipeExitMode;
  /** Duration (ms) for the `slideOut` off-screen exit animation. Defaults to 180. */
  fullSwipeExitDuration?: number;
  /** Extra overhang (pt) past the row width for `slideOut`. Defaults to 12. */
  fullSwipeExitOverhang?: number;
  /**
   * Pullback distance (pt) below the full-swipe threshold required to disarm
   * once armed. Defaults to 12 so minor fingertip roll-off on lift never
   * cancels an armed release while pulling back past the band disarms cleanly.
   */
  fullSwipeDisarmHysteresis?: number;
  /**
   * Optional shared value flipped to `true` synchronously on the UI thread when
   * a `hold` or `slideOut` full swipe commits, and cleared on `close` /
   * `openLeft` / `openRight` / `reset`.
   */
  fullSwipeCommitted?: SharedValue<boolean>;
  /**
   * Called on JS once the UI thread commits a full swipe (no snap-back spring
   * runs, and `onSwipeableWillOpen` is not fired for that release).
   */
  onSwipeableFullSwipe?: (
    direction: SwipeDirection.LEFT | SwipeDirection.RIGHT
  ) => void;
};

export type { SwipeableMethods };

const DRAG_TOSS = 0.05;
const DEFAULT_FRICTION = 1;
const DEFAULT_OVERSHOOT_FRICTION = 1;
const DEFAULT_DRAG_OFFSET = 10;
const DEFAULT_ENABLE_TRACKING_TWO_FINGER_GESTURE = false;
const DEFAULT_FULL_SWIPE_EXIT_MS = 180;
const MAX_FULL_SWIPE_EXIT_MS = 240;
const WIDE_ROW_EXIT_BASE_TRAVEL = 260;
const WIDE_ROW_EXIT_MS_PER_PT = 0.07;
const DEFAULT_FULL_SWIPE_EXIT_OVERHANG = 12;
const DEFAULT_FULL_SWIPE_DISARM_HYSTERESIS = 12;
const FULL_SWIPE_EXIT_EASING = Easing.bezier(0.23, 1, 0.32, 1);

function nextArmedState(
  wasArmed: boolean,
  absOffset: number,
  threshold: number,
  hysteresis: number
): boolean {
  'worklet';
  if (!Number.isFinite(threshold) || threshold <= 0) {
    return false;
  }
  return wasArmed
    ? absOffset >= Math.max(0, threshold - hysteresis)
    : absOffset >= threshold;
}

function computeFullSwipeExitDuration(
  baseDuration: number,
  remainingDistance: number
): number {
  'worklet';
  const extra = Math.max(0, remainingDistance - WIDE_ROW_EXIT_BASE_TRAVEL);
  return Math.min(
    Math.max(baseDuration, MAX_FULL_SWIPE_EXIT_MS),
    Math.round(baseDuration + extra * WIDE_ROW_EXIT_MS_PER_PT)
  );
}

type ReleasePanEvent = PanGestureActiveEvent & {
  canceled?: boolean;
};

function useEventCallback<Args extends unknown[]>(
  callback: ((...args: Args) => void) | undefined
): ((...args: Args) => void) | undefined {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  const stableCallback = useCallback((...args: Args) => {
    callbackRef.current?.(...args);
  }, []);

  // Keep a stable wrapper only while a user callback exists so truthiness
  // checks can still skip `scheduleOnRN` when the prop is absent.
  return callback ? stableCallback : undefined;
}

const ReanimatedSwipeable = (props: SwipeableProps) => {
  const {
    ref,
    leftThreshold,
    rightThreshold,
    enabled,
    containerStyle,
    childrenContainerStyle,
    animationOptions,
    overshootLeft,
    overshootRight,
    testID,
    children,
    enableTrackpadTwoFingerGesture = DEFAULT_ENABLE_TRACKING_TWO_FINGER_GESTURE,
    dragOffsetFromLeft = DEFAULT_DRAG_OFFSET,
    dragOffsetFromRight = -DEFAULT_DRAG_OFFSET,
    friction = DEFAULT_FRICTION,
    overshootFriction = DEFAULT_OVERSHOOT_FRICTION,
    onSwipeableOpenStartDrag: onSwipeableOpenStartDragProp,
    onSwipeableCloseStartDrag: onSwipeableCloseStartDragProp,
    onSwipeableWillOpen: onSwipeableWillOpenProp,
    onSwipeableWillClose: onSwipeableWillCloseProp,
    onSwipeableOpen: onSwipeableOpenProp,
    onSwipeableClose: onSwipeableCloseProp,
    onSwipeableFullSwipe: onSwipeableFullSwipeProp,
    fullSwipeLeftThreshold,
    fullSwipeRightThreshold,
    fullSwipeLeftExit = 'close',
    fullSwipeRightExit = 'close',
    fullSwipeExitDuration = DEFAULT_FULL_SWIPE_EXIT_MS,
    fullSwipeExitOverhang = DEFAULT_FULL_SWIPE_EXIT_OVERHANG,
    fullSwipeDisarmHysteresis = DEFAULT_FULL_SWIPE_DISARM_HYSTERESIS,
    fullSwipeCommitted,
    renderLeftActions,
    renderRightActions,
    simultaneousWith,
    requireToFail,
    block,
    hitSlop,
    ...remainingProps
  } = props;

  const onSwipeableOpenStartDrag = useEventCallback(
    onSwipeableOpenStartDragProp
  );
  const onSwipeableCloseStartDrag = useEventCallback(
    onSwipeableCloseStartDragProp
  );
  const onSwipeableWillOpen = useEventCallback(onSwipeableWillOpenProp);
  const onSwipeableWillClose = useEventCallback(onSwipeableWillCloseProp);
  const onSwipeableOpen = useEventCallback(onSwipeableOpenProp);
  const onSwipeableClose = useEventCallback(onSwipeableCloseProp);
  const onSwipeableFullSwipe = useEventCallback(onSwipeableFullSwipeProp);

  const shouldEnableTap = useSharedValue<boolean>(false);
  const rowState = useSharedValue<number>(0);
  const dragStartOffset = useSharedValue<number>(0);
  const userDrag = useSharedValue<number>(0);
  const appliedTranslation = useSharedValue<number>(0);

  const rowWidth = useSharedValue<number>(0);
  const leftWidth = useSharedValue<number>(0);
  const rightWidth = useSharedValue<number>(0);

  const hasLeft = renderLeftActions !== undefined;
  const hasRight = renderRightActions !== undefined;
  const leftThresholdTarget = fullSwipeLeftThreshold ?? Infinity;
  const rightThresholdTarget = fullSwipeRightThreshold ?? Infinity;
  const leftExitModeTarget = encodeFullSwipeExitMode(fullSwipeLeftExit);
  const rightExitModeTarget = encodeFullSwipeExitMode(fullSwipeRightExit);

  const showLeftProgress = useSharedValue<number>(0);
  const showRightProgress = useSharedValue<number>(0);
  const hasRightActions = useSharedValue<boolean>(hasRight);
  const hasLeftActions = useSharedValue<boolean>(hasLeft);

  // Mirror dynamic full-swipe config into SharedValues so layout/rotation never
  // rebuilds the pan gesture config or triggers render-phase writes.
  const fullSwipeLeftThresholdSV = useSharedValue<number>(leftThresholdTarget);
  const fullSwipeRightThresholdSV = useSharedValue<number>(rightThresholdTarget);
  const fullSwipeLeftExitModeSV = useSharedValue<number>(leftExitModeTarget);
  const fullSwipeRightExitModeSV = useSharedValue<number>(rightExitModeTarget);
  const fullSwipeExitDurationSV = useSharedValue<number>(fullSwipeExitDuration);
  const fullSwipeExitOverhangSV = useSharedValue<number>(fullSwipeExitOverhang);
  const fullSwipeDisarmHysteresisSV = useSharedValue<number>(
    fullSwipeDisarmHysteresis
  );
  const leftFullSwipeArmed = useSharedValue<boolean>(false);
  const rightFullSwipeArmed = useSharedValue<boolean>(false);
  const fullSwipeLocked = useSharedValue<boolean>(false);
  const panIgnoredWhileCommitted = useSharedValue<boolean>(false);

  const syncedConfigRef = useRef({
    hasLeft,
    hasRight,
    leftThresholdTarget,
    rightThresholdTarget,
    leftExitModeTarget,
    rightExitModeTarget,
    fullSwipeExitDuration,
    fullSwipeExitOverhang,
    fullSwipeDisarmHysteresis,
  });

  useLayoutEffect(() => {
    const prev = syncedConfigRef.current;
    if (prev.hasLeft !== hasLeft) {
      prev.hasLeft = hasLeft;
      hasLeftActions.value = hasLeft;
    }
    if (prev.hasRight !== hasRight) {
      prev.hasRight = hasRight;
      hasRightActions.value = hasRight;
    }
    if (prev.leftThresholdTarget !== leftThresholdTarget) {
      prev.leftThresholdTarget = leftThresholdTarget;
      fullSwipeLeftThresholdSV.value = leftThresholdTarget;
    }
    if (prev.rightThresholdTarget !== rightThresholdTarget) {
      prev.rightThresholdTarget = rightThresholdTarget;
      fullSwipeRightThresholdSV.value = rightThresholdTarget;
    }
    if (prev.leftExitModeTarget !== leftExitModeTarget) {
      prev.leftExitModeTarget = leftExitModeTarget;
      fullSwipeLeftExitModeSV.value = leftExitModeTarget;
    }
    if (prev.rightExitModeTarget !== rightExitModeTarget) {
      prev.rightExitModeTarget = rightExitModeTarget;
      fullSwipeRightExitModeSV.value = rightExitModeTarget;
    }
    if (prev.fullSwipeExitDuration !== fullSwipeExitDuration) {
      prev.fullSwipeExitDuration = fullSwipeExitDuration;
      fullSwipeExitDurationSV.value = fullSwipeExitDuration;
    }
    if (prev.fullSwipeExitOverhang !== fullSwipeExitOverhang) {
      prev.fullSwipeExitOverhang = fullSwipeExitOverhang;
      fullSwipeExitOverhangSV.value = fullSwipeExitOverhang;
    }
    if (prev.fullSwipeDisarmHysteresis !== fullSwipeDisarmHysteresis) {
      prev.fullSwipeDisarmHysteresis = fullSwipeDisarmHysteresis;
      fullSwipeDisarmHysteresisSV.value = fullSwipeDisarmHysteresis;
    }
  }, [
    fullSwipeDisarmHysteresis,
    fullSwipeDisarmHysteresisSV,
    fullSwipeExitDuration,
    fullSwipeExitDurationSV,
    fullSwipeExitOverhang,
    fullSwipeExitOverhangSV,
    fullSwipeLeftExitModeSV,
    fullSwipeLeftThresholdSV,
    fullSwipeRightExitModeSV,
    fullSwipeRightThresholdSV,
    hasLeft,
    hasLeftActions,
    hasRight,
    hasRightActions,
    leftExitModeTarget,
    leftThresholdTarget,
    rightExitModeTarget,
    rightThresholdTarget,
  ]);

  useEffect(() => {
    if (
      __DEV__ &&
      !isSharedValue<number>(dragOffsetFromRight) &&
      typeof dragOffsetFromRight === 'number' &&
      dragOffsetFromRight > 0
    ) {
      throw new Error('dragOffsetFromRight should be non-positive.');
    }
  }, [dragOffsetFromRight]);

  const updateAnimatedEvent = useCallback(() => {
    'worklet';

    const shouldOvershootLeft = overshootLeft ?? leftWidth.value > 0;
    const shouldOvershootRight = overshootRight ?? rightWidth.value > 0;

    const offsetDrag = userDrag.value / friction + dragStartOffset.value;

    appliedTranslation.value = interpolate(
      offsetDrag,
      [
        -rightWidth.value - 1,
        -rightWidth.value,
        leftWidth.value,
        leftWidth.value + 1,
      ],
      [
        -rightWidth.value - (shouldOvershootRight ? 1 / overshootFriction : 0),
        -rightWidth.value,
        leftWidth.value,
        leftWidth.value + (shouldOvershootLeft ? 1 / overshootFriction : 0),
      ]
    );

    showLeftProgress.value =
      leftWidth.value > 0
        ? interpolate(
            appliedTranslation.value,
            [-1, 0, leftWidth.value],
            [0, 0, 1]
          )
        : 0;

    showRightProgress.value =
      rightWidth.value > 0
        ? interpolate(
            appliedTranslation.value,
            [-rightWidth.value, 0, 1],
            [1, 0, 0]
          )
        : 0;

    leftFullSwipeArmed.value =
      rightWidth.value > 0 &&
      nextArmedState(
        leftFullSwipeArmed.value,
        Math.max(0, -appliedTranslation.value),
        fullSwipeLeftThresholdSV.value,
        fullSwipeDisarmHysteresisSV.value
      );
    rightFullSwipeArmed.value =
      leftWidth.value > 0 &&
      nextArmedState(
        rightFullSwipeArmed.value,
        Math.max(0, appliedTranslation.value),
        fullSwipeRightThresholdSV.value,
        fullSwipeDisarmHysteresisSV.value
      );
  }, [
    appliedTranslation,
    dragStartOffset,
    friction,
    fullSwipeDisarmHysteresisSV,
    fullSwipeLeftThresholdSV,
    fullSwipeRightThresholdSV,
    leftFullSwipeArmed,
    leftWidth,
    overshootFriction,
    overshootLeft,
    overshootRight,
    rightFullSwipeArmed,
    rightWidth,
    showLeftProgress,
    showRightProgress,
    userDrag,
  ]);

  const dispatchImmediateEvents = useCallback(
    (fromValue: number, toValue: number, releaseTranslation?: number) => {
      'worklet';

      if (onSwipeableWillOpen && toValue !== 0) {
        scheduleOnRN(
          onSwipeableWillOpen,
          toValue > 0 ? SwipeDirection.RIGHT : SwipeDirection.LEFT,
          releaseTranslation
        );
      }

      if (onSwipeableWillClose && toValue === 0) {
        scheduleOnRN(
          onSwipeableWillClose,
          fromValue > 0 ? SwipeDirection.LEFT : SwipeDirection.RIGHT
        );
      }
    },
    [onSwipeableWillClose, onSwipeableWillOpen]
  );

  const dispatchEndEvents = useCallback(
    (fromValue: number, toValue: number) => {
      'worklet';

      if (onSwipeableOpen && toValue !== 0) {
        scheduleOnRN(
          onSwipeableOpen,
          toValue > 0 ? SwipeDirection.RIGHT : SwipeDirection.LEFT
        );
      }

      if (onSwipeableClose && toValue === 0) {
        scheduleOnRN(
          onSwipeableClose,
          fromValue > 0 ? SwipeDirection.LEFT : SwipeDirection.RIGHT
        );
      }
    },
    [onSwipeableClose, onSwipeableOpen]
  );

  const animateRow = useCallback(
    (
      toValue: number,
      velocityX = 0,
      releaseTranslation?: number,
      dispatchEvents = true
    ) => {
      'worklet';

      const translationSpringConfig = {
        mass: 2,
        damping: 1000,
        stiffness: 700,
        velocity: velocityX,
        overshootClamping: true,
        reduceMotion: ReduceMotion.System,
        ...animationOptions,
      };

      const isClosing = toValue === 0;
      const moveToRight = isClosing ? rowState.value < 0 : toValue > 0;

      const usedWidth = isClosing
        ? moveToRight
          ? rightWidth.value
          : leftWidth.value
        : moveToRight
          ? leftWidth.value
          : rightWidth.value;

      const progressSpringConfig = {
        ...translationSpringConfig,
        restDisplacementThreshold: 0.01,
        restSpeedThreshold: 0.01,
        velocity:
          velocityX && usedWidth > 0
            ? interpolate(velocityX, [-usedWidth, usedWidth], [-1, 1])
            : 0,
      };

      const frozenRowState = rowState.value;

      appliedTranslation.value = withSpring(
        toValue,
        translationSpringConfig,
        (isFinished) => {
          if (isFinished && dispatchEvents) {
            dispatchEndEvents(frozenRowState, toValue);
          }
        }
      );

      const progressTarget = toValue === 0 ? 0 : 1 * Math.sign(toValue);

      showLeftProgress.value = withSpring(
        Math.max(progressTarget, 0),
        progressSpringConfig
      );

      showRightProgress.value = withSpring(
        Math.max(-progressTarget, 0),
        progressSpringConfig
      );

      if (dispatchEvents) {
        dispatchImmediateEvents(frozenRowState, toValue, releaseTranslation);
      }

      rowState.value = Math.sign(toValue);
      shouldEnableTap.value = rowState.value !== 0;
    },
    [
      animationOptions,
      appliedTranslation,
      dispatchEndEvents,
      dispatchImmediateEvents,
      leftWidth,
      rightWidth,
      rowState,
      shouldEnableTap,
      showLeftProgress,
      showRightProgress,
    ]
  );

  const leftLayoutRef = useAnimatedRef();
  const leftWrapperLayoutRef = useAnimatedRef();
  const rightLayoutRef = useAnimatedRef();

  const updateElementWidths = useCallback(() => {
    'worklet';
    const leftLayout = measure(leftLayoutRef);
    const leftWrapperLayout = measure(leftWrapperLayoutRef);
    const rightLayout = measure(rightLayoutRef);
    leftWidth.value = hasLeftActions.value
      ? Math.max(0, (leftLayout?.pageX ?? 0) - (leftWrapperLayout?.pageX ?? 0))
      : 0;

    rightWidth.value = hasRightActions.value
      ? Math.max(
          0,
          rowWidth.value -
            (rightLayout?.pageX ?? rowWidth.value) +
            (leftWrapperLayout?.pageX ?? 0)
        )
      : 0;
  }, [
    hasLeftActions,
    hasRightActions,
    leftLayoutRef,
    leftWidth,
    leftWrapperLayoutRef,
    rightLayoutRef,
    rightWidth,
    rowWidth,
  ]);

  const swipeableMethods = useMemo<SwipeableMethods>(
    () => ({
      close() {
        'worklet';
        const performClose = () => {
          'worklet';
          leftFullSwipeArmed.value = false;
          rightFullSwipeArmed.value = false;
          fullSwipeLocked.value = false;
          if (fullSwipeCommitted) {
            fullSwipeCommitted.value = false;
          }
          animateRow(0);
        };
        if (isWorkletRuntime()) {
          performClose();
          return;
        }
        scheduleOnUI(performClose);
      },
      openLeft() {
        'worklet';
        const performOpen = () => {
          'worklet';
          leftFullSwipeArmed.value = false;
          rightFullSwipeArmed.value = false;
          fullSwipeLocked.value = false;
          if (fullSwipeCommitted) {
            fullSwipeCommitted.value = false;
          }
          updateElementWidths();
          animateRow(leftWidth.value);
        };
        if (isWorkletRuntime()) {
          performOpen();
          return;
        }
        scheduleOnUI(performOpen);
      },
      openRight() {
        'worklet';
        const performOpen = () => {
          'worklet';
          leftFullSwipeArmed.value = false;
          rightFullSwipeArmed.value = false;
          fullSwipeLocked.value = false;
          if (fullSwipeCommitted) {
            fullSwipeCommitted.value = false;
          }
          updateElementWidths();
          animateRow(-rightWidth.value);
        };
        if (isWorkletRuntime()) {
          performOpen();
          return;
        }
        scheduleOnUI(performOpen);
      },
      reset() {
        'worklet';
        const performReset = () => {
          'worklet';
          cancelAnimation(appliedTranslation);
          cancelAnimation(showLeftProgress);
          cancelAnimation(showRightProgress);
          leftFullSwipeArmed.value = false;
          rightFullSwipeArmed.value = false;
          fullSwipeLocked.value = false;
          if (fullSwipeCommitted) {
            fullSwipeCommitted.value = false;
          }
          userDrag.value = 0;
          dragStartOffset.value = 0;
          showLeftProgress.value = 0;
          showRightProgress.value = 0;
          appliedTranslation.value = 0;
          rowState.value = 0;
          shouldEnableTap.value = false;
        };
        if (isWorkletRuntime()) {
          performReset();
          return;
        }
        scheduleOnUI(performReset);
      },
    }),
    [
      animateRow,
      appliedTranslation,
      dragStartOffset,
      fullSwipeCommitted,
      fullSwipeLocked,
      leftFullSwipeArmed,
      leftWidth,
      rightFullSwipeArmed,
      rightWidth,
      rowState,
      shouldEnableTap,
      showLeftProgress,
      showRightProgress,
      updateElementWidths,
      userDrag,
    ]
  );

  const onRowLayout = useCallback(
    ({ nativeEvent }: LayoutChangeEvent) => {
      rowWidth.value = nativeEvent.layout.width;
    },
    [rowWidth]
  );

  const leftActionAnimation = useAnimatedStyle(
    () => {
      const committed =
        fullSwipeLocked.value || (fullSwipeCommitted?.value ?? false);
      return {
        pointerEvents:
          committed || showLeftProgress.value === 0 ? 'none' : 'auto',
      };
    },
    Platform.OS === 'web'
      ? [showLeftProgress, fullSwipeLocked, fullSwipeCommitted]
      : undefined
  );

  const leftElement = useCallback(
    () => (
      <Animated.View
        ref={leftWrapperLayoutRef}
        style={[styles.leftActions, leftActionAnimation]}
      >
        {renderLeftActions?.(
          showLeftProgress,
          appliedTranslation,
          swipeableMethods
        )}
        <Animated.View ref={leftLayoutRef} />
      </Animated.View>
    ),
    [
      appliedTranslation,
      leftActionAnimation,
      leftLayoutRef,
      leftWrapperLayoutRef,
      renderLeftActions,
      showLeftProgress,
      swipeableMethods,
    ]
  );

  const rightActionAnimation = useAnimatedStyle(
    () => {
      const committed =
        fullSwipeLocked.value || (fullSwipeCommitted?.value ?? false);
      return {
        pointerEvents:
          committed || showRightProgress.value === 0 ? 'none' : 'auto',
      };
    },
    Platform.OS === 'web'
      ? [showRightProgress, fullSwipeLocked, fullSwipeCommitted]
      : undefined
  );

  const rightElement = useCallback(
    () => (
      <Animated.View style={[styles.rightActions, rightActionAnimation]}>
        {renderRightActions?.(
          showRightProgress,
          appliedTranslation,
          swipeableMethods
        )}
        <Animated.View ref={rightLayoutRef} />
      </Animated.View>
    ),
    [
      appliedTranslation,
      renderRightActions,
      rightActionAnimation,
      rightLayoutRef,
      showRightProgress,
      swipeableMethods,
    ]
  );

  const handleActivate = useCallback(() => {
    'worklet';
    // Ignore subsequent pan nudges while a committed `hold`/`slideOut` row is
    // settling so touching the held row can never clear `fullSwipeCommitted` or
    // fire `onSwipeableFullSwipe` a second time.
    if (fullSwipeLocked.value || fullSwipeCommitted?.value) {
      panIgnoredWhileCommitted.value = true;
      return;
    }
    panIgnoredWhileCommitted.value = false;
    cancelAnimation(appliedTranslation);
    cancelAnimation(showLeftProgress);
    cancelAnimation(showRightProgress);
    leftFullSwipeArmed.value = false;
    rightFullSwipeArmed.value = false;
    if (fullSwipeCommitted) {
      fullSwipeCommitted.value = false;
    }
    updateElementWidths();
    const restOffset =
      rowState.value === 1
        ? leftWidth.value
        : rowState.value === -1
          ? -rightWidth.value
          : 0;
    dragStartOffset.value =
      Math.abs(appliedTranslation.value - restOffset) < 0.5
        ? restOffset
        : appliedTranslation.value;
  }, [
    appliedTranslation,
    dragStartOffset,
    fullSwipeCommitted,
    fullSwipeLocked,
    leftFullSwipeArmed,
    leftWidth,
    panIgnoredWhileCommitted,
    rightFullSwipeArmed,
    rightWidth,
    rowState,
    showLeftProgress,
    showRightProgress,
    updateElementWidths,
  ]);

  const handleRelease = useCallback(
    (event: ReleasePanEvent) => {
      'worklet';
      if (panIgnoredWhileCommitted.value) {
        panIgnoredWhileCommitted.value = false;
        return;
      }
      const { velocityX, canceled } = event;
      userDrag.value = event.translationX;
      // Include final finger-lift travel that may not have arrived in onUpdate.
      updateAnimatedEvent();
      const releaseOffset = appliedTranslation.value;
      const leftArmed = leftFullSwipeArmed.value;
      const rightArmed = rightFullSwipeArmed.value;
      leftFullSwipeArmed.value = false;
      rightFullSwipeArmed.value = false;

      if (!canceled && onSwipeableFullSwipe) {
        if (leftArmed) {
          const leftFullThreshold = fullSwipeLeftThresholdSV.value;
          const exitMode = fullSwipeLeftExitModeSV.value;
          if (exitMode === EXIT_MODE_HOLD) {
            fullSwipeLocked.value = true;
            if (fullSwipeCommitted) {
              fullSwipeCommitted.value = true;
            }
            rowState.value = -1;
            shouldEnableTap.value = false;
            showLeftProgress.value = 0;
            showRightProgress.value = 1;
          } else if (exitMode === EXIT_MODE_SLIDE_OUT) {
            fullSwipeLocked.value = true;
            if (fullSwipeCommitted) {
              fullSwipeCommitted.value = true;
            }
            const exitTarget = -(
              Math.max(rowWidth.value, leftFullThreshold) +
              fullSwipeExitOverhangSV.value
            );
            const exitDuration = computeFullSwipeExitDuration(
              fullSwipeExitDurationSV.value,
              Math.abs(exitTarget - releaseOffset)
            );
            rowState.value = -1;
            shouldEnableTap.value = false;
            showLeftProgress.value = 0;
            showRightProgress.value = 1;
            appliedTranslation.value = withTiming(exitTarget, {
              duration: exitDuration,
              easing: FULL_SWIPE_EXIT_EASING,
              reduceMotion: ReduceMotion.System,
            });
          } else {
            animateRow(0, velocityX / friction, releaseOffset);
          }
          scheduleOnRN(onSwipeableFullSwipe, SwipeDirection.LEFT);
          return;
        }

        if (rightArmed) {
          const rightFullThreshold = fullSwipeRightThresholdSV.value;
          const exitMode = fullSwipeRightExitModeSV.value;
          if (exitMode === EXIT_MODE_HOLD) {
            fullSwipeLocked.value = true;
            if (fullSwipeCommitted) {
              fullSwipeCommitted.value = true;
            }
            rowState.value = 1;
            shouldEnableTap.value = false;
            showLeftProgress.value = 1;
            showRightProgress.value = 0;
          } else if (exitMode === EXIT_MODE_SLIDE_OUT) {
            fullSwipeLocked.value = true;
            if (fullSwipeCommitted) {
              fullSwipeCommitted.value = true;
            }
            const exitTarget =
              Math.max(rowWidth.value, rightFullThreshold) +
              fullSwipeExitOverhangSV.value;
            const exitDuration = computeFullSwipeExitDuration(
              fullSwipeExitDurationSV.value,
              Math.abs(exitTarget - releaseOffset)
            );
            rowState.value = 1;
            shouldEnableTap.value = false;
            showLeftProgress.value = 1;
            showRightProgress.value = 0;
            appliedTranslation.value = withTiming(exitTarget, {
              duration: exitDuration,
              easing: FULL_SWIPE_EXIT_EASING,
              reduceMotion: ReduceMotion.System,
            });
          } else {
            animateRow(0, velocityX / friction, releaseOffset);
          }
          scheduleOnRN(onSwipeableFullSwipe, SwipeDirection.RIGHT);
          return;
        }
      }

      const leftThresholdProp = leftThreshold ?? leftWidth.value / 2;
      const rightThresholdProp = rightThreshold ?? rightWidth.value / 2;

      const translationX = (userDrag.value + DRAG_TOSS * velocityX) / friction;

      let toValue = 0;

      if (!canceled) {
        if (rowState.value === 0) {
          if (translationX > leftThresholdProp) {
            toValue = leftWidth.value;
          } else if (translationX < -rightThresholdProp) {
            toValue = -rightWidth.value;
          }
        } else if (rowState.value === 1) {
          if (translationX > -leftThresholdProp) {
            toValue = leftWidth.value;
          }
        } else if (translationX < rightThresholdProp) {
          toValue = -rightWidth.value;
        }
      }

      animateRow(toValue, velocityX / friction, releaseOffset);
    },
    [
      animateRow,
      appliedTranslation,
      friction,
      fullSwipeCommitted,
      fullSwipeExitDurationSV,
      fullSwipeExitOverhangSV,
      fullSwipeLeftExitModeSV,
      fullSwipeLeftThresholdSV,
      fullSwipeLocked,
      fullSwipeRightExitModeSV,
      fullSwipeRightThresholdSV,
      leftFullSwipeArmed,
      leftThreshold,
      leftWidth,
      onSwipeableFullSwipe,
      panIgnoredWhileCommitted,
      rightFullSwipeArmed,
      rightThreshold,
      rightWidth,
      rowState,
      rowWidth,
      shouldEnableTap,
      showLeftProgress,
      showRightProgress,
      updateAnimatedEvent,
      userDrag,
    ]
  );

  const close = useCallback(() => {
    'worklet';
    fullSwipeLocked.value = false;
    if (fullSwipeCommitted) {
      fullSwipeCommitted.value = false;
    }
    animateRow(0);
  }, [animateRow, fullSwipeCommitted, fullSwipeLocked]);

  const dragStarted = useSharedValue<boolean>(false);

  const handleFinalize = useCallback(() => {
    'worklet';
    dragStarted.value = false;
    panIgnoredWhileCommitted.value = false;
  }, [dragStarted, panIgnoredWhileCommitted]);

  const handleUpdate = useCallback(
    (event: PanGestureActiveEvent) => {
      'worklet';
      if (panIgnoredWhileCommitted.value) return;
      userDrag.value = event.translationX;

      const direction =
        rowState.value === -1
          ? SwipeDirection.RIGHT
          : rowState.value === 1
            ? SwipeDirection.LEFT
            : event.translationX > 0
              ? SwipeDirection.RIGHT
              : SwipeDirection.LEFT;

      if (!dragStarted.value) {
        dragStarted.value = true;
        if (rowState.value === 0 && onSwipeableOpenStartDrag) {
          scheduleOnRN(onSwipeableOpenStartDrag, direction);
        } else if (onSwipeableCloseStartDrag) {
          scheduleOnRN(onSwipeableCloseStartDrag, direction);
        }
      }

      updateAnimatedEvent();
    },
    [
      dragStarted,
      onSwipeableCloseStartDrag,
      onSwipeableOpenStartDrag,
      panIgnoredWhileCommitted,
      rowState,
      updateAnimatedEvent,
      userDrag,
    ]
  );

  const tapConfig = useMemo(
    () => ({
      shouldCancelWhenOutside: true,
      enabled: shouldEnableTap,
      simultaneousWith,
      requireToFail,
      block,
      onActivate: () => {
        'worklet';
        if (rowState.value !== 0) {
          close();
        }
      },
    }),
    [block, close, requireToFail, rowState, shouldEnableTap, simultaneousWith]
  );

  const tapGesture = useTapGesture(tapConfig);

  const panConfig = useMemo(
    () => ({
      enabled: enabled ?? true,
      enableTrackpadTwoFingerGesture,
      activeOffsetX: [dragOffsetFromRight, dragOffsetFromLeft] as [
        typeof dragOffsetFromRight,
        typeof dragOffsetFromLeft,
      ],
      simultaneousWith,
      requireToFail,
      block,
      hitSlop,
      onActivate: handleActivate,
      onUpdate: handleUpdate,
      onDeactivate: handleRelease,
      onFinalize: handleFinalize,
    }),
    [
      block,
      dragOffsetFromLeft,
      dragOffsetFromRight,
      enableTrackpadTwoFingerGesture,
      enabled,
      handleActivate,
      handleFinalize,
      handleRelease,
      handleUpdate,
      hitSlop,
      requireToFail,
      simultaneousWith,
    ]
  );

  const panGesture = usePanGesture(panConfig);

  useImperativeHandle(ref, () => swipeableMethods, [swipeableMethods]);

  const animatedStyle = useAnimatedStyle(
    () => ({
      transform: [{ translateX: appliedTranslation.value }],
      pointerEvents: rowState.value === 0 ? 'auto' : 'box-only',
    }),
    Platform.OS === 'web' ? [appliedTranslation, rowState] : undefined
  );

  const swipeableComponent = (
    <GestureDetector gesture={panGesture} touchAction="pan-y">
      <Animated.View
        {...remainingProps}
        onLayout={onRowLayout}
        style={[styles.container, containerStyle]}
      >
        {leftElement()}
        {rightElement()}
        <GestureDetector gesture={tapGesture} touchAction="pan-y">
          <Animated.View style={[animatedStyle, childrenContainerStyle]}>
            {children}
          </Animated.View>
        </GestureDetector>
      </Animated.View>
    </GestureDetector>
  );

  return testID ? (
    <View testID={testID}>{swipeableComponent}</View>
  ) : (
    swipeableComponent
  );
};

export default ReanimatedSwipeable;
export type SwipeableRef = ForwardedRef<SwipeableMethods>;

const styles = StyleSheet.create({
  container: {
    overflow: 'hidden',
  },
  leftActions: {
    ...StyleSheet.absoluteFill,
    flexDirection: I18nManager.isRTL ? 'row-reverse' : 'row',
    overflow: 'hidden',
  },
  rightActions: {
    ...StyleSheet.absoluteFill,
    flexDirection: I18nManager.isRTL ? 'row' : 'row-reverse',
    overflow: 'hidden',
  },
});
