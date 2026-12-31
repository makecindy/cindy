import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import { useWallpaper } from '@/theme/wallpaper';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import {
  FULL_SWIPE_DISARM_HYSTERESIS,
  fullSwipeDistance,
  nextFullSwipeArmed,
  useTaskRowSwipeWidth,
} from './useTaskRowSwipeWidth';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "@/components/AppText";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";
import {
  ReanimatedSwipeable as Swipeable,
  SwipeDirection,
  type SwipeableMethods,
} from "@/platform/gestureHandler";
import Animated, {
  Easing,
  ReduceMotion,
  interpolate,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import {
  Check,
  CircleDashed,
  Archive,
  ArchiveRestore,
  Ellipsis,
  Clock,
  Pin,
  PinOff,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import {
  pinToggleAction,
  statusToggleAction,
  type SessionOptionsContext,
  type SwipeRowRegistry,
} from "@/session/swipeRowRegistry";
import type { RemoteSession } from "@/session/types";
import { useDisclosureHold, useDisclosurePrepare } from "@/session/listDisclosureTransition";
import {
  fontWeight,
  iconSize,
  iconStroke,
  textStyles,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { radius, spacing } from "@/theme/tokens";
import { usePaneEdgeInset } from './SessionPaneDivider';
import { swipeRowPropsEqual } from './swipeRowPropsEqual';

const BUTTON_SIZE = 56;
const BUTTON_GAP = spacing.md;
const LEFT_PANEL_WIDTH = BUTTON_GAP * 3 + BUTTON_SIZE * 2;
const RIGHT_PANEL_WIDTH = BUTTON_GAP * 3 + BUTTON_SIZE * 2;
const ARM_ANIMATION_MS = 150;
const ARM_ICON_PULSE_SCALE = 1.12;
const ARM_ICON_PULSE_UP_MS = 75;
const ARM_ICON_PULSE_DOWN_MS = 115;
const ARM_ICON_PULSE_EASING = Easing.bezier(0.23, 1, 0.32, 1);
const ICON_SIZE = iconSize.swipeAction;
const LABEL_ICON_OVERLAP = spacing.sm;

function actionLabelWidth(rowWidth: number): number {
  return Math.max(
    0,
    fullSwipeDistance(rowWidth) -
      FULL_SWIPE_DISARM_HYSTERESIS -
      BUTTON_GAP * 2 -
      BUTTON_SIZE +
      LABEL_ICON_OVERLAP -
      spacing.lg,
  );
}

function stretchedActionWidth(revealed: number, armed: number): number {
  "worklet";
  const besideSecondary = Math.max(
    BUTTON_SIZE,
    revealed - BUTTON_GAP * 3 - BUTTON_SIZE,
  );
  const full = Math.max(BUTTON_SIZE, revealed - BUTTON_GAP * 2);
  return besideSecondary + (full - besideSecondary) * armed;
}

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
  const { selected: wallpaper } = useWallpaper();
  const [actionsReady, setActionsReady] = useState(false);
  const [swipingRow, setSwipingRow] = useState<string | null>(null);
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { rowWidth, fullSwipeThreshold, onRowLayout } = useTaskRowSwipeWidth();
  const holdDisclosure = useDisclosureHold();
  const rowSurface = wallpaper === 'none' || swipingRow === rowKey ? colors.surface : 'transparent';
  const surfaceStyle = useMemo(() => ({ backgroundColor: rowSurface }), [rowSurface]);

  const methodsRef = useRef<SwipeableMethods | null>(null);
  const edgeInset = usePaneEdgeInset();
  const hitSlop = useMemo(() => ({ right: -edgeInset }), [edgeInset]);
  const translationRef = useRef<SharedValue<number> | null>(null);
  const leftFullSwipeCommitted = useSharedValue(false);
  const disclosureReleaseRef = useRef<(() => void) | null>(null);
  const dragActiveRef = useRef(false);
  const previousRowKeyRef = useRef(rowKey);
  const previousStatusRef = useRef(session.status);
  const previousHideRightActionsRef = useRef(hideRightActions);

  const releaseDisclosureHold = useCallback(() => {
    dragActiveRef.current = false;
    const release = disclosureReleaseRef.current;
    if (!release) return;
    disclosureReleaseRef.current = null;
    release();
  }, []);

  const resetFullSwipeLock = useCallback(() => {
    scheduleOnUI((committed: SharedValue<boolean>) => {
      "worklet";
      committed.value = false;
    }, leftFullSwipeCommitted);
  }, [leftFullSwipeCommitted]);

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
    resetFullSwipeLock();
    methodsRef.current?.reset();
    previousRowKeyRef.current = rowKey;
  }, [releaseDisclosureHold, resetFullSwipeLock, rowKey]);

  useEffect(() => {
    if (!previousHideRightActionsRef.current && hideRightActions) {
      releaseDisclosureHold();
      resetFullSwipeLock();
      methodsRef.current?.close();
    }
    previousHideRightActionsRef.current = hideRightActions;
  }, [hideRightActions, releaseDisclosureHold, resetFullSwipeLock]);

  useEffect(
    () => () => {
      releaseDisclosureHold();
      registry.onRowClose(rowKey);
    },
    [registry, releaseDisclosureHold, rowKey],
  );

  const close = useCallback(() => {
    releaseDisclosureHold();
    resetFullSwipeLock();
    methodsRef.current?.close();
  }, [releaseDisclosureHold, resetFullSwipeLock]);

  const snoozeAction = !handledIm && !hideRightActions && inboxMode && session.status !== 'archived' && !!onSnooze;

  const gestureInputs = useRef({
    registry,
    rowKey,
    rowWidth,
    fullSwipeThreshold,
    onMarkRead,
    onArchive,
    onTogglePin,
    onShowOptions,
    onSnooze,
    pinnedSection,
    snoozeAction,
    session,
    hideRightActions,
    holdDisclosure,
  });
  useLayoutEffect(() => {
    gestureInputs.current = {
      registry,
      rowKey,
      rowWidth,
      fullSwipeThreshold,
      onMarkRead,
      onArchive,
      onTogglePin,
      onShowOptions,
      onSnooze,
      pinnedSection,
      snoozeAction,
      session,
      hideRightActions,
      holdDisclosure,
    };
  });

  const acquireDisclosureHold = useCallback(() => {
    if (!dragActiveRef.current || disclosureReleaseRef.current || gestureInputs.current.hideRightActions) return;
    disclosureReleaseRef.current = gestureInputs.current.holdDisclosure(true);
  }, []);

  const commitFullLeftSwipe = useCallback(() => {
    scheduleOnUI((committed: SharedValue<boolean>) => {
      "worklet";
      committed.value = true;
    }, leftFullSwipeCommitted);
  }, [leftFullSwipeCommitted]);

  const handleOpenStartDrag = useCallback(
    () => {
      if (!methodsRef.current) return;
      setActionsReady(true);
      dragActiveRef.current = true;
      const { registry, rowKey, session } = gestureInputs.current;
      if (wallpaper !== 'none') setSwipingRow(rowKey);
      registry.onRowOpen(rowKey, close, session.id);
    },
    [close, wallpaper],
  );

  const handleWillClose = useCallback(() => {
    releaseDisclosureHold();
  }, [releaseDisclosureHold]);

  const handleClose = useCallback(() => {
    const { registry, rowKey } = gestureInputs.current;
    releaseDisclosureHold();
    resetFullSwipeLock();
    setSwipingRow(null);
    registry.onRowClose(rowKey);
  }, [releaseDisclosureHold, resetFullSwipeLock]);

  const handleFullSwipe = useCallback(
    (direction: (typeof SwipeDirection)[keyof typeof SwipeDirection]) => {
      try {
        const { onMarkRead, onArchive, session, hideRightActions } = gestureInputs.current;
        if (direction === SwipeDirection.RIGHT) {
          onMarkRead(session);
          return;
        }
        if (hideRightActions) {
          close();
          return;
        }
        onArchive(session);
      } finally {
        releaseDisclosureHold();
      }
    },
    [close, releaseDisclosureHold],
  );

  const handleWillOpen = useCallback(
    (
      direction: (typeof SwipeDirection)[keyof typeof SwipeDirection],
      releaseTranslation?: number,
    ) => {
      try {
        const { fullSwipeThreshold, onMarkRead, onArchive, session, hideRightActions } = gestureInputs.current;
        const offset = releaseTranslation ?? translationRef.current?.value;
        if (offset === undefined) return;
        if (direction === SwipeDirection.RIGHT) {
          if (offset >= fullSwipeThreshold) {
            close();
            onMarkRead(session);
          }
          return;
        }
        if (hideRightActions) return;
        if (-offset >= fullSwipeThreshold) {
          commitFullLeftSwipe();
          onArchive(session);
        }
      } finally {
        releaseDisclosureHold();
      }
    },
    [close, commitFullLeftSwipe, releaseDisclosureHold],
  );

  const handleReadPress = useCallback(() => {
    close();
    const { onMarkRead: markRead, session: current } = gestureInputs.current;
    markRead(current);
  }, [close]);

  const handlePinPress = useCallback(() => {
    close();
    const { onTogglePin: togglePin, session: current } = gestureInputs.current;
    togglePin(current);
  }, [close]);

  const secondaryLabel = snoozeAction
    ? t(taskSnoozeUntil(session) > Date.now() ? 'devices.list.menu.inbox.wake' : 'devices.list.menu.inbox.snooze')
    : t('session.row.moreOptions');
  const handleOptionsPress = useCallback(() => {
    close();
    const {
      onShowOptions: showOptions,
      onSnooze: snooze,
      pinnedSection: inPinned,
      snoozeAction: isSnooze,
      session: current,
    } = gestureInputs.current;
    if (isSnooze) snooze?.(current);
    else if (inPinned) showOptions(current, { pinnedSection: true });
    else showOptions(current);
  }, [close]);

  const handleArchivePress = useCallback(() => {
    const { onArchive: archive, session: current } = gestureInputs.current;
    archive(current);
  }, []);

  const pinned = !!pinnedAt;
  const pinLabel = pinToggleAction(pinnedAt).label;

  const renderLeftActions = useCallback(
    (_progress: SharedValue<number>, translation: SharedValue<number>) => {
      translationRef.current = translation;
      if (!actionsReady) return <View style={styles.pinShell} />;
      return (
        <LeftActionsPanel
          pinLabel={pinLabel}
          readLabel={t("session.row.markRead")}
          onPin={handlePinPress}
          onRead={handleReadPress}
          pinned={pinned}
          fullSwipeThreshold={fullSwipeThreshold}
          rowWidth={rowWidth}
          styles={styles}
          testID={testID}
          translation={translation}
        />
      );
    },
    [
      actionsReady,
      pinLabel,
      pinned,
      handlePinPress,
      handleReadPress,
      fullSwipeThreshold,
      rowWidth,
      styles,
      testID,
      t,
    ],
  );

  const { action: statusAction, label: statusLabel } = statusToggleAction(handledIm ? 'archived' : session.status);

  const renderRightActions = useCallback(
    (_progress: SharedValue<number>, translation: SharedValue<number>) => {
      translationRef.current = translation;
      if (!actionsReady) return <View style={styles.rightShell} />;
      return (
        <RightActionsPanel
          archiveLabel={handledIm ? t('devices.list.menu.inbox.wake') : completeAction ? t('devices.list.menu.inbox.complete') : statusLabel}
          complete={completeAction}
          archived={statusAction === "restore"}
          fullSwipeCommitted={leftFullSwipeCommitted}
          fullSwipeThreshold={fullSwipeThreshold}
          onArchive={handleArchivePress}
          onExtendPastPanel={acquireDisclosureHold}
          onOptions={handleOptionsPress}
          rowWidth={rowWidth}
          secondaryLabel={secondaryLabel}
          snoozeAction={snoozeAction}
          showSecondary={!inboxMode || (!handledIm && session.status !== 'archived')}
          styles={styles}
          testID={testID}
          translation={translation}
        />
      );
    },
    [
      actionsReady,
      statusAction,
      statusLabel,
      leftFullSwipeCommitted,
      fullSwipeThreshold,
      handleArchivePress,
      acquireDisclosureHold,
      handleOptionsPress,
      rowWidth,
      secondaryLabel, snoozeAction, inboxMode, session.status, completeAction, handledIm, t,
      styles,
      testID,
    ],
  );

  return (
    <Swipeable
      ref={methodsRef}
      hitSlop={hitSlop}
      childrenContainerStyle={surfaceStyle}
      containerStyle={surfaceStyle}
      fullSwipeCommitted={leftFullSwipeCommitted}
      fullSwipeDisarmHysteresis={FULL_SWIPE_DISARM_HYSTERESIS}
      fullSwipeLeftExit={statusAction === "restore" ? "close" : "hold"}
      fullSwipeLeftThreshold={hideRightActions ? undefined : fullSwipeThreshold}
      fullSwipeRightExit="close"
      fullSwipeRightThreshold={fullSwipeThreshold}
      onSwipeableClose={handleClose}
      onSwipeableCloseStartDrag={handleOpenStartDrag}
      onSwipeableFullSwipe={handleFullSwipe}
      onSwipeableOpenStartDrag={handleOpenStartDrag}
      onSwipeableWillClose={handleWillClose}
      onSwipeableWillOpen={handleWillOpen}
      renderLeftActions={renderLeftActions}
      renderRightActions={hideRightActions ? undefined : renderRightActions}
      testID={testID}
    >
      <View onLayout={onRowLayout}>{children}</View>
    </Swipeable>
  );
}

