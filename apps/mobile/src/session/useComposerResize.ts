import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PanResponder, type ViewInstance } from 'react-native';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { measure, runOnJS, runOnUI, useAnimatedReaction, useAnimatedRef, useAnimatedStyle, useDerivedValue, useSharedValue } from 'react-native-reanimated';
import { Gesture } from '@/platform/gestureHandler';
import { useStableCallback } from '@/hooks/useStableCallback';
import { COMPOSER_TEXT_LINE_HEIGHT, COMPOSER_TEXT_VERTICAL_PADDING } from '@/session/composerTextMetrics';
import {
  COMPOSER_RESIZE_DRAG_ACTIVATION_THRESHOLD,
  applyComposerResizeDrag,
  composerCollapseProgress,
  composerOpenCollapseProgress,
  composerOpenDragTranslation,
  buildComposerResizeGestureConfig,
  buildComposerResizeTouchHandlers,
  computeComposerResizeBounds,
  resolveComposerBodyDrag,
  resolveComposerInputHeight,
  settleComposerResizeDrag,
  shouldCommitComposerOpenDrag,
  shouldDismissComposerDuringDrag,
  shouldDismissComposerOnRelease,
  type ComposerTextScrollEdge,
} from '@/session/composerResize';
import { composerPullTranslation, type ComposerPullEvent, type ComposerPullThroughBridge } from '@/session/composerPullThrough';

const isStoreClient = Constants.executionEnvironment === ExecutionEnvironment.StoreClient;

const BODY_DRAG_IDLE = 0;
const BODY_DRAG_PENDING = 1;
const BODY_DRAG_ACTIVE = 2;

export interface UseComposerResizeInput {
  contentHeight: number;
  autoMaxContentHeight: number;
  windowHeight: number;
  keyboardHeight: number;
  singleLineContentHeight: number;
  composerChromeHeight: number;
  collapsed?: boolean;
  minFrameHeight?: number;
  onSnapToAuto?: () => void;
  onGrabberTouchActiveChange?: (active: boolean) => void;
  pullThrough?: ComposerPullThroughBridge;
  bodyDragEnabled?: boolean;
  onDragOpenChange?: (opening: boolean) => void;
  onDragOpenCommit?: () => void;
}

