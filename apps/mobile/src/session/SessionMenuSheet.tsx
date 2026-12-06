import { useRemoteProjectAliases } from './remoteProjectAliases';
import { ProjectSettingsSheet } from "./ProjectSettingsSheet";
import { resolveProjectNotificationsMuted } from "@cindy/maker-shared/project-alias-sync";
import { sessionProjectDirectory } from "@cindy/maker-shared/worktree-paths";
import {
  sessionAllowsProjectMove,
  useSessionProjectMoveSheet,
} from "./SessionProjectMoveSheet";
import { SessionPrLinks } from "./SessionPrLinks";
import { SessionMenuPrLinks } from "./SessionMenuPrLinks";
import { CodexResetAutoUseControl } from "./CodexResetAutoUseControl";
import { TaskTagLabels, TaskTagsPanel } from "./TaskTags";
import { TaskTagsSheet, useTaskTagsSheet } from "./TaskTagsSheet";
import type { OpenAiAccountProvider } from "./sessionControls";
import { formatQuotaResetCountdown } from "./sessionUsagePresentation";
/**
 * SessionMenuSheet —— 会话右上角「…」菜单浮窗(取代旧三 tab 的会话设置面板)。
 *
 * 形态对齐「+ 号」Context 面板 / 模型浮窗:SheetModal 外壳(背板淡入淡出 + 面板滑入
 * 滑出)+ SheetSurface(把手
 * half/full/下拉 dismiss),**单 Modal 双 Surface 叠层**:一级 = 详情头部(状态 chip /
 * 元信息)+ 任务信息摘要卡入口 + 操作列表(重命名 / 复制链接 / 置顶 / 归档 / 删除);
 * 二级 = 任务信息(用量 / 工作目录 / 附加引用目录),translateY 滑入,返回键 /
 * backdrop 先回一级再关浮窗(settleSessionMenuBack)。刻意不用嵌套 Modal,原因同
 * ModelPickerSheet 头注释(iOS 同级双 Modal 不显示、Android 返回键派发不可控)。
 *
 * 交互取舍(2026-07-06 与产品确认的重设计):重命名 = 一级内原地编辑(输入框替换头部,
 * 编辑期隐藏操作列表);删除 = 系统 Alert 确认(取代旧「点两次」按钮);复制只保留对话深链,
 * 旧面板的 XDT ID / Agent ID 复制按产品决策整体移除(调试向信息不再进手机端 UI);
 * 附加引用目录从 textarea 草稿改为列表 + 移除 + 浏览添加,每次增删立即写穿被控端。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Archive,
  ArchiveRestore,
  CirclePause,
  Copy,
  Folder,
  Link2,
  List,
  LogOut,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  MessageSquarePlus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react-native';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Easing,
  Pressable,
  Platform,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton, MainWindowActionGroup } from '@/components/MobilePrimitives';
import type { MobileMakerTransport, RemoteDirectoryEntry } from '@/device-link/mobileMakerTransport';
import type { CodexResetAutoUseSettings, MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { isSharedTaskPeer } from '@cindy/device-link';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import { writeClipboardText } from '@/session/messageActions';
import { normalizeExtraDirs } from '@/session/newSession';
import { pluginEngineModelName, usePluginEngineFor } from '@/session/pluginEngines';
import {
  nextCodexBucketStaleAtMs,
  resolveCodexBucketTable,
  selectCodexUsageForModel,
} from '@cindy/maker-shared/codex-usage-buckets';
import {
  summarizeAccountRateLimits,
  summarizeCodexRateLimitReset,
  summarizeContextUsage,
} from '@/session/sessionControls';
import {
  useSessionMenuUsage,
  type SessionMenuAccountReader,
  type SessionMenuUsageReader,
} from '@/session/useSessionMenuUsage';
import { useSessionMenuContextUsage } from '@/session/useSessionMenuContextUsage';
import { SessionUsageSummary } from '@/session/SessionUsageSummary';
import { useSessionMixedBalance } from '@/session/useSessionMixedBalance';
import {
  addSessionExtraDir,
  aiRenameFailureText,
  buildSessionInfoWorkspace,
  buildSessionMenuActions,
  buildSessionMenuHeader,
  removeSessionExtraDir,
  sessionInfoShowsExtraDirs,
  sessionMenuAllowsRename,
  sessionMenuCopyLink,
  settleSessionMenuBack,
  type SessionMenuAction,
  type SessionMenuView,
} from '@/session/sessionMenu';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { useQuestionFilterPreference, setQuestionFilterPreference } from "./questionFilterPreference";
import { MyQuestionsList, MyQuestionsCount, type MyQuestionsMenu } from "./MyQuestionsList";
import { SessionDetailsNative, SessionDetailsNativeActions } from './SessionDetailsNative';
import type { RemoteSession } from '@/session/types';
import { iconSize, iconStroke, monoFont, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, motionDuration, motionEasing, radius, spacing, typeScale } from '@/theme/tokens';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';

/** 复制反馈(行内文案临时替换)展示时长。 */
const COPY_FEEDBACK_MS = 1500;

export interface SessionExtraDirBrowserState {
  entries: RemoteDirectoryEntry[];
  error: string | null;
  loading: boolean;
  open: boolean;
  parent: string | null;
  path: string;
}

export interface SessionMenuWorkerActions {
  /** 非空闲 Worker 可置为空闲(停止当前轮次或清除完成/出错态，保留对话记录)。 */
  onIdle?: (onConfirmed: () => void) => void;
  /**
   * 查不到自身记录时为 undefined。确认弹窗在详情面板仍展开时弹出(iOS 原生 sheet 正在收起时
   * 弹 Alert 会丢),确认后由 onConfirmed 收起面板。
   */
  onArchive?: (onConfirmed: () => void) => void;
}

/** One entry of the menu's 「打开」 section, in the order of the task page header. */
export interface SessionMenuOpenEntry {
  id: string;
  label: string;
  icon: MenuIcon;
  disabled?: boolean;
  onPress(): void;
}

export interface SessionMenuSheetProps {
  /** 「打开」分区:远程桌面、电脑侧边栏里手机能打开的入口(如模拟器)与文件。 */
  openEntries?: SessionMenuOpenEntry[];
  tagDeviceId?: string;
  providerName?: string;
  /** 当前模型在模型目录里的用户可读展示名(用量卡显示;缺席时卡片自行兜底)。 */
  modelLabel?: string | null;
  messageOnly?: boolean;
  onOpenSearch?: () => void;
  myQuestions?: MyQuestionsMenu;
  onOpenSideChats?: () => void;
  /** 关闭当前未提升的侧边追问（含本地未落库草稿）；确认弹窗在面板仍展开时弹出，确认后由 onConfirmed 收起面板。 */
  onCloseSideChat?: (onConfirmed: () => void) => void;
  sideChatClosing?: boolean;
  accountProvider?: OpenAiAccountProvider;
  usageReader: SessionMenuUsageReader & Pick<MobileMakerTransport, 'getContextUsage'>;
  /**
   * 账号余量从哪台电脑读(远程 Agent 时是 Agent 所在那台,见 sessionUsageAccount)。缺省 = usageReader
   * (被控电脑);null = 读不到那份账号,只显示任务价值。
   */
  accountUsageReader?: SessionMenuAccountReader | null;
  visible: boolean;
  /** 打开时落在哪个视图(header 用量入口可直达 info)。 */
  initialView: SessionMenuView;
  session: RemoteSession;
  busy: boolean;
  onContextError(error: string | null): void;
  /**
   * 账号级限额快照(被控端 `maker:usage:account` 原始返回,unknown 防御解析)。
   * 父级只对 Codex 会话传数据;null = 不显示「账号限额」区(通道不支持 / 拉取失败 /
   * 非订阅形态都静默降级,不占位不显示 loading)。
   */
  accountUsage: unknown;
  /** app-server 权威额度/reset credit 快照;老被控端不支持时为 null。 */
  codexRateLimits: MobileCodexRateLimitsResult | null;
  codexResetBusy: boolean;
  onResetCodexRateLimits(): void;
  onSaveCodexResetAutoUse?: (patch: Partial<CodexResetAutoUseSettings> | null) => Promise<void>;
  onRefreshAccountUsage(): void;
  extraDirBrowser?: SessionExtraDirBrowserState | null;
  onLoadExtraDirPath(path: string): void;
  onToggleExtraDirBrowser(): void;
  onSetExtraDirs(dirs: string[]): void;
  onRename(title: string): void;
  /** 自动起名:被控端按会话素材重新生成标题(不落库);成功后由本组件走 onRename 提交。 */
  onRegenerateTitle(): Promise<{ title: string | null }>;
  /** 打开工作目录(复用文件浏览页);调用方负责关 sheet 并跳转。 */
  onOpenWorkspace(): void;
  onOpenSharing?: () => void;
  onLeaveSharing?: () => void;
  /**
   * 协同 Worker 任务的专属操作。Worker 任务的详情只保留与 Worker 相关的入口(返回 Lead、
   * 设为焦点、归档 Worker),不出现共享、重命名、置顶、标签、搜索、打开目录等普通任务功能。
   */
  worker?: SessionMenuWorkerActions;
  leavingSharing?: boolean;
  onTogglePinned(): void;
  /** 由调用方在列表预览事务内等待确认，再提交归档。 */
  onArchive(prepare: (isCurrent: () => boolean) => Promise<boolean>): void;
  /** 菜单收起后执行归档确认(如绑定了自动化);返回 false 时留在当前任务、不归档。 */
  confirmArchive?: (isCurrent: () => boolean) => Promise<boolean>;
  onRestore(): void;
  onDelete(): void;
  onClose(): void;
  onClosed?: () => void;
  keyboardAvoidingBehavior: 'height' | 'padding' | undefined;
}