const LeftActionsPanel = memo(function LeftActionsPanel({
  readLabel,
  pinLabel,
  pinned,
  fullSwipeThreshold,
  rowWidth,
  onRead,
  onPin,
  styles,
  testID,
  translation,
}: {
  readLabel: string;
  pinLabel: string;
  pinned: boolean;
  fullSwipeThreshold: number;
  rowWidth: number;
  onRead(): void;
  onPin(): void;
  styles: SwipeStyles;
  testID?: string;
  translation: SharedValue<number>;
}) {
  const { colors } = useTheme();
  const prepareDisclosure = useDisclosurePrepare();
  const handlePrepareDisclosure = useCallback(() => prepareDisclosure(true), [prepareDisclosure]);
  const PinIcon = pinned ? PinOff : Pin;
  const labelWidth = actionLabelWidth(rowWidth);
  const minLabelExtension = Math.max(0, labelWidth + spacing.lg - LABEL_ICON_OVERLAP);
  const armedProgress = useSharedValue(0);
  const armIconScale = useSharedValue(1);
  const isArmed = useSharedValue(false);
  useAnimatedReaction(
    () =>
      nextFullSwipeArmed(
        isArmed.value,
        Math.max(0, translation.value),
        fullSwipeThreshold,
      ),
    (next, previous) => {
      isArmed.value = next;
      if (previous === null) {
        armedProgress.value = next ? 1 : 0;
        return;
      }
      if (next !== previous) {
        armedProgress.value = withTiming(next ? 1 : 0, {
          duration: ARM_ANIMATION_MS,
        });
        if (next) {
          armIconScale.value = withSequence(
            withTiming(ARM_ICON_PULSE_SCALE, {
              duration: ARM_ICON_PULSE_UP_MS,
              easing: ARM_ICON_PULSE_EASING,
              reduceMotion: ReduceMotion.System,
            }),
            withTiming(1, {
              duration: ARM_ICON_PULSE_DOWN_MS,
              easing: ARM_ICON_PULSE_EASING,
              reduceMotion: ReduceMotion.System,
            }),
          );
        } else {
          armIconScale.value = 1;
        }
      }
    },
    [armIconScale, armedProgress, fullSwipeThreshold, isArmed, translation],
  );
  const readIconStyle = useAnimatedStyle(() => ({
    transform: [{ scale: armIconScale.value }],
  }));

  const pinStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, translation.value);
    const progress = Math.min(1, revealed / LEFT_PANEL_WIDTH);
    const extra = Math.max(0, revealed - LEFT_PANEL_WIDTH);
    return {
      opacity:
        interpolate(progress, [0.3, 0.8], [0, 1], "clamp") *
        (1 - armedProgress.value),
      transform: [
        { translateX: extra },
        { scale: interpolate(progress, [0.3, 1], [0.5, 1], "clamp") },
      ],
    };
  });
  const readContainerStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, translation.value);
    const progress = Math.min(1, revealed / LEFT_PANEL_WIDTH);
    return {
      opacity: interpolate(progress, [0.08, 0.45], [0, 1], "clamp"),
      transform: [
        { scale: interpolate(progress, [0.08, 0.6], [0.5, 1], "clamp") },
      ],
    };
  });
  const readPillBodyStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, translation.value);
    const extension = Math.max(
      0,
      stretchedActionWidth(revealed, armedProgress.value) - BUTTON_SIZE,
    );
    return {
      opacity: extension > 0 ? 1 : 0,
      transform: [
        { translateX: extension / 2 },
        { scaleX: extension > 0 ? extension : 1 },
      ],
    };
  });
  const readTrailingCapStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, translation.value);
    const extension = Math.max(
      0,
      stretchedActionWidth(revealed, armedProgress.value) - BUTTON_SIZE,
    );
    return {
      opacity: extension > 0 ? 1 : 0,
      transform: [{ translateX: extension }],
    };
  });
  const readContentStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, translation.value);
    const extension = Math.max(
      0,
      stretchedActionWidth(revealed, armedProgress.value) - BUTTON_SIZE,
    );
    return {
      transform: [{ translateX: extension }],
    };
  });
  const readLabelStyle = useAnimatedStyle(() => {
    if (!isArmed.value) {
      return { opacity: 0 };
    }
    const revealed = Math.max(0, translation.value);
    const extension = Math.max(
      0,
      stretchedActionWidth(revealed, armedProgress.value) - BUTTON_SIZE,
    );
    const fits = minLabelExtension > 0
      ? interpolate(
          extension,
          [Math.max(0, minLabelExtension - 16), minLabelExtension],
          [0, 1],
          "clamp",
        )
      : 1;
    return {
      opacity: armedProgress.value * fits,
    };
  });

  return (
    <View style={styles.pinShell}>
      <Animated.View style={[styles.leadingPinButton, pinStyle]}>
        <Pressable
          accessibilityLabel={pinLabel}
          accessibilityRole="button"
          onPress={onPin}
          onPressIn={handlePrepareDisclosure}
          style={({ pressed }) => actionPressableStyle(styles, pressed)}
          testID={testID ? `${testID}.pinAction` : undefined}
        >
          <View style={styles.pinIconWrap}>
            <PinIcon
              color={colors.swipeActionText}
              size={ICON_SIZE}
              strokeWidth={iconStroke.regular}
            />
          </View>
        </Pressable>
      </Animated.View>
      <Animated.View style={[styles.readButton, readContainerStyle]}>
        <View pointerEvents="none" style={styles.readPillCap} />
        <Animated.View pointerEvents="none" style={[styles.readPillBody, readPillBodyStyle]} />
        <Animated.View pointerEvents="none" style={[styles.readPillCap, readTrailingCapStyle]} />
        <Animated.View style={[styles.actionPressableFrame, readContentStyle]}>
          <Pressable
            accessibilityLabel={readLabel}
            accessibilityRole="button"
            onPress={onRead}
            style={({ pressed }) => actionPressableStyle(styles, pressed)}
            testID={testID ? `${testID}.readAction` : undefined}
          >
            <Animated.View
              pointerEvents="none"
              style={[styles.leadingActionLabelWrap, { width: labelWidth }, readLabelStyle]}
            >
              <Text numberOfLines={1} style={styles.leadingActionLabel}>
                {readLabel}
              </Text>
            </Animated.View>
            <Animated.View style={[styles.pinIconWrap, readIconStyle]}>
              <CircleDashed
                color={colors.swipeActionText}
                size={ICON_SIZE}
                strokeWidth={iconStroke.regular}
              />
            </Animated.View>
          </Pressable>
        </Animated.View>
      </Animated.View>
    </View>
  );
});

