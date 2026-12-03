import { useWallpaper } from '@/theme/wallpaper';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { useTaskRowSwipeWidth } from './useTaskRowSwipeWidth';
/**
 * SwipeableSessionRow —— 首页会话行的 iOS 式滑动操作包装。
 *
 * 交互契约(2026-07-07 与产品确认):
 *  - 右滑露出「置顶/取消置顶」和「已读」,全滑(达到任务行宽的 55%)松手标为已读;
 *  - 左滑露出「选项」+「归档」,全滑=归档(归档按钮越过阈值时扩展盖满,预告松手即触发);
 *  - 删除不做滑动直达,只在「选项」菜单里(带系统 Alert 确认),由页面层承接;
 *  - 同一时间只允许一行滑开:互斥由页面级 SwipeRowRegistry 驱动(开新关旧、滚动关行)。
 *
 * 视觉对齐新 iOS(26)的滑动操作形态(2026-07-07 产品反馈迭代两轮):
 * 按钮是**悬浮的圆形图标钮**(radius.pill,从圆起步),随露出进度淡入 + 缩放弹入;
 * 继续拖动时主按钮从圆**拉长成胶囊**(宽度跟手、圆角恒为半高,贴到次按钮旁边不留空),图标钉在行边缘一侧跟手,
 * 全滑阈值后主按钮拉伸盖满整个露出区,并在图标旁淡入动作文字(2026-11-20 用户要求:
 * 两个方向拉长后的胶囊都要有文字,右滑「标为已读」,左滑「归档 / 取消归档 / 完成」)。
 * 非全高色块、非方角浮块。
 *
 * 实现要点(RNGH ReanimatedSwipeable 的测量机制决定的结构约束):
 *  - 面板 snap 宽度由 render*Actions 返回内容的布局宽度决定(库用 marker 元素测量),
 *    因此外层「壳」必须定宽;会随拖动伸缩的按钮全部 position:'absolute',不参与测量;
 *  - friction / overshootFriction 保持默认 1:面板 1:1 跟手,overshoot 不衰减,
 *    全滑阈值才够得着(overshootFriction>1 时 translation 被压缩,永远到不了阈值);
 *  - 全滑判定在 onSwipeableWillOpen(松手后的 JS 回调)同步读 translation,不在
 *    worklet 拖动中触发 —— 手指还按着时行被移除会拆手势树。
 */
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View, type GestureResponderEvent, type ViewInstance } from "react-native";
import { Text } from "@/components/AppText";
import { recordInboxOrigin, type InboxClearOrigin } from "@/session/inboxClearCelebration";
import {
  ReanimatedSwipeable as Swipeable,
  SwipeDirection,
  type SwipeableMethods,
} from "@/platform/gestureHandler";
import Animated, {
  interpolate,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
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
import { useDisclosurePrepare } from "@/session/listDisclosureTransition";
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

/** 圆形按钮直径(静置态是正圆,拖长后变胶囊;78 高的行内上下各留 11)。 */
const BUTTON_SIZE = 56;
/** 按钮与行边缘 / 屏幕边缘 / 相邻按钮的间距(iOS 26 的悬浮圆钮留白比色块时代更宽)。 */
const BUTTON_GAP = spacing.md;
/** 两侧面板都放两个按钮:gap + 圆 + gap + 圆 + gap。 */
const LEFT_PANEL_WIDTH = BUTTON_GAP * 3 + BUTTON_SIZE * 2;
const RIGHT_PANEL_WIDTH = BUTTON_GAP * 3 + BUTTON_SIZE * 2;
/** 「归档」按钮越过全滑阈值时扩展盖满右侧面板的过渡时长。 */
const ARM_ANIMATION_MS = 150;
const ICON_SIZE = iconSize.swipeAction;
/** 拉长成胶囊后的文字与图标的间距:文字伸进图标格这么多(图标格 56、图标 23,两侧各空 16.5)。 */
const LABEL_ICON_OVERLAP = spacing.sm;

/**
 * 主按钮(已读 / 归档)的宽度:面板宽度以内是正圆;拉过面板后跟着拉长,一直贴到随行外扩的
 * 次按钮旁边,中间不留空;越过全滑阈值(armed)再盖过次按钮,铺满整个露出区。
 */
function stretchedActionWidth(revealed: number, armed: number): number {
  "worklet";
  const besideSecondary = Math.max(
    BUTTON_SIZE,
    revealed - BUTTON_GAP * 3 - BUTTON_SIZE,
  );
  const full = Math.max(BUTTON_SIZE, revealed - BUTTON_GAP * 2);
  return besideSecondary + (full - besideSecondary) * armed;
}

/**
 * 页面级滑动控制 bundle:registry + 四个动作回调打包成一个稳定引用(useMemo),
 * 供 ProjectRow / AutomationGroupChildren 等嵌套渲染路径向下透传——不提供时对应
 * 行退化为不可滑动(选择态或不需要手势的调用点保持原行为)。
 */
export interface SessionSwipeControls {
  registry: SwipeRowRegistry;
  onTogglePin(session: RemoteSession): void;
  onMarkRead(session: RemoteSession): void;
  onArchive(session: RemoteSession): void;
  onShowOptions(session: RemoteSession, context?: SessionOptionsContext): void;
  onSnooze?(session: RemoteSession): void;
  /** Inbox: one-tap Done (archives without the automation reminder). */
  onComplete?(session: RemoteSession): void;
}

export interface SwipeableSessionRowProps {
  inboxMode?: boolean;
  /** Row sits in the pinned section: its options sheet leaves out the inbox actions. */
  pinnedSection?: boolean;
  /** Suppresses the trailing left-swipe panel and full left-swipe trigger (e.g. inbox working section). */
  hideRightActions?: boolean;
  /** 目标会话:id 作互斥 key,pinnedAt 决定右滑按钮图标(Pin/PinOff)与动作方向。 */
  session: RemoteSession;
  registry: SwipeRowRegistry;
  /**
   * 回调统一带 session 入参:页面层可以传稳定引用(useCallback / setState),
   * renderItem 里不必为每行现造闭包(否则 memo 的浅比较永远失败,review P2)。
   */
  /** 右滑置顶按钮:置顶或取消置顶(实现方负责先关行再发 RPC 的时序)。 */
  onTogglePin(session: RemoteSession): void;
  onMarkRead(session: RemoteSession): void;
  /** 左滑「归档」按钮 / 左滑全滑(不关行:乐观更新立即把行移出列表,失败由页面层回滚收口)。 */
  onArchive(session: RemoteSession): void;
  /** 左滑「选项」按钮:先关行,再由页面层弹出操作菜单。 */
  onShowOptions(session: RemoteSession, context?: SessionOptionsContext): void;
  onSnooze?(session: RemoteSession): void;
  /** Inbox: one-tap Done (archives without the automation reminder). */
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
  // Inbox: archive becomes a one-tap Done (button and full swipe alike).
  const completeAction = !hideRightActions && inboxMode && session.status !== 'archived' && onComplete !== undefined;
  const onArchive = completeAction && onComplete !== undefined ? onComplete : onArchiveProp;
  // Project and inbox copies of the same task have independent swipe lifecycles.
  const instanceId = useId();
  const rowKey = `${instanceId}:${session.id}`;
  const pinnedAt = session.pinnedAt;
  const { selected: wallpaper } = useWallpaper();
  const [swipingRow, setSwipingRow] = useState<string | null>(null);
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { fullSwipeThreshold, onRowLayout } = useTaskRowSwipeWidth();
  const rowSurface = wallpaper === 'none' || swipingRow === rowKey ? colors.surface : 'transparent';

  const methodsRef = useRef<SwipeableMethods | null>(null);
  const rowContainerRef = useRef<ViewInstance>(null);
  const rowOriginRef = useRef<InboxClearOrigin | null>(null);
  // Leave the pane edge's drag band to resizing (see usePaneEdgeInset).
  const edgeInset = usePaneEdgeInset();
  const hitSlop = useMemo(() => ({ right: -edgeInset }), [edgeInset]);
  // render*Actions 的回调参数是库内部的 translation SharedValue,渲染期存进 ref,
  // 供松手回调(handleWillOpen)同步读取当前位移做全滑判定。
  const translationRef = useRef<SharedValue<number> | null>(null);
  const previousRowKeyRef = useRef(rowKey);
  const previousHideRightActionsRef = useRef(hideRightActions);

  // Project child windowing reuses a small pool of native swipe rows. When a
  // slot starts representing another session, clear the previous gesture
  // position immediately so an open/partially-open row cannot follow the slot
  // onto the new session. The registry cleanup below separately retires the
  // previous session id.
  useEffect(() => {
    if (previousRowKeyRef.current === rowKey) return;
    methodsRef.current?.reset();
    // The child has already rendered this row's action callbacks. Keep its
    // SharedValue: reset() clears the position, not the SharedValue identity.
    previousRowKeyRef.current = rowKey;
  }, [rowKey]);

  useEffect(() => {
    if (!previousHideRightActionsRef.current && hideRightActions) {
      methodsRef.current?.close();
    }
    previousHideRightActionsRef.current = hideRightActions;
  }, [hideRightActions]);

  // 行卸载(归档/删除后随数据消失、列表虚拟化回收)时注销;registry 内部只清
  // 「当前记录仍是自己」的条目,不会误伤已经接管的新行。
  useEffect(
    () => () => {
      registry.onRowClose(rowKey);
    },
    [registry, rowKey],
  );

  const close = useCallback(() => {
    methodsRef.current?.close();
  }, []);

  // RNGH rebuilds its serialized worklet graph when these JS callbacks change.
  // Row refreshes and rotation only update the action's committed inputs.
  const gestureInputs = useRef({ registry, rowKey, fullSwipeThreshold, onMarkRead, onArchive, session, completeAction, hideRightActions });
  useLayoutEffect(() => {
    gestureInputs.current = { registry, rowKey, fullSwipeThreshold, onMarkRead, onArchive, session, completeAction, hideRightActions };
  });
  const handleOpenStartDrag = useCallback(() => {
    const { registry, rowKey, completeAction } = gestureInputs.current;
    if (wallpaper !== 'none') setSwipingRow(rowKey);
    if (completeAction) {
      rowContainerRef.current?.measureInWindow?.((x, y, width, height) => {
        if (width > 0 && height > 0) {
          rowOriginRef.current = { x: x + width / 2, y: y + height / 2 };
        }
      });
    }
    registry.onRowOpen(rowKey, close);
  }, [close, wallpaper]);

  const handleClose = useCallback(() => {
    const { registry, rowKey } = gestureInputs.current;
    setSwipingRow(null);
    registry.onRowClose(rowKey);
  }, []);

  // 全滑判定:松手瞬间(库在 release 时派发 WillOpen)读当前位移,超阈值即触发。
  // direction 语义:RIGHT = 右滑(露出左面板/置顶),LEFT = 左滑(露出右面板/归档)。
  const handleWillOpen = useCallback(
    (direction: (typeof SwipeDirection)[keyof typeof SwipeDirection]) => {
      const { fullSwipeThreshold, onMarkRead, onArchive, session, completeAction, hideRightActions } = gestureInputs.current;
      const translation = translationRef.current;
      if (!translation) return;
      if (direction === SwipeDirection.RIGHT) {
        if (translation.value >= fullSwipeThreshold) {
          // 已读后收起滑动操作。
          close();
          onMarkRead(session);
        }
        return;
      }
      if (hideRightActions) return;
      if (-translation.value >= fullSwipeThreshold) {
        if (completeAction) recordInboxOrigin(rowOriginRef.current);
        // 归档刻意不先关:乐观更新立即把行移出列表(卸载即收行);失败由页面层回滚 + Alert 收口。
        onArchive(session);
      }
    },
    [close],
  );

  const handleReadPress = useCallback(() => {
    close();
    onMarkRead(session);
  }, [close, onMarkRead, session]);

  const handlePinPress = useCallback(() => {
    close();
    onTogglePin(session);
  }, [close, onTogglePin, session]);

  const snoozeAction = !hideRightActions && inboxMode && session.status !== 'archived' && !!onSnooze;
  const secondaryLabel = snoozeAction
    ? t(taskSnoozeUntil(session) > Date.now() ? 'devices.list.menu.inbox.wake' : 'devices.list.menu.inbox.snooze')
    : t('session.row.moreOptions');
  const handleOptionsPress = useCallback(() => {
    close();
    if (snoozeAction) onSnooze?.(session);
    else if (pinnedSection) onShowOptions(session, { pinnedSection: true });
    else onShowOptions(session);
  }, [close, onShowOptions, onSnooze, pinnedSection, snoozeAction, session]);

  const handleArchivePress = useCallback((event?: GestureResponderEvent) => {
    if (completeAction) {
      const pageX = event?.nativeEvent?.pageX;
      const pageY = event?.nativeEvent?.pageY;
      recordInboxOrigin(
        typeof pageX === 'number' && typeof pageY === 'number' && Number.isFinite(pageX) && Number.isFinite(pageY)
          ? { x: pageX, y: pageY }
          : rowOriginRef.current,
      );
    }
    onArchive(session);
  }, [completeAction, onArchive, session]);

  const pinned = !!pinnedAt;
  const pinLabel = pinToggleAction(pinnedAt).label;

  const renderLeftActions = useCallback(
    (_progress: SharedValue<number>, translation: SharedValue<number>) => {
      translationRef.current = translation;
      return (
        <LeftActionsPanel
          pinLabel={pinLabel}
          readLabel={t("session.row.markRead")}
          onPin={handlePinPress}
          onRead={handleReadPress}
          pinned={pinned}
          fullSwipeThreshold={fullSwipeThreshold}
          styles={styles}
          testID={testID}
          translation={translation}
        />
      );
    },
    [
      pinLabel,
      pinned,
      handlePinPress,
      handleReadPress,
      fullSwipeThreshold,
      styles,
      testID,
      t,
    ],
  );

  const statusToggle = statusToggleAction(session.status);

  const renderRightActions = useCallback(
    (_progress: SharedValue<number>, translation: SharedValue<number>) => {
      translationRef.current = translation;
      return (
        <RightActionsPanel
          archiveLabel={completeAction ? t('devices.list.menu.inbox.complete') : statusToggle.label}
          complete={completeAction}
          archived={statusToggle.action === "restore"}
          fullSwipeThreshold={fullSwipeThreshold}
          onArchive={handleArchivePress}
          onOptions={handleOptionsPress}
          secondaryLabel={secondaryLabel}
          snoozeAction={snoozeAction}
          showSecondary={!inboxMode || session.status !== 'archived'}
          styles={styles}
          testID={testID}
          translation={translation}
        />
      );
    },
    [
      statusToggle,
      fullSwipeThreshold,
      handleArchivePress,
      handleOptionsPress,
      secondaryLabel, snoozeAction, inboxMode, session.status, completeAction, t,
      styles,
      testID,
    ],
  );

  return (
    <Swipeable
      ref={methodsRef}
      hitSlop={hitSlop}
      childrenContainerStyle={{ backgroundColor: rowSurface }}
      containerStyle={{ backgroundColor: rowSurface }}
      onSwipeableClose={handleClose}
      onSwipeableOpenStartDrag={handleOpenStartDrag}
      onSwipeableWillOpen={handleWillOpen}
      renderLeftActions={renderLeftActions}
      renderRightActions={hideRightActions ? undefined : renderRightActions}
      testID={testID}
    >
      <View ref={rowContainerRef} collapsable={false} onLayout={onRowLayout}>{children}</View>
    </Swipeable>
  );
}

/** 右滑双按钮:置顶可点按,已读在全滑阈值后展开。 */
function LeftActionsPanel({
  readLabel,
  pinLabel,
  pinned,
  fullSwipeThreshold,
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
  onRead(): void;
  onPin(): void;
  styles: SwipeStyles;
  testID?: string;
  translation: SharedValue<number>;
}) {
  const { colors } = useTheme();
  // 置顶 / 归档会让行移位:按下即提前挂上列表过渡,松手时直接执行。
  const prepareDisclosure = useDisclosurePrepare();
  const PinIcon = pinned ? PinOff : Pin;
  // 挂载时同步落初值,只在真正跨越阈值时启动 timing。若每个面板挂载都执行
  // withTiming(0),大项目从完整首帧切到窗口行时会留下仍在更新已卸载 Fabric tag
  // 的空动画,最终用 Reanimated 警告栈堵住 Android 主线程。
  const armedProgress = useSharedValue(0);
  useAnimatedReaction(
    () => translation.value >= fullSwipeThreshold,
    (next, previous) => {
      if (previous === null) {
        armedProgress.value = next ? 1 : 0;
        return;
      }
      if (next !== previous) {
        armedProgress.value = withTiming(next ? 1 : 0, {
          duration: ARM_ANIMATION_MS,
        });
      }
    },
  );

  const pinStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, translation.value);
    const progress = Math.min(1, revealed / LEFT_PANEL_WIDTH);
    return {
      // 错峰弹入(靠内的「置顶」后现身);armed 时淡出让位给拉伸的「已读」。
      opacity:
        interpolate(progress, [0.3, 0.8], [0, 1], "clamp") *
        (1 - armedProgress.value),
      // overshoot(revealed > 面板宽)时跟着行边缘外扩,保持「贴着行」的间距不脱节。
      left: Math.max(
        BUTTON_GAP * 2 + BUTTON_SIZE,
        revealed - BUTTON_SIZE - BUTTON_GAP,
      ),
      transform: [
        { scale: interpolate(progress, [0.3, 1], [0.5, 1], "clamp") },
      ],
    };
  });
  const readStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, translation.value);
    const progress = Math.min(1, revealed / LEFT_PANEL_WIDTH);
    return {
      opacity: interpolate(progress, [0.08, 0.45], [0, 1], "clamp"),
      transform: [
        { scale: interpolate(progress, [0.08, 0.6], [0.5, 1], "clamp") },
      ],
      // 拉过面板宽度后跟着拉长,补满它与「置顶」之间的空白(2026-11-20 用户要求:中间态不留空);
      // armed 时再铺满整个露出区(保留两侧 gap),盖过「置顶」。
      width: stretchedActionWidth(revealed, armedProgress.value),
    };
  });
  // 文字只在越过全滑阈值(松手即生效)时出现;中间态的胶囊只有图标。
  const readLabelStyle = useAnimatedStyle(() => ({
    opacity: armedProgress.value,
  }));

  return (
    <View style={styles.pinShell}>
      <Animated.View style={[styles.leadingPinButton, pinStyle]}>
        <Pressable
          accessibilityLabel={pinLabel}
          accessibilityRole="button"
          onPress={onPin}
          onPressIn={() => prepareDisclosure(true)}
          style={styles.actionPressable}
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
      <Animated.View style={[styles.readButton, readStyle]}>
        <Pressable
          accessibilityLabel={readLabel}
          accessibilityRole="button"
          onPress={onRead}
          style={styles.actionPressable}
          testID={testID ? `${testID}.readAction` : undefined}
        >
          <Animated.View
            pointerEvents="none"
            style={[styles.leadingActionLabelWrap, readLabelStyle]}
          >
            <Text numberOfLines={1} style={styles.leadingActionLabel}>
              {readLabel}
            </Text>
          </Animated.View>
          <View style={styles.pinIconWrap}>
            <CircleDashed
              color={colors.swipeActionText}
              size={ICON_SIZE}
              strokeWidth={iconStroke.regular}
            />
          </View>
        </Pressable>
      </Animated.View>
    </View>
  );
}

