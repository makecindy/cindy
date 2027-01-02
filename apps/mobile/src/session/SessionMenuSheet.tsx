import { startForegroundInterval } from '@/platform/startForegroundInterval';
import { useRemoteProjectAliases } from './remoteProjectAliases';
import { ProjectSettingsSheet } from "./ProjectSettingsSheet";
import { resolveProjectNotificationsMuted } from "@cindy/maker-shared/project-alias-sync";
import { parseSessionPluginEngineDisplay, parseSessionRemoteModelDisplay } from "@cindy/maker-shared";
import { GOOGLE_GEMINI_PROVIDER_NAME, isAntigravityProviderId } from "@cindy/maker-shared/branding";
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
import { useSheetBodyMounted } from "./useSheetBodyMounted";
import type { OpenAiAccountProvider } from "./sessionControls";
import { formatQuotaResetCountdown } from "./sessionUsagePresentation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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

const COPY_FEEDBACK_MS = 1500;

type RenamePresentation = { id: number; only: boolean; inference: symbol | null };

export interface SessionExtraDirBrowserState {
  entries: RemoteDirectoryEntry[];
  error: string | null;
  loading: boolean;
  open: boolean;
  parent: string | null;
  path: string;
}

export interface SessionMenuWorkerActions {
  onIdle?: (onConfirmed: () => void) => void;
  onArchive?: (onConfirmed: () => void) => void;
}

export interface SessionMenuOpenEntry {
  id: string;
  label: string;
  icon: MenuIcon;
  disabled?: boolean;
  onPress(): void;
}

export interface SessionMenuSheetProps {
  openEntries?: SessionMenuOpenEntry[];
  tagDeviceId?: string;
  providerName?: string;
  modelLabel?: string | null;
  messageOnly?: boolean;
  onOpenSearch?: () => void;
  myQuestions?: MyQuestionsMenu;
  onOpenSideChats?: () => void;
  onCloseSideChat?: (onConfirmed: () => void) => void;
  sideChatClosing?: boolean;
  accountProvider?: OpenAiAccountProvider;
  usageReader: SessionMenuUsageReader & Pick<MobileMakerTransport, 'getContextUsage'>;
  accountUsageReader?: SessionMenuAccountReader | null;
  visible: boolean;
  initialView: SessionMenuView;
  session: RemoteSession;
  busy: boolean;
  onContextError(error: string | null): void;
  accountUsage: unknown;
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
  onRegenerateTitle(): Promise<{ title: string | null }>;
  onOpenWorkspace(): void;
  onOpenSharing?: () => void;
  onLeaveSharing?: () => void;
  worker?: SessionMenuWorkerActions;
  leavingSharing?: boolean;
  onTogglePinned(): void;
  onArchive(prepare: (isCurrent: () => boolean) => Promise<boolean>): void;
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
  const [bodyMounted, settleBody] = useSheetBodyMounted(visible);
  const handleClosed = useCallback(() => {
    settleBody();
    const archive = pendingArchiveRef.current;
    pendingArchiveRef.current = null;
    onClosed?.();
    projectMove.parentClosed();
    if (pendingProjectSettings.current) {
      pendingProjectSettings.current = false;
      setProjectSettingsOpen(true);
    }
    archive?.();
  }, [onClosed, projectMove.parentClosed, settleBody]);
  const pluginEngine = usePluginEngineFor(
    session.deviceLinkDeviceId,
    session.agentKind === 'acp' ? session.providerId : null,
    session.agentKind === 'acp' ? session.agentDeviceId : null,
  );
  const sharedPluginDisplay = !pluginEngine && session.agentKind === 'acp'
    ? parseSessionPluginEngineDisplay(session.pluginEngineDisplay)
    : null;
  const effectiveProviderName = providerName?.trim()
    || pluginEngine?.name
    || sharedPluginDisplay?.engineName
    || (!pluginEngine && session.agentKind === 'acp' && isAntigravityProviderId(session.providerId)
      ? GOOGLE_GEMINI_PROVIDER_NAME
      : undefined);
  const sharedRemoteModelDisplay = session.agentKind !== 'acp'
    ? parseSessionRemoteModelDisplay(session.remoteModelDisplay)
    : null;
  const effectiveModelLabel = modelLabel
    ?? pluginEngineModelName(pluginEngine, session.model)
    ?? sharedPluginDisplay?.modelName
    ?? sharedRemoteModelDisplay?.modelName
    ?? null;
  const menuUsage = useSessionMenuUsage(
    session,
    usageReader,
    visible && !messageOnly,
    codexRateLimits,
    accountProvider,
    accountUsageReader,
    effectiveModelLabel,
  );
  const mixedBalance = useSessionMixedBalance(session, visible && !messageOnly, {
    remoteProvider: (provider) => t('models.unified.remoteProvider', { provider, device: t('models.modelGroups.anotherDevice') }),
    account: (index) => t('models.unified.accountFallback', { index }),
  });
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();

