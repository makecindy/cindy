import { useWallpaper } from '@/theme/wallpaper';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import {
  FULL_SWIPE_DISARM_HYSTERESIS,
  fullSwipeDistance,
  nextFullSwipeArmed,
  useTaskRowSwipeWidth,
} from './useTaskRowSwipeWidth';
/**
 * SwipeableSessionRow —— 首页会话行的 iOS 式滑动操作包装。
 *
 * 交互契约(2026-07-07 与产品确认):
 *  - 右滑露出「置顶/取消置顶」和「已读」,全滑(clamp(160pt, 55% 行宽, 248pt))松手标为已读;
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
 * 实现要点(本地 ReanimatedSwipeable 与 Fabric 性能约束):
 *  - 面板 snap 宽度由 render*Actions 返回内容的布局宽度决定(组件用 marker 元素测量),
 *    因此外层「壳」必须定宽;会随拖动伸缩的按钮全部 position:'absolute',不参与测量;
 *  - friction / overshootFriction 保持默认 1:面板 1:1 跟手,overshoot 不衰减,
 *    全滑阈值才够得着(overshootFriction>1 时 translation 被压缩,永远到不了阈值);
 *  - 长滑伸缩全部只改 transform / opacity(三段式纯 GPU 胶囊 + 平移次按钮与图标文字),
 *    不逐帧写 width / left / right 布局属性,避免 120Hz Fabric ShadowTree 克隆与 Yoga 重排;
 *  - 全滑判定与松手退场(左滑归档/完成原地锁定 hold、取消归档/右滑已读直接回零 close)都在 UI 线程
 *    handleRelease 内同步完成,完全不启动向 ±148 回弹的 spring,杜绝「JS 读到已回弹位移导致全滑漏触发」
 *    与「先回弹再消失」;左滑越过面板宽(148pt)后才通过 useDisclosureHold 提前预热并保活列表过渡,既保证
 *    长滑松手直落、又不影响短滑展开按钮的零重渲染手感。
 */
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "@/components/AppText";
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

/** 圆形按钮直径(静置态是正圆,拖长后变胶囊;78 高的行内上下各留 11)。 */
const BUTTON_SIZE = 56;
/** 按钮与行边缘 / 屏幕边缘 / 相邻按钮的间距(iOS 26 的悬浮圆钮留白比色块时代更宽)。 */
const BUTTON_GAP = spacing.md;
/** 两侧面板都放两个按钮:gap + 圆 + gap + 圆 + gap。 */
const LEFT_PANEL_WIDTH = BUTTON_GAP * 3 + BUTTON_SIZE * 2;
const RIGHT_PANEL_WIDTH = BUTTON_GAP * 3 + BUTTON_SIZE * 2;
/** 「归档」按钮越过全滑阈值时扩展盖满右侧面板的过渡时长。 */
const ARM_ANIMATION_MS = 150;
/** 越过全滑阈值时的图标轻弹反馈(无触觉马达的 iPad 也能明确感知已进入松手触发态)。 */
const ARM_ICON_PULSE_SCALE = 1.12;
const ARM_ICON_PULSE_UP_MS = 75;
const ARM_ICON_PULSE_DOWN_MS = 115;
const ARM_ICON_PULSE_EASING = Easing.bezier(0.23, 1, 0.32, 1);
const ICON_SIZE = iconSize.swipeAction;
/** 拉长成胶囊后的文字与图标的间距:文字伸进图标格这么多(图标格 56、图标 23,两侧各空 16.5)。 */
const LABEL_ICON_OVERLAP = spacing.sm;