/**
 * 左滑露出的「选项 + 归档」浮块:定宽壳(152)决定 snap 位;两块绝对定位锚右缘,
 * 随露出进度错峰淡入(靠屏缘的「归档」先现身);overshoot 时「选项」跟着行边缘
 * 外扩保持贴行间距;越过全滑阈值「归档」150ms 拉伸盖满(预告松手即归档)、「选项」淡出。
 */
function RightActionsPanel({
  archiveLabel,
  archived,
  complete = false,
  fullSwipeThreshold,
  onArchive,
  onOptions,
  secondaryLabel, snoozeAction, showSecondary,
  styles,
  testID,
  translation,
}: {
  archiveLabel: string;
  archived: boolean;
  complete?: boolean;
  fullSwipeThreshold: number;
  onArchive(event?: GestureResponderEvent): void;
  onOptions(): void;
  secondaryLabel: string;
  snoozeAction: boolean;
  showSecondary: boolean;
  styles: SwipeStyles;
  testID?: string;
  translation: SharedValue<number>;
}) {
  const { colors } = useTheme();
  const SecondaryIcon = snoozeAction ? Clock : Ellipsis;
  // 置顶 / 归档会让行移位:按下即提前挂上列表过渡,松手时直接执行。
  const prepareDisclosure = useDisclosurePrepare();
  const { t } = useTranslation();
  const StatusIcon = complete ? Check : archived ? ArchiveRestore : Archive;
  // 挂载时同步落初值,只在真正跨越阈值时启动 timing。若每个面板挂载都执行
  // withTiming(0),大项目从完整首帧切到窗口行时会留下仍在更新已卸载 Fabric tag
  // 的空动画,最终用 Reanimated 警告栈堵住 Android 主线程。
  const armedProgress = useSharedValue(0);
  useAnimatedReaction(
    () => -translation.value >= fullSwipeThreshold,
    (next, previous) => {
      if (previous === null) {
        armedProgress.value = next ? 1 : 0;
        return;
      }
      if (next !== previous) {
        armedProgress.value = withTiming(next ? 1 : 0, {
          duration: ARM_ANIMATION_MS,
        });
      }
    },
  );

  const optionsStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, -translation.value);
    const progress = Math.min(1, revealed / RIGHT_PANEL_WIDTH);
    return {
      // 错峰弹入(靠内的「选项」后现身);armed 时淡出让位给拉伸的「归档」。
      opacity:
        interpolate(progress, [0.3, 0.8], [0, 1], "clamp") *
        (1 - armedProgress.value),
      // overshoot(revealed > 面板宽)时跟着行边缘外扩,保持「贴着行」的间距不脱节。
      right: Math.max(
        BUTTON_GAP * 2 + BUTTON_SIZE,
        revealed - BUTTON_SIZE - BUTTON_GAP,
      ),
      transform: [
        { scale: interpolate(progress, [0.3, 1], [0.5, 1], "clamp") },
      ],
    };
  });
  const archiveStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, -translation.value);
    const progress = Math.min(1, revealed / RIGHT_PANEL_WIDTH);
    return {
      opacity: interpolate(progress, [0.08, 0.45], [0, 1], "clamp"),
      transform: [
        { scale: interpolate(progress, [0.08, 0.6], [0.5, 1], "clamp") },
      ],
      // 拉过面板宽度后跟着拉长,补满它与「选项」之间的空白(2026-11-20 用户要求:中间态不留空);
      // armed 时再铺满整个露出区(保留两侧 gap),盖过「选项」。
      width: stretchedActionWidth(revealed, armedProgress.value),
    };
  });
  // 文字只在越过全滑阈值(松手即生效)时出现;中间态的胶囊只有图标。
  const archiveLabelStyle = useAnimatedStyle(() => ({
    opacity: armedProgress.value,
  }));

  return (
    <View style={styles.rightShell}>
      {showSecondary && <Animated.View style={[styles.optionsButton, optionsStyle]}>
        <Pressable
          accessibilityLabel={secondaryLabel}
          accessibilityRole="button"
          onPress={onOptions}
          style={styles.actionPressable}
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
      <Animated.View style={[styles.archiveButton, archiveStyle]}>
        <Pressable
          accessibilityLabel={archiveLabel}
          accessibilityRole="button"
          onPress={onArchive}
          onPressIn={() => prepareDisclosure(true)}
          style={styles.actionPressable}
          testID={testID ? `${testID}.archiveAction` : undefined}
        >
          <Animated.View
            pointerEvents="none"
            style={[styles.trailingActionLabelWrap, archiveLabelStyle]}
          >
            <Text numberOfLines={1} style={styles.trailingActionLabel}>
              {archiveLabel}
            </Text>
          </Animated.View>
          <View style={styles.rightIconWrap}>
            <StatusIcon
              color={colors.swipeActionText}
              size={ICON_SIZE}
              strokeWidth={iconStroke.regular}
            />
          </View>
        </Pressable>
      </Animated.View>
    </View>
  );
}

