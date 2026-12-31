import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { fullSwipeDistance, useTaskRowSwipeWidth } from './useTaskRowSwipeWidth';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Animated, Platform, Pressable, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import {
  ClassicSwipeable as Swipeable,
  type ClassicSwipeableMethods,
} from '@/platform/gestureHandler';
import { Check, CircleDashed, Archive, ArchiveRestore, Ellipsis, Clock, Pin, PinOff } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { pinToggleAction, statusToggleAction, type SessionOptionsContext, type SwipeRowRegistry } from '@/session/swipeRowRegistry';
import type { RemoteSession } from '@/session/types';
import { useDisclosureHold, useDisclosurePrepare } from '@/session/listDisclosureTransition';
import { fontWeight, iconSize, iconStroke, textStyles, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { radius, spacing } from '@/theme/tokens';
import { useWallpaper } from '@/theme/wallpaper';
import { usePaneEdgeInset } from './SessionPaneDivider';

const BUTTON_SIZE = 56;
const BUTTON_GAP = spacing.md;
const LEFT_PANEL_WIDTH = BUTTON_GAP * 3 + BUTTON_SIZE * 2;
const RIGHT_PANEL_WIDTH = BUTTON_GAP * 3 + BUTTON_SIZE * 2;
const ARM_ANIMATION_MS = 150;
const ICON_SIZE = iconSize.swipeAction;
const LABEL_ICON_OVERLAP = spacing.sm;
function actionLabelWidth(rowWidth: number): number {
  return Math.max(
    0,
    fullSwipeDistance(rowWidth) - BUTTON_GAP * 2 - BUTTON_SIZE + LABEL_ICON_OVERLAP - spacing.lg,
  );
}
function actionLabelOpacity(
  extension: Animated.AnimatedAddition,
  armedProgress: Animated.Value,
  labelWidth: number,
) {
  const minimumExtension = labelWidth + spacing.lg - LABEL_ICON_OVERLAP;
  return Animated.multiply(armedProgress, extension.interpolate({
    extrapolate: 'clamp',
    inputRange: [minimumExtension, minimumExtension + 1],
    outputRange: [0, 1],
  }));
}
type SwipeTranslation = Parameters<NonNullable<React.ComponentProps<typeof Swipeable>["renderLeftActions"]>>[1];
type ReadableSwipeTranslation = SwipeTranslation & { __getValue?(): unknown };
type ClassicSwipeDirection = 'left' | 'right';

export interface SessionSwipeControls {
  registry: SwipeRowRegistry;
  onTogglePin(session: RemoteSession): void;
  onMarkRead(session: RemoteSession): void;
  onArchive(session: RemoteSession): void;
  onShowOptions(session: RemoteSession, context?: SessionOptionsContext): void;
  onSnooze?(session: RemoteSession): void;
  onComplete?(session: RemoteSession): void;
}

export interface SwipeableSessionRowProps {
  inboxMode?: boolean;
  pinnedSection?: boolean;
  hideRightActions?: boolean;
  session: RemoteSession;
  registry: SwipeRowRegistry;
  onTogglePin(session: RemoteSession): void;
  onMarkRead(session: RemoteSession): void;
  onArchive(session: RemoteSession): void;
  onShowOptions(session: RemoteSession, context?: SessionOptionsContext): void;
  onSnooze?(session: RemoteSession): void;
  onComplete?(session: RemoteSession): void;
  testID?: string;
  children: ReactNode;
}

function SwipeableSessionRowInner({
  session,
  registry,
  onTogglePin,
  onMarkRead,
  onArchive: onArchiveProp,
  onShowOptions,
  onSnooze,
  onComplete,
  inboxMode = false,
  pinnedSection = false,
  hideRightActions = false,
  testID,
  children,
}: SwipeableSessionRowProps) {
  const { t } = useTranslation();
  const handledIm = inboxMode && isHandledCompletedTask(session);
  const completeAction = !handledIm && !hideRightActions && inboxMode && session.status !== 'archived' && onComplete !== undefined;
  const onArchive = completeAction && onComplete !== undefined ? onComplete : onArchiveProp;
  const instanceId = useId();
  const rowKey = `${instanceId}:${session.id}`;
  const pinnedAt = session.pinnedAt;
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { rowWidth, fullSwipeThreshold, onRowLayout } = useTaskRowSwipeWidth();
  const holdDisclosure = useDisclosureHold();

  const methodsRef = useRef<ClassicSwipeableMethods | null>(null);
  const edgeInset = usePaneEdgeInset();
  const hitSlop = useMemo(() => ({ right: -edgeInset }), [edgeInset]);
  const translationRef = useRef<ReadableSwipeTranslation | null>(null);
  const latestTranslationRef = useRef(0);
  const armedRef = useRef(false);
  const armedProgress = useRef(new Animated.Value(0)).current;
  const disclosureReleaseRef = useRef<(() => void) | null>(null);
  const dragActiveRef = useRef(false);
  const rowLayoutWidth = useRef(0);
  const swipeInterruptedByResize = useRef(false);
  const previousRowKeyRef = useRef(rowKey);
  const previousStatusRef = useRef(session.status);
  const previousHideRightActionsRef = useRef(hideRightActions);
  const [mountedActionRowKey, setMountedActionRowKey] = useState<string | null>(null);
  const actionsMounted = mountedActionRowKey === rowKey;
  const { selected } = useWallpaper();
  const rowSurface = selected === 'none' || actionsMounted ? colors.surface : 'transparent';

  const acquireDisclosureHold = useCallback(() => {
    if (!dragActiveRef.current || disclosureReleaseRef.current || hideRightActions) return;
    disclosureReleaseRef.current = holdDisclosure(true);
  }, [hideRightActions, holdDisclosure]);

  const releaseDisclosureHold = useCallback(() => {
    dragActiveRef.current = false;
    const release = disclosureReleaseRef.current;
    if (!release) return;
    disclosureReleaseRef.current = null;
    release();
  }, []);

  const stopActionAnimation = useCallback(() => {
    armedRef.current = false;
    armedProgress.stopAnimation();
    armedProgress.setValue(0);
  }, [armedProgress]);

  const handleRowLayout = useCallback((event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (Platform.OS === 'android' && dragActiveRef.current && width !== rowLayoutWidth.current) {
      swipeInterruptedByResize.current = true;
      releaseDisclosureHold();
      stopActionAnimation();
    }
    rowLayoutWidth.current = width;
    onRowLayout(event);
  }, [onRowLayout, releaseDisclosureHold, stopActionAnimation]);

  useEffect(() => {
    const previousStatus = previousStatusRef.current;
    previousStatusRef.current = session.status;
    if (previousRowKeyRef.current === rowKey && previousStatus !== 'archived' && session.status === 'archived') {
      registry.captureSessionRowClose(session.id, rowKey)?.();
    }
  }, [registry, rowKey, session.id, session.status]);

  useEffect(() => {
    if (previousRowKeyRef.current === rowKey) return;
    releaseDisclosureHold();
    methodsRef.current?.reset();
    translationRef.current = null;
    latestTranslationRef.current = 0;
    stopActionAnimation();
    setMountedActionRowKey(null);
    previousRowKeyRef.current = rowKey;
  }, [releaseDisclosureHold, rowKey, stopActionAnimation]);

  useEffect(() => {
    if (!previousHideRightActionsRef.current && hideRightActions) {
      releaseDisclosureHold();
      methodsRef.current?.close();
    }
    previousHideRightActionsRef.current = hideRightActions;
  }, [hideRightActions, releaseDisclosureHold]);

  useEffect(() => () => {
    releaseDisclosureHold();
    armedProgress.stopAnimation();
    registry.onRowClose(rowKey);
  }, [armedProgress, registry, releaseDisclosureHold, rowKey]);

  const close = useCallback(() => {
    releaseDisclosureHold();
    methodsRef.current?.close();
  }, [releaseDisclosureHold]);

  const handleOpenStartDrag = useCallback(() => {
    if (!methodsRef.current) return;
    dragActiveRef.current = true;
    swipeInterruptedByResize.current = false;
    stopActionAnimation();
    setMountedActionRowKey(rowKey);
    registry.onRowOpen(rowKey, close, session.id);
  }, [close, registry, rowKey, session.id, stopActionAnimation]);

  const handleWillClose = useCallback(() => {
    releaseDisclosureHold();
  }, [releaseDisclosureHold]);

  const handleClose = useCallback(() => {
    latestTranslationRef.current = 0;
    releaseDisclosureHold();
    stopActionAnimation();
    setMountedActionRowKey(null);
    registry.onRowClose(rowKey);
  }, [registry, releaseDisclosureHold, rowKey, stopActionAnimation]);

  const handleTranslationValue = useCallback((value: number) => {
    latestTranslationRef.current = value;
    if (swipeInterruptedByResize.current) return;
    if (!hideRightActions && -value > RIGHT_PANEL_WIDTH + 4) {
      acquireDisclosureHold();
    }
    const nextArmed = Math.abs(value) >= fullSwipeThreshold;
    if (nextArmed === armedRef.current) return;
    armedRef.current = nextArmed;
    Animated.timing(armedProgress, {
      duration: ARM_ANIMATION_MS,
      toValue: nextArmed ? 1 : 0,
      useNativeDriver: true,
    }).start();
  }, [acquireDisclosureHold, armedProgress, fullSwipeThreshold, hideRightActions]);

  const readReleaseTranslation = useCallback((): number => {
    try {
      const value = translationRef.current?.__getValue?.();
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    } catch {
    }
    return latestTranslationRef.current;
  }, []);

  const handleWillOpen = useCallback((direction: ClassicSwipeDirection) => {
    try {
      if (swipeInterruptedByResize.current) return;
      const releaseTranslation = readReleaseTranslation();
      if (direction === 'left') {
        if (releaseTranslation < fullSwipeThreshold) return;
        close();
        onMarkRead(session);
        return;
      }
      if (hideRightActions) return;
      if (-releaseTranslation < fullSwipeThreshold) return;
      onArchive(session);
    } finally {
      releaseDisclosureHold();
    }
  }, [fullSwipeThreshold, hideRightActions, close, onMarkRead, onArchive, readReleaseTranslation, releaseDisclosureHold, session]);

  const handleReadPress = useCallback(() => {
    close();
    onMarkRead(session);
  }, [close, onMarkRead, session]);

  const handlePinPress = useCallback(() => {
    close();
    onTogglePin(session);
  }, [close, onTogglePin, session]);

  const snoozeAction = !handledIm && !hideRightActions && inboxMode && session.status !== 'archived' && !!onSnooze;
  const secondaryLabel = snoozeAction
    ? t(taskSnoozeUntil(session) > Date.now() ? 'devices.list.menu.inbox.wake' : 'devices.list.menu.inbox.snooze')
    : t('session.row.moreOptions');
  const handleOptionsPress = useCallback(() => {
    close();
    if (snoozeAction) onSnooze?.(session);
    else if (pinnedSection) onShowOptions(session, { pinnedSection: true });
    else onShowOptions(session);
  }, [close, onShowOptions, onSnooze, pinnedSection, snoozeAction, session]);

  const handleArchivePress = useCallback(() => {
    onArchive(session);
  }, [onArchive, session]);

  const pinned = !!pinnedAt;
  const pinLabel = pinToggleAction(pinnedAt).label;

  const renderLeftActions = useCallback(
    (_progress: SwipeTranslation, translation: SwipeTranslation) => {
      translationRef.current = translation as ReadableSwipeTranslation;
      return (
        <View style={styles.pinShell}>
          {actionsMounted ? (
            <LeftActionsContent
              pinLabel={pinLabel}
              readLabel={t("session.row.markRead")}
              onTranslationValue={handleTranslationValue}
              onPin={handlePinPress}
              onRead={handleReadPress}
              pinned={pinned}
              armedProgress={armedProgress}
              styles={styles}
              testID={testID}
              translation={translation}
              rowWidth={rowWidth}
            />
          ) : null}
        </View>
      );
    },
    [
      handlePinPress,
      handleReadPress,
      armedProgress,
      t,
      handleTranslationValue,
      actionsMounted,
      pinLabel,
      pinned,
      styles,
      testID,
      rowWidth,
    ],
  );

  const statusToggle = statusToggleAction(handledIm ? 'archived' : session.status);

  const renderRightActions = useCallback(
    (_progress: SwipeTranslation, translation: SwipeTranslation) => {
      translationRef.current = translation as ReadableSwipeTranslation;
      return (
        <View style={styles.rightShell}>
          {actionsMounted ? (
            <RightActionsContent
              armedProgress={armedProgress}
              archiveLabel={handledIm ? t('devices.list.menu.inbox.wake') : completeAction ? t('devices.list.menu.inbox.complete') : statusToggle.label}
              complete={completeAction}
              archived={statusToggle.action === 'restore'}
              onArchive={handleArchivePress}
              onOptions={handleOptionsPress}
              secondaryLabel={secondaryLabel}
              snoozeAction={snoozeAction}
              showSecondary={!inboxMode || (!handledIm && session.status !== 'archived')}
              onTranslationValue={handleTranslationValue}
              styles={styles}
              testID={testID}
              translation={translation}
              rowWidth={rowWidth}
            />
          ) : null}
        </View>
      );
    },
    [
      armedProgress,
      handleArchivePress,
      handleOptionsPress,
      secondaryLabel, snoozeAction, inboxMode, session.status, completeAction, handledIm, t,
      handleTranslationValue,
      actionsMounted,
      statusToggle,
      styles,
      testID,
      rowWidth,
    ],
  );

  return (
    <Swipeable
      ref={methodsRef}
      hitSlop={hitSlop}
      ignoreStaleCloseAfterDragStart={Platform.OS === 'android'}
      childrenContainerStyle={{ backgroundColor: rowSurface }}
      containerStyle={{ backgroundColor: rowSurface }}
      onSwipeableClose={handleClose}
      onSwipeableCloseStartDrag={handleOpenStartDrag}
      onSwipeableOpenStartDrag={handleOpenStartDrag}
      onSwipeableWillClose={handleWillClose}
      onSwipeableWillOpen={handleWillOpen}
      renderLeftActions={renderLeftActions}
      renderRightActions={hideRightActions ? undefined : renderRightActions}
      testID={testID}
    >
      <View onLayout={handleRowLayout}>{children}</View>
    </Swipeable>
  );
}

function LeftActionsContent({
  armedProgress,
  readLabel,
  pinLabel,
  pinned,
  onRead,
  onPin,
  onTranslationValue,
  styles,
  testID,
  translation,
  rowWidth,
}: {
  armedProgress: Animated.Value;
  readLabel: string;
  pinLabel: string;
  pinned: boolean;
  onRead(): void;
  onPin(): void;
  onTranslationValue(value: number): void;
  styles: SwipeStyles;
  testID?: string;
  translation: SwipeTranslation;
  rowWidth: number;
}) {
  const { colors } = useTheme();
  const prepareDisclosure = useDisclosurePrepare();
  const PinIcon = pinned ? PinOff : Pin;
  const revealed = translation;
  const pinOpacity = Animated.multiply(
    revealed.interpolate({
      extrapolate: 'clamp',
      inputRange: [LEFT_PANEL_WIDTH * 0.3, LEFT_PANEL_WIDTH * 0.8],
      outputRange: [0, 1],
    }),
    Animated.subtract(1, armedProgress),
  );
  const pinScale = revealed.interpolate({
    extrapolate: 'clamp',
    inputRange: [LEFT_PANEL_WIDTH * 0.3, LEFT_PANEL_WIDTH],
    outputRange: [0.5, 1],
  });
  const pinExtension = revealed.interpolate({
    extrapolate: 'clamp',
    inputRange: [LEFT_PANEL_WIDTH, Math.max(LEFT_PANEL_WIDTH + 1, rowWidth)],
    outputRange: [0, Math.max(0, rowWidth - LEFT_PANEL_WIDTH)],
  });
  const readOpacity = revealed.interpolate({
    extrapolate: 'clamp',
    inputRange: [LEFT_PANEL_WIDTH * 0.08, LEFT_PANEL_WIDTH * 0.45],
    outputRange: [0, 1],
  });
  const readScale = revealed.interpolate({
    extrapolate: 'clamp',
    inputRange: [LEFT_PANEL_WIDTH * 0.08, LEFT_PANEL_WIDTH * 0.6],
    outputRange: [0.5, 1],
  });
  const readStretchStart = BUTTON_GAP * 2 + BUTTON_SIZE;
  const availableReadExtension = revealed.interpolate({
    extrapolate: 'clamp',
    inputRange: [readStretchStart, Math.max(readStretchStart + 1, rowWidth)],
    outputRange: [0, Math.max(0, rowWidth - readStretchStart)],
  });
  const readExtension = Animated.add(
    pinExtension,
    Animated.multiply(Animated.subtract(availableReadExtension, pinExtension), armedProgress),
  );
  const readScaleX = Animated.add(1, Animated.divide(readExtension, BUTTON_SIZE));
  const halfReadExtension = Animated.divide(readExtension, 2);
  const labelWidth = actionLabelWidth(rowWidth);

  return (
    <>
      <TranslationObserver onValue={onTranslationValue} translation={translation} />
      <Animated.View
        style={[
          styles.leadingPinButton,
          { opacity: pinOpacity, transform: [{ translateX: pinExtension }, { scale: pinScale }] },
        ]}
      >
        <Pressable
          accessibilityLabel={pinLabel}
          accessibilityRole="button"
          onPress={onPin}
          onPressIn={() => prepareDisclosure(true)}
          style={({ pressed }) => actionPressableStyle(styles, pressed)}
          testID={testID ? `${testID}.pinAction` : undefined}
        >
          <View style={styles.actionIconWrap}>
            <PinIcon color={colors.swipeActionText} size={ICON_SIZE} strokeWidth={iconStroke.regular} />
          </View>
        </Pressable>
      </Animated.View>
      <Animated.View style={[styles.readButton, { opacity: readOpacity, transform: [{ scale: readScale }] }]}>
        <Animated.View
          pointerEvents="none"
          style={[
            styles.readButtonBackground,
            { transform: [{ translateX: halfReadExtension }, { scaleX: readScaleX }] },
          ]}
        />
        <Animated.View style={[styles.actionPressableFrame, { transform: [{ translateX: readExtension }] }]}>
          <Animated.View
            pointerEvents="none"
            style={[styles.leadingActionLabelWrap, { opacity: actionLabelOpacity(readExtension, armedProgress, labelWidth), width: labelWidth }]}
          >
            <Text numberOfLines={1} style={styles.leadingActionLabel}>{readLabel}</Text>
          </Animated.View>
          <Pressable
            accessibilityLabel={readLabel}
            accessibilityRole="button"
            onPress={onRead}
            style={({ pressed }) => actionPressableStyle(styles, pressed)}
            testID={testID ? `${testID}.readAction` : undefined}
          >
            <View style={styles.actionIconWrap}>
              <CircleDashed color={colors.swipeActionText} size={ICON_SIZE} strokeWidth={iconStroke.regular} />
            </View>
          </Pressable>
        </Animated.View>
      </Animated.View>
    </>
  );
}

function RightActionsContent({
  armedProgress,
  archiveLabel,
  archived,
  complete = false,
  onArchive,
  onOptions,
  secondaryLabel, snoozeAction, showSecondary,
  onTranslationValue,
  styles,
  testID,
  translation,
  rowWidth,
}: {
  armedProgress: Animated.Value;
  archiveLabel: string;
  archived: boolean;
  complete?: boolean;
  onArchive(): void;
  onOptions(): void;
  secondaryLabel: string;
  snoozeAction: boolean;
  showSecondary: boolean;
  onTranslationValue(value: number): void;
  styles: SwipeStyles;
  testID?: string;
  translation: SwipeTranslation;
  rowWidth: number;
}) {
  const { colors } = useTheme();
  const SecondaryIcon = snoozeAction ? Clock : Ellipsis;
  const prepareDisclosure = useDisclosurePrepare();
  const { t } = useTranslation();
  const StatusIcon = complete ? Check : archived ? ArchiveRestore : Archive;
  const revealed = Animated.multiply(translation, -1);
  const optionsOpacity = Animated.multiply(
    revealed.interpolate({
      extrapolate: 'clamp',
      inputRange: [RIGHT_PANEL_WIDTH * 0.3, RIGHT_PANEL_WIDTH * 0.8],
      outputRange: [0, 1],
    }),
    Animated.subtract(1, armedProgress),
  );
  const optionsScale = revealed.interpolate({
    extrapolate: 'clamp',
    inputRange: [RIGHT_PANEL_WIDTH * 0.3, RIGHT_PANEL_WIDTH],
    outputRange: [0.5, 1],
  });
  const optionsExtension = revealed.interpolate({
    extrapolate: 'clamp',
    inputRange: [RIGHT_PANEL_WIDTH, Math.max(RIGHT_PANEL_WIDTH + 1, rowWidth)],
    outputRange: [0, Math.max(0, rowWidth - RIGHT_PANEL_WIDTH)],
  });
  const archiveOpacity = revealed.interpolate({
    extrapolate: 'clamp',
    inputRange: [RIGHT_PANEL_WIDTH * 0.08, RIGHT_PANEL_WIDTH * 0.45],
    outputRange: [0, 1],
  });
  const archiveScale = revealed.interpolate({
    extrapolate: 'clamp',
    inputRange: [RIGHT_PANEL_WIDTH * 0.08, RIGHT_PANEL_WIDTH * 0.6],
    outputRange: [0.5, 1],
  });
  const archiveStretchStart = BUTTON_GAP * 2 + BUTTON_SIZE;
  const availableArchiveExtension = revealed.interpolate({
    extrapolate: 'clamp',
    inputRange: [archiveStretchStart, Math.max(archiveStretchStart + 1, rowWidth)],
    outputRange: [0, Math.max(0, rowWidth - archiveStretchStart)],
  });
  const archiveExtension = Animated.add(
    optionsExtension,
    Animated.multiply(Animated.subtract(availableArchiveExtension, optionsExtension), armedProgress),
  );
  const archiveScaleX = Animated.add(1, Animated.divide(archiveExtension, BUTTON_SIZE));
  const negativeOptionsExtension = Animated.multiply(optionsExtension, -1);
  const negativeArchiveExtension = Animated.multiply(archiveExtension, -1);
  const negativeHalfArchiveExtension = Animated.divide(negativeArchiveExtension, 2);
  const labelWidth = actionLabelWidth(rowWidth);

  return (
    <>
      <TranslationObserver onValue={onTranslationValue} translation={translation} />
      {showSecondary && <Animated.View
        style={[
          styles.optionsButton,
          { opacity: optionsOpacity, transform: [{ translateX: negativeOptionsExtension }, { scale: optionsScale }] },
        ]}
      >
        <Pressable
          accessibilityLabel={secondaryLabel}
          accessibilityRole="button"
          onPress={onOptions}
          style={({ pressed }) => actionPressableStyle(styles, pressed)}
          testID={testID ? `${testID}.optionsAction` : undefined}
        >
          <View style={styles.actionIconWrap}>
            <SecondaryIcon color={colors.swipeActionText} size={ICON_SIZE} strokeWidth={iconStroke.regular} />
          </View>
        </Pressable>
      </Animated.View>}
      <Animated.View style={[styles.archiveButton, { opacity: archiveOpacity, transform: [{ scale: archiveScale }] }]}>
        <Animated.View
          pointerEvents="none"
          style={[
            styles.archiveButtonBackground,
            { transform: [{ translateX: negativeHalfArchiveExtension }, { scaleX: archiveScaleX }] },
          ]}
        />
        <Animated.View style={[styles.actionPressableFrame, { transform: [{ translateX: negativeArchiveExtension }] }]}>
          <Animated.View
            pointerEvents="none"
            style={[styles.trailingActionLabelWrap, { opacity: actionLabelOpacity(archiveExtension, armedProgress, labelWidth), width: labelWidth }]}
          >
            <Text numberOfLines={1} style={styles.trailingActionLabel}>{archiveLabel}</Text>
          </Animated.View>
          <Pressable
            accessibilityLabel={archiveLabel}
            accessibilityRole="button"
            onPress={onArchive}
            onPressIn={() => prepareDisclosure(true)}
            style={({ pressed }) => actionPressableStyle(styles, pressed)}
            testID={testID ? `${testID}.archiveAction` : undefined}
          >
            <View style={styles.actionIconWrap}>
              <StatusIcon color={colors.swipeActionText} size={ICON_SIZE} strokeWidth={iconStroke.regular} />
            </View>
          </Pressable>
        </Animated.View>
      </Animated.View>
    </>
  );
}

function TranslationObserver({
  onValue,
  translation,
}: {
  onValue(value: number): void;
  translation: SwipeTranslation;
}) {
  useEffect(() => {
    const listenerId = translation.addListener(({ value }) => onValue(value));
    return () => translation.removeListener(listenerId);
  }, [onValue, translation]);
  return null;
}

type SwipeStyles = ReturnType<typeof makeStyles>;

function actionPressableStyle(styles: SwipeStyles, pressed: boolean) {
  return [styles.actionPressable, pressed && styles.actionPressed, pressed && mobileInteractionStyles.pressed];
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  pinShell: {
    overflow: 'visible',
    width: LEFT_PANEL_WIDTH,
  },
  leadingPinButton: {
    backgroundColor: colors.swipeActionPin,
    borderRadius: radius.pill,
    height: BUTTON_SIZE,
    marginTop: -BUTTON_SIZE / 2,
    overflow: 'hidden',
    position: 'absolute',
    left: BUTTON_GAP * 2 + BUTTON_SIZE,
    top: '50%',
    width: BUTTON_SIZE,
  },
  readButton: {
    height: BUTTON_SIZE,
    marginTop: -BUTTON_SIZE / 2,
    overflow: 'visible',
    position: 'absolute',
    left: BUTTON_GAP,
    top: '50%',
    width: BUTTON_SIZE,
  },
  readButtonBackground: {
    backgroundColor: colors.swipeActionRead,
    borderRadius: radius.pill,
    bottom: 0,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
  },
  rightShell: {
    overflow: 'visible',
    width: RIGHT_PANEL_WIDTH,
  },
  optionsButton: {
    backgroundColor: colors.swipeActionNeutral,
    borderRadius: radius.pill,
    height: BUTTON_SIZE,
    marginTop: -BUTTON_SIZE / 2,
    overflow: 'hidden',
    position: 'absolute',
    right: BUTTON_GAP * 2 + BUTTON_SIZE,
    top: '50%',
    width: BUTTON_SIZE,
  },
  archiveButton: {
    height: BUTTON_SIZE,
    marginTop: -BUTTON_SIZE / 2,
    overflow: 'visible',
    position: 'absolute',
    right: BUTTON_GAP,
    top: '50%',
    width: BUTTON_SIZE,
  },
  archiveButtonBackground: {
    backgroundColor: colors.swipeActionArchive,
    borderRadius: radius.pill,
    bottom: 0,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
  },
  actionPressableFrame: {
    bottom: 0,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
  },
  actionIconWrap: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
  },
  actionPressable: {
    flex: 1,
  },
  actionPressed: {
    backgroundColor: colors.overlay,
    borderRadius: radius.pill,
  },
  leadingActionLabelWrap: {
    bottom: 0,
    justifyContent: 'center',
    position: 'absolute',
    right: BUTTON_SIZE - LABEL_ICON_OVERLAP,
    top: 0,
  },
  trailingActionLabelWrap: {
    bottom: 0,
    justifyContent: 'center',
    left: BUTTON_SIZE - LABEL_ICON_OVERLAP,
    position: 'absolute',
    top: 0,
  },
  leadingActionLabel: {
    ...textStyles.body,
    color: colors.swipeActionText,
    fontWeight: fontWeight.medium,
    textAlign: 'right',
  },
  trailingActionLabel: {
    ...textStyles.body,
    color: colors.swipeActionText,
    fontWeight: fontWeight.medium,
    textAlign: 'left',
  },
});

export const SwipeableSessionRow = memo(SwipeableSessionRowInner);
