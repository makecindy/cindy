import type { ReactNode } from 'react';
import { useCallback } from 'react';
import {
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated from 'react-native-reanimated';
import { useTranslation } from 'react-i18next';
import { GestureDetector } from '@/platform/gestureHandler';
import { AskSheetHeaderWrapContext } from '@/session/InteractionPanel';
import {
  ASK_SHEET_GRABBER_TOUCH_HEIGHT,
  askSheetGrabberTouchPadding,
  shouldCollapseFromScrollOverscroll,
  type AskSheetSnap,
  type AskSheetSnapBounds,
} from '@/session/askSheetDragModel';
import { useAskSheetDrag, useCollapsedAskBarDrag } from '@/session/useAskSheetDrag';
import {
  PendingAnswerTrailingInsetContext,
  type usePendingQuestionScroll,
} from '@/session/usePendingQuestionScroll';
import { radius, useThemedStyles, type ThemeColors } from '@/theme';

export interface AskUserSheetContainerProps {
  bounds: AskSheetSnapBounds;
  snap: AskSheetSnap;
  onSnapChange: (snap: AskSheetSnap) => void;
  onCollapse: () => void;
  pendingQuestionScroll: ReturnType<typeof usePendingQuestionScroll>;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

export function AskUserSheetContainer({
  bounds,
  snap,
  onSnapChange,
  onCollapse,
  pendingQuestionScroll,
  style,
  children,
}: AskUserSheetContainerProps) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const drag = useAskSheetDrag({
    bounds,
    snap,
    onSnapChange,
    onCollapse,
  });

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    drag.recordMeasuredHeight(event.nativeEvent.layout.height);
  }, [drag]);

  const handleToggleGrabber = useCallback(() => {
    Keyboard.dismiss();
    if (bounds.full <= bounds.half + 24) {
      onCollapse();
      return;
    }
    onSnapChange(snap === 'full' ? 'half' : 'full');
  }, [bounds.full, bounds.half, onCollapse, onSnapChange, snap]);

  const handleScrollEndDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const overscrollAction = shouldCollapseFromScrollOverscroll({
      contentOffsetY: event.nativeEvent.contentOffset.y,
      startSnap: snap,
    });
    if (!overscrollAction) return;
    Keyboard.dismiss();
    if (overscrollAction === 'collapse') {
      onCollapse();
      return;
    }
    onSnapChange(overscrollAction);
  }, [onCollapse, onSnapChange, snap]);

  const wrapHeader = useCallback((node: ReactNode) => (
    <GestureDetector gesture={drag.headerGesture}>{node}</GestureDetector>
  ), [drag.headerGesture]);

  return (
    <Animated.View
      onLayout={handleLayout}
      style={[styles.container, style, drag.animatedStyle]}
      testID="interaction.bottomSurface"
    >
      <GestureDetector gesture={drag.gesture}>
        <View collapsable={false} style={styles.dragZone} testID="interaction.ask.dragHandle" {...drag.panHandlers}>
          <Pressable
            accessibilityLabel={snap === 'full' ? t('interaction.panel.collapse') : t('interaction.panel.continue')}
            accessibilityRole="button"
            onPress={handleToggleGrabber}
            style={styles.grabberButton}
            testID="interaction.ask.grabberButton"
          >
            <View style={styles.grabber} />
          </Pressable>
        </View>
      </GestureDetector>
      <ScrollView
        ref={pendingQuestionScroll.scrollRef}
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        onBlur={pendingQuestionScroll.onBlur}
        onContentSizeChange={pendingQuestionScroll.onContentSizeChange}
        onFocus={pendingQuestionScroll.onFocus}
        onLayout={pendingQuestionScroll.onLayout}
        onScrollEndDrag={handleScrollEndDrag}
        style={styles.scroll}
        testID="interaction.bottomScroll"
      >
        <PendingAnswerTrailingInsetContext.Provider value={pendingQuestionScroll.setTrailingInset}>
          <AskSheetHeaderWrapContext.Provider value={wrapHeader}>
            {children}
          </AskSheetHeaderWrapContext.Provider>
        </PendingAnswerTrailingInsetContext.Provider>
      </ScrollView>
    </Animated.View>
  );
}

export interface CollapsedAskBarDragWrapProps {
  bounds: AskSheetSnapBounds;
  enabled: boolean;
  onExpand: (snap: AskSheetSnap) => void;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

export function CollapsedAskBarDragWrap({
  bounds,
  enabled,
  onExpand,
  style,
  children,
}: CollapsedAskBarDragWrapProps) {
  const drag = useCollapsedAskBarDrag({
    bounds,
    enabled,
    onExpand,
  });

  if (!enabled) {
    return (
      <View style={style} testID="interaction.aboveComposerSurface">
        {children}
      </View>
    );
  }

  return (
    <GestureDetector gesture={drag.gesture}>
      <Animated.View
        collapsable={false}
        style={[style, drag.animatedStyle]}
        testID="interaction.aboveComposerSurface"
      >
        {children}
      </Animated.View>
    </GestureDetector>
  );
}

const grabberTouchPadding = askSheetGrabberTouchPadding();

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  container: {
    backgroundColor: colors.surface,
    borderTopColor: colors.border,
    borderTopLeftRadius: radius.container,
    borderTopRightRadius: radius.container,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
    overflow: 'hidden',
  },
  dragZone: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  grabberButton: {
    alignItems: 'center',
    alignSelf: 'stretch',
    justifyContent: 'center',
    minHeight: ASK_SHEET_GRABBER_TOUCH_HEIGHT,
    minWidth: 72,
    paddingBottom: grabberTouchPadding.bottom,
    paddingTop: grabberTouchPadding.top,
  },
  grabber: {
    backgroundColor: colors.sheetGrabber,
    borderRadius: radius.pill,
    height: 4,
    width: 36,
  },
  scroll: {
    flexShrink: 1,
  },
});