type SwipeStyles = ReturnType<typeof makeStyles>;

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    pinShell: {
      // 定宽壳:库按内容布局宽度测 snap 位,壳宽即打开吸附宽度;伸缩按钮不参与测量。
      // overshoot 时按钮要伸出壳外(裁剪交给库的整行 wrapper),Android 需显式 visible。
      overflow: "visible",
      width: LEFT_PANEL_WIDTH,
    },
    leadingPinButton: {
      backgroundColor: colors.swipeActionPin,
      borderRadius: radius.pill,
      height: BUTTON_SIZE,
      marginTop: -BUTTON_SIZE / 2,
      overflow: "hidden",
      position: "absolute",
      top: "50%",
      width: BUTTON_SIZE,
    },
    readButton: {
      backgroundColor: colors.swipeActionRead,
      borderRadius: radius.pill,
      height: BUTTON_SIZE,
      marginTop: -BUTTON_SIZE / 2,
      overflow: "hidden",
      position: "absolute",
      left: BUTTON_GAP,
      top: "50%",
    },
    pinIconWrap: {
      // 图标钉在按钮尾缘(紧贴行内容边缘),按钮拉长成胶囊时图标跟着行走(iOS Mail 同款)。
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
      top: "50%",
      width: BUTTON_SIZE,
    },
    archiveButton: {
      backgroundColor: colors.swipeActionArchive,
      borderRadius: radius.pill,
      height: BUTTON_SIZE,
      marginTop: -BUTTON_SIZE / 2,
      overflow: "hidden",
      position: "absolute",
      right: BUTTON_GAP,
      top: "50%",
    },
    rightIconWrap: {
      // 图标钉在按钮首缘(紧贴行内容一侧):归档拉伸盖满时图标不跳中心,停在行边附近。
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
    // 胶囊文字:占满图标格以外的胶囊宽度,贴着图标一侧对齐;静置的正圆里宽度为 0。
    leadingActionLabelWrap: {
      bottom: 0,
      justifyContent: "center",
      left: spacing.lg,
      position: "absolute",
      right: BUTTON_SIZE - LABEL_ICON_OVERLAP,
      top: 0,
    },
    trailingActionLabelWrap: {
      bottom: 0,
      justifyContent: "center",
      left: BUTTON_SIZE - LABEL_ICON_OVERLAP,
      position: "absolute",
      right: spacing.lg,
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

export const SwipeableSessionRow = memo(SwipeableSessionRowInner);