/**
 * 胶囊文字的定宽:扣掉 12pt 落锁回拉迟滞区后胶囊里图标格以外的可用宽度。文字随图标格平移(纯
 * transform,不触发逐帧 Yoga / 文本重排),保证在落锁后即使抬手微移也不截断或变淡,长文案省略。
 */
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
  const { rowWidth, fullSwipeThreshold, onRowLayout } = useTaskRowSwipeWidth();
  const holdDisclosure = useDisclosureHold();
  const rowSurface = wallpaper === 'none' || swipingRow === rowKey ? colors.surface : 'transparent';
  const surfaceStyle = useMemo(() => ({ backgroundColor: rowSurface }), [rowSurface]);

  const methodsRef = useRef<SwipeableMethods | null>(null);
  // Leave the pane edge's drag band to resizing (see usePaneEdgeInset).
  const edgeInset = usePaneEdgeInset();
  const hitSlop = useMemo(() => ({ right: -edgeInset }), [edgeInset]);
  // render*Actions 的回调参数是库内部的 translation SharedValue,渲染期存进 ref,
  // 供兼容兜底回调(handleWillOpen)同步读取当前位移做全滑判定并锁定提交状态。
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

  // Project child windowing reuses a small pool of native swipe rows. When a
  // slot starts representing another session, clear the previous gesture
  // position immediately so an open/partially-open row cannot follow the slot
  // onto the new session. The registry cleanup below separately retires the
  // previous session id.
  useEffect(() => {
    if (previousRowKeyRef.current === rowKey) return;
    releaseDisclosureHold();
    resetFullSwipeLock();
    methodsRef.current?.reset();
    // The child has already rendered this row's action callbacks. Keep its
    // SharedValue: reset() clears the position, not the SharedValue identity.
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

  // 行卸载(归档/删除后随数据消失、列表虚拟化回收)时注销并释放过渡保活;registry 内部只清
  // 「当前记录仍是自己」的条目,不会误伤已经接管的新行。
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

  const snoozeAction = !hideRightActions && inboxMode && session.status !== 'archived' && !!onSnooze;

  // RNGH rebuilds its serialized worklet graph when these JS callbacks change.
  // Row refreshes and rotation only update the action's committed inputs.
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
      dragActiveRef.current = true;
      const { registry, rowKey, session } = gestureInputs.current;
      if (wallpaper !== 'none') setSwipingRow(rowKey);
      // 不在 10pt 起拖时预热列表过渡(避免短滑展开按钮触发全列表重渲染);
      // 只有左滑拉过 148pt 面板宽进入全滑区间时,才由 onExtendPastPanel 挂上保活。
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

  // UI 线程已在 handleRelease 内同步完成全滑阈值判定与松手退场(左滑归档/完成原地锁定 hold,
  // 取消归档与右滑已读直接归零 close),这里直接执行业务动作并释放过渡保活,不依赖 JS 重读位移。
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

  // 普通展开到面板宽(未达全滑阈值)时释放过渡保活;同时保留对直接派发 onSwipeableWillOpen
  // 的兼容兜底(优先读取 UI 线程捕获的松手位移 releaseTranslation)。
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

  const { action: statusAction, label: statusLabel } = statusToggleAction(session.status);

  const renderRightActions = useCallback(
    (_progress: SharedValue<number>, translation: SharedValue<number>) => {
      translationRef.current = translation;
      return (
        <RightActionsPanel
          archiveLabel={completeAction ? t('devices.list.menu.inbox.complete') : statusLabel}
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
          showSecondary={!inboxMode || session.status !== 'archived'}
          styles={styles}
          testID={testID}
          translation={translation}
        />
      );
    },
    [
      statusAction,
      statusLabel,
      leftFullSwipeCommitted,
      fullSwipeThreshold,
      handleArchivePress,
      acquireDisclosureHold,
      handleOptionsPress,
      rowWidth,
      secondaryLabel, snoozeAction, inboxMode, session.status, completeAction, t,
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

/** 右滑双按钮:置顶可点按,已读在全滑阈值后展开(纯 transform / opacity 驱动)。 */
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
  // 置顶 / 归档会让行移位:按下即提前挂上列表过渡,松手时直接执行。
  const prepareDisclosure = useDisclosurePrepare();
  const handlePrepareDisclosure = useCallback(() => prepareDisclosure(true), [prepareDisclosure]);
  const PinIcon = pinned ? PinOff : Pin;
  const labelWidth = actionLabelWidth(rowWidth);
  const minLabelExtension = Math.max(0, labelWidth + spacing.lg - LABEL_ICON_OVERLAP);
  // 挂载时同步落初值,只在真正跨越阈值时启动 timing。若每个面板挂载都执行
  // withTiming(0),大项目从完整首帧切到窗口行时会留下仍在更新已卸载 Fabric tag
  // 的空动画,最终用 Reanimated 警告栈堵住 Android 主线程。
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
      // 错峰弹入(靠内的「置顶」后现身);armed 时淡出让位给拉伸的「已读」。
      opacity:
        interpolate(progress, [0.3, 0.8], [0, 1], "clamp") *
        (1 - armedProgress.value),
      // overshoot(revealed > 面板宽)时用 translateX 跟着行边缘外扩,不触发布局重排。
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
  // 三段式纯 GPU 胶囊(左端圆 + 中段矩形 + 右端圆):保持精确 28pt 半圆角且零布局属性更新。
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
  // 文字只在处于落锁态(松手必生效)且胶囊宽度足够容纳时出现;一旦回拉过迟滞区撤防立刻消失。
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
      <Animated.View style={[styles.readButton, readContainerStyle]}>
        <View pointerEvents="none" style={styles.readPillCap} />
        <Animated.View pointerEvents="none" style={[styles.readPillBody, readPillBodyStyle]} />
        <Animated.View pointerEvents="none" style={[styles.readPillCap, readTrailingCapStyle]} />
        <Animated.View style={[styles.actionPressableFrame, readContentStyle]}>
          <Pressable
            accessibilityLabel={readLabel}
            accessibilityRole="button"
            onPress={onRead}
            style={styles.actionPressable}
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

/**
 * 左滑露出的「选项 + 归档」浮块:定宽壳(148)决定 snap 位;两块绝对定位锚右缘,
 * 随露出进度错峰淡入(靠屏缘的「归档」先现身);overshoot 时「选项」跟着行边缘
 * 用 translateX 外扩保持贴行间距;越过全滑阈值「归档」150ms 拉伸盖满(纯 GPU 三段式胶囊,
 * 预告松手即归档)、「选项」淡出。
 */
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
  // 置顶 / 归档会让行移位:按下即提前挂上列表过渡,松手时直接执行。
  const prepareDisclosure = useDisclosurePrepare();
  const handlePrepareDisclosure = useCallback(() => prepareDisclosure(true), [prepareDisclosure]);
  const StatusIcon = complete ? Check : archived ? ArchiveRestore : Archive;
  const labelWidth = actionLabelWidth(rowWidth);
  const minLabelExtension = Math.max(0, labelWidth + spacing.lg - LABEL_ICON_OVERLAP);
  // 挂载时同步落初值,只在真正跨越阈值时启动 timing。若每个面板挂载都执行
  // withTiming(0),大项目从完整首帧切到窗口行时会留下仍在更新已卸载 Fabric tag
  // 的空动画,最终用 Reanimated 警告栈堵住 Android 主线程。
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
  // 已滑开的行再次向左拉过面板宽度,或先右滑再中途反向左滑时,也补齐列表过渡预热;
  // 留 4pt 迟滞避免面板停在 -148.0x 浮点误差处时再次左拉漏触发 false -> true 跳变。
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
      // 错峰弹入(靠内的「选项」后现身);armed 时淡出让位给拉伸的「归档」。
      opacity:
        interpolate(progress, [0.3, 0.8], [0, 1], "clamp") *
        (1 - armedProgress.value),
      // overshoot(revealed > 面板宽)时用 translateX 跟着行边缘外扩,不触发布局重排。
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
  // 三段式纯 GPU 胶囊(右端圆 + 中段矩形 + 左端圆):保持精确 28pt 半圆角且零布局属性更新。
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
  // 文字只在处于落锁态(松手必生效)且胶囊宽度足够容纳时出现;一旦回拉过迟滞区撤防立刻消失。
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
            style={styles.actionPressable}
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
    // 胶囊文字:贴着图标格一侧向胶囊另一端延伸(定宽见 actionLabelWidth,随图标格纯平移)。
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

export const SwipeableSessionRow = memo(SwipeableSessionRowInner);
