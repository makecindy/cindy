import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { fullSwipeDistance, useTaskRowSwipeWidth } from './useTaskRowSwipeWidth';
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
 * 实现要点(RNGH 经典 Swipeable 的测量机制决定的结构约束):
 *  - 面板 snap 宽度由 render*Actions 返回内容的布局宽度决定(库用 marker 元素测量),
 *    因此外层「壳」必须定宽;会随拖动伸缩的按钮全部 position:'absolute',不参与测量;
 *  - friction / overshootFriction 保持默认 1:面板 1:1 跟手,overshoot 不衰减,
 *    全滑阈值才够得着(overshootFriction>1 时 translation 被压缩,永远到不了阈值);
 *  - 全滑判定在 onSwipeableWillOpen 同步读取松手位移;不在手指按住时移除行,
 *    避免拆手势树。读取失败时才回退到 Animated listener 的最近值。
 */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Animated, Pressable, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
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
 * 胶囊文字的定宽:刚越过全滑阈值时胶囊里图标格以外的宽度(再留一段内边距)。文字随图标格一起
 * 平移(native driver 只能驱动 transform / opacity,不能跟着胶囊改宽度),所以按阈值时的宽度定死,
 * 保证文字一出现就整段落在胶囊内;放不下的长文案省略。
 */