  const preferMine = useQuestionFilterPreference();
  const [view, setView] = useState<SessionMenuView>(initialView === 'info' ? 'info' : 'menu');
  const [opening, setOpening] = useState({ visible, initialView });
  if (opening.visible !== visible || opening.initialView !== initialView) {
    setOpening({ visible, initialView });
    if (visible) setView(initialView === 'info' ? 'info' : 'menu');
  }
  const { contextUsage, contextLoading, refresh: onRefreshContextUsage } = useSessionMenuContextUsage(
    session, usageReader, visible && !messageOnly && view === 'info', onContextError,
  );
  const [primarySnap, setPrimarySnap] = useState<ContextSheetSnap>('half');
  const [secondarySnap, setSecondarySnap] = useState<ContextSheetSnap>('half');
  const [renamePresentation, setRenamePresentation] = useState<RenamePresentation | null>(null);
  const activeRename = useRef<RenamePresentation | null>(null);
  const nextRenamePresentation = useRef(0);
  const renameAllowed = sessionMenuAllowsRename(session, messageOnly);
  const [renameGenerating, setRenameGenerating] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const renamePrefill = projectDraftSessionTitle(session.title, t('session.menu.unnamedTitle'));
  const [titleDraft, setRenderedTitleDraft] = useState(renamePrefill);
  const latestTitleDraft = useRef(renamePrefill);
  const setTitleDraft = useCallback((value: string) => {
    latestTitleDraft.current = value;
    setRenderedTitleDraft(value);
  }, []);
  const resetRename = useCallback(() => {
    activeRename.current = null;
    setRenamePresentation(null);
    setRenameGenerating(false);
    setRenameError(null);
  }, []);
  const beginRename = useCallback((only: boolean, prefill: string) => {
    const presentation = { id: ++nextRenamePresentation.current, only, inference: null };
    activeRename.current = presentation;
    setRenamePresentation(presentation);
    setRenameGenerating(false);
    setRenameError(null);
    setTitleDraft(prefill);
  }, [setTitleDraft]);
  const closeMenu = useCallback(() => {
    activeRename.current = null;
    onClose();
  }, [onClose]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [extraDirsNotice, setExtraDirsNotice] = useState<string | null>(null);
  const secondaryTranslate = useRef(new Animated.Value(windowHeight)).current;
  const animateSecondary = useReduceMotionEnabled() === false;
  const secondaryTransition = useRef<{ direction: 'enter'; androidBackQueued: boolean } | { direction: 'exit' } | null>(null);
  useLayoutEffect(() => () => {
    if (Platform.OS === 'android') secondaryTransition.current = null;
  }, [visible, initialView, session.id]);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const heights = useMemo(
    () => computeContextSheetSnapHeights({ safeAreaTopInset: insets.top, screenHeight: windowHeight }),
    [insets.top, windowHeight],
  );

  const windowHeightRef = useRef(windowHeight);
  useEffect(() => {
    windowHeightRef.current = windowHeight;
  }, [windowHeight]);

  useEffect(() => {
    if (!visible) return;
    setPrimarySnap('half');
    setSecondarySnap('half');
    setCopiedKey(null);
    setExtraDirsNotice(null);
    secondaryTransition.current = null;
    secondaryTranslate.setValue(initialView === 'info' ? 0 : windowHeightRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, initialView, secondaryTranslate]);

  const committedRenameScope = useRef<{
    visible: boolean;
    initialView: typeof initialView;
    deviceId: typeof session.deviceLinkDeviceId;
    sessionId: string;
    prefill: string;
  } | null>(null);
  useLayoutEffect(() => {
    const previous = committedRenameScope.current;
    committedRenameScope.current = {
      visible, initialView, deviceId: session.deviceLinkDeviceId, sessionId: session.id, prefill: renamePrefill,
    };
    if (!visible) {
      activeRename.current = null;
      return;
    }
    const opened = !previous?.visible || previous.initialView !== initialView;
    const sourceChanged = previous?.deviceId !== session.deviceLinkDeviceId
      || previous?.sessionId !== session.id || previous?.prefill !== renamePrefill;
    if (opened && initialView === 'rename' && renameAllowed && !busy) beginRename(true, renamePrefill);
    else if (opened || sourceChanged) resetRename();
  }, [beginRename, busy, initialView, renameAllowed, renamePrefill, resetRename, session.deviceLinkDeviceId, session.id, visible]);

  useLayoutEffect(() => () => {
    activeRename.current = null;
    committedRenameScope.current = null;
  }, []);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!visible || view !== 'info') return;
    onRefreshAccountUsage();
  }, [visible, view, session.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const backToMenu = useCallback(() => {
    if (secondaryTransition.current) return;
    if (!animateSecondary) {
      secondaryTranslate.setValue(windowHeight);
      setView('menu');
      return;
    }
    const exiting = { direction: 'exit' } as const;
    secondaryTransition.current = exiting;
    Animated.timing(secondaryTranslate, {
      duration: motionDuration.exit,
      easing: Easing.bezier(...motionEasing.in),
      toValue: Platform.OS === 'android' ? windowHeightRef.current : windowHeight,
      useNativeDriver: true,
    }).start(() => {
      if (Platform.OS === 'android' && secondaryTransition.current !== exiting) return;
      secondaryTransition.current = null;
      setView('menu');
    });
  }, [animateSecondary, secondaryTranslate, windowHeight]);

  const openInfo = useCallback(() => {
    if (secondaryTransition.current || view === 'info') return;
    setSecondarySnap('half');
    setView('info');
    if (!animateSecondary) {
      secondaryTranslate.setValue(0);
      return;
    }
    const entering = { direction: 'enter' as const, androidBackQueued: false };
    secondaryTransition.current = entering;
    secondaryTranslate.setValue(windowHeight);
    Animated.timing(secondaryTranslate, {
      duration: motionDuration.enter,
      easing: Easing.bezier(...motionEasing.out),
      toValue: 0,
      useNativeDriver: true,
    }).start(() => {
      if (Platform.OS === 'android' && secondaryTransition.current !== entering) return;
      secondaryTransition.current = null;
      if (entering.androidBackQueued) backToMenu();
    });
  }, [animateSecondary, backToMenu, secondaryTranslate, view, windowHeight]);

  const handleRequestClose = useCallback(() => {
    if (settleSessionMenuBack(view).close) {
      onClose();
      return;
    }
    if (view === 'questions') {
      setView('menu');
      return;
    }
    const current = secondaryTransition.current;
    if (Platform.OS === 'android' && current?.direction === 'enter') {
      current.androidBackQueued = true;
      return;
    }
    backToMenu();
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

  const submitRename = useCallback((nativeTitle?: string) => {
    if (!renamePresentation || activeRename.current !== renamePresentation) return;
    const next = (nativeTitle ?? latestTitleDraft.current).trim();
    resetRename();
    if (renamePresentation.only) onClose();
    if (!next || next === session.title || next === renamePrefill) {
      setTitleDraft(renamePrefill);
      return;
    }
    onRename(next);
  }, [onClose, onRename, renamePrefill, renamePresentation, resetRename, session.title, setTitleDraft]);

  const cancelRename = useCallback(() => {
    if (!renamePresentation || activeRename.current !== renamePresentation) return;
    resetRename();
    setTitleDraft(renamePrefill);
    if (renamePresentation.only) onClose();
  }, [onClose, renamePresentation, renamePrefill, resetRename, setTitleDraft]);

  const changeRenameTitle = useCallback((value: string) => {
    if (!renamePresentation || activeRename.current !== renamePresentation) return;
    if (renamePresentation.inference !== null) {
      renamePresentation.inference = null;
      setRenameGenerating(false);
    }
    setTitleDraft(value);
    setRenameError(null);
  }, [renamePresentation, setTitleDraft]);

  const handleAiRename = useCallback(async () => {
    if (!renamePresentation || activeRename.current !== renamePresentation || renamePresentation.inference !== null) return;
    const inference = Symbol();
    renamePresentation.inference = inference;
    const isCurrent = () => activeRename.current === renamePresentation && renamePresentation.inference === inference;
    setRenameGenerating(true);
    setRenameError(null);
    try {
      const { title } = await onRegenerateTitle();
      if (!isCurrent()) return;
      const trimmed = title?.trim();
      if (trimmed) {
        setTitleDraft(trimmed);
      } else {
        setRenameError(t('session.menu.aiRenameFailed'));
      }
    } catch (err) {
      if (isCurrent()) setRenameError(aiRenameFailureText(err));
    } finally {
      if (isCurrent()) {
        renamePresentation.inference = null;
        setRenameGenerating(false);
      }
    }
  }, [onRegenerateTitle, renamePresentation, setTitleDraft, t]);

  const confirmDelete = useCallback(() => {
    const message = t('session.menu.deleteConfirmBody');
    Alert.alert(t('session.menu.deleteConfirmTitle'), session.orcaRole === 'lead' ? `${message}\n\n${t('session.menu.deleteCollabHint')}` : message, [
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
  }, [onClose, onDelete, session.orcaRole, t]);

  const handleAction = useCallback((action: SessionMenuAction) => {
    if (action.disabled) return;
    switch (action.id) {
      case 'rename':
        beginRename(false, renamePrefill);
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
        pendingArchiveRef.current = () => onArchive(confirmArchive ?? (async () => true));
        onClose();
        return;
      case 'delete':
        confirmDelete();
        return;
      default:
        return;
    }
  }, [beginRename, confirmArchive, confirmDelete, copyValue, onArchive, onClose, onRestore, onTogglePinned, renamePrefill, session]);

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
  const [quotaStaleTick, setQuotaStaleTick] = useState(0);
  const quotaBucketTables = useMemo(() => ({
    byLimitId: codexRateLimits?.rateLimitsByLimitId,
    appServerBuckets: (accountUsage as { appServerBuckets?: unknown } | null)?.appServerBuckets,
  }), [accountUsage, codexRateLimits]);
  useEffect(() => {
    if (!visible) return undefined;
    const now = Date.now();
    const staleAt = nextCodexBucketStaleAtMs(resolveCodexBucketTable(quotaBucketTables), now);
    if (staleAt === null) return undefined;
    const timer = setTimeout(
      () => setQuotaStaleTick((tick) => tick + 1),
      Math.min(Math.max(staleAt - now, 0) + 1_000, 6 * 60 * 60 * 1000),
    );
    return () => clearTimeout(timer);
  }, [visible, quotaBucketTables, quotaStaleTick]);

  const [countdownTick, setCountdownTick] = useState(0);
  const showLimitCountdown = visible && !messageOnly && view === 'info' && !menuUsage.account
    && !!(accountUsage || quotaBucketTables.byLimitId || quotaBucketTables.appServerBuckets);
  useEffect(() => {
    if (!showLimitCountdown) return;
    return startForegroundInterval(() => setCountdownTick(tick => tick + 1), 30_000);
  }, [showLimitCountdown]);

  const accountLimits = useMemo(() => {
    const now = Date.now();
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
  }, [accountUsage, i18nInstance.language, quotaBucketTables, session.model, visible, quotaStaleTick, countdownTick, t]);
  const resetSummary = useMemo(
    () => summarizeCodexRateLimitReset(codexRateLimits, Date.now(), mobilePresentationLocalizer),
    [codexRateLimits, i18nInstance.language],
  );
  const workspace = buildSessionInfoWorkspace(session);
  const sharedGuest = isSharedTaskPeer(session.deviceLinkDeviceId ?? '');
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

  const lifecycleHidden = sharedGuest || session.orcaRole === 'worker';
  const sideChatEntryLabel = t(session.source === 'side-chat' ? 'session.sideChat.list' : 'session.sideChat.title');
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
  const questionsVisible = (ownQuestions.length > 0 || !!myQuestions?.hasOlder || !!myQuestions?.loadError)
    && session.orcaRole !== 'worker';
  const mixedQuestions = ownQuestions.length > 0 && questionsVisible && ownQuestions.length !== myQuestions?.questions.length;
  const filteredQuestions = mixedQuestions && preferMine;
  const visibleQuestions = filteredQuestions ? ownQuestions : myQuestions?.questions ?? [];
  const showingQuestions = bodyMounted && view === 'questions' && !!myQuestions;
  const questionTitle = t('session.questions.title');
  const questionCount = t(myQuestions?.hasMoreCount ? 'session.questions.countMore' : 'session.questions.count',
    { count: myQuestions?.questions.length ?? 0 });
  const questionHeader = showingQuestions ? <MyQuestionsCount count={visibleQuestions.length} hasMoreCount={myQuestions?.hasMoreCount} mixed={mixedQuestions} filtered={filteredQuestions} onChange={setQuestionFilterPreference} /> : undefined;
  const questionList = showingQuestions ? (scrollProps: Parameters<typeof MyQuestionsList>[0]['scrollProps']) => <MyQuestionsList key={filteredQuestions ? "mine" : "all"} model={{ ...myQuestions!, questions: visibleQuestions }} currentId={myQuestions!.current(visibleQuestions)} scrollProps={scrollProps} /> : undefined;
  const menuContent = bodyMounted ? (
    <View style={styles.menuBody} testID="session.menuSheetBody">
      {renamePresentation ? (
        <View key={renamePresentation.id} style={styles.renameBlock} testID="session.renameBlock">
          <View style={styles.renameInputWrap}>
            <TextInput
              autoFocus
              onChangeText={changeRenameTitle}
              onSubmitEditing={({ nativeEvent }) => submitRename(nativeEvent.text)}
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
                  accessibilityLabel={questionTitle + ' · ' + questionCount}
                  onPress={() => setView('questions')}
                  testID="session.myQuestions.entry" style={({ pressed }) => [styles.topAction, pressed && styles.topActionPressed]}>
                  <List size={iconSize.xl} color={colors.textPrimary} />
                  <Text style={styles.topActionText}>{questionTitle}</Text>
                  <Text style={styles.topActionCount}>{questionCount}</Text>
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
                  icon: entry.icon,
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
              icon: MessageSquarePlus, label: sideChatEntryLabel, onPress: onOpenSideChats, testID: 'session.sideChat.entry',
            }]} /> : <View style={styles.actionGroup}>
              <MenuActionRow icon={MessageSquarePlus} label={sideChatEntryLabel} onPress={onOpenSideChats} testID="session.sideChat.entry" />
            </View>
          ) : null}
          {Platform.OS === 'ios' ? (
            <SessionDetailsNativeActions actions={listedActions.map(action => ({
              icon: menuActionIcon(action, session),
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
              icon: Folder, label: t('session.menu.moveToProject'), disabled: busy,
              onPress: () => projectMove.open(session, onClose, tagDeviceId), testID: 'session.moveToProject',
            }]} /> : <View style={styles.actionGroup}>
              <MenuActionRow icon={Folder} label={t('session.menu.moveToProject')} disabled={busy}
                onPress={() => projectMove.open(session, onClose, tagDeviceId)} testID="session.moveToProject" />
            </View>
          ) : null}

          {workerMode ? null : !messageOnly && isSharedTaskPeer(session.deviceLinkDeviceId) && onLeaveSharing ? (
            Platform.OS === 'ios' ? <SessionDetailsNativeActions actions={[{
              icon: LogOut, label: t('sharedTask.leave'), danger: true, disabled: leavingSharing,
              onPress: onLeaveSharing, testID: 'session.leaveSharingButton',
            }]} /> : <View style={styles.actionGroup}>
              <MenuActionRow icon={LogOut} label={t('sharedTask.leave')} danger disabled={leavingSharing}
                onPress={onLeaveSharing} testID="session.leaveSharingButton" />
            </View>
          ) : !messageOnly && onOpenSharing && !isSharedTaskPeer(session.deviceLinkDeviceId) ? (
            Platform.OS === 'ios' ? <SessionDetailsNativeActions actions={[{
              icon: Link2, label: t('sharedTask.title'),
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
                        icon: menuActionIcon(action, session),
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
                icon: X, label: t('session.sideChat.close'),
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
                actions={[{ icon: Trash2, label: deleteAction.label, testID: deleteAction.testID, disabled: deleteAction.disabled, danger: true, onPress: () => handleAction(deleteAction) }]} />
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
  ) : null;

  const infoContent = bodyMounted ? (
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
  ) : null;

  const renameFooter = bodyMounted && renamePresentation ? (
    <MainWindowActionGroup
      key={renamePresentation.id}
      primaryActions={[{
        accessibilityLabel: t('session.menu.confirmRename'),
        label: t('session.menu.renameSubmit'),
        onPress: () => submitRename(),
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
        onClose={closeMenu}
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
      onBackdropPress={closeMenu}
      onClosed={tagsSheet.parentClosed}
      onRequestClose={() => {
        if (settleSessionMenuBack(view).close) activeRename.current = null;
        handleRequestClose();
      }}
      visible={tagsSheet.parentVisible}
    >
      <SheetSurface
        bottomInset={insets.bottom}
        footer={showingQuestions ? undefined : renameFooter}
        pinnedTop={questionHeader}
        renderScrollContent={questionList}
        onBack={showingQuestions ? () => setView("menu") : undefined}
        backAccessibilityLabel={t("session.menu.backToMenu")}
        heights={heights}
        onClose={closeMenu}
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
  const archive = onArchive ? () => onArchive(onClose) : undefined;
  if (Platform.OS === 'ios') {
    return (
      <>
        {idle ? (
          <SessionDetailsNativeActions
            actions={[{
              icon: CirclePause, label: t('session.collab.idleAction'),
              onPress: idle,
              testID: 'session.workerIdle',
            }]}
          />
        ) : null}
        {archive ? (
          <SessionDetailsNativeActions
            actions={[{
              icon: Archive, label: t('session.collab.archiveConfirm'),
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
