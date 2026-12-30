import { useCallback, useEffect, useLayoutEffect, type Ref } from 'react';
import { StyleSheet, type ScrollViewInstance, type ScrollViewProps, type ViewInstance } from 'react-native';
import Reanimated, {
  measure, runOnJS, scrollTo, useAnimatedReaction, useAnimatedRef, useAnimatedStyle, useScrollOffset,
  useSharedValue,
} from 'react-native-reanimated';
import type { ChatKeyboardFollow } from '@/session/chatKeyboardFollow';
import { ComposerPullThroughScrollView, type ComposerPullThroughBridge } from '@/session/composerPullThrough';
import { keyboardListLift, liftAfterKeyboardLeaves } from '@/session/keyboardListPosition';

const SCROLL_FRAMES = 4;

export function KeyboardFollowScrollView({ keyboard, bridge, ref, style, ...props }: ScrollViewProps & {
  keyboard: ChatKeyboardFollow;
  bridge: ComposerPullThroughBridge;
  ref?: Ref<ScrollViewInstance>;
}) {
  const { height, settled, followsLatest, bottomAligned, emptyBelow, contentTop, coveredHeight } = keyboard;
  const scrollRef = useAnimatedRef<ScrollViewInstance>();
  const contentRef = useAnimatedRef<ViewInstance>();
  const offset = useScrollOffset(scrollRef);
  const lift = useSharedValue(0);
  const liftLimit = useSharedValue(0);
  const covered = useSharedValue(0);
  const takeOverAt = useSharedValue<number | null>(null);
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

  const shrinkList = useCallback(() => {
    'worklet';
    const target = height.value;
    const scrollIntoPlace = (viewport: number, position: number, frame: number) => {
      requestAnimationFrame(() => {
        if (!mounted.value || takeOverAt.value !== position) return;
        const list = measureList();
        const resized = list !== null && list.viewport <= viewport + 1;
        if (resized) scrollTo(scrollRef, 0, position, false);
        if (!resized || frame < SCROLL_FRAMES) {
          scrollIntoPlace(viewport, position, resized ? frame + 1 : frame);
          return;
        }
        takeOverAt.value = null;
        lift.value = 0;
      });
    };
    const waitForList = () => {
      if (!mounted.value || covered.value > 0 || !settled.value || height.value !== target) return;
      const list = measureList();
      if (!list) {
        requestAnimationFrame(waitForList);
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
      scrollIntoPlace(viewport, position, 1);
    };
    requestAnimationFrame(waitForList);
  }, [bottomAligned, covered, height, lift, measureList, mounted, offset, reportCovered, scrollRef, settled, takeOverAt]);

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
    takeOverAt.value = null;
    covered.value = 0;
    runOnJS(reportCovered)(0);
  }, [bottomAligned, covered, emptyBelow, lift, liftLimit, measureList, offset, reportCovered, takeOverAt]);

  useAnimatedReaction(
    () => ({ height: height.value, settled: settled.value }),
    (now, before) => {
      if (covered.value > 0) {
        if (now.height === covered.value) return;
        restoreList();
      } else if ((before?.height ?? 0) <= 0 && now.height > 0) {
        const list = measureList();
        liftLimit.value = followsLatest.value || (list !== null && list.content <= list.viewport + 1) ? Infinity : 0;
      }
      lift.value = keyboardListLift(now.height, liftLimit.value, emptyBelow.value);
      if (now.settled) shrinkList();
    },
    [measureList, restoreList, shrinkList],
  );

  useAnimatedReaction(
    () => offset.value,
    (reached) => {
      if (takeOverAt.value === null) return;
      const left = takeOverAt.value - reached;
      lift.value = left > 1 ? left : 0;
      if (left <= 1) takeOverAt.value = null;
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
      <ComposerPullThroughScrollView {...props} bridge={bridge} innerViewRef={contentRef} ref={setRef} style={[style, styles.unclipped]} />
    </Reanimated.View>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 }, unclipped: { overflow: 'visible' } });