function actionLabelWidth(rowWidth: number): number {
  return Math.max(
    0,
    fullSwipeDistance(rowWidth) - BUTTON_GAP * 2 - BUTTON_SIZE + LABEL_ICON_OVERLAP - spacing.lg,
  );
}
/**
 * 文字必须装得进当前胶囊。armedProgress 会用 150ms 淡出，快速回拖时不能单靠它；
 * 用原生动画图里的实际延伸量同步限制透明度，也覆盖尚未拉长到位的淡入阶段。
 */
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
  // The same task may appear in its project and in the fixed inbox at once.
  const instanceId = useId();
  const rowKey = `${instanceId}:${session.id}`;
  const pinnedAt = session.pinnedAt;
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { rowWidth, fullSwipeThreshold, onRowLayout } = useTaskRowSwipeWidth();
  const holdDisclosure = useDisclosureHold();

  const methodsRef = useRef<ClassicSwipeableMethods | null>(null);
  // Leave the pane edge's drag band to resizing (see usePaneEdgeInset).
  const edgeInset = usePaneEdgeInset();
  const hitSlop = useMemo(() => ({ right: -edgeInset }), [edgeInset]);
  // 经典 Swipeable 在调用 WillOpen 前会把松手位移写入 transX 的 JS Animated 图。
  // 保留该节点可同步读取真正的松手位置;listener 最近值只作 RN 内部读值不可用时的兜底。
  const translationRef = useRef<ReadableSwipeTranslation | null>(null);
  const latestTranslationRef = useRef(0);
  const armedRef = useRef(false);
  const armedProgress = useRef(new Animated.Value(0)).current;
  const disclosureReleaseRef = useRef<(() => void) | null>(null);
  const dragActiveRef = useRef(false);
  const previousRowKeyRef = useRef(rowKey);
  const previousStatusRef = useRef(session.status);
  const previousHideRightActionsRef = useRef(hideRightActions);
  const [mountedActionRowKey, setMountedActionRowKey] = useState<string | null>(null);
  const actionsMounted = mountedActionRowKey === rowKey;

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

  // 行卸载(归档/删除后随数据消失、列表虚拟化回收)时注销并释放过渡保活;registry 内部只清
  // 「当前记录仍是自己」的条目,不会误伤已经接管的新行。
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
    stopActionAnimation();
    // The fixed shells are measured on the initial row mount. Only the one active
    // row pays for both action trees, which also keeps direction reversal during
    // the same gesture from revealing an empty panel.
    // 不在刚起拖时预热列表过渡,只有左滑拉过 148pt 面板宽进入全滑区间时才在
    // handleTranslationValue 里挂上保活,避免短滑展开按钮触发全列表重渲染。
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
      // Native Animated implementations may decline synchronous reads. The listener value
      // remains a conservative fallback: missing a borderline full swipe is safer than
      // archiving after the user crossed the threshold and then deliberately dragged back.
    }
    return latestTranslationRef.current;
  }, []);

  // 经典 Swipeable 的 direction 表示露出的 action 面板:left = 右滑露出左面板,
  // right = 左滑露出右面板。
  const handleWillOpen = useCallback((direction: ClassicSwipeDirection) => {
    try {
      const releaseTranslation = readReleaseTranslation();
      if (direction === 'left') {
        if (releaseTranslation < fullSwipeThreshold) return;
        // 已读后收起滑动操作。
        close();
        onMarkRead(session);
        return;
      }
      if (hideRightActions) return;
      if (-releaseTranslation < fullSwipeThreshold) return;
      // 归档刻意不先关:乐观更新立即把行移出列表(卸载即收行);失败由页面层回滚 + Alert 收口。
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

  const statusToggle = statusToggleAction(session.status);

  const renderRightActions = useCallback(
    (_progress: SwipeTranslation, translation: SwipeTranslation) => {
      translationRef.current = translation as ReadableSwipeTranslation;
      return (
        <View style={styles.rightShell}>
          {actionsMounted ? (
            <RightActionsContent
              armedProgress={armedProgress}
              archiveLabel={completeAction ? t('devices.list.menu.inbox.complete') : statusToggle.label}
              complete={completeAction}
              archived={statusToggle.action === 'restore'}
              onArchive={handleArchivePress}
              onOptions={handleOptionsPress}
              secondaryLabel={secondaryLabel}
              snoozeAction={snoozeAction}
              showSecondary={!inboxMode || session.status !== 'archived'}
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
      secondaryLabel, snoozeAction, inboxMode, session.status, completeAction, t,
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
      childrenContainerStyle={{ backgroundColor: colors.surface }}
      containerStyle={{ backgroundColor: colors.surface }}
      onSwipeableClose={handleClose}
      onSwipeableCloseStartDrag={handleOpenStartDrag}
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

/** 右滑双按钮:置顶可点按,已读在全滑阈值后展开。 */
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
  // 置顶 / 归档会让行移位:按下即提前挂上列表过渡,松手时直接执行。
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
  // 拉过面板宽度后跟着「置顶」一起外扩(pinExtension),补满两者之间的空白(2026-11-20 用户要求:
  // 中间态不留空);armed 时再盖过「置顶」铺满整个露出区。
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
          style={styles.actionPressable}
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
          {/* 文字只在越过全滑阈值(松手即生效)时出现,跟着图标格平移;中间态的胶囊只有图标。 */}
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
            style={styles.actionPressable}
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

/**
 * 左滑露出的「选项 + 归档」浮块:定宽壳决定 snap 位;两块绝对定位锚右缘。
 * overshoot 时「选项」跟着行边缘外扩;越过全滑阈值后「归档」用 transform
 * 拉伸盖满露出区。所有跟手属性均可由 RN Animated native driver 执行。
 */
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
  // 置顶 / 归档会让行移位:按下即提前挂上列表过渡,松手时直接执行。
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
  // 拉过面板宽度后跟着「选项」一起外扩(optionsExtension),补满两者之间的空白(2026-11-20 用户要求:
  // 中间态不留空);armed 时再盖过「选项」铺满整个露出区。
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
          style={styles.actionPressable}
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
          {/* 文字只在越过全滑阈值(松手即生效)时出现,跟着图标格平移;中间态的胶囊只有图标。 */}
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
            style={styles.actionPressable}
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

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  pinShell: {
    // 定宽壳:库按内容布局宽度测 snap 位,壳宽即打开吸附宽度;伸缩按钮不参与测量。
    // overshoot 时按钮要伸出壳外(裁剪交给库的整行 wrapper),Android 需显式 visible。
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
  // 胶囊文字:贴着图标格一侧,向胶囊另一端延伸(定宽见 actionLabelWidth)。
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
