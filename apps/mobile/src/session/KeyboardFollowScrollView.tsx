import { useCallback, useContext, useEffect, useLayoutEffect, type Ref } from 'react';
import { AppState, StyleSheet, type ScrollViewInstance, type ScrollViewProps, type ViewInstance } from 'react-native';
import Reanimated, {
  measure, runOnJS, scrollTo, useAnimatedReaction, useAnimatedRef, useAnimatedStyle, useEvent, useScrollOffset,
  useSharedValue,
} from 'react-native-reanimated';
import { ChatKeyboardContext } from '@/session/chatKeyboardFollow';
import { ComposerPullThroughScrollView, type ComposerPullThroughBridge } from '@/session/composerPullThrough';
import { keyboardListLift, liftAfterKeyboardLeaves } from '@/session/keyboardListPosition';

const SCROLL_FRAMES = 4;
const LAYOUT_FRAMES = 30;
const DRAG_BEGIN = 'onScrollBeginDrag';
const DRAG_REST = 'onMomentumScrollEnd';

interface ScrollEventRegistration {
  workletEventHandler: { registerForEvents(tag: number): void; unregisterFromEvents(tag: number): void };
}

export function KeyboardFollowScrollView({ bridge, ref, style, ...props }: ScrollViewProps & {
  bridge: ComposerPullThroughBridge;
  ref?: Ref<ScrollViewInstance>;
}) {
  const keyboard = useContext(ChatKeyboardContext);
  if (!keyboard) throw new Error('ChatKeyboardList is missing');
  const {
    height, settled, followsLatest, questionStopTime, bottomAligned, emptyBelow, contentTop, coveredHeight,
  } = keyboard;
  const scrollRef = useAnimatedRef<ScrollViewInstance>();
  const contentRef = useAnimatedRef<ViewInstance>();
  const offset = useScrollOffset(scrollRef);
  const lift = useSharedValue(0);
  const liftLimit = useSharedValue(0);
  const covered = useSharedValue(0);
  const takeOverAt = useSharedValue<number | null>(null);
  const dragging = useSharedValue(false);
  const mounted = useSharedValue(true);
  const contentPadding = Number(StyleSheet.flatten(props.contentContainerStyle)?.paddingTop ?? 0);
  const paddingTop = useSharedValue(contentPadding);
  useLayoutEffect(() => { paddingTop.value = contentPadding; }, [contentPadding, paddingTop]);
  const reportCovered = useCallback((value: number) => { coveredHeight.current = value; }, [coveredHeight]);
  useEffect(() => {
    mounted.value = true;
    return () => {
      mounted.value = false;
      coveredHeight.current = 0;
    };
  }, [coveredHeight, mounted]);

  const measureList = useCallback(() => {
    'worklet';
    const view = measure(scrollRef);
    const content = measure(contentRef);
    if (!view || !content || view.height <= 0) return null;
    const top = bottomAligned.value ? measure(contentTop) : null;
    return {
      viewport: view.height,
      content: content.height,
      gap: top ? Math.max(0, top.pageY - content.pageY - paddingTop.value) : 0,
    };
  }, [bottomAligned, contentRef, contentTop, paddingTop, scrollRef]);

  const { workletEventHandler: dragEvents } = useEvent((event) => {
    'worklet';
    dragging.value = event.eventName.endsWith(DRAG_BEGIN);
  }, [DRAG_BEGIN, DRAG_REST]) as unknown as ScrollEventRegistration;
  useEffect(() => scrollRef.observe((tag) => {
    if (!tag) return;
    dragEvents.registerForEvents(tag);
    return () => dragEvents.unregisterFromEvents(tag);
  }), [dragEvents, scrollRef]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', () => { dragging.value = false; });
    return () => subscription.remove();
  }, [dragging]);

  const releaseList = useCallback(() => {
    'worklet';
    takeOverAt.value = null;
    covered.value = 0;
    runOnJS(reportCovered)(0);
  }, [covered, reportCovered, takeOverAt]);

  const shrinkList = useCallback(() => {
    'worklet';
    const target = height.value;
    const scrollIntoPlace = (full: number, position: number) => {
      let waited = 0;
      let asked = 0;
      const next = () => {
        if (!mounted.value || takeOverAt.value === null) return;
        const list = measureList();
        waited += 1;
        if (dragging.value || (!list && waited > LAYOUT_FRAMES)) {
          releaseList();
          lift.value = keyboardListLift(height.value, liftLimit.value, emptyBelow.value);
          return;
        }
        if (list && (list.viewport < full - 1 || waited > LAYOUT_FRAMES)) {
          const reachable = Math.min(position, Math.max(0, list.content - list.viewport));
          const left = reachable - offset.value;
          if (left <= 1 || asked === SCROLL_FRAMES) {
            takeOverAt.value = null;
            lift.value = 0;
            return;
          }
          takeOverAt.value = reachable;
          lift.value = left;
          scrollTo(scrollRef, 0, reachable, false);
          asked += 1;
        }
        requestAnimationFrame(next);
      };
      requestAnimationFrame(next);
    };
    const waitForList = (waited: number) => {
      if (!mounted.value || covered.value > 0 || !settled.value || dragging.value || height.value !== target) return;
      const list = measureList();
      if (!list) {
        if (waited < LAYOUT_FRAMES) requestAnimationFrame(() => waitForList(waited + 1));
        return;
      }
      const viewport = list.viewport - target;
      const gap = bottomAligned.value ? Math.max(0, viewport - list.content + list.gap) : 0;
      const position = offset.value + lift.value - list.gap + gap;
      covered.value = target;
      runOnJS(reportCovered)(target);
      lift.value = Math.max(0, position - offset.value);
      if (lift.value <= 1) {
        lift.value = 0;
        return;
      }
      takeOverAt.value = position;
      scrollIntoPlace(list.viewport, position);
    };
    requestAnimationFrame(() => waitForList(1));
  }, [bottomAligned, covered, dragging, emptyBelow, height, lift, liftLimit, measureList, mounted, offset, releaseList,
    reportCovered, scrollRef, settled, takeOverAt]);

  const restoreList = useCallback(() => {
    'worklet';
    const list = measureList();
    if (list) {
      const next = liftAfterKeyboardLeaves({
        ...list, viewport: list.viewport + covered.value, offset: offset.value, lift: lift.value,
        bottomAligned: bottomAligned.value,
      });
      liftLimit.value = next >= covered.value - emptyBelow.value - 1 ? Infinity : next;
    }
    releaseList();
  }, [bottomAligned, covered, emptyBelow, lift, liftLimit, measureList, offset, releaseList]);

  useAnimatedReaction(
    () => ({ height: height.value, settled: settled.value && !dragging.value }),
    (now, before) => {
      if (covered.value > 0) {
        if (now.height === covered.value) return;
        if (takeOverAt.value === null) restoreList();
        else releaseList();
      } else if ((before?.height ?? 0) <= 0 && now.height > 0) {
        const list = measureList();
        liftLimit.value = followsLatest.value || (list !== null && list.content <= list.viewport + 1) ? Infinity : 0;
      }
      lift.value = keyboardListLift(now.height, liftLimit.value, emptyBelow.value);
      if (now.settled) shrinkList();
    },
    [measureList, releaseList, restoreList, shrinkList],
  );

  useAnimatedReaction(
    () => offset.value,
    (reached) => {
      if (takeOverAt.value === null) return;
      const left = takeOverAt.value - reached;
      if (left <= 1) {
        takeOverAt.value = null;
        lift.value = 0;
      } else if (!dragging.value) {
        lift.value = left;
      }
    },
  );

  useAnimatedReaction(
    () => questionStopTime.value,
    (now, before) => {
      if (before === null || now === before || dragging.value) return;
      followsLatest.value = false;
      liftLimit.value = 0;
      takeOverAt.value = null;
      lift.value = 0;
    },
  );

  const setRef = useCallback((node: ScrollViewInstance | null) => {
    scrollRef(node);
    if (typeof ref === 'function') ref(node);
    else if (ref) (ref as { current: ScrollViewInstance | null }).current = node;
  }, [ref, scrollRef]);
  const raised = useAnimatedStyle(() => ({ transform: [{ translateY: -lift.value }] }));
  const shortened = useAnimatedStyle(() => ({ marginBottom: covered.value }));

  return (
    <Reanimated.View collapsable={false} style={[styles.fill, shortened, raised]}>
      <ComposerPullThroughScrollView {...props} bridge={bridge} innerViewRef={contentRef} ref={setRef} style={style} />
    </Reanimated.View>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