const RightActionsPanel = memo(function RightActionsPanel({
  archiveLabel,
  archived,
  complete = false,
  fullSwipeCommitted,
  fullSwipeThreshold,
  onArchive,
  onExtendPastPanel,
  onOptions,
  rowWidth,
  secondaryLabel, snoozeAction, showSecondary,
  styles,
  testID,
  translation,
}: {
  archiveLabel: string;
  archived: boolean;
  complete?: boolean;
  fullSwipeCommitted: SharedValue<boolean>;
  fullSwipeThreshold: number;
  onArchive(): void;
  onExtendPastPanel(): void;
  onOptions(): void;
  rowWidth: number;
  secondaryLabel: string;
  snoozeAction: boolean;
  showSecondary: boolean;
  styles: SwipeStyles;
  testID?: string;
  translation: SharedValue<number>;
}) {
  const { colors } = useTheme();
  const SecondaryIcon = snoozeAction ? Clock : Ellipsis;
  const prepareDisclosure = useDisclosurePrepare();
  const handlePrepareDisclosure = useCallback(() => prepareDisclosure(true), [prepareDisclosure]);
  const StatusIcon = complete ? Check : archived ? ArchiveRestore : Archive;
  const labelWidth = actionLabelWidth(rowWidth);
  const minLabelExtension = Math.max(0, labelWidth + spacing.lg - LABEL_ICON_OVERLAP);
  const armedProgress = useSharedValue(0);
  const armIconScale = useSharedValue(1);
  const isArmed = useSharedValue(false);
  useAnimatedReaction(
    () =>
      fullSwipeCommitted.value ||
      nextFullSwipeArmed(
        isArmed.value,
        Math.max(0, -translation.value),
        fullSwipeThreshold,
      ),
    (next, previous) => {
      isArmed.value = next;
      if (previous === null) {
        armedProgress.value = next ? 1 : 0;
        return;
      }
      if (next !== previous) {
        armedProgress.value = withTiming(next ? 1 : 0, {
          duration: ARM_ANIMATION_MS,
        });
        if (next) {
          armIconScale.value = withSequence(
            withTiming(ARM_ICON_PULSE_SCALE, {
              duration: ARM_ICON_PULSE_UP_MS,
              easing: ARM_ICON_PULSE_EASING,
              reduceMotion: ReduceMotion.System,
            }),
            withTiming(1, {
              duration: ARM_ICON_PULSE_DOWN_MS,
              easing: ARM_ICON_PULSE_EASING,
              reduceMotion: ReduceMotion.System,
            }),
          );
        } else {
          armIconScale.value = 1;
        }
      }
    },
    [armIconScale, armedProgress, fullSwipeCommitted, fullSwipeThreshold, isArmed, translation],
  );
  const archiveIconStyle = useAnimatedStyle(() => ({
    transform: [{ scale: armIconScale.value }],
  }));
  useAnimatedReaction(
    () => -translation.value > RIGHT_PANEL_WIDTH + 4,
    (next, previous) => {
      if (next && previous === false) {
        scheduleOnRN(onExtendPastPanel);
      }
    },
    [onExtendPastPanel, translation],
  );

  const optionsStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, -translation.value);
    const progress = Math.min(1, revealed / RIGHT_PANEL_WIDTH);
    const extra = Math.max(0, revealed - RIGHT_PANEL_WIDTH);
    return {
      opacity:
        interpolate(progress, [0.3, 0.8], [0, 1], "clamp") *
        (1 - armedProgress.value),
      transform: [
        { translateX: -extra },
        { scale: interpolate(progress, [0.3, 1], [0.5, 1], "clamp") },
      ],
    };
  });
  const archiveContainerStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, -translation.value);
    const progress = Math.min(1, revealed / RIGHT_PANEL_WIDTH);
    return {
      opacity: interpolate(progress, [0.08, 0.45], [0, 1], "clamp"),
      transform: [
        { scale: interpolate(progress, [0.08, 0.6], [0.5, 1], "clamp") },
      ],
    };
  });
  const archivePillBodyStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, -translation.value);
    const extension = Math.max(
      0,
      stretchedActionWidth(revealed, armedProgress.value) - BUTTON_SIZE,
    );
    return {
      opacity: extension > 0 ? 1 : 0,
      transform: [
        { translateX: -extension / 2 },
        { scaleX: extension > 0 ? extension : 1 },
      ],
    };
  });
  const archiveLeadingCapStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, -translation.value);
    const extension = Math.max(
      0,
      stretchedActionWidth(revealed, armedProgress.value) - BUTTON_SIZE,
    );
    return {
      opacity: extension > 0 ? 1 : 0,
      transform: [{ translateX: -extension }],
    };
  });
  const archiveContentStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, -translation.value);
    const extension = Math.max(
      0,
      stretchedActionWidth(revealed, armedProgress.value) - BUTTON_SIZE,
    );
    return {
      transform: [{ translateX: -extension }],
    };
  });
  const archiveLabelStyle = useAnimatedStyle(() => {
    if (!fullSwipeCommitted.value && !isArmed.value) {
      return { opacity: 0 };
    }
    const revealed = Math.max(0, -translation.value);
    const extension = Math.max(
      0,
      stretchedActionWidth(revealed, armedProgress.value) - BUTTON_SIZE,
    );
    const fits = minLabelExtension > 0
      ? interpolate(
          extension,
          [Math.max(0, minLabelExtension - 16), minLabelExtension],
          [0, 1],
          "clamp",
        )
      : 1;
    return {
      opacity: armedProgress.value * fits,
    };
  });

  return (
    <View style={styles.rightShell}>
      {showSecondary && <Animated.View style={[styles.optionsButton, optionsStyle]}>
        <Pressable
          accessibilityLabel={secondaryLabel}
          accessibilityRole="button"
          onPress={onOptions}
          style={({ pressed }) => actionPressableStyle(styles, pressed)}
          testID={testID ? `${testID}.optionsAction` : undefined}
        >
          <View style={styles.rightIconWrap}>
            <SecondaryIcon
              color={colors.swipeActionText}
              size={ICON_SIZE}
              strokeWidth={iconStroke.regular}
            />
          </View>
        </Pressable>
      </Animated.View>}
      <Animated.View style={[styles.archiveButton, archiveContainerStyle]}>
        <View pointerEvents="none" style={styles.archivePillCap} />
        <Animated.View pointerEvents="none" style={[styles.archivePillBody, archivePillBodyStyle]} />
        <Animated.View pointerEvents="none" style={[styles.archivePillCap, archiveLeadingCapStyle]} />
        <Animated.View style={[styles.actionPressableFrame, archiveContentStyle]}>
          <Pressable
            accessibilityLabel={archiveLabel}
            accessibilityRole="button"
            onPress={onArchive}
            onPressIn={handlePrepareDisclosure}
            style={({ pressed }) => actionPressableStyle(styles, pressed)}
            testID={testID ? `${testID}.archiveAction` : undefined}
          >
            <Animated.View
              pointerEvents="none"
              style={[styles.trailingActionLabelWrap, { width: labelWidth }, archiveLabelStyle]}
            >
              <Text numberOfLines={1} style={styles.trailingActionLabel}>
                {archiveLabel}
              </Text>
            </Animated.View>
            <Animated.View style={[styles.rightIconWrap, archiveIconStyle]}>
              <StatusIcon
                color={colors.swipeActionText}
                size={ICON_SIZE}
                strokeWidth={iconStroke.regular}
              />
            </Animated.View>
          </Pressable>
        </Animated.View>
      </Animated.View>
    </View>
  );
});