export function SessionMenuSheet({
  openEntries,
  tagDeviceId,
  providerName,
  modelLabel,
  messageOnly = false,
  onOpenSearch,
  myQuestions,
  onOpenSideChats,
  onCloseSideChat,
  sideChatClosing = false,
  usageReader,
  accountUsageReader = usageReader,
  accountProvider,
  visible,
  initialView,
  session,
  busy,
  onContextError,
  accountUsage,
  codexRateLimits,
  codexResetBusy,
  onResetCodexRateLimits,
  onSaveCodexResetAutoUse,
  onRefreshAccountUsage,
  extraDirBrowser,
  onLoadExtraDirPath,
  onToggleExtraDirBrowser,
  onSetExtraDirs,
  onRename,
  onRegenerateTitle,
  onOpenWorkspace,
  onOpenSharing,
  onLeaveSharing,
  worker,
  leavingSharing = false,
  onTogglePinned,
  onArchive,
  confirmArchive,
  onRestore,
  onDelete,
  onClose,
  onClosed,
  keyboardAvoidingBehavior,
}: SessionMenuSheetProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const projectMove = useSessionProjectMoveSheet();
  const pendingProjectSettings = useRef(false);
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);
  const pendingArchiveRef = useRef<(() => void) | null>(null);
  const handleClosed = useCallback(() => {
    const archive = pendingArchiveRef.current;
    pendingArchiveRef.current = null;
    onClosed?.();
    projectMove.parentClosed();
    if (pendingProjectSettings.current) {
      pendingProjectSettings.current = false;
      setProjectSettingsOpen(true);
    }
    archive?.();
  }, [onClosed, projectMove.parentClosed]);
  const pluginEngine = usePluginEngineFor(
    session.deviceLinkDeviceId,
    session.agentKind === 'acp' ? session.providerId : null,
    session.agentKind === 'acp' ? session.agentDeviceId : null,
  );
  const effectiveProviderName = providerName?.trim() || pluginEngine?.name;
  const effectiveModelLabel = modelLabel ?? pluginEngineModelName(pluginEngine, session.model) ?? null;
  const menuUsage = useSessionMenuUsage(
    session,
    usageReader,
    visible && !messageOnly,
    codexRateLimits,
    accountProvider,
    accountUsageReader,
    effectiveModelLabel,
  );
  // 任务选的是路由或有几个账号的供应商时，用量写它一共剩多少(与模型选择器同一份算法)。
  const mixedBalance = useSessionMixedBalance(session, visible && !messageOnly, {
    remoteProvider: (provider) => t('models.unified.remoteProvider', { provider, device: t('models.modelGroups.anotherDevice') }),
    account: (index) => t('models.unified.accountFallback', { index }),
  });
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();

  // 'rename' 只是打开位置(落在一级菜单的重命名编辑态),视图本身仍是 menu / info 两级。
  const [currentQuestionIds, setCurrentQuestionIds] = useState<{ all?: string; mine?: string }>({});
  const preferMine = useQuestionFilterPreference();
  const [view, setView] = useState<SessionMenuView>(initialView === 'info' ? 'info' : 'menu');
  const [opening, setOpening] = useState({ visible, initialView });
  // Reset before effects: reopening the primary menu must not inspect the old info view.
  if (opening.visible !== visible || opening.initialView !== initialView) {
    setOpening({ visible, initialView });
    if (visible) setView(initialView === 'info' ? 'info' : 'menu');
  }
  const { contextUsage, contextLoading, refresh: onRefreshContextUsage } = useSessionMenuContextUsage(
    session, usageReader, visible && !messageOnly && view === 'info', onContextError,
  );
  const [primarySnap, setPrimarySnap] = useState<ContextSheetSnap>('half');
  const [secondarySnap, setSecondarySnap] = useState<ContextSheetSnap>('half');
  const [renaming, setRenaming] = useState(false);
  // 双击标题直达的重命名:确定 / 取消后直接收起菜单,不退回一级菜单。
  const [renameOnly, setRenameOnly] = useState(false);
  const renameAllowed = sessionMenuAllowsRename(session, messageOnly);
  const [renameGenerating, setRenameGenerating] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  // 重命名输入框的预填值:哨兵先过投影,输入框里不能出现内部哨兵 "New Maker"
  // (与桌面 SessionContentHeader 的预填同款)。用户不改直接确定时由 submitRename
  // 的「没改就不落库」判据挡住,详见那里的注释。
  const renamePrefill = projectDraftSessionTitle(session.title, t('session.menu.unnamedTitle'));
  const [titleDraft, setTitleDraft] = useState(renamePrefill);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [extraDirsNotice, setExtraDirsNotice] = useState<string | null>(null);
  // 编辑轮次号:提交 / 取消 / 关闭都会 +1,自动起名的迟到结果据此丢弃(手动操作优先,
  // 与桌面 SessionRenameInput 的 mountedRef 守卫同语义)。
  const renameSeqRef = useRef(0);
  // 二级 Surface 滑入/滑出动画(0 = 就位;windowHeight = 屏下)。动画期间锁交互防连点。
  const secondaryTranslate = useRef(new Animated.Value(windowHeight)).current;
  // 只有明确 === false 才播二级滑入/滑出(null / true 直接就位)。
  const animateSecondary = useReduceMotionEnabled() === false;
  const secondaryAnimatingRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const heights = useMemo(
    () => computeContextSheetSnapHeights({ safeAreaTopInset: insets.top, screenHeight: windowHeight }),
    [insets.top, windowHeight],
  );

  // 最新窗口高度走 ref:下面的重置 effect 刻意不依赖 windowHeight——设备旋转或
  // Android adjustResize 软键盘弹起都会改变 useWindowDimensions().height,若进依赖
  // 会在浮窗开着时整段重跑 reset(info 被瞬时拉回 menu、重命名编辑态被踢掉,违反
  // 规则 7 的无跳变要求;重命名 autoFocus 弹键盘 → 高度变化 → 立即退出编辑,主路径
  // 在 Android 上直接不可用)。
  const windowHeightRef = useRef(windowHeight);
  useEffect(() => {
    windowHeightRef.current = windowHeight;
  }, [windowHeight]);

  // 每次重新打开重置(视图落 initialView、snap 回 half、退出编辑、清反馈)。
  // 依赖只挂 visible/initialView(secondaryTranslate 是稳定 ref 值):窗口尺寸变化
  // 不触发重置,见上方 windowHeightRef 注释。
  useEffect(() => {
    if (!visible) return;
    setPrimarySnap('half');
    setSecondarySnap('half');
    renameSeqRef.current += 1;
    const startRenaming = initialView === 'rename' && renameAllowed && !busy;
    setRenaming(startRenaming);
    setRenameOnly(startRenaming);
    if (startRenaming) setTitleDraft(renamePrefill);
    setRenameGenerating(false);
    setRenameError(null);
    setCopiedKey(null);
    setExtraDirsNotice(null);
    secondaryAnimatingRef.current = false;
    secondaryTranslate.setValue(initialView === 'info' ? 0 : windowHeightRef.current);
    // 只在打开时决定落点;打开期间 busy / 标题变化不重跑整段重置。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, initialView, secondaryTranslate]);

  // 会话切换 / 远端改名后同步标题草稿,并退出编辑态。首次挂载跳过:浮窗由
  // MountOnFirstOpen 首开即挂载,此时上面的打开重置可能刚进入重命名编辑态。
  const renameSourceRef = useRef({ id: session.id, prefill: renamePrefill });
  useEffect(() => {
    const source = renameSourceRef.current;
    if (source.id === session.id && source.prefill === renamePrefill) return;
    renameSourceRef.current = { id: session.id, prefill: renamePrefill };
    renameSeqRef.current += 1;
    setTitleDraft(renamePrefill);
    setRenaming(false);
    setRenameOnly(false);
    setRenameGenerating(false);
    setRenameError(null);
  }, [session.id, renamePrefill]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  // 账号限额拉取:每次进入 info 视图都拉(被控端通道 cached-first,重复拉便宜且
  // 能带回后台刷新的新快照,不做「有数据就短路」——否则打开期间数据永不更新);
  // session.id 进依赖:面板开着原地切会话时父组件会清空快照,必须跟着重新拉取
  // (review #938 P1/P2)。失败静默,区块不渲染。
  useEffect(() => {
    if (!visible || view !== 'info') return;
    onRefreshAccountUsage();
  }, [visible, view, session.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const openInfo = useCallback(() => {
    if (secondaryAnimatingRef.current || view === 'info') return;
    secondaryAnimatingRef.current = true;
    setSecondarySnap('half');
    setView('info');
    // 二级 Surface 滑入 = 重浮层入场档;减弱动态效果(或偏好未查到)时直接就位。
    if (!animateSecondary) {
      secondaryTranslate.setValue(0);
      secondaryAnimatingRef.current = false;
      return;
    }
    secondaryTranslate.setValue(windowHeight);
    Animated.timing(secondaryTranslate, {
      duration: motionDuration.enter,
      easing: Easing.bezier(...motionEasing.out),
      toValue: 0,
      useNativeDriver: true,
    }).start(() => {
      secondaryAnimatingRef.current = false;
    });
  }, [animateSecondary, secondaryTranslate, view, windowHeight]);

  const backToMenu = useCallback(() => {
    if (secondaryAnimatingRef.current) return;
    secondaryAnimatingRef.current = true;
    if (!animateSecondary) {
      secondaryTranslate.setValue(windowHeight);
      secondaryAnimatingRef.current = false;
      setView('menu');
      return;
    }
    Animated.timing(secondaryTranslate, {
      duration: motionDuration.exit,
      easing: Easing.bezier(...motionEasing.in),
      toValue: windowHeight,
      useNativeDriver: true,
    }).start(() => {
      secondaryAnimatingRef.current = false;
      setView('menu');
    });
  }, [animateSecondary, secondaryTranslate, windowHeight]);

  // Android 返回键 / iOS 关闭手势:两段式(info 先回 menu,menu 才关浮窗)。
  const handleRequestClose = useCallback(() => {
    if (settleSessionMenuBack(view).close) {
      onClose();
      return;
    }
    if (view === 'questions') setView('menu');
    else backToMenu();
  }, [view, onClose, backToMenu]);

  const markCopied = useCallback((key: string) => {
    setCopiedKey(key);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedKey(null), COPY_FEEDBACK_MS);
  }, []);

  const copyValue = useCallback((key: string, value: string) => {
    void writeClipboardText(value)
      .then(() => markCopied(key))
      .catch(() => markCopied(`${key}:error`));
  }, [markCopied]);

  /** 复制按钮 / 行的反馈文案:成功「已复制」、失败「复制失败」,1.5s 后还原。 */
  const copyLabel = useCallback((base: string, key: string, copiedText = t('session.menu.copied')) => {
    if (copiedKey === key) return copiedText;
    if (copiedKey === `${key}:error`) return t('session.menu.copyFailed');
    return base;
  }, [copiedKey, t]);

  const header = buildSessionMenuHeader(session, pluginEngine?.name);
  const actions = buildSessionMenuActions({
    archived: session.status === 'archived',
    pinned: !!session.pinnedAt,
    busy,
    writeDisabled: busy,
  });

  const submitRename = useCallback(() => {
    renameSeqRef.current += 1;
    const next = titleDraft.trim();
    setRenaming(false);
    setRenameGenerating(false);
    setRenameError(null);
    if (renameOnly) onClose();
    // 「没改就不落库」要同时比原始标题**和**预填的投影值:未起名会话预填的是本地化
    // 兜底文案,只比原始标题会把这个文案写进 DB,哨兵被毁 → 自动起名永久跳过该会话。
    if (!next || next === session.title || next === renamePrefill) {
      setTitleDraft(renamePrefill);
      return;
    }
    onRename(next);
  }, [onClose, onRename, renameOnly, renamePrefill, session.title, titleDraft]);

  const cancelRename = useCallback(() => {
    renameSeqRef.current += 1;
    setRenaming(false);
    setRenameGenerating(false);
    setRenameError(null);
    setTitleDraft(renamePrefill);
    if (renameOnly) onClose();
  }, [onClose, renameOnly, renamePrefill]);

  // 自动起名:生成结果只回填输入框,停留在编辑态等用户按「确定」提交(2026-07-06
  // 产品确认,与桌面「生成即提交」刻意不同);生成期间用户手动提交 / 取消 →
  // 轮次号变化,迟到结果丢弃。
  const handleAiRename = useCallback(async () => {
    if (renameGenerating) return;
    const seq = renameSeqRef.current;
    setRenameGenerating(true);
    setRenameError(null);
    try {
      const { title } = await onRegenerateTitle();
      if (renameSeqRef.current !== seq) return;
      const trimmed = title?.trim();
      if (trimmed) {
        setTitleDraft(trimmed);
      } else {
        setRenameError(t('session.menu.aiRenameFailed'));
      }
    } catch (err) {
      if (renameSeqRef.current !== seq) return;
      setRenameError(aiRenameFailureText(err));
    }
    setRenameGenerating(false);
  }, [onRegenerateTitle, renameGenerating, t]);

  // 删除确认后先关 sheet 再发删除(会话删除后本页会整体退出,不留悬空 overlay)。
  const confirmDelete = useCallback(() => {
    Alert.alert(t('session.menu.deleteConfirmTitle'), t('session.menu.deleteConfirmBody'), [
      { style: 'cancel', text: t('session.common.cancel') },
      {
        onPress: () => {
          onClose();
          onDelete();
        },
        style: 'destructive',
        text: t('session.common.delete'),
      },
    ]);
  }, [onClose, onDelete, t]);

  // 置顶 / 归档执行即收起菜单(手机菜单惯例);复制链接留在菜单展示「已复制」反馈,
  // 重命名进入原地编辑态。
  const handleAction = useCallback((action: SessionMenuAction) => {
    if (action.disabled) return;
    switch (action.id) {
      case 'rename':
        setTitleDraft(renamePrefill);
        setRenameError(null);
        setRenaming(true);
        return;
      case 'copyLink':
        copyValue('copyLink', sessionMenuCopyLink(session));
        return;
      case 'pin':
        onTogglePinned();
        onClose();
        return;
      case 'archive':
        if (session.status === 'archived') {
          onRestore();
          onClose();
          return;
        }
        // 先响应点击收起菜单，关闭动画结束后再查询/弹确认，避免原生 Modal 吞掉 Alert。
        pendingArchiveRef.current = () => onArchive(confirmArchive ?? (async () => true));
        onClose();
        return;
      case 'delete':
        confirmDelete();
        return;
      default:
        return;
    }
  }, [confirmArchive, confirmDelete, copyValue, onArchive, onClose, onRestore, onTogglePinned, renamePrefill, session]);

  const currentExtraDirs = normalizeExtraDirs(session.extraDirs ?? undefined);
  const addExtraDir = useCallback((path: string) => {
    const next = addSessionExtraDir(session.extraDirs, path);
    if (!next.changed) {
      setExtraDirsNotice(t('session.menu.dirAlreadyAdded'));
      return;
    }
    setExtraDirsNotice(null);
    onSetExtraDirs(next.dirs);
  }, [onSetExtraDirs, session.extraDirs, t]);
  const removeExtraDir = useCallback((path: string) => {
    setExtraDirsNotice(null);
    onSetExtraDirs(removeSessionExtraDir(session.extraDirs, path));
  }, [onSetExtraDirs, session.extraDirs]);

  const usage = summarizeContextUsage(contextUsage, mobilePresentationLocalizer);
  // 账号限额行:窗口构成完全跟随被控端上游接口返回(不假设 5h/周),解析不出内容 → null 不渲染。
  // 陈旧判定依赖当前时间: 重开面板要重算, 面板长开跨过失效时刻也要重算
  // (与 desktop 的定时重选同口径; review 反馈)。
  const [quotaStaleTick, setQuotaStaleTick] = useState(0);
  const quotaBucketTables = useMemo(() => ({
    byLimitId: codexRateLimits?.rateLimitsByLimitId,
    appServerBuckets: (accountUsage as { appServerBuckets?: unknown } | null)?.appServerBuckets,
  }), [accountUsage, codexRateLimits]);
  useEffect(() => {
    if (!visible) return undefined;
    const now = Date.now();
    // 与选桶共用同一套桶表解析(空表也要回退, 不能用 ?? —— review 反馈)。
    const staleAt = nextCodexBucketStaleAtMs(resolveCodexBucketTable(quotaBucketTables), now);
    if (staleAt === null) return undefined;
    const timer = setTimeout(
      () => setQuotaStaleTick((tick) => tick + 1),
      Math.min(Math.max(staleAt - now, 0) + 1_000, 6 * 60 * 60 * 1000),
    );
    return () => clearTimeout(timer);
  }, [visible, quotaBucketTables, quotaStaleTick]);

  // Countdown labels move with the clock while the sheet is open; the card refreshes
  // on the same 30s cadence through its usage polling.
  const [countdownTick, setCountdownTick] = useState(0);
  useEffect(() => {
    if (!visible) return undefined;
    const timer = setInterval(() => setCountdownTick((tick) => tick + 1), 30_000);
    return () => clearInterval(timer);
  }, [visible]);

  const accountLimits = useMemo(() => {
    const now = Date.now();
    // 账号可能同时有主配额桶与模型专属促销桶(如 GPT-5.3-Codex-Spark), 上游每次
    // 只报一个桶 —— 必须按**本会话模型**选桶, 否则会显示别的模型的额度
    // (desktop 同源问题见 useAccountUsage.matchCodexBucketForModel)。
    const scoped = selectCodexUsageForModel({
      fallback: accountUsage,
      byLimitId: quotaBucketTables.byLimitId,
      appServerBuckets: quotaBucketTables.appServerBuckets,
      modelId: session.model,
      nowMs: now,
    });
    return summarizeAccountRateLimits(scoped, now, mobilePresentationLocalizer, (resetsAt, windowMinutes) =>
      formatQuotaResetCountdown(resetsAt, now, t, windowMinutes),
    );
    // visible / quotaStaleTick / countdownTick 进依赖: 重开、到点失效与倒计时推进都按当前时间重算。
  }, [accountUsage, i18nInstance.language, quotaBucketTables, session.model, visible, quotaStaleTick, countdownTick, t]);
  const resetSummary = useMemo(
    () => summarizeCodexRateLimitReset(codexRateLimits, Date.now(), mobilePresentationLocalizer),
    [codexRateLimits, i18nInstance.language],
  );
  const workspace = buildSessionInfoWorkspace(session);
  const sharedGuest = isSharedTaskPeer(session.deviceLinkDeviceId ?? '');
  // 协同 Worker 任务:只保留与 Worker 相关的入口(见 SessionMenuWorkerActions)。
  const workerMode = !messageOnly && session.orcaRole === "worker";
  const projectDirectory =
    session.workspaceKind === "project"
      ? sessionProjectDirectory(session)
      : null;
  const projectInfo = useRemoteProjectAliases().get(tagDeviceId ?? "");
  const projectHostKeyForMute = projectDirectory
    ? session.remoteHostId
      ? `remote:${encodeURIComponent(session.remoteHostId)}:${projectDirectory}`
      : `local:${projectDirectory}`
    : null;
  const projectNotificationsMuted = resolveProjectNotificationsMuted(
    projectInfo,
    projectHostKeyForMute,
  );
  const projectSettingsAvailable =
    (projectInfo?.settingsVersion ?? 0) >= 6 &&
    !!projectDirectory &&
    !!tagDeviceId &&
    !sharedGuest &&
    !workerMode &&
    !messageOnly;
  const showExtraDirs =
    !sharedGuest && !workerMode && sessionInfoShowsExtraDirs(session);

  // 协同 Worker 的生命周期只能经所属 Lead 的协同面板(归档 Worker / 结束协同)走 Orca 服务;
  // 通用归档 / 删除会绕过团队状态与焦点收尾。桌面同样不给 Worker 这两个入口。
  const lifecycleHidden = sharedGuest || session.orcaRole === 'worker';
  // 未提升的侧边追问提供专门的「关闭侧边追问」入口（与桌面关闭标签同协议）；
  // 通用「归档」不会将其从主任务追问列表移除，仅对历史已归档追问保留「取消归档」。
  const sideChatCloseMode = !messageOnly
    && !lifecycleHidden
    && session.source === 'side-chat'
    && !session.sideChatPromoted
    && !!onCloseSideChat;
  const mainActions = messageOnly ? [] : actions.filter((action) => sharedGuest ? action.id === 'copyLink' : action.id !== 'delete' && action.id !== 'archive');
  const listedActions = workerMode ? [] : mainActions;
  const deleteAction = messageOnly ? undefined : lifecycleHidden || sideChatCloseMode ? undefined : actions.find((action) => action.id === 'delete');

  const confirmCodexReset = useCallback(() => {
    if (!resetSummary?.canReset || codexResetBusy) return;
    const account = [
      codexRateLimits?.account.email,
      codexRateLimits?.account.accountId,
      codexRateLimits?.account.planType,
    ].filter(Boolean).join(' · ');
    Alert.alert(
      t('session.menu.resetCodexTitle'),
      t('session.menu.resetCodexBody', { account: account || t('session.menu.currentCodexAccount') }),
      [
        { text: t('session.common.cancel'), style: 'cancel' },
        { text: t('session.menu.resetConsumeOnce'), onPress: onResetCodexRateLimits },
      ],
    );
  }, [codexRateLimits, codexResetBusy, onResetCodexRateLimits, resetSummary, t]);

  const tagsSheet = useTaskTagsSheet(visible, handleClosed);
  const ownQuestions = useMemo(() => myQuestions?.questions.filter(question => question.isOwn) ?? [], [myQuestions?.questions]);
  const questionsVisible = ownQuestions.length > 0 && session.orcaRole !== 'worker';
  const mixedQuestions = questionsVisible && ownQuestions.length !== myQuestions?.questions.length;
  const filteredQuestions = mixedQuestions && preferMine;
  const visibleQuestions = filteredQuestions ? ownQuestions : myQuestions?.questions ?? [];
  const showingQuestions = view === 'questions' && !!myQuestions;
  const questionTitle = t('session.questions.title');
  const questionHeader = showingQuestions ? <MyQuestionsCount count={visibleQuestions.length} mixed={mixedQuestions} filtered={filteredQuestions} onChange={setQuestionFilterPreference} /> : undefined;
  const questionList = showingQuestions ? (scrollProps: Parameters<typeof MyQuestionsList>[0]['scrollProps']) => <MyQuestionsList key={filteredQuestions ? "mine" : "all"} model={{ ...myQuestions!, questions: visibleQuestions }} currentId={filteredQuestions ? currentQuestionIds.mine : currentQuestionIds.all} scrollProps={scrollProps} /> : undefined;
  const menuContent = (
    <View style={styles.menuBody} testID="session.menuSheetBody">
      {renaming ? (
        <View style={styles.renameBlock} testID="session.renameBlock">
          <View style={styles.renameInputWrap}>
            <TextInput
              autoFocus
              onChangeText={(value) => {
                // 生成期间用户开始手动输入 → 视为更新的编辑轮次:作废在途 AI 结果并停掉
                // spinner,手动输入优先,迟到结果不得覆盖用户正在敲的标题(review P2)。
                if (renameGenerating) {
                  renameSeqRef.current += 1;
                  setRenameGenerating(false);
                }
                setTitleDraft(value);
                setRenameError(null);
              }}
              onSubmitEditing={submitRename}
              placeholder={t('session.menu.titlePlaceholder')}
              placeholderTextColor={colors.textPlaceholder}
              returnKeyType="done"
              selectTextOnFocus
              style={styles.renameInput}
              testID="session.renameInput"
              value={titleDraft}
            />
            <Pressable
              accessibilityLabel={t('session.menu.aiRenameLabel')}
              accessibilityRole="button"
              accessibilityState={{ busy: renameGenerating }}
              hitSlop={6}
              onPress={() => void handleAiRename()}
              style={({ pressed }) => [styles.renameAiButton, pressed && styles.pressed]}
              testID="session.renameAiButton"
            >
              {renameGenerating ? (
                <ActivityIndicator color={colors.textSecondary} size="small" />
              ) : (
                <Sparkles color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              )}
            </Pressable>
          </View>
          {renameError ? (
            <Text style={styles.renameErrorText} testID="session.renameError">{renameError}</Text>
          ) : null}
        </View>
      ) : (
        <>
          {(header.chips.length > 0 ||
            (!messageOnly && !!session.tags?.length)) && (
            <View style={styles.headerBlock} testID="session.menuHeader">
              {!messageOnly && !!session.tags?.length && (
                <View
                  style={{
                    flexDirection: 'row',
                    flexWrap: 'wrap',
                    justifyContent: 'center',
                    alignItems: 'center',
                    gap: spacing.xs,
                  }}
                >
                  <TaskTagLabels tags={session.tags} />
                </View>
              )}
              {header.chips.length > 0 ? (
                <View style={styles.chipRow}>
                  {header.chips.map((chip) => (
                    <View key={chip.id} style={styles.chip} testID={`session.menuChip.${chip.id}`}>
                      <Text style={styles.chipText}>{chip.label}</Text>
                    </View>
                  ))}
                </View>
              ) : null}
            </View>
                )}

          {(questionsVisible || (onOpenSearch && !workerMode)) ? (
            <View style={styles.topActions}>
              {questionsVisible ? (
                <Pressable accessibilityRole="button"
                  accessibilityLabel={questionTitle + ' · ' + t('session.questions.count', { count: myQuestions!.questions.length })}
                  onPress={() => { setCurrentQuestionIds({ all: myQuestions!.current(myQuestions!.questions), mine: myQuestions!.current(ownQuestions) }); setView('questions'); }}
                  testID="session.myQuestions.entry" style={({ pressed }) => [styles.topAction, pressed && styles.topActionPressed]}>
                  <List size={iconSize.xl} color={colors.textPrimary} />
                  <Text style={styles.topActionText}>{questionTitle}</Text>
                  <Text style={styles.topActionCount}>{t('session.questions.count', { count: myQuestions!.questions.length })}</Text>
                </Pressable>
              ) : null}
              {onOpenSearch && !workerMode ? (
                <Pressable accessibilityRole="button" testID="session.detailsSearch" onPress={onOpenSearch} style={({ pressed }) => [styles.topAction, pressed && styles.topActionPressed]}>
                  <Search size={iconSize.xl} color={colors.textPrimary} />
                  <Text style={styles.topActionText}>{t('session.presentation.overview.actions.search.label')}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          {!messageOnly && !workerMode && !sharedGuest && (tagDeviceId ?? session.deviceLinkDeviceId) ? (
            <SessionMenuPrLinks
              deviceId={(tagDeviceId ?? session.deviceLinkDeviceId)!}
              sessionId={session.id}
              updatedAt={session.updatedAt}
              visible={visible && view === 'menu'}
            />
          ) : null}

          {!messageOnly ? <SessionUsageSummary modelLabel={effectiveModelLabel} providerName={effectiveProviderName} session={session} usage={menuUsage} mixed={mixedBalance} contextUsage={contextUsage} onPress={openInfo} translucent={Platform.OS === 'ios'} /> : null}

          {openEntries?.length && !workerMode ? (
            <View testID="session.openSection">
              <Text style={styles.openHeading}>{t('session.menu.openSection')}</Text>
              {Platform.OS === 'ios' ? (
                <SessionDetailsNativeActions actions={openEntries.map((entry) => ({
                  label: entry.label,
                  disabled: entry.disabled,
                  testID: `session.open.${entry.id}`,
                  onPress: entry.onPress,
                }))} />
              ) : (
                <View style={styles.actionGroup}>
                  {openEntries.map((entry) => (
                    <MenuActionRow
                      key={entry.id}
                      disabled={entry.disabled}
                      icon={entry.icon}
                      label={entry.label}
                      onPress={entry.onPress}
                      testID={`session.open.${entry.id}`}
                    />
                  ))}
                </View>
              )}
            </View>
          ) : null}

          {workerMode ? (
            <WorkerMenuActions onClose={onClose} worker={worker} />
          ) : null}

          {onOpenSideChats ? (
            Platform.OS === 'ios' ? <SessionDetailsNativeActions actions={[{
              label: t('session.sideChat.title'), onPress: onOpenSideChats, testID: 'session.sideChat.entry',
            }]} /> : <View style={styles.actionGroup}>
              <MenuActionRow icon={MessageSquarePlus} label={t('session.sideChat.title')} onPress={onOpenSideChats} testID="session.sideChat.entry" />
            </View>
          ) : null}
          {Platform.OS === 'ios' ? (
            <SessionDetailsNativeActions actions={listedActions.map(action => ({
              label: action.id === 'copyLink' ? copyLabel(action.label, 'copyLink', t('session.menu.linkCopied')) : action.label,
              disabled: action.disabled,
              testID: action.testID,
              onPress: () => handleAction(action),
            }))} />
          ) : <View style={styles.actionGroup}>
            {listedActions.map((action) => (
              <MenuActionRow
                key={action.id}
                disabled={action.disabled}
                icon={menuActionIcon(action, session)}
                label={action.id === 'copyLink'
                  ? copyLabel(action.label, 'copyLink', t('session.menu.linkCopied'))
                  : action.label}
                onPress={() => handleAction(action)}
                testID={action.testID}
              />
            ))}
          </View>}

          {!messageOnly && sessionAllowsProjectMove(session) ? (
            Platform.OS === 'ios' ? <SessionDetailsNativeActions actions={[{
              label: t('session.menu.moveToProject'), disabled: busy,
              onPress: () => projectMove.open(session, onClose, tagDeviceId), testID: 'session.moveToProject',
            }]} /> : <View style={styles.actionGroup}>
              <MenuActionRow icon={Folder} label={t('session.menu.moveToProject')} disabled={busy}
                onPress={() => projectMove.open(session, onClose, tagDeviceId)} testID="session.moveToProject" />
            </View>
          ) : null}

          {workerMode ? null : !messageOnly && isSharedTaskPeer(session.deviceLinkDeviceId) && onLeaveSharing ? (
            Platform.OS === 'ios' ? <SessionDetailsNativeActions actions={[{
              label: t('sharedTask.leave'), danger: true, disabled: leavingSharing,
              onPress: onLeaveSharing, testID: 'session.leaveSharingButton',
            }]} /> : <View style={styles.actionGroup}>
              <MenuActionRow icon={LogOut} label={t('sharedTask.leave')} danger disabled={leavingSharing}
                onPress={onLeaveSharing} testID="session.leaveSharingButton" />
            </View>
          ) : !messageOnly && onOpenSharing && !isSharedTaskPeer(session.deviceLinkDeviceId) ? (
            Platform.OS === 'ios' ? <SessionDetailsNativeActions actions={[{
              label: t('sharedTask.title'),
              onPress: onOpenSharing,
              testID: 'session.sharingButton',
            }]} /> : <View style={styles.actionGroup}>
              <MenuActionRow icon={Link2} label={t('sharedTask.title')}
                onPress={onOpenSharing} testID="session.sharingButton" />
            </View>
          ) : null}


          {!messageOnly && !workerMode && (
            <TaskTagsPanel
              key={`${tagDeviceId ?? session.deviceLinkDeviceId}:${session.id}`}
              session={session}
              deviceId={tagDeviceId}
              disabled={busy}
              expanded={false}
              onExpandedChange={(open) => {
                if (open) tagsSheet.open();
              }}
            />
          )}
          {!messageOnly && session.orcaRole !== 'worker' &&
            !(sideChatCloseMode && session.status !== 'archived') &&
            actions
              .filter((action) => action.id === 'archive')
              .map((action) =>
                Platform.OS === 'ios' ? (
            <SessionDetailsNativeActions
                    key={action.id}
                    actions={[
                      {
                        label: action.label,
                        disabled: action.disabled,
                        testID: action.testID,
                        onPress: () => handleAction(action),
                      },
                    ]}
                  />
                ) : (
                  <View key={action.id} style={styles.actionGroup}>
                    <MenuActionRow
                      disabled={action.disabled}
                      icon={menuActionIcon(action, session)}
                      label={action.label}
                      onPress={() => handleAction(action)}
                      testID={action.testID}
                    />
                  </View>
                ),
              )}
          {sideChatCloseMode && onCloseSideChat ? Platform.OS === 'ios' ? (
            <SessionDetailsNativeActions
              actions={[{
                label: t('session.sideChat.close'),
                testID: 'session.sideChat.close',
                disabled: busy || sideChatClosing,
                danger: true,
                onPress: () => onCloseSideChat(onClose),
              }]}
            />
          ) : (
            <View style={styles.actionGroup}>
              <MenuActionRow
                danger
                disabled={busy || sideChatClosing}
                icon={X}
                label={t('session.sideChat.close')}
                onPress={() => onCloseSideChat(onClose)}
                testID="session.sideChat.close"
              />
            </View>
          ) : deleteAction ? Platform.OS === 'ios' ? (
              <SessionDetailsNativeActions
                actions={[{ label: deleteAction.label, testID: deleteAction.testID, disabled: deleteAction.disabled, danger: true, onPress: () => handleAction(deleteAction) }]} />
          ) : (
            <View style={styles.actionGroup}>
              <MenuActionRow
                danger
                disabled={deleteAction.disabled}
                icon={Trash2}
                label={deleteAction.label}
                onPress={() => handleAction(deleteAction)}
                testID={deleteAction.testID}
              />
            </View>
          ) : null}
        </>
      )}
    </View>
  );

  const infoContent = (
    <View style={styles.infoBody} testID="session.infoSheetBody">
      {!sharedGuest && (tagDeviceId ?? session.deviceLinkDeviceId) && <SessionPrLinks key={`${session.id}:${tagDeviceId ?? session.deviceLinkDeviceId}`} sessionId={session.id} deviceId={(tagDeviceId ?? session.deviceLinkDeviceId)!} readOnly={session.source === 'review'} />}
      <SessionUsageSummary modelLabel={effectiveModelLabel} providerName={effectiveProviderName} session={session} usage={menuUsage} mixed={mixedBalance} contextUsage={contextUsage} detail translucent={Platform.OS === 'ios'} />
      <View style={styles.infoSection}>
        <View style={styles.infoSectionHeader}>
          <Text style={styles.infoSectionTitle}>{t('session.menu.usageSection')}</Text>
          <Pressable
            accessibilityLabel={t('session.menu.refreshContextUsage')}
            accessibilityRole="button"
            disabled={contextLoading}
            hitSlop={6}
            onPress={() => { onRefreshContextUsage(); menuUsage.refresh(); onRefreshAccountUsage(); }}
            style={({ pressed }) => [styles.refreshButton, pressed && styles.pressed]}
            testID="session.contextRefreshButton"
          >
            {contextLoading ? (
              <ActivityIndicator color={colors.textSecondary} size="small" />
            ) : (
              <RefreshCw color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            )}
          </Pressable>
        </View>
        <InfoRow label={t('session.menu.contextLabel')} value={usage.detail} />
        {usage.rows.length > 0 ? (
          <View style={styles.usageRows} testID="session.contextRows">
            {usage.rows.map((row) => (
              <InfoRow key={`${row.label}:${row.value}`} label={row.label} value={row.value} />
            ))}
          </View>
        ) : null}
      </View>

      {(!menuUsage.account && accountLimits) || resetSummary ? (
        <View style={styles.infoSection} testID="session.accountLimitsSection">
          <Text style={styles.infoSectionTitle}>{t('session.menu.accountLimits')}</Text>
          {!menuUsage.account && accountLimits?.rows.map((row, index) => (
            // 两个窗口都缺时长数据时 label 会同为「限额」,key 需带 index 去重。
            <InfoRow key={`${row.label}:${index}`} label={row.label} value={row.value} />
          ))}
          {resetSummary?.rows.map((row, index) => (
            <InfoRow key={`reset:${row.label}:${index}`} label={row.label} value={row.value} />
          ))}
          {codexRateLimits?.autoUse && onSaveCodexResetAutoUse && <CodexResetAutoUseControl key={codexRateLimits.autoUse.accountKey} state={codexRateLimits.autoUse} onSave={onSaveCodexResetAutoUse} />}
          {resetSummary?.canReset ? (
            <>
              {resetSummary.shouldPrompt && <Text style={styles.infoCaption}>
                {t('session.menu.quotaExhaustedResettable')}
              </Text>}
              <View style={styles.infoActionRow}>
                <MenuPillButton
                  busy={codexResetBusy}
                  label={t('session.menu.resetCodexUsage')}
                  onPress={confirmCodexReset}
                  testID="session.codexRateLimitResetButton"
                  tone="primary"
                />
              </View>
            </>
          ) : resetSummary?.shouldPrompt && resetSummary.availableCount === 0 ? (
            <Text style={styles.infoCaption}>{t('session.menu.quotaExhaustedNoCredit')}</Text>
          ) : null}
        </View>
      ) : null}

      {workspace ? (
        <View style={styles.infoSection} testID="session.worktreeStatus">
          <Text style={styles.infoSectionTitle}>{workspace.label}</Text>
          <InfoRow label={workspace.name} mono value={workspace.path} />
          <View style={styles.infoActionRow}>
            {workerMode ? null : (
              <MenuPillButton
                label={t('session.menu.openDir')}
                disabled={sharedGuest}
                onPress={onOpenWorkspace}
                testID="session.openWorkspaceButton"
              />
            )}
            <MenuPillButton
              label={copyLabel(t('session.menu.copyPath'), 'workspacePath')}
              onPress={() => copyValue('workspacePath', workspace.path)}
              testID="session.copyWorkspacePath"
            />
          </View>
        </View>
      ) : null}

      {projectSettingsAvailable && (
        <View style={styles.infoSection}>
          <MenuPillButton
            label={
              projectNotificationsMuted
                ? `${t("settings.projectInfo.title")} · ${t("settings.projectInfo.mutedBadge")}`
                : t("settings.projectInfo.title")
            }
            onPress={() => {
              pendingProjectSettings.current = true;
              onClose();
            }}
            testID="session.projectSettings"
          />
        </View>
      )}
      {showExtraDirs &&
      (!projectSettingsAvailable || currentExtraDirs.length > 0) ? (
        <View style={styles.infoSection} testID="session.extraDirsSection">
          <Text style={styles.infoSectionTitle}>{t('session.menu.extraDirsSection')}</Text>
          {currentExtraDirs.length === 0 ? (
            <Text style={styles.infoCaption} testID="session.extraDirsStatus">
              {t('session.menu.noExtraDirs')}
            </Text>
          ) : (
            <View style={styles.extraDirList}>
              {currentExtraDirs.map((dir) => (
                <View key={dir} style={styles.extraDirRow} testID="session.extraDirRow">
                  <Text numberOfLines={1} style={styles.extraDirPath}>{dir}</Text>
                  <MenuPillButton
                    disabled={busy}
                    label={t('session.menu.remove')}
                    onPress={() => removeExtraDir(dir)}
                    testID="session.extraDirRemoveButton"
                  />
                </View>
              ))}
            </View>
          )}
          {extraDirsNotice ? (
            <Text style={styles.infoCaption} testID="session.extraDirsDraftStatus">{extraDirsNotice}</Text>
          ) : null}
          {!projectSettingsAvailable && (
            <View style={styles.infoActionRow}>
              <MenuPillButton
                disabled={busy || !!extraDirBrowser?.loading}
                label={
                  extraDirBrowser?.open
                    ? t("session.menu.collapseRemoteDir")
                    : t("session.menu.browseRemoteDir")
                }
                onPress={onToggleExtraDirBrowser}
                testID="session.extraDirsBrowseToggle"
              />
            </View>
          )}
          {extraDirBrowser?.open && !projectSettingsAvailable ? (
            <View
              style={styles.browsePanel}
              testID="session.extraDirsBrowsePanel"
            >
              <Text
                numberOfLines={2}
                selectable
                style={styles.browsePath}
                testID="session.extraDirsBrowseCurrentPath"
              >
                {extraDirBrowser.path || t('session.menu.reading')}
              </Text>
              <View style={styles.infoActionRow}>
                <MenuPillButton
                  disabled={busy || extraDirBrowser.loading || !extraDirBrowser.parent}
                  label={t('session.menu.parentDir')}
                  onPress={() => extraDirBrowser.parent && onLoadExtraDirPath(extraDirBrowser.parent)}
                  testID="session.extraDirsBrowseParentButton"
                />
                <MenuPillButton
                  disabled={busy || extraDirBrowser.loading || !extraDirBrowser.path}
                  label={t('session.menu.addCurrentDir')}
                  onPress={() => addExtraDir(extraDirBrowser.path)}
                  testID="session.extraDirsBrowseAddCurrent"
                />
              </View>
              {extraDirBrowser.error ? (
                <Text style={styles.infoCaption}>{extraDirBrowser.error}</Text>
              ) : null}
              <View style={styles.browseList}>
                {extraDirBrowser.entries.slice(0, 30).map((entry) => (
                  <View key={entry.path} style={styles.browseRow} testID="session.extraDirsBrowseEntry">
                    <Pressable
                      accessibilityLabel={t('session.menu.enterRemoteDir', { name: entry.name })}
                      accessibilityRole="button"
                      disabled={busy || extraDirBrowser.loading}
                      onPress={() => onLoadExtraDirPath(entry.path)}
                      style={({ pressed }) => [styles.browseEntryButton, pressed && styles.pressed]}
                    >
                      <Text numberOfLines={1} style={styles.browseEntryName}>{entry.name}</Text>
                      <Text numberOfLines={1} style={styles.browseEntryPath}>
                        {entry.kind === 'symlink' ? 'symlink · ' : ''}{entry.path}
                      </Text>
                    </Pressable>
                    <MenuPillButton
                      disabled={busy || extraDirBrowser.loading}
                      label={t('session.menu.add')}
                      onPress={() => addExtraDir(entry.path)}
                      testID="session.extraDirsBrowseAddEntry"
                    />
                  </View>
                ))}
                {!extraDirBrowser.loading && extraDirBrowser.entries.length === 0 && !extraDirBrowser.error ? (
                  <Text style={styles.infoCaption}>{t('session.menu.noSubDirs')}</Text>
                ) : null}
                {extraDirBrowser.entries.length > 30 ? (
                  <Text style={styles.infoCaption}>{t('session.menu.dirLimitNotice')}</Text>
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

    </View>
  );

  const renameFooter = renaming ? (
    <MainWindowActionGroup
      primaryActions={[{
        accessibilityLabel: t('session.menu.confirmRename'),
        label: t('session.menu.renameSubmit'),
        onPress: submitRename,
        testID: 'session.renameButton',
        tone: 'primary',
      }]}
      cancelAction={{
        accessibilityLabel: t('session.menu.cancelRename'),
        label: t('session.common.cancel'),
        onPress: cancelRename,
        testID: 'session.renameCancelButton',
      }}
      testID="session.renameActions"
    />
  ) : undefined;

  const projectEditor =
    projectSettingsOpen &&
    projectSettingsAvailable &&
    projectDirectory &&
    tagDeviceId ? (
      <ProjectSettingsSheet
        key={`${tagDeviceId}:${session.id}`}
        deviceId={tagDeviceId}
        projectKey={
          session.remoteHostId
            ? `remote:${encodeURIComponent(session.remoteHostId)}:${projectDirectory}`
            : `local:${projectDirectory}`
        }
        title={projectDirectory.split(/[\\/]/).pop() ?? projectDirectory}
        directory={projectDirectory}
        visible
        onClose={() => setProjectSettingsOpen(false)}
      />
    ) : null;
  const tagEditor = tagsSheet.mounted ? (
    <TaskTagsSheet
      session={session}
      deviceId={tagDeviceId}
      disabled={busy}
      visible={tagsSheet.visible}
      onClose={tagsSheet.close}
      onClosed={tagsSheet.closed}
    />
  ) : null;
  if (Platform.OS === 'ios') {
    const showingInfo = !messageOnly && view === 'info';
    return (
      <>
        <SessionDetailsNative
        visible={tagsSheet.parentVisible}
        title={showingQuestions ? questionTitle : showingInfo ? t('session.menu.sessionInfo') : header.title}
          contentPaddingTop={showingInfo ? undefined : spacing.xs}
          backLabel={t('session.menu.backToMenu')}
          onBack={showingInfo || showingQuestions ? () => setView('menu') : undefined}
        onClose={onClose}
        onClosed={tagsSheet.parentClosed}
        footer={showingQuestions ? undefined : renameFooter}
        pinnedTop={questionHeader}
        renderScrollContent={questionList}
      >
        {showingQuestions ? null : showingInfo ? infoContent : menuContent}
      </SessionDetailsNative>
        {tagEditor}
        {projectMove.sheet}
        {projectEditor}
      </>
    );
  }

  return (
    <>
      <SheetModal
      backdropTestID="session.settingsBackdrop"
      keyboardAvoiding
      keyboardAvoidingBehavior={keyboardAvoidingBehavior}
      onBackdropPress={onClose}
      onClosed={tagsSheet.parentClosed}
      onRequestClose={handleRequestClose}
      visible={tagsSheet.parentVisible}
    >
      <SheetSurface
        bottomInset={insets.bottom}
        // 确认对统一规则:重命名编辑态的确定/取消走 footer 插槽置底(满宽纵排,确定在上取消居底)。
        footer={showingQuestions ? undefined : renameFooter}
        pinnedTop={questionHeader}
        renderScrollContent={questionList}
        onBack={showingQuestions ? () => setView("menu") : undefined}
        backAccessibilityLabel={t("session.menu.backToMenu")}
        heights={heights}
        onClose={onClose}
        onSnapChange={setPrimarySnap}
        snap={primarySnap}
        testID="session.menuSheet"
        title={showingQuestions ? questionTitle : header.title}
        variant="tasksheet"
      >
        {showingQuestions ? null : menuContent}
      </SheetSurface>
      {!messageOnly && view === 'info' ? (
        <Animated.View
          style={[styles.secondaryLayer, { transform: [{ translateY: secondaryTranslate }] }]}
          testID="session.infoLayer"
        >
          <Pressable
            accessibilityLabel={t('session.menu.backToMenu')}
            accessibilityRole="button"
            onPress={backToMenu}
            style={styles.secondaryBackdrop}
            testID="session.infoBackdrop"
          />
          <SheetSurface
            backAccessibilityLabel={t('session.menu.backToMenu')}
            bottomInset={insets.bottom}
            heights={heights}
            onBack={backToMenu}
            onClose={backToMenu}
            onSnapChange={setSecondarySnap}
            snap={secondarySnap}
            testID="session.infoSheet"
            title={t('session.menu.sessionInfo')}
          >
            {infoContent}
          </SheetSurface>
        </Animated.View>
      ) : null}
    </SheetModal>
      {tagEditor}
      {projectMove.sheet}
      {projectEditor}
    </>
  );
}

type MenuIcon = typeof Pencil;

function menuActionIcon(action: SessionMenuAction, session: Pick<RemoteSession, 'pinnedAt' | 'status'>): MenuIcon {
  switch (action.id) {
    case 'rename': return Pencil;
    case 'copyLink': return Link2;
    case 'pin': return session.pinnedAt ? PinOff : Pin;
    case 'archive': return session.status === 'archived' ? ArchiveRestore : Archive;
    case 'delete': return Trash2;
    default: return Copy;
  }
}

/**
 * 协同 Worker 任务的详情操作:置为空闲(非空闲时)与归档 Worker。返回 Lead 走左上角返回与输入框上方的协同条;
 * 「焦点」只影响电脑端协同面板展开哪个 Worker,手机上不提供。
 */
function WorkerMenuActions({
  worker,
  onClose,
}: {
  worker: SessionMenuWorkerActions | undefined;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const onIdle = worker?.onIdle;
  const onArchive = worker?.onArchive;
  if (!onIdle && !onArchive) return null;
  const idle = onIdle ? () => onIdle(onClose) : undefined;
  // 确认弹窗在面板仍展开时弹出,确认后由 onClose 收起(见 SessionMenuWorkerActions.onArchive)。
  const archive = onArchive ? () => onArchive(onClose) : undefined;
  if (Platform.OS === 'ios') {
    // 遵循 ios-native-design.md §4：危险操作（归档 Worker）独立成组，与常规操作（置为空闲）分离。
    return (
      <>
        {idle ? (
          <SessionDetailsNativeActions
            actions={[{
              label: t('session.collab.idleAction'),
              onPress: idle,
              testID: 'session.workerIdle',
            }]}
          />
        ) : null}
        {archive ? (
          <SessionDetailsNativeActions
            actions={[{
              label: t('session.collab.archiveConfirm'),
              danger: true,
              onPress: archive,
              testID: 'session.workerArchive',
            }]}
          />
        ) : null}
      </>
    );
  }
  return (
    <View style={styles.actionGroup} testID="session.workerActions">
      {idle ? (
        <MenuActionRow
          icon={CirclePause}
          label={t('session.collab.idleAction')}
          onPress={idle}
          testID="session.workerIdle"
        />
      ) : null}
      {archive ? (
        <MenuActionRow
          danger
          icon={Archive}
          label={t('session.collab.archiveConfirm')}
          onPress={archive}
          testID="session.workerArchive"
        />
      ) : null}
    </View>
  );
}

function MenuActionRow({
  danger = false,
  disabled = false,
  icon: IconComponent,
  label,
  onPress,
  testID,
  trailing,
}: {
  danger?: boolean;
  disabled?: boolean;
  icon: MenuIcon;
  label: string;
  onPress: () => void;
  testID?: string;
  trailing?: ReactNode;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const color = danger ? colors.destructive : colors.textPrimary;
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={disabled ? undefined : onPress}
      style={({ pressed }) => [
        styles.actionRow,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
      testID={testID}
    >
      <IconComponent color={color} size={iconSize.lg} strokeWidth={iconStroke.regular} />
      <Text numberOfLines={1} style={[styles.actionLabel, danger && styles.actionLabelDanger]}>
        {label}
      </Text>
      {trailing ? <View style={styles.actionTrailing}>{trailing}</View> : null}
    </Pressable>
  );
}

/** 信息面板内的紧凑操作按钮:统一走共享 MainWindowActionButton(compact,自带 44pt 命中区与加载转圈)。 */
function MenuPillButton({
  busy = false,
  disabled = false,
  label,
  onPress,
  testID,
  tone = 'default',
}: {
  busy?: boolean;
  disabled?: boolean;
  label: string;
  onPress: () => void;
  testID?: string;
  tone?: 'default' | 'primary';
}) {
  return (
    <MainWindowActionButton
      action={{
        busy,
        disabled,
        label,
        onPress,
        testID,
        tone: tone === 'primary' ? 'primary' : 'secondary',
      }}
      density="compact"
    />
  );
}

function InfoRow({ label, mono = false, value }: { label: string; mono?: boolean; value: string }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.infoRow}>
      <Text numberOfLines={1} style={styles.infoLabel}>{label}</Text>
      <Text selectable style={[styles.infoValue, mono && styles.infoValueMono]}>{value}</Text>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  // Modal 外壳(背板/内容层/键盘规避)样式已随 SheetModal 抽出。
  secondaryLayer: {
    bottom: 0,
    justifyContent: 'flex-end',
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
  },
  secondaryBackdrop: {
    backgroundColor: colors.overlay,
    flex: 1,
  },
  topActions: { flexDirection: 'row', gap: spacing.sm },
  topAction: { flex: 1, minHeight: 68, backgroundColor: colors.surfaceTranslucent,
    borderRadius: radius.container, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    alignItems: 'flex-start', justifyContent: 'space-between', gap: spacing.xs, padding: spacing.md },
  topActionPressed: { backgroundColor: colors.surfaceElevated },
  topActionText: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall,
    fontWeight: fontWeight.medium, color: colors.textPrimary, flexShrink: 1 },
  topActionCount: { position: "absolute", right: spacing.md, top: spacing.md, fontSize: typeScale.caption, lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular, color: colors.textTertiary },
  menuBody: {
    gap: spacing.md,
    paddingBottom: spacing.lg,
  },
  headerBlock: {
    alignSelf: 'stretch',
    gap: spacing.sm,
      paddingHorizontal: spacing.xs,
      paddingBottom: spacing.sm,
    },
    detailTitle: {
      textAlign: 'center',
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.semibold,
    },
    chipRow: {
      alignSelf: 'stretch',
      justifyContent: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.xs,
    },
    chip: {
      backgroundColor: colors.surfaceChip,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
    },
    chipText: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    metaLine: {
      textAlign: 'center',
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    actionGroup: {
      backgroundColor: colors.sheetActionSurface,
      borderColor: colors.sheetActionBorder,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    actionRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.md,
      minHeight: 45,
      paddingHorizontal: spacing.lg,
    },
    actionLabel: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.bodySmall,
    },
    actionLabelDanger: {
      color: colors.destructive,
    },
    actionTrailing: {
      marginLeft: 'auto',
    },
    renameBlock: {
      gap: spacing.sm,
      paddingHorizontal: spacing.xs,
  },
  renameInputWrap: {
    justifyContent: 'center',
  },
  renameInput: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    // 单行输入框统一胶囊。
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    color: colors.textPrimary,
    fontSize: typeScale.body,
      minHeight: 44,
      paddingLeft: spacing.lg,
      paddingRight: 44,
    },
    renameAiButton: {
      alignItems: 'center',
      bottom: 0,
      justifyContent: 'center',
      position: 'absolute',
      right: 0,
      top: 0,
      width: 44,
    },
    openHeading: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.lg,
      paddingBottom: Platform.OS === 'ios' ? 0 : spacing.xs,
      paddingTop: spacing.md,
    },
    renameErrorText: {
      color: colors.errorText,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    infoBody: {
      gap: spacing.md,
      paddingBottom: spacing.lg,
    },
    infoSection: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.sm,
      padding: spacing.md,
    },
    infoSectionHeader: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
    },
    infoSectionTitle: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.caption,
    },
    refreshButton: {
      alignItems: 'center',
    justifyContent: 'center',
      minHeight: 32,
      minWidth: 32,
    },
    infoRow: {
      gap: 2,
    },
    infoLabel: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    infoValue: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    infoValueMono: {
      color: colors.textSecondary,
      fontFamily: monoFont,
    },
    infoCaption: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    infoActionRow: {
      flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  usageRows: {
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    paddingTop: spacing.sm,
  },
  extraDirList: {
    gap: spacing.sm,
  },
  extraDirRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  extraDirPath: {
    color: colors.textPrimary,
    flex: 1,
    fontFamily: monoFont,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },
  browsePanel: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.sm,
      padding: spacing.md,
    },
    browsePath: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    browseList: {
      gap: spacing.sm,
    },
    browseRow: {
      alignItems: 'center',
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 48,
      padding: spacing.sm,
    },
    browseEntryButton: {
      flex: 1,
      minWidth: 0,
    },
    browseEntryName: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    browseEntryPath: {
      color: colors.textTertiary,
      fontSize: typeScale.micro,
      lineHeight: lineHeight.micro,
      marginTop: 2,
    },
  pressed: {
    opacity: 0.72,
  },
  disabled: {
    opacity: 0.45,
  },
});