export function useComposerResize(input: UseComposerResizeInput) {
  const [userContentHeight, setUserContentHeight] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [completedGesture, setCompletedGesture] = useState(0);
  const mounted = useRef(true);
  const latest = useRef(input);
  latest.current = input;
  const bounds = computeComposerResizeBounds(input);
  const model = resolveComposerInputHeight({ ...input, bounds, userContentHeight });
  const geometry = useSharedValue({ bounds, visibleHeight: model.visibleContentHeight, explicit: input.collapsed === true || model.mode === 'manual', minFrameHeight: input.minFrameHeight ?? 0, autoMaxHeight: input.autoMaxContentHeight });
  const active = useSharedValue(false);
  const awaitingCollapse = useSharedValue(false);
  const gestureId = useSharedValue(0);
  const startHeight = useSharedValue(model.visibleContentHeight);
  const dragHeight = useSharedValue(model.visibleContentHeight);
  const dragTranslation = useSharedValue(0);
  const startAbsoluteY = useSharedValue(0);
  const dismissedGestureId = useSharedValue(0);
  const measuredOverflow = input.contentHeight > model.visibleContentHeight + 1;
  const bodyDragGate = useSharedValue({ enabled: input.bodyDragEnabled === true, collapsed: input.collapsed === true, measuredOverflow });
  useLayoutEffect(() => {
    bodyDragGate.value = { enabled: input.bodyDragEnabled === true, collapsed: input.collapsed === true, measuredOverflow };
  }, [bodyDragGate, input.bodyDragEnabled, input.collapsed, measuredOverflow]);
  const opening = useSharedValue(false);
  useLayoutEffect(() => {
    const nextGeometry = { collapsed: input.collapsed === true, bounds, visibleHeight: model.visibleContentHeight, explicit: input.collapsed === true || model.mode === 'manual', minFrameHeight: input.minFrameHeight ?? 0, autoMaxHeight: input.autoMaxContentHeight };
    runOnUI((next: typeof nextGeometry, completed: number) => {
      'worklet';
      geometry.value = next;
      if (completed === gestureId.value && (!awaitingCollapse.value || next.collapsed)) {
        active.value = false;
        awaitingCollapse.value = false;
      }
    })(nextGeometry, completedGesture);
  }, [active, awaitingCollapse, bounds.minContentHeight, bounds.maxContentHeight, completedGesture, gestureId, input.autoMaxContentHeight, input.collapsed, input.minFrameHeight, model.mode, model.visibleContentHeight, geometry]);

  const begin = useStableCallback((id: number, fromCollapsed: boolean) => {
    if (!mounted.current || id !== gestureId.value) return;
    latest.current.onGrabberTouchActiveChange?.(true);
    if (fromCollapsed) latest.current.onDragOpenChange?.(true);
    setDragging(true);
  });
  const finish = useStableCallback((height: number, initialHeight: number, translationY: number, successful: boolean, id: number, fromCollapsed: boolean) => {
    if (!mounted.current || id !== gestureId.value) return;
    const current = latest.current;
    const currentBounds = computeComposerResizeBounds(current);
    if (fromCollapsed) {
      if (successful && shouldCommitComposerOpenDrag(translationY)) {
        if (height > currentBounds.minContentHeight + COMPOSER_RESIZE_DRAG_ACTIVATION_THRESHOLD) {
          setUserContentHeight(Math.min(Math.max(Math.round(height), currentBounds.minContentHeight), currentBounds.maxContentHeight));
        }
        current.onDragOpenCommit?.();
      } else {
        current.onDragOpenChange?.(false);
      }
    } else if (successful) {
      if (Math.abs(height - initialHeight) >= COMPOSER_RESIZE_DRAG_ACTIVATION_THRESHOLD) {
        setUserContentHeight(settleComposerResizeDrag({ bounds: currentBounds, contentHeight: current.contentHeight, draggedContentHeight: height }));
      }
      if (shouldDismissComposerOnRelease({ bounds: currentBounds, draggedContentHeight: height, translationY })) {
        awaitingCollapse.value = !!current.onSnapToAuto;
        current.onSnapToAuto?.();
      }
    }
    setDragging(false);
    setCompletedGesture(id);
    current.onGrabberTouchActiveChange?.(false);
  });

  const drag = useMemo(() => {
    const beginAt = (absoluteY: number, fromCollapsed = false) => {
      'worklet';
      opening.value = fromCollapsed;
      startAbsoluteY.value = absoluteY;
      awaitingCollapse.value = false;
      gestureId.value += 1;
      startHeight.value = active.value ? dragHeight.value : geometry.value.visibleHeight;
      active.value = true;
      dragHeight.value = startHeight.value;
      dragTranslation.value = 0;
      runOnJS(begin)(gestureId.value, fromCollapsed);
    };
    const moveBy = (translationY: number) => {
      'worklet';
      if (dismissedGestureId.value === gestureId.value) return;
      dragTranslation.value = translationY;
      if (opening.value) {
        dragHeight.value = applyComposerResizeDrag({ bounds: geometry.value.bounds, startContentHeight: startHeight.value, translationY: composerOpenDragTranslation(translationY) });
        return;
      }
      dragHeight.value = applyComposerResizeDrag({ bounds: geometry.value.bounds, startContentHeight: startHeight.value, translationY });
      if (shouldDismissComposerDuringDrag({ bounds: geometry.value.bounds, startContentHeight: startHeight.value, translationY })) {
        dismissedGestureId.value = gestureId.value;
        runOnJS(finish)(dragHeight.value, startHeight.value, translationY, true, gestureId.value, false);
      }
    };
    const finalize = (translationY: number, successful: boolean) => {
      'worklet';
      if (dismissedGestureId.value === gestureId.value) return;
      if (!successful) {
        dragHeight.value = geometry.value.visibleHeight;
        active.value = false;
      }
      runOnJS(finish)(dragHeight.value, startHeight.value, translationY, successful, gestureId.value, opening.value);
    };
    return { beginAt, moveBy, finalize };
  }, [active, awaitingCollapse, begin, dismissedGestureId, dragHeight, dragTranslation, finish, geometry, gestureId, opening, startAbsoluteY, startHeight]);

  const scrollGesture = useMemo(() => Gesture.Native(), []);
  const grabberGestureId = useSharedValue(0);
  const gesture = useMemo(() => Gesture.Pan()
    .minDistance(0)
    .blocksExternalGesture(scrollGesture)
    .onBegin((event) => {
      'worklet';
      drag.beginAt(event.absoluteY);
      grabberGestureId.value = gestureId.value;
    })
    .onUpdate((event) => {
      'worklet';
      drag.moveBy(Number.isFinite(event.absoluteY)
        ? event.absoluteY - startAbsoluteY.value
        : event.translationY);
    })
    .onFinalize((event, successful) => {
      'worklet';
      drag.finalize(Number.isFinite(event.absoluteY)
        ? event.absoluteY - startAbsoluteY.value
        : event.translationY, successful);
    }), [drag, gestureId, grabberGestureId, scrollGesture, startAbsoluteY]);

  const textFrameRef = useAnimatedRef<ViewInstance>();
  const textScrollEdge = useSharedValue<ComposerTextScrollEdge | null>(null);
  const setTextScrollEdge = useCallback((edge: ComposerTextScrollEdge | null) => {
    textScrollEdge.value = edge;
  }, [textScrollEdge]);
  const bodyPhase = useSharedValue(BODY_DRAG_IDLE);
  const bodyStartX = useSharedValue(0);
  const bodyStartY = useSharedValue(0);
  const bodyStartTime = useSharedValue(0);
  const bodyInText = useSharedValue(false);
  const bodyGesture = useMemo(() => {
    const cancel = () => {
      'worklet';
      if (bodyPhase.value === BODY_DRAG_ACTIVE) drag.finalize(dragTranslation.value, false);
      bodyPhase.value = BODY_DRAG_IDLE;
    };
    return Gesture.Manual()
      .onTouchesDown((touches, manager) => {
        'worklet';
        cancel();
        const touch = touches.allTouches[0];
        if (touches.numberOfTouches !== 1 || touch === undefined || !bodyDragGate.value.enabled) {
          manager.fail();
          return;
        }
        const frame = measure(textFrameRef);
        bodyInText.value = frame !== null
          && touch.absoluteX >= frame.pageX && touch.absoluteX <= frame.pageX + frame.width
          && touch.absoluteY >= frame.pageY && touch.absoluteY <= frame.pageY + frame.height;
        bodyStartX.value = touch.absoluteX;
        bodyStartY.value = touch.absoluteY;
        bodyStartTime.value = Date.now();
        bodyPhase.value = BODY_DRAG_PENDING;
      })
      .onTouchesMove((touches, manager) => {
        'worklet';
        if (bodyPhase.value === BODY_DRAG_IDLE) return;
        const touch = touches.allTouches[0];
        if (touches.numberOfTouches !== 1 || touch === undefined) {
          cancel();
          manager.fail();
          return;
        }
        if (bodyPhase.value === BODY_DRAG_PENDING) {
          if (active.value && grabberGestureId.value === gestureId.value) {
            bodyPhase.value = BODY_DRAG_IDLE;
            manager.fail();
            return;
          }
          const decision = resolveComposerBodyDrag({
            collapsed: bodyDragGate.value.collapsed,
            inText: bodyInText.value,
            edge: textScrollEdge.value,
            measuredOverflow: bodyDragGate.value.measuredOverflow,
            dx: touch.absoluteX - bodyStartX.value,
            dy: touch.absoluteY - bodyStartY.value,
            elapsedMs: Date.now() - bodyStartTime.value,
          });
          if (decision === 'pending') return;
          if (decision === 'reject') {
            bodyPhase.value = BODY_DRAG_IDLE;
            manager.fail();
            return;
          }
          bodyPhase.value = BODY_DRAG_ACTIVE;
          manager.activate();
          drag.beginAt(touch.absoluteY, bodyDragGate.value.collapsed);
          return;
        }
        drag.moveBy(touch.absoluteY - startAbsoluteY.value);
      })
      .onTouchesUp((touches, manager) => {
        'worklet';
        if (bodyPhase.value === BODY_DRAG_ACTIVE) {
          const y = touches.changedTouches[0]?.absoluteY;
          const translationY = y === undefined ? dragTranslation.value : y - startAbsoluteY.value;
          drag.moveBy(translationY);
          drag.finalize(translationY, true);
          bodyPhase.value = BODY_DRAG_IDLE;
          manager.end();
          return;
        }
        bodyPhase.value = BODY_DRAG_IDLE;
        manager.fail();
      })
      .onTouchesCancelled(() => {
        'worklet';
        cancel();
      })
      .onFinalize(() => {
        'worklet';
        cancel();
      });
  }, [bodyDragGate, bodyInText, bodyPhase, bodyStartTime, bodyStartX, bodyStartY, drag, active, gestureId, grabberGestureId, dragTranslation, startAbsoluteY, textFrameRef, textScrollEdge]);

  const pullThroughEvent = input.pullThrough?.event;
  const pullThroughId = useSharedValue(0);
  const pullThroughOpen = useSharedValue(false);
  useAnimatedReaction(
    () => pullThroughEvent?.value ?? null,
    (event: ComposerPullEvent | null) => {
      if (event === null || event.id <= 0) return;
      if (event.active) {
        if (event.id > pullThroughId.value) {
          pullThroughId.value = event.id;
          pullThroughOpen.value = true;
          drag.beginAt(event.startY);
        }
        if (event.id === pullThroughId.value && pullThroughOpen.value) drag.moveBy(composerPullTranslation(event));
        return;
      }
      if (event.id !== pullThroughId.value || !pullThroughOpen.value) return;
      pullThroughOpen.value = false;
      const translationY = composerPullTranslation(event);
      drag.moveBy(translationY);
      drag.finalize(translationY, event.successful);
    },
    [drag, pullThroughEvent],
  );

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      latest.current.onGrabberTouchActiveChange?.(false);
    };
  }, []);

  const panHandlers = useMemo(() => {
    if (!isStoreClient) return {};
    let initial = 0;
    let height = 0;
    let id = 0;
    const responder = PanResponder.create(buildComposerResizeGestureConfig({
      onGrant: () => {
        awaitingCollapse.value = false;
        initial = geometry.value.visibleHeight;
        startHeight.value = initial;
        dragTranslation.value = 0;
        height = initial;
        dragHeight.value = height;
        active.value = true;
        id = ++gestureId.value;
        begin(id, false);
      },
      onMove: (translationY) => {
        dragTranslation.value = translationY;
        height = applyComposerResizeDrag({ bounds: geometry.value.bounds, startContentHeight: initial, translationY });
        dragHeight.value = height;
      },
      onEnd: (translationY) => finish(height, initial, translationY, true, id, false),
    }));
    responder.panHandlers.onResponderTerminate = () => {
      dragHeight.value = geometry.value.visibleHeight;
      active.value = false;
      finish(height, initial, 0, false, id, false);
    };
    return { ...responder.panHandlers, ...buildComposerResizeTouchHandlers((value) => latest.current.onGrabberTouchActiveChange?.(value)) };
  }, [active, awaitingCollapse, begin, dragHeight, dragTranslation, finish, geometry, gestureId, startHeight]);

  const collapseProgress = useDerivedValue(() => !active.value
    ? 0
    : opening.value
      ? composerOpenCollapseProgress(dragTranslation.value)
      : composerCollapseProgress({ bounds: geometry.value.bounds, startContentHeight: startHeight.value, translationY: dragTranslation.value }));

  const contentHeight = useDerivedValue(() => active.value
    ? Math.max(geometry.value.bounds.minContentHeight, Math.min(dragHeight.value, geometry.value.bounds.maxContentHeight))
    : geometry.value.visibleHeight);
  const frameStyle = useAnimatedStyle(() => ({
    maxHeight: active.value || geometry.value.explicit
      ? Math.max(geometry.value.minFrameHeight, geometry.value.bounds.maxContentHeight + COMPOSER_TEXT_VERTICAL_PADDING * 2)
      : geometry.value.autoMaxHeight,
    height: active.value || geometry.value.explicit
      ? Math.max(geometry.value.minFrameHeight, contentHeight.value + COMPOSER_TEXT_VERTICAL_PADDING * 2)
      : 'auto' as const,
  }));
  const reset = useCallback(() => setUserContentHeight(null), []);
  const adjustByLine = useCallback((direction: 1 | -1) => {
    const current = latest.current;
    const currentBounds = computeComposerResizeBounds(current);
    const height = applyComposerResizeDrag({ bounds: currentBounds, startContentHeight: geometry.value.visibleHeight, translationY: -direction * COMPOSER_TEXT_LINE_HEIGHT });
    setUserContentHeight(settleComposerResizeDrag({ bounds: currentBounds, contentHeight: current.contentHeight, draggedContentHeight: height }));
  }, [geometry]);

  return {
    adjustByLine,
    active,
    bodyGesture,
    contentHeight,
    collapseProgress,
    dragging,
    frameStyle,
    gesture,
    inputMaxHeight: Math.max(input.autoMaxContentHeight, bounds.maxContentHeight + COMPOSER_TEXT_VERTICAL_PADDING * 2),
    maxFrameHeight: bounds.maxContentHeight + COMPOSER_TEXT_VERTICAL_PADDING * 2,
    mode: model.mode,
    panHandlers,
    reset,
    scrollEnabled: model.scrollEnabled,
    scrollGesture,
    setTextScrollEdge,
    textFrameRef,
    visibleContentHeight: model.visibleContentHeight,
  };
}