type SwipeStyles = ReturnType<typeof makeStyles>;

function actionPressableStyle(styles: SwipeStyles, pressed: boolean) {
  return [styles.actionPressable, pressed && styles.actionPressed, pressed && mobileInteractionStyles.pressed];
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    pinShell: {
      overflow: "visible",
      width: LEFT_PANEL_WIDTH,
    },
    leadingPinButton: {
      backgroundColor: colors.swipeActionPin,
      borderRadius: radius.pill,
      height: BUTTON_SIZE,
      left: BUTTON_GAP * 2 + BUTTON_SIZE,
      marginTop: -BUTTON_SIZE / 2,
      overflow: "hidden",
      position: "absolute",
      top: "50%",
      width: BUTTON_SIZE,
    },
    readButton: {
      height: BUTTON_SIZE,
      marginTop: -BUTTON_SIZE / 2,
      overflow: "visible",
      position: "absolute",
      left: BUTTON_GAP,
      top: "50%",
      width: BUTTON_SIZE,
    },
    readPillCap: {
      backgroundColor: colors.swipeActionRead,
      borderRadius: radius.pill,
      height: BUTTON_SIZE,
      left: 0,
      position: "absolute",
      top: 0,
      width: BUTTON_SIZE,
    },
    readPillBody: {
      backgroundColor: colors.swipeActionRead,
      bottom: 0,
      left: BUTTON_SIZE / 2 - 0.5,
      position: "absolute",
      top: 0,
      width: 1,
    },
    pinIconWrap: {
      alignItems: "center",
      bottom: 0,
      justifyContent: "center",
      position: "absolute",
      right: 0,
      top: 0,
      width: BUTTON_SIZE,
    },
    rightShell: {
      overflow: "visible",
      width: RIGHT_PANEL_WIDTH,
    },
    optionsButton: {
      backgroundColor: colors.swipeActionNeutral,
      borderRadius: radius.pill,
      height: BUTTON_SIZE,
      marginTop: -BUTTON_SIZE / 2,
      overflow: "hidden",
      position: "absolute",
      right: BUTTON_GAP * 2 + BUTTON_SIZE,
      top: "50%",
      width: BUTTON_SIZE,
    },
    archiveButton: {
      height: BUTTON_SIZE,
      marginTop: -BUTTON_SIZE / 2,
      overflow: "visible",
      position: "absolute",
      right: BUTTON_GAP,
      top: "50%",
      width: BUTTON_SIZE,
    },
    archivePillCap: {
      backgroundColor: colors.swipeActionArchive,
      borderRadius: radius.pill,
      height: BUTTON_SIZE,
      left: 0,
      position: "absolute",
      top: 0,
      width: BUTTON_SIZE,
    },
    archivePillBody: {
      backgroundColor: colors.swipeActionArchive,
      bottom: 0,
      left: BUTTON_SIZE / 2 - 0.5,
      position: "absolute",
      top: 0,
      width: 1,
    },
    actionPressableFrame: {
      bottom: 0,
      left: 0,
      position: "absolute",
      right: 0,
      top: 0,
    },
    rightIconWrap: {
      alignItems: "center",
      bottom: 0,
      justifyContent: "center",
      left: 0,
      position: "absolute",
      top: 0,
      width: BUTTON_SIZE,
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
      justifyContent: "center",
      position: "absolute",
      right: BUTTON_SIZE - LABEL_ICON_OVERLAP,
      top: 0,
    },
    trailingActionLabelWrap: {
      bottom: 0,
      justifyContent: "center",
      left: BUTTON_SIZE - LABEL_ICON_OVERLAP,
      position: "absolute",
      top: 0,
    },
    leadingActionLabel: {
      ...textStyles.body,
      color: colors.swipeActionText,
      fontWeight: fontWeight.medium,
      textAlign: "right",
    },
    trailingActionLabel: {
      ...textStyles.body,
      color: colors.swipeActionText,
      fontWeight: fontWeight.medium,
      textAlign: "left",
    },
  });

export const SwipeableSessionRow = memo(SwipeableSessionRowInner, swipeRowPropsEqual);
