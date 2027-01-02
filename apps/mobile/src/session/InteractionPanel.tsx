import type { MobilePluginPublishRequest } from '@cindy/device-link';
import type { ScrollViewInstance } from 'react-native';
import { IssueConfirmCard, type MobileIssueConfirmRequest } from './IssueConfirmCard';
import { clearIssueConfirmDraft, clearPluginPublishDraft } from './interactionDraftStore';
import {
  PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE,
  PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE,
  askAnswerError,
  askQuestionOptions,
  encodeSingleSelectAnswer,
  hasPluginInstallAlwaysAllowForge,
  matchSpokenAskOptionIndices,
  parseRecommendedOptionLabel,
  type AskQuestionContextTarget,
} from '@cindy/maker-shared/interaction';
import { deviceDisplayName } from '@/device-link/deviceName';
import { PluginSetupNativeActions } from '@/plugins/PluginSetupNativeActions';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { InputHandoffCard } from '@/inputHandoff/InputHandoffCard';
import { parseInputHandoffSnapshotLike } from '@/inputHandoff/inputHandoffNative';
import { mobilePluginSetupActions } from '@/plugins/pluginSetupActions';
import { isPluginMarketSourceIdentity } from '@/plugins/pluginManagementTypes';
import { declaredTaskCardConsent, pluginConsentAllowance } from '@/plugins/pluginConsentAllowance';
import { usePaneViewport } from '@/platform/AdaptiveWindowContext';
import { playHaptic } from '@/platform/haptics';
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { isScopedPeer, isSharedTaskPeer } from '@cindy/device-link';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Maximize2,
  Minimize2,
  Mic,
  Square,
  Minus,
  Pencil,
  Plus,
} from 'lucide-react-native';
import {
  ActivityIndicator,
  Keyboard,
  Linking,
  Image,
  Pressable,
  type PressableProps,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { PaperPlaneIcon } from '@/components/PaperPlaneIcon';
import { Text, TextInput } from '@/components/AppText';
import { ChatFilePathContext, type ChatFilePathContextValue } from '@/session/chatFilePathContext';
import { QuestionReferenceText } from '@/session/QuestionReferenceText';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { asyncQuestionNeedsSupplement, formatAsyncQuestionReplyDisplay, formatAsyncQuestionSupplement, withdrawnQuestionDraftText } from '@cindy/maker-shared/interaction';
import { isExecutionPausedLocks } from '@cindy/maker-shared/queue';
import { useAskCardVoice } from '@/session/useAskCardVoice';
import { AskOptionTitle } from './AskOptionRecommendation';
import { mobileVoiceCallStore, useMobileVoiceCallState } from '@/voice-call/mobileVoiceCallStore';
import { PendingAnswerTrailingInsetContext } from '@/session/usePendingQuestionScroll';

export const AskSheetHeaderWrapContext = createContext<((node: ReactNode) => ReactNode) | null>(null);
import { buildQueuedTextMessage } from '@/session/inputProjection';
import {
  answerKey,
  buildAskQuestionReviewPresentation,
  buildAskUserQuestionDecision,
  buildMobilePermissionCardState,
  buildPendingInteractionQueuePresentation,
  buildPermissionDecision,
  buildPermissionReviewPresentation,
  buildPlanReviewEvidencePresentation,
  buildInteractionResolveActionPresentation,
  buildPluginSetupCancelDecision,
  buildPlanReviewDecision,
  buildRemotePluginSetupPresentation,
  buildCollapsedPendingInteractionPresentation,
  canCollapsePendingInteraction,
  canStartInteractionResolve,
  describePermissionAction,
  encodeMultiSelectAnswer,
  resolveInteractionResilient,
  isPendingInteractionCollapsed,
  isPlanReviewResolveBusy,
  interactionKind,
  normalizeAskQuestions,
  pendingInteractionSummaryText,
  permissionPreviewText,
  planReviewFilePath,
  planReviewPlan,
  readRequestId,
  remoteInteractionHandling,
  selectionFromAnswer,
  sessionScopedPermissionSuggestions,
  selectPendingInteractionByRequestId,
  type AskQuestion,
  type PermissionReviewPresentation,
  type PlanReviewEvidencePresentation,
  type RemotePluginSetupPhase,
  type RemotePluginSetupStep,
} from '@/session/interactionModel';
import {
  askQuestionsIdentity,
  clearAskUserDraft,
  clearPlanReviewDraft,
  readAskUserDraftFor,
  readPlanReviewDraft,
  saveAskUserDraft,
  savePlanReviewDraft,
} from '@/session/interactionDraftStore';
import {
  buildInteractionTouchLayout,
  type InteractionTouchLayout,
} from '@/session/interactionTouchLayout';
import { remoteSessionStore, useRemoteDeviceIdentity, useSessionInputProjection, useSessionRunStatus } from '@/session/remoteSessionStore';
import { findRemoteHistoryView } from '@/session/remoteHistoryViews';
import type { PendingInteraction, RemoteMessage } from '@/session/types';
import { fontWeight, iconStroke, lineHeight, monoFont, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { iconSize, radius, spacing, typeScale } from '@/theme/tokens';
import { contentToPreview } from '@/utils/contentPreview';

const PLAN_PREVIEW_LINE_HEIGHT = 20;

const EMPTY_COLLAPSED_REQUEST_IDS: readonly string[] = [];

const PluginPublishConfirmCard = lazy(async () => ({
  default: (await import('./PluginPublishConfirmCard')).PluginPublishConfirmCard,
}));

const PhoneDiagnosticCard = lazy(async () => ({
  default: (await import('./PhoneDiagnosticCard')).PhoneDiagnosticCard,
}));

const LOCALIZED_INTERACTION_KINDS = new Set([
  'permission',
  'ask_user_question',
  'plan_review',
  'issue_confirm',
  'rename_sessions_confirm',
  'ghost_grant_confirm',
  'plugin_setup',
  'input_handoff',
  'phone_diagnostics',
  'plugin_publish_confirm',
]);

function localizedInteractionKindKey(kind: string): string {
  return LOCALIZED_INTERACTION_KINDS.has(kind) ? kind : 'fallback';
}

export type MobilePlanViewerState = 'half' | 'expanded' | 'minimized' | 'edit';
type RestorablePlanViewerState = Exclude<MobilePlanViewerState, 'minimized'>;

const CompanionInteractionContext = createContext(false);
export interface CompanionInteractionIdentity { name: string; avatar?: ReactNode }
const CompanionIdentityContext = createContext<CompanionInteractionIdentity | null>(null);

export function InteractionPanel({ companionIdentity, hangFromAvatar = false, fileContext, ...props }: Parameters<typeof InteractionPanelContent>[0] & {
  fileContext?: ChatFilePathContextValue | null;
  companion?: boolean;
  companionIdentity?: CompanionInteractionIdentity | null;
  hangFromAvatar?: boolean;
}) {
  const identity = props.companion === true && companionIdentity?.name ? companionIdentity : null;
  const panel = <InteractionPanelContent {...props} />;
  const content = fileContext === undefined ? panel
    : <ChatFilePathContext.Provider value={fileContext}>{panel}</ChatFilePathContext.Provider>;
  return <CompanionInteractionContext.Provider value={props.companion === true}>
    <CompanionIdentityContext.Provider value={identity}>
      <CompanionHungContext.Provider value={hangFromAvatar && !!identity?.avatar}>
        {hangFromAvatar && identity?.avatar ? <CompanionHungRow avatar={identity.avatar}>{content}</CompanionHungRow> : content}
      </CompanionHungContext.Provider>
    </CompanionIdentityContext.Provider>
  </CompanionInteractionContext.Provider>;
}

const CompanionHungContext = createContext(false);
const COMPANION_BUTTON_HEIGHT = 38;
const COMPANION_BUTTON_HIT_SLOP = { top: 3, bottom: 3 } as const;

function CompanionHungRow({ avatar, children }: { avatar: ReactNode; children: ReactNode }) {
  const styles = useInteractionStyles();
  return <View style={styles.companionHungRow} testID="interaction.companionRow">
    <View style={styles.companionHungAvatar}>{avatar}</View>
    <View style={styles.companionHungContent}>{children}</View>
  </View>;
}

function useInteractionStyles() {
  return useThemedStyles<InteractionStyles>(useContext(CompanionInteractionContext) ? makeCompanionStyles : makeStyles);
}

function InteractionPanelContent({
  embedded = false,
  safeAreaBottomInset = 0,
  collapse,
  deviceId,
  fillAvailableHeight = false,
  pinPermissionActions = false,
  sessionId,
  interactions,
  activeRequestId: controlledActiveRequestId,
  onActiveRequestIdChange,
  planViewerState,
  onPlanViewerStateChange,
  getSourceContextTarget,
  onJumpToMessage,
  onError,
}: {
  embedded?: boolean;
  safeAreaBottomInset?: number;
  collapse?: {
    requestIds: readonly string[];
    onToggle(requestId: string): void;
  };
  deviceId: string;
  fillAvailableHeight?: boolean;
  pinPermissionActions?: boolean;
  sessionId: string;
  interactions: PendingInteraction[];
  activeRequestId?: string | null;
  onActiveRequestIdChange?(requestId: string | null): void;
  planViewerState?: MobilePlanViewerState;
  onPlanViewerStateChange?(state: MobilePlanViewerState): void;
  getSourceContextTarget?(item: PendingInteraction): AskQuestionContextTarget | null;
  onJumpToMessage?(clientId: string): void;
  onError(message: string | null): void;
}) {
  const styles = useInteractionStyles();
  const { colors } = useTheme();
  const { t } = useTranslation();
  const maker = useMobileMakerTransport(deviceId);
  const [closingAllAsync, setClosingAllAsync] = useState(false);
  const closeableAsyncAskItems = useMemo(
    () => interactions.filter((entry) =>
      interactionKind(entry) === 'ask_user_question' &&
      entry.request.delivery === 'async' &&
      Boolean(readRequestId(entry)),
    ),
    [interactions],
  );
  const handleCloseAllAsyncQuestions = useCallback(async () => {
    if (closingAllAsync || closeableAsyncAskItems.length === 0) return;
    setClosingAllAsync(true);
    onError(null);
    const decision = buildAskUserQuestionDecision({});
    const batch = remoteSessionStore.beginInteractionBatchSource(sessionId, deviceId);
    const isBatchCurrent = () => batch.isCurrent();
    try {
      for (const original of closeableAsyncAskItems) {
        if (!isBatchCurrent()) break;
        let isCurrent = isBatchCurrent;
        const entry = remoteSessionStore.findBulkDismissTarget(sessionId, deviceId, original);
        if (!entry) continue;
        const reqId = readRequestId(entry);
        if (!reqId) continue;
        const isRetained = entry.retainedDraft === true;
        const isEntryStillVisible = () =>
          remoteSessionStore.getVisiblePendingInteractions(sessionId, deviceId).includes(entry);
        const optimistic = !isRetained;
        if (optimistic) isCurrent = remoteSessionStore.beginOptimisticInteractionDismiss(sessionId, reqId);
        try {
          let ordinaryAccepted = false;
          if (isRetained) {
            let persistedAskRow: RemoteMessage | undefined;
            await asyncQuestionNeedsSupplement(
              () => maker.resolveInteraction(reqId, decision),
              async () => {
                if (!isBatchCurrent() || !isEntryStillVisible() || !entry.persistId) return undefined;
                const rows = await maker.aroundMessagesByClientId(sessionId, entry.persistId, { radius: 0 });
                if (!isBatchCurrent()) return undefined;
                const match = rows.find((row) => row.clientId === entry.persistId && row.role === 'ask_user');
                persistedAskRow = match;
                return match?.content;
              },
              reqId,
            );
            if (!isBatchCurrent()) break;
            if (!isEntryStillVisible()) continue;
            remoteSessionStore.confirmProtectedQuestion(sessionId, reqId);
            if (persistedAskRow) findRemoteHistoryView(deviceId, sessionId)?.invalidate();
          } else {
            await resolveInteractionResilient(maker, sessionId, reqId, decision, {
              isCurrent,
              onAccepted: () => { ordinaryAccepted = true; },
            });
            if (!isBatchCurrent()) break;
            if (!isCurrent()) continue;
          }
          remoteSessionStore.releaseProtectedQuestion(sessionId, reqId);
          clearAskUserDraft(reqId);
          if (optimistic) {
            remoteSessionStore.settleOptimisticInteractionDismiss(sessionId, reqId, {
              kind: 'confirmed',
              accepted: ordinaryAccepted ? { deviceId, item: entry, decision } : undefined,
            });
          }
        } catch (err) {
          if (!isBatchCurrent()) break;
          if (optimistic) {
            if (!isCurrent()) continue;
          } else if (!isEntryStillVisible()) continue;
          if (optimistic) {
            remoteSessionStore.settleOptimisticInteractionDismiss(sessionId, reqId, { kind: 'restore', item: entry });
          }
          onError(isRetained ? t('interaction.panel.decisionNotAccepted') : formatRemoteError(err));
          break;
        }
      }
    } finally {
      batch.close();
      setClosingAllAsync(false);
    }
  }, [closeableAsyncAskItems, closingAllAsync, deviceId, maker, onError, sessionId, t]);
  const [localActiveRequestId, setLocalActiveRequestId] = useState<string | null>(null);
  const activeRequestId = controlledActiveRequestId !== undefined
    ? controlledActiveRequestId
    : localActiveRequestId;
  const setActiveRequestId = (requestId: string | null) => {
    if (controlledActiveRequestId !== undefined) onActiveRequestIdChange?.(requestId);
    else setLocalActiveRequestId(requestId);
  };
  const activeInteraction = useMemo(
    () => selectPendingInteractionByRequestId(interactions, activeRequestId),
    [interactions, activeRequestId],
  );
  const { width: screenWidth } = usePaneViewport();
  useEffect(() => {
    if (!activeRequestId) return;
    if (!interactions.some((item) => readRequestId(item) === activeRequestId)) {
      setActiveRequestId(null);
    }
  }, [activeRequestId, interactions]);
  if (!activeInteraction) return null;
  const kind = interactionKind(activeInteraction);
  const queuePresentation = buildPendingInteractionQueuePresentation(interactions, {
    maxVisible: interactions.length || 1,
  }, mobilePresentationLocalizer);
  const activeRequestIdForPresentation = readRequestId(activeInteraction);
  const selectedQueueItem = queuePresentation.items.find((item) => item.requestId === activeRequestIdForPresentation)
    ?? queuePresentation.active;
  const localizedKindText = (itemKind: string, field: 'title' | 'label') => t(
    `interaction.kinds.${localizedInteractionKindKey(itemKind)}.${field}`,
  );
  const localizedPositionLabel = (index: number) => {
    if (index === 0) return t('interaction.panel.queuePositionCurrent');
    if (index === 1) return t('interaction.panel.queuePositionNext');
    return t('interaction.panel.queuePositionNth', { index: index + 1 });
  };
  const localizeQueueItem = <T extends { kind: string; positionLabel: string }>(item: T, index: number): T => ({
    ...item,
    label: localizedKindText(item.kind, 'label'),
    positionLabel: localizedPositionLabel(index),
    title: localizedKindText(item.kind, 'title'),
  });
  const selectedQueueIndex = queuePresentation.items.findIndex((item) => item.requestId === activeRequestIdForPresentation);
  const activeQueuePresentation = {
    ...queuePresentation,
    active: selectedQueueItem
      ? localizeQueueItem(selectedQueueItem, selectedQueueIndex >= 0 ? selectedQueueIndex : 0)
      : selectedQueueItem,
    items: queuePresentation.items.map((item, index) => ({
      ...localizeQueueItem(item, index),
      active: item.requestId === activeRequestIdForPresentation,
    })),
    title: selectedQueueItem
      ? localizedKindText(selectedQueueItem.kind, 'title')
      : queuePresentation.title,
  };
  const touchLayout = buildInteractionTouchLayout({
    actionCount: resolveActionCount(kind),
    screenWidth,
  });
  const rootLayoutStyle = {
    gap: touchLayout.rootGap,
    paddingBottom: Math.max(spacing.sm, safeAreaBottomInset),
    paddingHorizontal: embedded ? 0 : touchLayout.rootPaddingHorizontal,
  };
  const cardLayoutStyle = {
    gap: touchLayout.cardGap,
    padding: touchLayout.cardPadding,
  };
  if (isSharedTaskPeer(deviceId) && !['permission', 'ask_user_question', 'plan_review'].includes(kind)) {
    return (
      <View style={[styles.root, fillAvailableHeight && styles.rootFill, rootLayoutStyle]} testID="interaction.panel">
        <PendingTaskHeader
          onSelectRequest={setActiveRequestId}
          presentation={activeQueuePresentation}
          touchLayout={touchLayout}
        />
        <View style={[styles.card, cardLayoutStyle]} testID="interaction.readOnlyCard">
          <Text style={styles.kind}>{t('interaction.panel.readOnlyKind')}</Text>
          <Text style={styles.cardTitle}>{t('interaction.panel.readOnlyTitle')}</Text>
          <Text style={styles.body}>{t('sharedTask.waitingHost')}</Text>
          <Text selectable style={styles.body}>{JSON.stringify(activeInteraction.request, null, 2)}</Text>
        </View>
      </View>
    );
  }
  const canToggleCollapsed = !!collapse
    && !!activeRequestIdForPresentation
    && canCollapsePendingInteraction(activeInteraction);
  const collapsed = canToggleCollapsed && isPendingInteractionCollapsed(
    collapse?.requestIds ?? EMPTY_COLLAPSED_REQUEST_IDS,
    activeRequestIdForPresentation,
  );
  const toggleCollapsed = () => {
    if (!activeRequestIdForPresentation) return;
    Keyboard.dismiss();
    collapse?.onToggle(activeRequestIdForPresentation);
  };
  const { accessibilityLabel: collapsedBarLabel, summaryText } = buildCollapsedPendingInteractionPresentation({
    item: activeInteraction,
    queueTitle: activeQueuePresentation.title,
    requestId: activeRequestIdForPresentation,
  });
  if (collapsed) {
    return (
      <View style={[styles.root, rootLayoutStyle]} testID="interaction.panel">
        <InteractionTouchButton
          accessibilityLabel={collapsedBarLabel}
          onPress={toggleCollapsed}
          style={[styles.card, styles.collapsedInteractionBar, { paddingHorizontal: touchLayout.cardPadding }]}
          testID="interaction.panel.collapsedBar"
        >
          <View style={styles.collapsedInteractionText}>
            <Text style={styles.collapsedInteractionLabel}>
              {summaryText && kind === 'ask_user_question'
                ? (activeQueuePresentation.active?.label ?? activeQueuePresentation.title)
                : activeQueuePresentation.title}
            </Text>
            {summaryText ? (
              <Text numberOfLines={1} style={styles.collapsedInteractionTitle}>{summaryText}</Text>
            ) : null}
          </View>
          <View style={styles.compactHeaderActions}>
            {activeQueuePresentation.totalCount > 1 ? (
              <Text style={styles.collapsedInteractionMeta} testID="interaction.panel.collapsedCount">
                {Math.max(0, selectedQueueIndex) + 1}/{activeQueuePresentation.totalCount}
              </Text>
            ) : null}
            <Text style={styles.collapsedInteractionMeta}>{t('interaction.panel.collapsedHint')}</Text>
            <View style={styles.iconControl}>
              <Plus color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            </View>
          </View>
        </InteractionTouchButton>
      </View>
    );
  }
  return (
    <View style={[styles.root, kind === 'issue_confirm' && activeInteraction.request.remoteConfirmSupported === true && styles.selfContainedCard, fillAvailableHeight && styles.rootFill, rootLayoutStyle]} testID="interaction.panel">
      {activeQueuePresentation.totalCount <= 1 && (kind === 'input_handoff' || (kind === 'issue_confirm' && activeInteraction.request.remoteConfirmSupported === true)) ? null : (
        <PendingTaskHeader
          interactions={interactions}
          closingAllAsync={closingAllAsync}
          onCloseAllAsync={closeableAsyncAskItems.length > 1 ? () => void handleCloseAllAsyncQuestions() : undefined}
          onCollapse={canToggleCollapsed ? toggleCollapsed : undefined}
          onSelectRequest={setActiveRequestId}
          presentation={activeQueuePresentation}
          touchLayout={touchLayout}
        />
      )}
      <InteractionItem
        key={readRequestId(activeInteraction) ?? `${interactionKind(activeInteraction)}-${JSON.stringify(activeInteraction.request)}`}
        deviceId={deviceId}
        sessionId={sessionId}
        item={activeInteraction}
        embedded={embedded}
        pinPermissionActions={pinPermissionActions}
        planViewerState={planViewerState}
        onPlanViewerStateChange={onPlanViewerStateChange}
        sourceContextTarget={getSourceContextTarget?.(activeInteraction) ?? null}
        onJumpToMessage={onJumpToMessage ? (clientId) => {
          onJumpToMessage(clientId);
          if (canToggleCollapsed && !collapsed) toggleCollapsed();
        } : undefined}
        onError={onError}
        touchLayout={touchLayout}
        onCollapse={kind === 'issue_confirm' && activeQueuePresentation.totalCount <= 1 && canToggleCollapsed ? toggleCollapsed : undefined}
      />
    </View>
  );
}

function resolveActionCount(kind: string): number {
  if (kind === 'permission') return 3;
  if (kind === 'plan_review') return 3;
  if (kind === 'ask_user_question') return 3;
  return 1;
}

type InteractionStyles = ReturnType<typeof makeStyles> | ReturnType<typeof makeCompanionStyles>;

function cardStyle(styles: InteractionStyles, touchLayout: InteractionTouchLayout, companion = false): StyleProp<ViewStyle> {
  if (companion) return [styles.card, { gap: spacing.sm, padding: spacing.lg }];
  return [
    styles.card,
    {
      gap: touchLayout.cardGap,
      padding: touchLayout.cardPadding,
    },
  ];
}

function actionsStyle(styles: InteractionStyles, touchLayout: InteractionTouchLayout, companion = false): StyleProp<ViewStyle> {
  if (companion) return [styles.actions, { gap: spacing.sm, justifyContent: 'flex-end', marginTop: spacing.sm }];
  return [
    styles.actions,
    {
      gap: touchLayout.actionGap,
    },
  ];
}

const CompanionActionsStackContext = createContext<{ stacked: boolean; onWrap(): void } | null>(null);
const STACKED_COMPANION_BUTTON = { flexBasis: 'auto', width: '100%' } as const;

function InteractionActions({ touchLayout, children }: { touchLayout: InteractionTouchLayout; children: ReactNode }) {
  const styles = useInteractionStyles();
  const companion = useContext(CompanionInteractionContext);
  const [stacked, setStacked] = useState(false);
  const stack = useMemo(() => ({ stacked, onWrap: () => setStacked(true) }), [stacked]);
  if (!companion) return <View style={actionsStyle(styles, touchLayout)}>{children}</View>;
  return <CompanionActionsStackContext.Provider value={stack}>
    <View style={actionsStyle(styles, touchLayout, true)} testID={stacked ? 'interaction.actions.stacked' : undefined}>{children}</View>
  </CompanionActionsStackContext.Provider>;
}

function resolveButtonLayoutStyle(
  touchLayout: InteractionTouchLayout,
  variant: 'primary' | 'secondary' | 'inline',
  companion = false,
): StyleProp<ViewStyle> {
  if (companion) return { minHeight: COMPANION_BUTTON_HEIGHT, flexGrow: 0, flexShrink: 1, maxWidth: '100%' };
  return {
    minHeight: touchLayout.actionButtonMinHeight,
    minWidth: variant === 'inline' ? touchLayout.inlineButtonMinWidth : touchLayout.actionButtonMinWidth,
  };
}

function PendingTaskHeader({
  interactions,
  closingAllAsync = false,
  onCloseAllAsync,
  onCollapse,
  onSelectRequest,
  presentation,
  touchLayout,
}: {
  interactions?: readonly PendingInteraction[];
  closingAllAsync?: boolean;
  onCloseAllAsync?(): void;
  onCollapse?(): void;
  onSelectRequest(requestId: string | null): void;
  presentation: ReturnType<typeof buildPendingInteractionQueuePresentation>;
  touchLayout: InteractionTouchLayout;
}) {
  const styles = useInteractionStyles();
  const companion = useContext(CompanionInteractionContext);
  const wrapHeader = useContext(AskSheetHeaderWrapContext);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const activeIndex = Math.max(0, presentation.items.findIndex((item) => item.active));
  const nextItem = presentation.items.length > 1
    ? presentation.items[(activeIndex + 1) % presentation.items.length]
    : null;
  const summaryByRequestId = useMemo(() => {
    const map = new Map<string, string>();
    for (const raw of interactions ?? []) {
      const id = readRequestId(raw);
      if (!id) continue;
      const summary = pendingInteractionSummaryText(raw);
      if (summary) map.set(id, summary);
    }
    return map;
  }, [interactions]);
  if (companion && presentation.totalCount <= 1 && !onCollapse) return null;
  const headerRow = (
    <View
      collapsable={false}
      style={[
        styles.taskHeader,
        {
          gap: touchLayout.taskHeaderGap,
          minHeight: touchLayout.taskHeaderMinHeight,
        },
      ]}
    >
      <View style={styles.taskHeaderText}>
        {!companion && <Text style={styles.taskEyebrow}>{t('interaction.panel.pendingRequests')}</Text>}
        {!companion && <Text numberOfLines={1} style={styles.taskTitle}>{presentation.title}</Text>}
      </View>
      {presentation.totalCount > 1 ? (
        <InteractionTouchButton
          accessibilityLabel={nextItem ? t('interaction.panel.queueSwitchTo', { position: nextItem.positionLabel, label: nextItem.label }) : t('interaction.panel.queueSwitchGeneric')}
          disabled={!nextItem?.requestId}
          onPress={() => onSelectRequest(nextItem?.requestId ?? null)}
          style={[styles.taskCountPill, { minHeight: touchLayout.taskCountPillMinHeight }]}
          testID="interaction.queuePreview.next"
        >
          <Text style={styles.taskCountText}>
            ‹ {activeIndex + 1}/{presentation.totalCount} ›
          </Text>
        </InteractionTouchButton>
      ) : null}
      {onCloseAllAsync && presentation.totalCount <= 1 ? (
        <InteractionTouchButton
          accessibilityLabel={t('interaction.panel.closeAllAsync')}
          disabled={closingAllAsync}
          onPress={onCloseAllAsync}
          style={[styles.taskCollapseButton, { minHeight: touchLayout.taskCountPillMinHeight }]}
          testID="interaction.queueOverview.closeAll"
        >
          <Text style={styles.taskCollapseText}>{t('interaction.panel.closeAllAsync')}</Text>
        </InteractionTouchButton>
      ) : null}
      {onCollapse ? (
        <InteractionTouchButton
          accessibilityLabel={t('interaction.panel.collapsePendingCard')}
          onPress={onCollapse}
          style={[styles.taskCollapseButton, { minHeight: touchLayout.taskCountPillMinHeight }]}
          testID="interaction.panel.collapseButton"
        >
          <Minus color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          <Text style={styles.taskCollapseText}>{t('interaction.panel.collapse')}</Text>
        </InteractionTouchButton>
      ) : null}
    </View>
  );
  return (
    <View style={styles.taskHeaderWrap} testID="interaction.panelHeader">
      {wrapHeader ? wrapHeader(headerRow) : headerRow}
      {presentation.totalCount > 1 ? (
        <View style={styles.queueOverviewBar}>
          <ScrollView
            horizontal
            nestedScrollEnabled
            showsHorizontalScrollIndicator={false}
            style={styles.queueOverviewScroll}
            contentContainerStyle={styles.queueOverviewRow}
            testID="interaction.queueOverview"
          >
            {presentation.items.map((queueItem, idx) => {
              const summary = queueItem.requestId ? summaryByRequestId.get(queueItem.requestId) : undefined;
              const chipText = summary ? `${idx + 1}. ${summary}` : `${idx + 1}. ${queueItem.label}`;
              return (
                <InteractionTouchButton
                  key={queueItem.requestId ?? `${queueItem.kind}-${idx}`}
                  accessibilityLabel={chipText}
                  disabled={!queueItem.requestId}
                  onPress={() => onSelectRequest(queueItem.requestId)}
                  selected={queueItem.active}
                  style={[styles.queueChip, queueItem.active && styles.queueChipActive]}
                  testID={`interaction.queueOverview.item.${idx}`}
                >
                  <Text
                    numberOfLines={1}
                    style={[styles.queueChipText, queueItem.active && styles.queueChipTextActive]}
                  >
                    {chipText}
                  </Text>
                </InteractionTouchButton>
              );
            })}
          </ScrollView>
          {onCloseAllAsync ? (
            <InteractionTouchButton
              accessibilityLabel={t('interaction.panel.closeAllAsync')}
              disabled={closingAllAsync}
              onPress={onCloseAllAsync}
              style={styles.queueCloseAllButton}
              testID="interaction.queueOverview.closeAll"
            >
              <Text style={styles.taskCollapseText}>{t('interaction.panel.closeAllAsync')}</Text>
            </InteractionTouchButton>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function InteractionItem({
  deviceId,
  sessionId,
  item,
  embedded,
  pinPermissionActions,
  planViewerState,
  onPlanViewerStateChange,
  sourceContextTarget,
  onJumpToMessage,
  onError,
  touchLayout,
  onCollapse,
}: {
  deviceId: string;
  sessionId: string;
  item: PendingInteraction;
  embedded: boolean;
  pinPermissionActions: boolean;
  planViewerState?: MobilePlanViewerState;
  onPlanViewerStateChange?(state: MobilePlanViewerState): void;
  sourceContextTarget?: AskQuestionContextTarget | null;
  onJumpToMessage?(clientId: string): void;
  onError(message: string | null): void;
  touchLayout: InteractionTouchLayout;
  onCollapse?(): void;
}) {
  const { t } = useTranslation();
  const maker = useMobileMakerTransport(deviceId);
  const inputProjection = useSessionInputProjection(sessionId);
  const runStatus = useSessionRunStatus(sessionId);
  const [busy, setBusy] = useState(false);
  const submittingRequestIdRef = useRef<string | null>(null);
  const snoozingQuestionRef = useRef<string | null>(null);
  const requestId = readRequestId(item);
  const kind = interactionKind(item);

  const submitDecision = async (
    decision: Record<string, unknown>,
    options: { optimisticDismiss?: boolean; resolvedRevision?: number } = {},
  ) => {
    if (!canStartInteractionResolve({ requestId, submittingRequestId: submittingRequestIdRef.current })) return;
    const currentRequestId = requestId;
    if (!currentRequestId) return;
    const optimisticDismiss = options.optimisticDismiss !== false && item.retainedDraft !== true;
    playHaptic('commit');
    submittingRequestIdRef.current = currentRequestId;
    setBusy(true);
    onError(null);
    const itemSnapshot = item;
    const current = () => !item.retainedDraft || (
      remoteSessionStore.getVisiblePendingInteractions(sessionId, deviceId).includes(item) &&
      (inputProjection.queuePaused || !remoteSessionStore.getInputProjection(sessionId).queuePaused)
    );
    let active = current;
    if (optimisticDismiss) {
      active = remoteSessionStore.beginOptimisticInteractionDismiss(sessionId, currentRequestId, {
        item: itemSnapshot,
        decision,
      });
    }
    try {
      let retainedDraftUsedSupplement = false;
      let retainedResolvedLocally = false;
      let ordinaryResolvedLocally = false;
      let retainedPersistedAskRow: RemoteMessage | undefined;
      if (item.retainedDraft) {
        const needsSupplement = await asyncQuestionNeedsSupplement(
          async () => {
            const receipt = await maker.resolveInteraction(currentRequestId, decision);
            if (receipt && receipt.accepted === true) retainedResolvedLocally = true;
            return receipt;
          },
          async () => {
            if (!current() || !item.persistId) return undefined;
            const rows = await maker.aroundMessagesByClientId(sessionId, item.persistId, { radius: 0 });
            const match = rows.find((row) => row.clientId === item.persistId && row.role === 'ask_user');
            retainedPersistedAskRow = match;
            return match?.content;
          }, currentRequestId,
        );
        if (!current()) return;
        const text = formatAsyncQuestionSupplement(normalizeAskQuestions(item.request.questions),
          (decision.answers ?? {}) as Record<string, string>, { late: !runStatus.isRunning });
        if (needsSupplement && text) {
          retainedDraftUsedSupplement = true;
          const session = await maker.getSession(sessionId);
          if (!current()) return;
          const answerText = formatAsyncQuestionSupplement(normalizeAskQuestions(item.request.questions),
            (decision.answers ?? {}) as Record<string, string>);
          const answerId = bytesToHex(sha256(answerText));
          const queued = buildQueuedTextMessage(session, formatAsyncQuestionReplyDisplay(normalizeAskQuestions(item.request.questions),
            (decision.answers ?? {}) as Record<string, string>), new Date(), `question-reply:${currentRequestId}:${answerId}`, { planMode: false });
          queued.text = text;
          const steered = inputProjection.queuePaused ? false
            : await maker.input.steer(sessionId, queued, { touchUserSend: true });
          if (!current()) return;
          if (steered !== true && steered !== false) throw new Error('Supplement receipt unavailable');
          if (!steered) {
            let projection = await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now() });
            if (!current()) return;
            if (projection.queuePaused && inputProjection.queuePaused && !isExecutionPausedLocks(projection.queueInteractionLocks)) {
              projection = await maker.input.resume(sessionId, { resumeExecution: false });
            }
            if (!current()) return;
            remoteSessionStore.setInputProjection(sessionId, projection);
          }
        }
      } else {
        await resolveInteractionResilient(maker, sessionId, currentRequestId, decision, {
          isCurrent: active,
          onAccepted: () => { ordinaryResolvedLocally = true; },
        });
        if (!active()) return;
      }
      if (item.retainedDraft) {
        const accepted = retainedResolvedLocally && !retainedDraftUsedSupplement && !retainedPersistedAskRow;
        remoteSessionStore.confirmProtectedQuestion(sessionId, currentRequestId, accepted ? { deviceId, decision } : undefined);
        if (retainedPersistedAskRow) {
          if (typeof retainedPersistedAskRow.createdAt === 'string') remoteSessionStore.mergeMessages(sessionId, [retainedPersistedAskRow]);
          findRemoteHistoryView(deviceId, sessionId)?.invalidate();
        }
      }
      remoteSessionStore.releaseProtectedQuestion(sessionId, currentRequestId);
      if (kind === 'ask_user_question') clearAskUserDraft(currentRequestId);
      if (kind === 'plan_review') clearPlanReviewDraft(currentRequestId);
      if (kind === 'issue_confirm') clearIssueConfirmDraft(currentRequestId);
      if (kind === 'plugin_publish_confirm') {
        clearPluginPublishDraft(currentRequestId);
        remoteSessionStore.dismissInteraction(sessionId, currentRequestId);
      }
      if (optimisticDismiss || kind === 'plugin_publish_confirm') {
        remoteSessionStore.settleOptimisticInteractionDismiss(sessionId, currentRequestId, {
          kind: 'confirmed',
          accepted: optimisticDismiss && ordinaryResolvedLocally
            ? { deviceId, item: itemSnapshot, decision }
            : undefined,
        });
      } else if (options.resolvedRevision !== undefined) {
        remoteSessionStore.markInteractionRevisionResolved(
          sessionId,
          currentRequestId,
          options.resolvedRevision,
        );
      }
    } catch (err) {
      if (!active()) return;
      if (optimisticDismiss) {
        remoteSessionStore.settleOptimisticInteractionDismiss(sessionId, currentRequestId, {
          kind: 'restore',
          item: itemSnapshot,
        });
      }
      onError(item.retainedDraft ? t('interaction.panel.decisionNotAccepted') : formatRemoteError(err));
    } finally {
      if (submittingRequestIdRef.current === currentRequestId) {
        submittingRequestIdRef.current = null;
      }
      setBusy(false);
    }
  };

  if (!requestId) {
    return (
      <UnsupportedCard
        message={t('interaction.panel.missingRequestId')}
        request={item.request}
        touchLayout={touchLayout}
      />
    );
  }

  if (kind === 'permission') {
    return (
      <PermissionCard
        allowTrustShare={!isSharedTaskPeer(deviceId) && !isScopedPeer(deviceId)}
        pinActions={pinPermissionActions}
        key={readRequestId(item)}
        busy={busy}
        item={item}
        onDecision={(decision) => void submitDecision(decision)}
        touchLayout={touchLayout}
        onError={onError}
      />
    );
  }
  if (kind === 'ask_user_question') {
    return (
      <AskUserQuestionCard
        busy={busy}
        deviceId={deviceId}
        sessionId={sessionId}
        item={item}
        onDecision={(decision) => void submitDecision(decision)}
        sourceContextTarget={sourceContextTarget}
        onJumpToMessage={onJumpToMessage}
        onStartAnswer={() => {
          remoteSessionStore.protectAsyncQuestion(sessionId, item);
          if (item.request.isBlocking === false && requestId && snoozingQuestionRef.current !== requestId) {
            snoozingQuestionRef.current = requestId;
            void maker.resolveInteraction(requestId, { kind: 'ask_user_question', answers: {}, inProgress: true })
              .catch(() => { snoozingQuestionRef.current = null; });
          }
        }}
        resumeOnSubmit={item.retainedDraft && !isExecutionPausedLocks(inputProjection.queueInteractionLocks)
          && (inputProjection.queuePaused || !runStatus.isRunning)}
        touchLayout={touchLayout}
      />
    );
  }
  if (kind === 'plan_review') {
    return (
      <PlanReviewCard
        busy={busy}
        item={item}
        onDecision={(decision) => void submitDecision(decision)}
        viewerState={planViewerState}
        onViewerStateChange={onPlanViewerStateChange}
        touchLayout={touchLayout}
      />
    );
  }
  if (kind === 'issue_confirm' && item.request.remoteConfirmSupported === true && !isSharedTaskPeer(deviceId)) {
    return <IssueConfirmCard key={requestId} request={item.request as unknown as MobileIssueConfirmRequest}
      busy={busy} inline={embedded} onCollapse={onCollapse} onDecision={(decision) => void submitDecision(decision)} />;
  }
  if (kind === 'issue_confirm' || kind === 'rename_sessions_confirm' || kind === 'ghost_grant_confirm') {
    return (
      <UnsupportedCard
        message={t('interaction.panel.desktopConfirmUnsupported')}
        request={kind === 'ghost_grant_confirm' ? { kind, requestId } : item.request}
        touchLayout={touchLayout}
      />
    );
  }
  if (kind === 'plugin_publish_confirm' && deviceId && !isScopedPeer(deviceId)) {
    return <Suspense fallback={<ActivityIndicator />}><PluginPublishConfirmCard key={requestId} sessionId={sessionId} request={item.request as unknown as MobilePluginPublishRequest}
      busy={busy} onDecision={decision => void submitDecision({ ...decision, sessionId }, { optimisticDismiss: false })} /></Suspense>;
  }
  if (kind === 'phone_diagnostics' && deviceId && !isScopedPeer(deviceId)) {
    return <Suspense fallback={<ActivityIndicator />}>
      <PhoneDiagnosticCard deviceId={deviceId} sessionId={sessionId} item={item} />
    </Suspense>;
  }
  if (kind === 'input_handoff') {
    const snapshot = parseInputHandoffSnapshotLike(item.request);
    if (!snapshot || !deviceId || isSharedTaskPeer(deviceId)) {
      return (
        <UnsupportedCard
          message={t('interaction.panel.unsupportedType')}
          request={item.request}
          touchLayout={touchLayout}
        />
      );
    }
    return (
      <InputHandoffCard
        key={snapshot.requestId}
        deviceId={deviceId}
        snapshot={snapshot}
        decisionBusy={busy}
        onDecision={(decision) => void submitDecision(decision, { optimisticDismiss: false })}
        onQuietDecision={(decision) => {
          if (requestId) void resolveInteractionResilient(maker, sessionId, requestId, decision).catch(() => undefined);
        }}
      />
    );
  }
  if (kind === 'plugin_setup') {
    const cancelDecision = remoteInteractionHandling(item) === 'cancel-only'
      ? buildPluginSetupCancelDecision(item.request)
      : null;
    return (
      <PluginSetupCard
        deviceId={deviceId}
        busy={busy}
        cancel={cancelDecision
          ? {
            accessibilityLabel: t('interaction.panel.cancelRequestAccessibility'),
            label: t('interaction.panel.cancelRequest'),
            onPress: () => void submitDecision(cancelDecision, {
              optimisticDismiss: false,
              resolvedRevision: cancelDecision.expectedRevision,
            }),
          }
          : null}
        item={item}
        requestId={requestId}
        touchLayout={touchLayout}
      />
    );
  }
  return (
    <UnsupportedCard
      message={t('interaction.panel.unsupportedType')}
      request={item.request}
      touchLayout={touchLayout}
    />
  );
}

function PermissionCard({
  allowTrustShare = true,
  onError,
  busy,
  item,
  onDecision,
  pinActions,
  touchLayout,
}: {
  allowTrustShare?: boolean;
  onError(message: string | null): void;
  busy: boolean;
  item: PendingInteraction;
  onDecision(decision: Record<string, unknown>): void;
  pinActions: boolean;
  touchLayout: InteractionTouchLayout;
}) {
  const styles = useInteractionStyles();
  const isMcpUrl = item.request.toolName === 'mcp_url';
  const url = (item.request.input as { url?: string })?.url;
  const { t, i18n: i18nInstance } = useTranslation();
  const { displayRequest, presentation } = useMemo(() => {
    const displayRequest = safePluginInstallRequest(item.request);
    return { displayRequest, presentation: buildPermissionReviewPresentation(displayRequest, mobilePresentationLocalizer) };
  }, [i18nInstance.language, item.request]);
  const companion = useContext(CompanionInteractionContext);
  const companionIdentity = useContext(CompanionIdentityContext);
  const hung = useContext(CompanionHungContext);
  const suggestions = sessionScopedPermissionSuggestions(item.request.suggestions);
  const requestId = readRequestId(item);
  const [armedDecision, setArmedDecision] = useState<'allow-once' | 'always-allow' | 'trust-share' | null>(null);
  const avatar = item.request.toolName === 'cindy.group.avatar';
  const preview = (item.request.input as { preview?: unknown } | undefined)?.preview;
  const [loadedAvatar, setLoadedAvatar] = useState<string | null>(null);
  const isPluginInstall = item.request.toolName === 'cindy.plugin.install';
  const sharedProviderTrust = allowTrustShare && !isPluginInstall ? presentation.sharedProviderTrust ?? null : null;
  const installInput = isPluginInstall
    ? item.request.input as { operation?: unknown; origin?: unknown; source?: unknown; originSourceChanged?: unknown } | null : null;
  const isFirstInstall = installInput?.operation === 'install';
  const installSource = isPluginInstall && installInput?.origin === 'custom-market' && isPluginMarketSourceIdentity(installInput.source)
    ? installInput.source : undefined;
  const installSourceUnverified = isPluginInstall
    && !pluginConsentAllowance(null, declaredTaskCardConsent(item.request.input, '')).allow;
  const installRepository = installSource
    ? installSource.kind === 'local' ? t('plugins.notice.consentSource.localFolder')
      : installSource.ref
        ? t('plugins.notice.consentSource.repositoryRef', { repository: installSource.repository, ref: installSource.ref })
        : t('plugins.notice.consentSource.repository', { repository: installSource.repository })
    : undefined;
  const [showInstallDetails, setShowInstallDetails] = useState(false);
  const installSummary = isPluginInstall && !showInstallDetails;
  const permissionState = buildMobilePermissionCardState({ armedDecision, presentation });
  const requestDecision = (
    action: 'allow-once' | 'always-allow' | 'trust-share',
    decision: Record<string, unknown>,
  ) => {
    const needsTwoTap = action === 'trust-share' || permissionState.isHighRisk;
    if (needsTwoTap && armedDecision !== action) {
      setArmedDecision(action);
      return;
    }
    onDecision(decision);
  };

  const denyButton = (
    <ResolveButton
      key="deny"
      accessibilityLabel={t(isMcpUrl ? 'interaction.permission.mcpCancel' : 'interaction.permission.denyAccessibility')}
      busy={busy}
      label={t(isMcpUrl ? 'interaction.permission.mcpCancel' : 'interaction.permission.deny')}
      onPress={() => onDecision(buildPermissionDecision('deny', { reason: 'User denied' }))}
      requestId={requestId}
      touchStyle={resolveButtonLayoutStyle(touchLayout, 'secondary', companion)}
      testID="interaction.permission.denyButton"
      variant="secondary"
    />
  );
  const canAlwaysAllowForgePlugin =
    isPluginInstall &&
    allowTrustShare &&
    !installSourceUnverified &&
    (isFirstInstall || !installSummary) &&
    hasPluginInstallAlwaysAllowForge(item.request.suggestions);
  const alwaysButton = canAlwaysAllowForgePlugin ? (
    <ResolveButton
      key="always"
      accessibilityLabel={t('interaction.permission.alwaysAllowForgePluginAccessibility')}
      busy={busy}
      label={t('interaction.permission.alwaysAllowForgePlugin')}
      onPress={() => onDecision(
        buildPermissionDecision('allow', { permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE] }),
      )}
      requestId={requestId}
      touchStyle={resolveButtonLayoutStyle(touchLayout, 'secondary', companion)}
      testID="interaction.permission.alwaysAllowButton"
      variant="secondary"
    />
  ) : !isPluginInstall && permissionState.canShowAlwaysAllow ? (
    <ResolveButton
      key="always"
      accessibilityLabel={t('interaction.permission.alwaysAllowAccessibility')}
      armed={armedDecision === 'always-allow'}
      busy={busy}
      confirmLabel={t('interaction.permission.alwaysAllowConfirm')}
      label={t('interaction.permission.alwaysAllow')}
      onPress={() => requestDecision(
        'always-allow',
        buildPermissionDecision('allow', { permissionUpdates: suggestions }),
      )}
      requestId={requestId}
      touchStyle={resolveButtonLayoutStyle(touchLayout, 'secondary', companion)}
      testID="interaction.permission.alwaysAllowButton"
      variant="secondary"
    />
  ) : null;
  const allowButton = (
    <ResolveButton
      key="allow"
      disabled={(avatar && (!requestId || loadedAvatar !== requestId)) || (installSourceUnverified && (isFirstInstall || !installSummary))}
      accessibilityLabel={t(isFirstInstall ? 'interaction.permission.install' : installSummary ? 'interaction.companion.details' : isMcpUrl ? 'interaction.permission.mcpComplete' : 'interaction.permission.allowOnceAccessibility')}
      armed={armedDecision === 'allow-once'}
      busy={busy}
      confirmLabel={t('interaction.permission.allowOnceConfirm')}
      label={t(isFirstInstall ? 'interaction.permission.install' : installSummary ? 'interaction.companion.details' : isMcpUrl ? 'interaction.permission.mcpComplete' : 'interaction.permission.allowOnce')}
      onPress={() => installSummary && !isFirstInstall ? setShowInstallDetails(true) : requestDecision('allow-once',
        buildPermissionDecision('allow', avatar ? { updatedInput: { groupAvatarPreview: requestId } } : undefined))}
      requestId={requestId}
      touchStyle={resolveButtonLayoutStyle(touchLayout, 'primary', companion)}
      testID="interaction.permission.allowOnceButton"
      variant="primary"
    />
  );
  const details = (
    <>
      {companion ? <>
        <View style={styles.companionCaption} testID="interaction.permission.requester">
          {!hung ? companionIdentity?.avatar : null}
          <View style={styles.companionHeaderCopy}>
            <Text style={styles.cardTitle}>{!hung && companionIdentity
              ? t('interaction.companion.permissionRequest', { name: companionIdentity.name }) : permissionState.title}</Text>
            {!hung && companionIdentity ? <Text style={styles.kind}>{permissionState.title}</Text> : null}
          </View>
        </View>
        {!installSummary && presentation.description ? <Text style={styles.companionDescription}>{presentation.description}</Text> : null}
      </> : <View style={styles.compactCardHeader}>
        <Text style={styles.kind}>{t('interaction.permission.kind')}</Text>
        <Text numberOfLines={1} style={styles.compactCardTitle}>{permissionState.title}</Text>
      </View>}
      {isMcpUrl && url && /^https?:\/\//i.test(url) ? <Text accessibilityRole="link"
        style={[styles.cardTitle, { textDecorationLine: 'underline' }]}
        onPress={() => { void Linking.openURL(url).catch((error) => onError(formatRemoteError(error))); }}>
        {url}
      </Text> : null}
      {avatar ? <>
        {!companion && presentation.description ? <Text style={styles.body}>{presentation.description}</Text> : null}
        {typeof preview === 'string' && preview.startsWith('data:image/jpeg;base64,') && (
          <Image key={requestId} source={{ uri: preview }} accessibilityLabel={presentation.description ?? permissionState.title}
            style={{ width: 112, height: 112, borderRadius: radius.pill }} onLoad={() => setLoadedAvatar(requestId)} />
        )}
      </> : installSummary ? <Text style={styles.body}>{presentation.description?.split('\n', 1)[0]}</Text> : isMcpUrl ? (!companion && presentation.description ? <Text style={styles.body}>{presentation.description}</Text> : null) : <PermissionEvidence
        input={displayRequest.input}
        armed={armedDecision === 'allow-once' || armedDecision === 'always-allow'}
        presentation={presentation}
        riskWarningText={permissionState.riskWarningText}
        touchLayout={touchLayout}
      />}
      {!isPluginInstall && permissionState.canShowAlwaysAllow && presentation.sessionAllowScope ? (
        <Text style={styles.body} testID="interaction.permission.sessionAllowScope">
          {t('interaction.permission.sessionAllowScope', { scope: presentation.sessionAllowScope.join(t('interaction.permission.sessionAllowScopeSeparator')) })}
        </Text>
      ) : null}
      {installRepository ? <Text style={styles.body} testID="interaction.permission.installRepository">{installRepository}</Text> : null}
      {isPluginInstall && installInput?.originSourceChanged === true
        && (installInput.origin === 'market' || installInput.origin === 'custom-market') ? (
        <Text style={styles.body} testID="interaction.permission.installOriginSourceChanged">
          {t(installInput.origin === 'market' ? 'plugins.notice.consentSource.marketSourceChanged'
            : installSource?.kind === 'git' ? 'plugins.notice.consentSource.originSourceChanged'
              : 'plugins.notice.consentSource.sourceChangedIsolated')}
        </Text>
      ) : null}
      {installSourceUnverified ? (
        <Text style={styles.body} testID="interaction.permission.installSourceUnverified">
          {t('interaction.permission.installSourceUnverified')}
        </Text>
      ) : null}
      {sharedProviderTrust ? (
        <View style={styles.permissionTrustBox} testID="interaction.permission.trustShareBox">
          <View style={styles.permissionTrustCopy}>
            <Text style={styles.permissionTrustTitle}>
              {sharedProviderTrust.providerLabel
                ? t('interaction.permission.trustShareTitleWithProvider', {
                    name: sharedProviderTrust.ownerName,
                    provider: sharedProviderTrust.providerLabel,
                  })
                : t('interaction.permission.trustShareTitle', {
                    name: sharedProviderTrust.ownerName,
                  })}
            </Text>
            <Text style={styles.permissionTrustBody}>
              {t('interaction.permission.trustShareScope')}
            </Text>
          </View>
          <ResolveButton
            accessibilityLabel={t('interaction.permission.trustShareAccessibility', {
              name: sharedProviderTrust.ownerName,
            })}
            armed={armedDecision === 'trust-share'}
            busy={busy}
            confirmLabel={t('interaction.permission.trustShareConfirm')}
            label={t('interaction.permission.trustShareAction')}
            onPress={() => requestDecision(
              'trust-share',
              buildPermissionDecision('allow', { permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE] }),
            )}
            requestId={requestId}
            touchStyle={styles.permissionTrustButton}
            testID="interaction.permission.trustShareButton"
            variant="secondary"
          />
        </View>
      ) : null}
      {isFirstInstall && <InteractionTouchButton
        accessibilityLabel={t(showInstallDetails ? 'interaction.panel.collapse' : 'interaction.companion.details')} expanded={showInstallDetails}
        disabled={busy} onPress={() => setShowInstallDetails(open => !open)} style={styles.companionDetailsButton}
        testID="interaction.permission.installDetailsButton">
        <Text style={styles.companionDetailsText}>{t(showInstallDetails ? 'interaction.panel.collapse' : 'interaction.companion.details')}</Text>
      </InteractionTouchButton>}
    </>
  );
  return (
    <View style={[cardStyle(styles, touchLayout, companion), pinActions && styles.permissionScrollable]} testID="interaction.permission.card">
      {pinActions ? (
        <ScrollView
          style={styles.permissionScrollable}
          contentContainerStyle={{ gap: companion ? spacing.sm : touchLayout.cardGap }}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          testID="interaction.permission.scroll"
        >
          {details}
        </ScrollView>
      ) : details}
      <InteractionActions touchLayout={touchLayout}>
        {[denyButton, alwaysButton, allowButton]}
      </InteractionActions>
    </View>
  );
}

function PermissionEvidence({
  input,
  armed,
  presentation,
  riskWarningText,
  touchLayout,
}: {
  input: unknown;
  armed: boolean;
  presentation: PermissionReviewPresentation;
  riskWarningText: string | null;
  touchLayout: InteractionTouchLayout;
}) {
  const styles = useInteractionStyles();
  const { t } = useTranslation();
  const companion = useContext(CompanionInteractionContext);
  const { colors } = useTheme();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const fields = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const facts = useMemo(() => Object.entries(fields).filter((entry): entry is [string, string] =>
    typeof entry[1] === 'string' && ['path', 'file_path', 'url', 'command', 'ghost_id', 'tool'].includes(entry[0])), [input]);
  const fullDetails = useMemo(() => {
    if (!Object.keys(fields).length) return presentation.code;
    const action = describePermissionAction(presentation.toolName, fields as Record<string, unknown>);
    if (!action.files) return JSON.stringify(fields, null, 2);
    const others = action.patch ? [] : Object.entries(fields).filter(([key, value]) => key !== 'changes' && value !== null);
    return [
      permissionPreviewText(action, { maxLength: Number.POSITIVE_INFINITY, localizer: mobilePresentationLocalizer }),
      ...(others.length ? [JSON.stringify(Object.fromEntries(others), null, 2)] : []),
    ].join('\n\n');
  }, [input, presentation.code, presentation.toolName]);
  if (companion) {
    const primaryKey = ['command', 'url', 'file_path', 'path'].find((key) => facts.some(([name]) => name === key));
    const primary = facts.find(([name]) => name === primaryKey)?.[1] ?? null;
    const rest = facts.filter(([name]) => name !== primaryKey);
    return <View style={styles.companionEvidence} testID="interaction.permission.decisionSummary">
      {primary
        ? <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.companionCode} contentContainerStyle={styles.companionCodeContent}
          testID="interaction.permission.primaryFact">
          <Text selectable style={styles.codeText}>{primary}</Text>
        </ScrollView>
        : <ScrollView style={styles.permissionCodeBlock} nestedScrollEnabled><Text selectable style={styles.codeText}>{fullDetails}</Text></ScrollView>}
      {rest.map(([key, value]) => <Text key={key} selectable style={styles.companionMeta}>
        <Text style={styles.companionMetaLabel}>{`${t(`interaction.companion.fields.${key}`)}  `}</Text>{value}
      </Text>)}
      <Text style={styles.companionMeta}><Text style={styles.companionMetaLabel}>{`${t('interaction.companion.operation')}  `}</Text>{presentation.toolName}</Text>
      {presentation.sourceDescription ? <Text selectable style={styles.body}>{presentation.sourceDescription}</Text> : null}
      {presentation.autoReviewUnavailable ? <Text style={styles.body}>{t(presentation.autoReviewQuotaExhausted ? 'session.remoteError.AUTO_REVIEW_UNAVAILABLE_QUOTA' : 'interaction.permission.autoReviewUnavailable')}</Text> : null}
      {presentation.autoReviewReason ? <Text selectable style={styles.body} testID="interaction.permission.autoReviewReason">
        {t('interaction.permission.autoReviewReason', { reason: presentation.autoReviewReason })}
      </Text> : null}
      {riskWarningText ? <View style={[styles.permissionRiskRow, armed && styles.permissionRiskRowArmed]} testID="interaction.permission.riskWarning">
        <Text style={styles.permissionRiskLabel}>{t('interaction.permission.highRisk')}</Text><Text style={styles.permissionRiskText}>{riskWarningText}</Text>
      </View> : null}
      {facts.length > 0 ? <InteractionTouchButton accessibilityLabel={t('interaction.companion.details')} expanded={detailsOpen}
        onPress={() => setDetailsOpen(value => !value)} style={styles.companionDetailsButton} testID="interaction.permission.detailsButton">
        <Text style={styles.companionDetailsText}>{t('interaction.companion.details')}</Text>
        {detailsOpen ? <ChevronUp size={iconSize.sm} color={colors.textSecondary} /> : <ChevronDown size={iconSize.sm} color={colors.textSecondary} />}
      </InteractionTouchButton> : null}
      {facts.length > 0 && detailsOpen ? <ScrollView style={styles.permissionCodeBlock} nestedScrollEnabled><Text selectable style={styles.codeText}>{fullDetails}</Text></ScrollView> : null}
    </View>;
  }
  return (
    <View
      style={[
        styles.permissionEvidence,
        {
          gap: touchLayout.cardGap,
          paddingHorizontal: touchLayout.cardPadding,
        },
      ]}
      testID="interaction.permission.decisionSummary"
    >
      <View style={styles.permissionEvidenceHeader}>
        <View style={styles.permissionEvidenceTitleWrap}>
          <Text style={styles.permissionEvidenceTitle}>{presentation.summary.title}</Text>
          <Text style={styles.permissionEvidenceDetail}>{presentation.summary.detail}</Text>
        </View>
        <Text numberOfLines={1} style={styles.permissionToolPill}>
          {presentation.toolName}
        </Text>
      </View>
      {presentation.sourceDescription ? (
        <Text selectable style={styles.permissionDescription}>{presentation.sourceDescription}</Text>
      ) : null}
      {presentation.autoReviewUnavailable || presentation.description ? (
        <Text style={styles.permissionDescription}>
          {presentation.autoReviewUnavailable
            ? t(presentation.autoReviewQuotaExhausted ? 'session.remoteError.AUTO_REVIEW_UNAVAILABLE_QUOTA' : 'interaction.permission.autoReviewUnavailable')
            : presentation.description}
        </Text>
      ) : null}
      {presentation.autoReviewReason ? (
        <Text selectable style={styles.permissionDescription} testID="interaction.permission.autoReviewReason">
          {t('interaction.permission.autoReviewReason', { reason: presentation.autoReviewReason })}
        </Text>
      ) : null}
      {riskWarningText ? (
        <View
          style={[styles.permissionRiskRow, armed && styles.permissionRiskRowArmed]}
          testID="interaction.permission.riskWarning"
        >
          <Text style={styles.permissionRiskLabel}>{t('interaction.permission.highRisk')}</Text>
          <Text style={styles.permissionRiskText}>{riskWarningText}</Text>
        </View>
      ) : null}
      <ScrollView style={styles.permissionCodeBlock} nestedScrollEnabled>
        <Text selectable style={styles.codeText}>{presentation.code}</Text>
      </ScrollView>
    </View>
  );
}

type AskUserQuestionCardProps = {
  busy: boolean;
  deviceId?: string;
  sessionId: string;
  item: PendingInteraction;
  onDecision(decision: Record<string, unknown>): void;
  sourceContextTarget?: AskQuestionContextTarget | null;
  onJumpToMessage?(clientId: string): void;
  onStartAnswer(): void;
  resumeOnSubmit?: boolean;
  touchLayout: InteractionTouchLayout;
};

function AskCardVoiceButton({ listening, starting, stopping, disabled, onPress }: { listening: boolean; starting: boolean; stopping: boolean; disabled?: boolean; onPress: () => void }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityLabel={stopping ? t('session.presentation.composer.stop.processing') : listening || starting ? t('session.common.voiceStopRecording') : t('session.screen.voiceStartInput')}
      accessibilityRole="button"
      accessibilityState={{ busy: starting || stopping, disabled: Boolean(disabled) }}
      disabled={disabled}
      hitSlop={8}
      onPress={onPress}
      style={{ alignItems: 'center', height: 44, justifyContent: 'center', width: 44 }}
      testID="interaction.ask.voice"
    >
      {starting || stopping ? <ActivityIndicator color={colors.textSecondary} size="small" /> : listening ? <Square color={colors.textSecondary} fill={colors.textSecondary} size={iconSize.sm} /> : <Mic color={colors.textSecondary} size={iconSize.md} />}
    </Pressable>
  );
}

function AskUserQuestionCard(props: AskUserQuestionCardProps) {
  const questions = useMemo(() => normalizeAskQuestions(props.item.request.questions), [props.item.request.questions]);
  const questionsIdentity = askQuestionsIdentity(questions);
  return <AskUserQuestionForm key={questionsIdentity} {...props} questions={questions} questionsIdentity={questionsIdentity} />;
}

function AskUserQuestionForm({
  busy,
  deviceId,
  sessionId,
  item,
  onDecision,
  sourceContextTarget,
  onJumpToMessage,
  onStartAnswer,
  resumeOnSubmit,
  questions,
  questionsIdentity,
  touchLayout,
}: AskUserQuestionCardProps & { questions: AskQuestion[]; questionsIdentity: string }) {
  const styles = useInteractionStyles();
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const companion = useContext(CompanionInteractionContext);
  const requestId = readRequestId(item) ?? '';
  const voiceCallTarget = useMobileVoiceCallState().target;
  const draftCompletedRef = useRef(false);
  const [initialDraft] = useState(() => readAskUserDraftFor(requestId, questionsIdentity));
  const [currentIndex, setCurrentIndex] = useState(() =>
    Math.min(initialDraft?.currentIndex ?? 0, Math.max(0, questions.length - 1)));
  const [answers, setAnswers] = useState<Record<string, string>>(() => initialDraft?.answers ?? {});
  const [skippedKeys, setSkippedKeys] = useState<Set<string>>(() => new Set(initialDraft?.skippedKeys ?? []));
  const [confirmedKeys, setConfirmedKeys] = useState<Set<string>>(() => {
    if (initialDraft?.confirmedKeys) return new Set(initialDraft.confirmedKeys);
    const seeded = new Set<string>();
    const draftIdx = Math.min(initialDraft?.currentIndex ?? 0, Math.max(0, questions.length - 1));
    questions.forEach((q, idx) => {
      if (idx === draftIdx) return;
      const key = answerKey(q);
      if ((initialDraft?.answers?.[key] ?? '').trim().length > 0) seeded.add(key);
    });
    return seeded;
  });
  const [selectedLabels, setSelectedLabels] = useState<Set<string>>(() => new Set(initialDraft?.selectedLabels ?? []));
  const [customInput, setCustomInput] = useState(() => initialDraft?.customInput ?? '');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [showCustomInput, setShowCustomInput] = useState(() => initialDraft?.showCustomInput ?? false);
  const answerTextRef = useRef(customInput);
  answerTextRef.current = customInput;
  const selectionRef = useRef({ start: customInput.length, end: customInput.length });
  const voice = useAskCardVoice({
    deviceId,
    getText: () => answerTextRef.current,
    setText: (value, selection) => {
      answerTextRef.current = value;
      if (selection) selectionRef.current = selection;
      onStartAnswer();
      setCustomInput(value);
    },
    getSelection: () => {
      const length = answerTextRef.current.length;
      const selection = selectionRef.current;
      if (selection.end > length) return { start: length, end: length };
      return selection;
    },
  });
  const [voiceSubmitting, setVoiceSubmitting] = useState(false);
  const voiceSubmitRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const voiceLocked = voice.busy || voiceSubmitting;
  const beginVoice = () => {
    if (voiceSubmitRef.current) return;
    if (optionsLengthRef.current > 0 && !showCustomInputRef.current) setShowCustomInput(true);
    voice.toggle();
  };
  const showCustomInputRef = useRef(showCustomInput);
  showCustomInputRef.current = showCustomInput;
  const optionsLengthRef = useRef(0);
  const syncedIndexRef = useRef(currentIndex);
  const presentation = useMemo(() => buildAskQuestionReviewPresentation({
    currentIndex,
    questions,
  }, mobilePresentationLocalizer), [currentIndex, i18nInstance.language, questions]);
  const current = presentation.current;
  const isWithdrawn = typeof item.request.withdrawalReason === 'string';
  const allowCombinedSingleAnswer = !isWithdrawn;
  const restoreSelection = useCallback((question: AskQuestion, answer: string | undefined) => {
    const options = isWithdrawn ? [] : askQuestionOptions(question);
    return selectionFromAnswer({ ...question, options }, answer, {
      allowSingleSelectSupplement: allowCombinedSingleAnswer && !question.answerConstraints,
    });
  }, [allowCombinedSingleAnswer, isWithdrawn]);
  const freeTextOnly = !!current && (isWithdrawn || askQuestionOptions(current).length === 0);
  const reportTrailingInset = useContext(PendingAnswerTrailingInsetContext);
  const answerLayoutRef = useRef({ cardHeight: 0, composerBottom: 0 });
  const syncTrailingInset = useCallback(() => {
    const { cardHeight, composerBottom } = answerLayoutRef.current;
    if (cardHeight > 0 && composerBottom > 0) reportTrailingInset?.(Math.max(0, cardHeight - composerBottom));
  }, [reportTrailingInset]);
  const onCardLayout = (event: LayoutChangeEvent) => {
    answerLayoutRef.current.cardHeight = event.nativeEvent.layout.height;
    if (freeTextOnly) syncTrailingInset();
  };
  const onFreeTextComposerLayout = (event: LayoutChangeEvent) => {
    const { y, height } = event.nativeEvent.layout;
    answerLayoutRef.current.composerBottom = y + height;
    syncTrailingInset();
  };
  useEffect(() => {
    if (!freeTextOnly) reportTrailingInset?.(0);
    return () => reportTrailingInset?.(0);
  }, [freeTextOnly, reportTrailingInset]);
  const withdrawnDraftRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${requestId}:${currentIndex}`;
    if (!isWithdrawn || !current || withdrawnDraftRef.current === key) return;
    withdrawnDraftRef.current = key;
    const text = withdrawnQuestionDraftText(customInput, selectedLabels, answers[answerKey(current)]);
    answerTextRef.current = text;
    setCustomInput(text);
    setSelectedLabels(new Set());
    setShowCustomInput(true);
  }, [isWithdrawn, requestId, currentIndex, current, customInput, selectedLabels, answers]);


  useEffect(() => {
    if (!current || syncedIndexRef.current === currentIndex) return;
    syncedIndexRef.current = currentIndex;
    const next = restoreSelection(current, answers[answerKey(current)]);
    setSelectedLabels(next.selectedLabels);
    setCustomInput(next.customInput);
    selectionRef.current = { start: next.customInput.length, end: next.customInput.length };
    setShowCustomInput(next.showCustomInput);
  }, [answers, current, currentIndex, restoreSelection]);

  useEffect(() => {
    if (!requestId || draftCompletedRef.current) return;
    saveAskUserDraft(requestId, {
      answers,
      currentIndex,
      customInput,
      questionsIdentity,
      selectedLabels: [...selectedLabels],
      showCustomInput,
      skippedKeys: [...skippedKeys],
      confirmedKeys: [...confirmedKeys],
    });
  }, [answers, confirmedKeys, currentIndex, customInput, questionsIdentity, requestId, selectedLabels, showCustomInput, skippedKeys]);

  if (questions.length === 0) {
    return (
      <View style={cardStyle(styles, touchLayout, companion)} testID="interaction.ask.card">
        <Text style={styles.kind}>{t('interaction.panel.awaitingAnswer')}</Text>
        <Text style={styles.askQuestion} testID="interaction.ask.question"><QuestionReferenceText text={presentation.title} /></Text>
        <Text style={styles.askMetaCaption}>{presentation.summary.detail}</Text>
        <InteractionActions touchLayout={touchLayout}>
          <ResolveButton
            accessibilityLabel={t('interaction.panel.continueAccessibility')}
            busy={busy}
            label={t('interaction.panel.continue')}
            onPress={() => {
              draftCompletedRef.current = true;
              onDecision(buildAskUserQuestionDecision({}));
            }}
            requestId={requestId}
            touchStyle={resolveButtonLayoutStyle(touchLayout, 'primary', companion)}
            testID="interaction.ask.continueButton"
            variant="primary"
          />
        </InteractionActions>
      </View>
    );
  }
  if (!current) return null;

  const isLast = currentIndex === questions.length - 1;
  const options = isWithdrawn ? [] : askQuestionOptions(current);
  optionsLengthRef.current = options.length;
  const isMulti = !isWithdrawn && current.multiSelect === true;
  const canCombineSingleAnswer = allowCombinedSingleAnswer && !isMulti && options.length > 0 && !current.answerConstraints;
  const currentAnswerKey = answerKey(current);
  const existingAnswer = answers[currentAnswerKey];
  const trimmedCustomInput = customInput.trim();
  const customModeActive = showCustomInput || options.length === 0;
  const canSubmitMulti = selectedLabels.size > 0 || trimmedCustomInput.length > 0;
  const selectedOption = canCombineSingleAnswer
    ? options.find((option) => selectedLabels.has(option.label))?.label ?? ''
    : '';
  const singleAnswerForText = (text: string) => {
    if (canCombineSingleAnswer) return encodeSingleSelectAnswer(selectedOption, text.trim());
    return customModeActive ? text.trim() : existingAnswer ?? '';
  };
  const canSubmitSingle = !isMulti && singleAnswerForText(customInput).trim().length > 0;
  const optionsCaption = options.length > 0
    ? t('interaction.panel.askOptionCount', { count: options.length })
    : t('interaction.panel.askFreeInput');
  const metaCaption = t(current.answerConstraints?.choices ? 'interaction.panel.askRestrictedMetaCaption' : 'interaction.panel.askMetaCaption', {
    options: optionsCaption,
    mode: isMulti ? t('interaction.panel.askModeMulti') : t('interaction.panel.askModeSingle'),
  });

  const isQuestionAddressed = (
    index: number,
    confirmed: Set<string>,
    skipped: Set<string>,
  ) => {
    const q = questions[index];
    if (!q) return true;
    const key = answerKey(q);
    return skipped.has(key) || confirmed.has(key);
  };

  const findNextUnaddressedIndex = (
    afterIndex: number,
    confirmed: Set<string>,
    skipped: Set<string>,
  ): number => {
    for (let i = afterIndex + 1; i < questions.length; i += 1) {
      if (!isQuestionAddressed(i, confirmed, skipped)) return i;
    }
    for (let i = 0; i < afterIndex; i += 1) {
      if (!isQuestionAddressed(i, confirmed, skipped)) return i;
    }
    return -1;
  };

  const hasOtherUnaddressed = questions.some(
    (_, idx) => idx !== currentIndex && !isQuestionAddressed(idx, confirmedKeys, skippedKeys),
  );
  const willFinishOnAdvance = !hasOtherUnaddressed;

  const jumpToQuestion = (targetIndex: number) => {
    if (targetIndex < 0 || targetIndex >= questions.length || targetIndex === currentIndex) return;
    const hasMultiSelection =
      options.some((option) => selectedLabels.has(option.label)) || customInput.trim().length > 0;
    const draftAnswer = isMulti
      ? (hasMultiSelection ? encodeMultiSelectAnswer(options, selectedLabels, customInput) : '')
      : singleAnswerForText(customInput);
    setValidationError(null);
    const prevAnswer = answers[currentAnswerKey];
    const wasSkipped = skippedKeys.has(currentAnswerKey);
    if (draftAnswer.trim().length === 0) {
      if (!(wasSkipped && (prevAnswer ?? '') === '')) {
        if (Object.prototype.hasOwnProperty.call(answers, currentAnswerKey)) {
          setAnswers((prev) => {
            const next = { ...prev };
            delete next[currentAnswerKey];
            return next;
          });
        }
        setConfirmedKeys((prev) => {
          if (!prev.has(currentAnswerKey)) return prev;
          const next = new Set(prev);
          next.delete(currentAnswerKey);
          return next;
        });
        setSkippedKeys((prev) => {
          if (!prev.has(currentAnswerKey)) return prev;
          const next = new Set(prev);
          next.delete(currentAnswerKey);
          return next;
        });
      }
    } else if (draftAnswer !== prevAnswer || wasSkipped) {
      setAnswers((prev) => ({ ...prev, [currentAnswerKey]: draftAnswer }));
      setConfirmedKeys((prev) => {
        if (!prev.has(currentAnswerKey)) return prev;
        const next = new Set(prev);
        next.delete(currentAnswerKey);
        return next;
      });
      setSkippedKeys((prev) => {
        if (!prev.has(currentAnswerKey)) return prev;
        const next = new Set(prev);
        next.delete(currentAnswerKey);
        return next;
      });
    }
    setCurrentIndex(targetIndex);
  };

  const advance = (answer: string, isExplicitSkip = false) => {
    const error = askAnswerError(current, answer);
    if (error) {
      setValidationError(t(`interaction.panel.validation.${error.key}`, { count: error.count }));
      return;
    }
    setValidationError(null);
    const nextAnswers = { ...answers, [currentAnswerKey]: isExplicitSkip ? '' : answer };
    const nextSkipped = new Set(skippedKeys);
    const nextConfirmed = new Set(confirmedKeys);
    if (isExplicitSkip) {
      nextSkipped.add(currentAnswerKey);
      nextConfirmed.delete(currentAnswerKey);
    } else {
      nextSkipped.delete(currentAnswerKey);
      nextConfirmed.add(currentAnswerKey);
    }
    setAnswers(nextAnswers);
    setSkippedKeys(nextSkipped);
    setConfirmedKeys(nextConfirmed);

    const nextUnaddressed = findNextUnaddressedIndex(currentIndex, nextConfirmed, nextSkipped);
    const shouldSubmit = isWithdrawn || nextUnaddressed === -1;
    const nextIndex = nextUnaddressed >= 0
      ? nextUnaddressed
      : Math.min(currentIndex + 1, questions.length - 1);

    if (shouldSubmit) {
      if (!isWithdrawn) {
        for (let i = 0; i < questions.length; i += 1) {
          if (i === currentIndex) continue;
          const otherQ = questions[i];
          if (!otherQ) continue;
          const otherKey = answerKey(otherQ);
          if (nextSkipped.has(otherKey)) continue;
          const otherErr = askAnswerError(otherQ, nextAnswers[otherKey] ?? '');
          if (otherErr) {
            const targetSelection = restoreSelection(otherQ, nextAnswers[otherKey]);
            setSelectedLabels(targetSelection.selectedLabels);
            setCustomInput(targetSelection.customInput);
            setShowCustomInput(targetSelection.showCustomInput);
            setCurrentIndex(i);
            setValidationError(t(`interaction.panel.validation.${otherErr.key}`, { count: otherErr.count }));
            return;
          }
        }
      }
      draftCompletedRef.current = !item.retainedDraft;
      const finalSelection = restoreSelection(current, isExplicitSkip ? '' : answer);
      saveAskUserDraft(requestId, {
        answers: nextAnswers, currentIndex,
        customInput: finalSelection.customInput,
        questionsIdentity,
        selectedLabels: [...finalSelection.selectedLabels],
        showCustomInput: finalSelection.showCustomInput,
        skippedKeys: [...nextSkipped],
        confirmedKeys: [...nextConfirmed],
      });
      onDecision(
        buildAskUserQuestionDecision(
          nextAnswers,
          nextSkipped.size > 0 ? { skippedKeys: [...nextSkipped] } : undefined,
        ),
      );
    } else {
      const nextQuestion = questions[nextIndex];
      if (nextQuestion) {
        const nextSelection = restoreSelection(nextQuestion, nextAnswers[answerKey(nextQuestion)]);
        setSelectedLabels(nextSelection.selectedLabels);
        setCustomInput(nextSelection.customInput);
        setShowCustomInput(nextSelection.showCustomInput);
      }
      setCurrentIndex(nextIndex);
    }
  };

  const receiveVoiceAnswerRef = useRef<(text: string) => void>(() => undefined);
  receiveVoiceAnswerRef.current = (text) => {
    if (busy || !current) return;
    const spoken = text.trim();
    if (!spoken) return;
    const choices = askQuestionOptions(current);
    if (choices.length === 0) {
      onStartAnswer();
      advance(spoken);
      return;
    }
    const normalize = (label: string) => label.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, '');
    const normalized = normalize(spoken);
    const matches = matchSpokenAskOptionIndices(normalized, choices.map((option) => option.label), normalize);
    if (matches.length > 1) return;
    const ordinal = /^(?:选|選|选择|選擇)?(?:第)?([一二三四五六七八九十]|\d+)(?:个|個|项|項)?$/u.exec(normalized);
    const ordinalIndex = ordinal ? ({ 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 } as Record<string, number>)[ordinal[1]] ?? Number(ordinal[1]) : null;
    const answer = choices[matches[0]]?.label ?? (ordinalIndex !== null ? choices[ordinalIndex - 1]?.label : undefined);
    if (answer) {
      onStartAnswer();
      advance(
        isMulti
          ? encodeMultiSelectAnswer(choices, new Set([...selectedLabels, answer]), customInput)
          : canCombineSingleAnswer
            ? encodeSingleSelectAnswer(answer, customInput.trim())
            : answer,
      );
    }
  };
  useEffect(() => {
    if (!deviceId || voiceCallTarget?.deviceId !== deviceId || voiceCallTarget.sessionId !== sessionId) return;
    mobileVoiceCallStore.setQuestionBridge(deviceId, sessionId, true, {
      receive: (text) => receiveVoiceAnswerRef.current(text),
    });
    return () => mobileVoiceCallStore.setQuestionBridge(deviceId, sessionId, true, null);
  }, [deviceId, sessionId, requestId, voiceCallTarget?.deviceId, voiceCallTarget?.sessionId]);

  const clearCurrentAnswer = () => {
    setAnswers((prev) => {
      const next = { ...prev };
      delete next[currentAnswerKey];
      return next;
    });
    setConfirmedKeys((prev) => {
      if (!prev.has(currentAnswerKey)) return prev;
      const next = new Set(prev);
      next.delete(currentAnswerKey);
      return next;
    });
    setSkippedKeys((prev) => {
      if (!prev.has(currentAnswerKey)) return prev;
      const next = new Set(prev);
      next.delete(currentAnswerKey);
      return next;
    });
  };

  const submitAnswer = async () => {
    if (busy || voiceSubmitRef.current) return;
    voiceSubmitRef.current = true;
    setVoiceSubmitting(voice.busy);
    try {
      if (voice.busy && !await voice.stop()) return;
      if (!mountedRef.current) return;
      const text = answerTextRef.current;
      if (isMulti) {
        if (selectedLabels.size === 0 && !text.trim()) return;
        Keyboard.dismiss();
        advance(encodeMultiSelectAnswer(options, selectedLabels, text));
      } else {
        const answer = singleAnswerForText(text);
        if (answer.trim()) {
          Keyboard.dismiss();
          advance(answer);
        }
      }
    } finally {
      voiceSubmitRef.current = false;
      if (mountedRef.current) setVoiceSubmitting(false);
    }
  };

  const toggleLabel = (label: string) => {
    Keyboard.dismiss();
    playHaptic('selection');
    onStartAnswer();
    if (canCombineSingleAnswer) {
      clearCurrentAnswer();
      setSelectedLabels((prev) => prev.has(label) ? new Set() : new Set([label]));
      return;
    }
    if (!isMulti) {
      setShowCustomInput(false);
      setCustomInput('');
      setSelectedLabels(new Set([label]));
      setAnswers((prev) => ({ ...prev, [currentAnswerKey]: label }));
      if (label !== existingAnswer) {
        setConfirmedKeys((prev) => {
          if (!prev.has(currentAnswerKey)) return prev;
          const next = new Set(prev);
          next.delete(currentAnswerKey);
          return next;
        });
      }
      setSkippedKeys((prev) => {
        if (!prev.has(currentAnswerKey)) return prev;
        const next = new Set(prev);
        next.delete(currentAnswerKey);
        return next;
      });
      return;
    }
    setSelectedLabels((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  const submitControl = <ResolveButton
    accessibilityLabel={voiceSubmitting ? t('session.presentation.composer.voice.submitting') : willFinishOnAdvance || isWithdrawn ? t(isWithdrawn ? 'interaction.panel.sendSupplement' : resumeOnSubmit ? 'interaction.panel.sendAndContinue' : 'interaction.panel.submitAnswerAccessibility') : t('interaction.panel.next')}
    label={willFinishOnAdvance || isWithdrawn ? t('interaction.panel.submit') : t('interaction.panel.next')}
    busy={busy || voiceSubmitting} disabled={voiceSubmitting}
    invalidReason={!voice.busy && !(isMulti ? canSubmitMulti : canSubmitSingle) ? t('interaction.panel.answerRequired') : null}
    onPress={() => { void submitAnswer(); }} requestId={requestId}
    touchStyle={customModeActive ? undefined : resolveButtonLayoutStyle(touchLayout, 'primary', companion)}
    iconOnly={customModeActive} testID="interaction.ask.submitButton" variant="primary" />;
  const inputActions = <View style={styles.answerComposerActions}>
    <AskCardVoiceButton listening={voice.listening} starting={voice.starting} stopping={voice.stopping} disabled={busy || voice.stopping || voiceSubmitting} onPress={beginVoice} />
    {submitControl}
  </View>;

  return (
    <View onLayout={onCardLayout} style={cardStyle(styles, touchLayout, companion)} testID="interaction.ask.card">
      <View style={styles.askCardHeader}>
        {companion && presentation.header && !isWithdrawn && questions.length <= 1 ? (
          <View style={styles.askHeaderChip}>
            <Text numberOfLines={1} style={styles.askHeaderChipLabel}>{presentation.header}</Text>
          </View>
        ) : (
          <Text style={styles.askHeaderKind}>{t(isWithdrawn ? 'interaction.panel.questionWithdrawn' : 'interaction.panel.awaitingAnswer')}</Text>
        )}
        {questions.length > 1 ? <View style={styles.compactHeaderActions}>
          <Text style={styles.pageText}>{presentation.pageLabel}</Text>
        </View> : null}
      </View>
      {questions.length > 1 && !isWithdrawn ? (
        <ScrollView
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator={false}
          style={styles.horizontalChipScroll}
          contentContainerStyle={styles.askStepsRow}
          testID="interaction.ask.steps"
        >
          {questions.map((q, idx) => {
            const key = answerKey(q);
            const active = idx === currentIndex;
            const answered = confirmedKeys.has(key) && (answers[key] ?? '').trim().length > 0;
            const skipped = skippedKeys.has(key);
            const headerLabel = q.header?.trim();
            const accessibleTitle = headerLabel || q.question.trim();
            const chipText = headerLabel
              ? `${answered ? '✓' : skipped ? '–' : `${idx + 1}.`} ${headerLabel}`
              : answered ? '✓' : skipped ? '–' : `${idx + 1}`;
            return (
              <InteractionTouchButton
                accessibilityLabel={`${idx + 1}. ${accessibleTitle}`}
                disabled={busy || voiceLocked}
                key={`${key}:${idx}`}
                onPress={() => jumpToQuestion(idx)}
                selected={active}
                style={[
                  headerLabel ? styles.askStepChip : styles.askStepChipCompact,
                  active && styles.askStepChipActive,
                ]}
                testID={`interaction.ask.step.${idx}`}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.askStepChipText, active && styles.askStepChipTextActive]}
                >
                  {chipText}
                </Text>
              </InteractionTouchButton>
            );
          })}
        </ScrollView>
      ) : null}
      <Text style={styles.askQuestion} accessibilityHint={isWithdrawn ? undefined : metaCaption} testID="interaction.ask.question"><QuestionReferenceText text={presentation.title} /></Text>
      {sourceContextTarget && onJumpToMessage ? (
        <View style={styles.sourceJumpRow}>
          <InteractionTouchButton
            accessibilityLabel={
              sourceContextTarget.kind === 'image'
                ? t('interaction.panel.jumpToSourceImages')
                : t('interaction.panel.jumpToSourceContext')
            }
            onPress={() => onJumpToMessage(sourceContextTarget.clientId)}
            style={styles.sourceJumpPill}
            testID="interaction.ask.sourceJump"
          >
            <Text style={styles.sourceJumpText}>
              {sourceContextTarget.kind === 'image'
                ? t('interaction.panel.jumpToSourceImages')
                : t('interaction.panel.jumpToSourceContext')}
            </Text>
            <ArrowUpRight color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          </InteractionTouchButton>
        </View>
      ) : null}
      {!companion && !isWithdrawn ? <Text style={styles.askMetaCaption}>{metaCaption}</Text> : null}
      {isWithdrawn && (
        <Text style={styles.questionWithdrawalNotice} testID="interaction.ask.withdrawn">
          {t('interaction.panel.withdrawnDraft', { reason: item.request.withdrawalReason })}
        </Text>
      )}

      {options.length > 0 ? (
        <View style={styles.optionList}>
          {options.map((option, index) => {
            const { displayLabel, recommended } = parseRecommendedOptionLabel(option.label, option.recommended);
            const spokenLabel = recommended ? t('interaction.panel.recommendedOption', { label: displayLabel }) : displayLabel;
            const selected = isMulti || canCombineSingleAnswer
              ? selectedLabels.has(option.label)
              : existingAnswer === option.label;
            const optionPreview = option.preview?.trim() ? option.preview : undefined;
            return (
              <View key={option.label}>
                <InteractionTouchButton
                  accessibilityLabel={t('interaction.panel.selectAnswer', { label: spokenLabel })}
                  accessibilityHint={busy ? t('interaction.panel.submittingHint') : undefined}
                  disabled={busy || voiceLocked}
                  onPress={() => toggleLabel(option.label)}
                  selected={selected}
                  style={[
                    styles.optionRow,
                    optionPreview && styles.optionRowWithPreview,
                    {
                      gap: touchLayout.actionGap,
                      minHeight: touchLayout.optionRowMinHeight,
                      paddingHorizontal: touchLayout.cardPadding,
                    },
                    selected && styles.optionRowSelected,
                  ]}
                  testID={`interaction.ask.option.${index + 1}`}
                >
                  <View
                    style={[
                      styles.optionIndicator,
                      isMulti ? styles.optionIndicatorSquare : styles.optionIndicatorRound,
                      selected && styles.optionIndicatorSelected,
                    ]}
                    testID={`interaction.ask.${isMulti ? 'checkbox' : 'radio'}${selected ? '.checked' : ''}`}
                  >
                    {selected ? (
                      <Check
                        color={colors.ctaText}
                        size={iconSize.sm}
                        strokeWidth={iconStroke.bold}
                      />
                    ) : null}
                  </View>
                  <View style={styles.optionCopy}>
                    <AskOptionTitle displayLabel={displayLabel} recommended={recommended} style={styles.optionTitle} />
                    {option.description ? <Text style={styles.optionDescription}>{option.description}</Text> : null}
                  </View>
                </InteractionTouchButton>
                {optionPreview ? (
                  <View
                    style={[
                      styles.optionPreviewWrap,
                      { paddingHorizontal: touchLayout.cardPadding },
                      selected && styles.optionRowSelected,
                    ]}
                    testID={`interaction.ask.option.${index + 1}.preview`}
                  >
                    <ScrollView nestedScrollEnabled style={styles.optionPreview}>
                      <Text selectable style={styles.optionPreviewText}>{optionPreview}</Text>
                    </ScrollView>
                  </View>
                ) : null}
              </View>
            );
          })}
          {!current.answerConstraints?.choices && (showCustomInput ? (
            <View style={styles.askAnswerComposer} testID="interaction.ask.composer">
              <TextInput
                accessibilityLabel={t('interaction.panel.customAnswerInputAccessibility')}
                autoFocus
                editable={!busy && !voiceLocked}
                onKeyPress={({ nativeEvent }) => { if (nativeEvent.key.length === 1) onStartAnswer(); }}
                onChangeText={(text) => {
                  answerTextRef.current = text;
                  onStartAnswer();
                  setCustomInput(text);
                }}
                onSelectionChange={(event) => { if (!voice.busy) selectionRef.current = event.nativeEvent.selection; }}
                placeholder={t('interaction.panel.customAnswerPlaceholder')}
                placeholderTextColor={colors.textPlaceholder}
                style={styles.askAnswerInput}
                multiline
                testID="interaction.ask.customInput"
                value={customInput}
              />
              {inputActions}
            </View>
          ) : (
            <View style={[styles.customInputRow, { gap: touchLayout.actionGap }]}>
              <InteractionTouchButton
                accessibilityLabel={t('interaction.panel.customAnswerPlaceholder')}
                disabled={busy || voiceLocked}
                onPress={() => {
                  if (!isMulti && !canCombineSingleAnswer) {
                    clearCurrentAnswer();
                    setSelectedLabels(new Set());
                  }
                  setShowCustomInput(true);
                }}
                style={[
                  styles.optionRow,
                  {
                    flex: 1,
                    gap: touchLayout.actionGap,
                    minHeight: touchLayout.optionRowMinHeight,
                    paddingHorizontal: touchLayout.cardPadding,
                  },
                ]}
                testID="interaction.ask.showCustomButton"
              >
                <Text style={styles.optionCustom}>{t('interaction.panel.customAnswerButtonText')}</Text>
              </InteractionTouchButton>
              <AskCardVoiceButton listening={voice.listening} starting={voice.starting} stopping={voice.stopping} disabled={busy || voice.stopping || voiceSubmitting} onPress={beginVoice} />
            </View>
          ))}
        </View>
      ) : (
        <View onLayout={onFreeTextComposerLayout} style={styles.askAnswerComposer} testID="interaction.ask.composer">
          <TextInput
            accessibilityLabel={t('interaction.panel.answerInput')}
            editable={!busy && !voiceLocked}
            onKeyPress={({ nativeEvent }) => { if (nativeEvent.key.length === 1) onStartAnswer(); }}
            onChangeText={(text) => {
              answerTextRef.current = text;
              onStartAnswer();
              setCustomInput(text);
            }}
            onSelectionChange={(event) => { if (!voice.busy) selectionRef.current = event.nativeEvent.selection; }}
            placeholder={t('interaction.panel.answerInput')}
            placeholderTextColor={colors.textPlaceholder}
            style={styles.askAnswerInput}
            testID="interaction.ask.textInput"
            multiline
            value={customInput}
          />
          {inputActions}
        </View>
      )}

      {validationError ? <Text accessibilityRole="alert" style={styles.voiceNotice} testID="interaction.ask.validationError">{validationError}</Text> : null}

      {voice.error ? (
        <View style={styles.voiceErrorRow}>
          <Text style={styles.voiceErrorText} testID="interaction.ask.voiceError">{voice.error}</Text>
          {voice.canRetry && !voice.busy ? (
            <Pressable
              accessibilityLabel={t('composer.voice.retryRecognition')}
              accessibilityRole="button"
              hitSlop={8}
              onPress={voice.retry}
              style={({ pressed }) => [styles.voiceRetryButton, pressed && styles.voiceRetryButtonPressed]}
              testID="interaction.ask.voiceRetryButton"
            >
              <Text numberOfLines={1} style={styles.voiceRetryButtonText}>
                {t('composer.voice.retryRecognition')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : voice.speakerFiltered ? <Text style={styles.voiceNotice} testID="interaction.ask.voiceNotice">{t('composer.voice.speakerFiltered')}</Text>
        : null}

      <InteractionActions touchLayout={touchLayout}>
        {!isWithdrawn && current.answerConstraints ? <ResolveButton busy={busy} disabled={voiceLocked}
          label={t('interaction.permission.mcpCancel')} accessibilityLabel={t('interaction.permission.mcpCancel')}
          onPress={() => onDecision(buildAskUserQuestionDecision({}))} requestId={requestId}
          touchStyle={resolveButtonLayoutStyle(touchLayout, 'secondary', companion)}
          testID="interaction.ask.cancelButton" variant="secondary" /> : null}
        {item.retainedDraft || isWithdrawn || item.request.delivery === 'async' ? (
          <ResolveButton busy={busy} label={t('interaction.panel.closeAnswer')}
            accessibilityLabel={t('interaction.panel.closeAnswer')}
            onPress={() => onDecision(buildAskUserQuestionDecision({}))}
            requestId={requestId} touchStyle={resolveButtonLayoutStyle(touchLayout, 'secondary', companion)}
            testID="interaction.ask.closeButton" variant="secondary" />
        ) : null}
        {!isWithdrawn && currentIndex > 0 ? (
          <InteractionTouchButton
            accessibilityLabel={t('interaction.panel.previous')}
            disabled={busy || voiceLocked}
            onPress={() => jumpToQuestion(Math.max(0, currentIndex - 1))}
            style={[
              styles.secondaryButton,
              resolveButtonLayoutStyle(touchLayout, 'secondary', companion),
            ]}
            testID="interaction.ask.previousButton"
          >
            <Text style={styles.secondaryText}>{t('interaction.panel.previous')}</Text>
          </InteractionTouchButton>
        ) : null}
        {!isWithdrawn && <ResolveButton
          accessibilityLabel={t('interaction.panel.skipAccessibility')}
          busy={busy}
          disabled={voiceLocked}
          label={t('interaction.panel.skip')}
          onPress={() => advance('', true)}
          requestId={requestId}
          touchStyle={resolveButtonLayoutStyle(touchLayout, 'secondary', companion)}
          testID="interaction.ask.skipButton"
          variant="secondary"
        />}
        {!customModeActive && submitControl}
      </InteractionActions>
    </View>
  );
}

function PlanReviewCard({
  busy,
  item,
  onDecision,
  viewerState: controlledViewerState,
  onViewerStateChange,
  touchLayout,
}: {
  busy: boolean;
  item: PendingInteraction;
  onDecision(decision: Record<string, unknown>): void;
  viewerState?: MobilePlanViewerState;
  onViewerStateChange?(state: MobilePlanViewerState): void;
  touchLayout: InteractionTouchLayout;
}) {
  const styles = useInteractionStyles();
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const requestId = readRequestId(item) ?? '';
  const [planText, setPlanText] = useState(() =>
    readPlanReviewDraft(requestId)?.planText ?? planReviewPlan(item.request)
  );
  const [localViewerState, setLocalViewerState] = useState<MobilePlanViewerState>('half');
  const [lastExpandedState, setLastExpandedState] = useState<RestorablePlanViewerState>('half');
  const [feedback, setFeedback] = useState(() => readPlanReviewDraft(requestId)?.feedback ?? '');
  const feedbackRef = useRef(feedback);
  const [feedbackOpen, setFeedbackOpen] = useState(() => readPlanReviewDraft(requestId)?.feedbackOpen ?? false);
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null);
  const previewScrollRef = useRef<ScrollViewInstance | null>(null);
  const skipNextPlanDraftSaveRef = useRef(false);
  const filePath = planReviewFilePath(item.request);
  const originalPlan = planReviewPlan(item.request);
  const viewerStateControlled = controlledViewerState !== undefined;
  const viewerState = controlledViewerState ?? localViewerState;
  const evidence = useMemo(() => buildPlanReviewEvidencePresentation({
    edited: planText !== originalPlan,
    filePath,
    maxOutlineItems: 8,
    plan: planText,
  }, mobilePresentationLocalizer), [filePath, i18nInstance.language, originalPlan, planText]);
  const isEdit = viewerState === 'edit';
  const isMinimized = viewerState === 'minimized';
  const expandedPlan = viewerState === 'expanded' || viewerState === 'edit';
  const fillAvailableHeight = expandedPlan && !isMinimized;
  const planViewportHeight = expandedPlan
    ? touchLayout.planPreviewFullMinHeight
    : touchLayout.planPreviewMaxHeight;
  const resolveBusy = isPlanReviewResolveBusy({ busy });

  useEffect(() => {
    skipNextPlanDraftSaveRef.current = true;
    const draft = readPlanReviewDraft(requestId);
    setPlanText(draft?.planText ?? planReviewPlan(item.request));
    feedbackRef.current = draft?.feedback ?? '';
    setFeedback(feedbackRef.current);
    setFeedbackOpen(draft?.feedbackOpen ?? false);
    if (!viewerStateControlled) setLocalViewerState('half');
    setLastExpandedState('half');
    setActiveOutlineId(null);
  }, [requestId, item.request, viewerStateControlled]);

  useEffect(() => {
    if (!requestId) return;
    if (skipNextPlanDraftSaveRef.current) {
      skipNextPlanDraftSaveRef.current = false;
      return;
    }
    savePlanReviewDraft(requestId, { feedback, feedbackOpen, planText });
  }, [feedback, feedbackOpen, planText, requestId]);

  const updateViewerState = (next: MobilePlanViewerState) => {
    if (viewerStateControlled) onViewerStateChange?.(next);
    else setLocalViewerState(next);
    if (next !== 'minimized') setLastExpandedState(next);
  };

  const jumpToOutline = (entry: PlanReviewEvidencePresentation['outlineItems'][number]) => {
    setActiveOutlineId(entry.id);
    if (viewerState === 'minimized') updateViewerState(lastExpandedState);
    previewScrollRef.current?.scrollTo({
      y: Math.max(0, (entry.line - 1) * PLAN_PREVIEW_LINE_HEIGHT),
      animated: true,
    });
  };

  const denyWithFeedback = () => {
    const trimmed = feedbackRef.current.trim();
    if (!trimmed || resolveBusy) return;
    if (feedbackRef.current !== feedback) {
      savePlanReviewDraft(requestId, { feedback: feedbackRef.current, feedbackOpen, planText });
    }
    Keyboard.dismiss();
    onDecision(buildPlanReviewDecision(false, planText, trimmed));
  };

  const approvePlan = () => {
    if (resolveBusy) return;
    onDecision(buildPlanReviewDecision(true, planText));
  };

  return (
    <View
      style={[
        styles.planReviewStack,
        fillAvailableHeight && styles.planReviewStackFullHeight,
        { gap: touchLayout.cardGap },
      ]}
      testID="interaction.plan.card"
    >
      <View
        style={[
          styles.planViewerCard,
          isMinimized && styles.planViewerCardMinimized,
          fillAvailableHeight && styles.planViewerCardFullHeight,
        ]}
        testID="interaction.plan.viewerCard"
      >
        {isMinimized ? (
          <InteractionTouchButton
            accessibilityLabel={t('interaction.panel.planExpand')}
            disabled={resolveBusy}
            onPress={() => updateViewerState(lastExpandedState)}
            style={styles.planMinimizedBar}
            testID="interaction.plan.expandButton"
          >
            <Text numberOfLines={1} style={styles.planMinimizedTitle}>{t('interaction.panel.planReviewTitle')}</Text>
            <View style={styles.iconControl}>
              <Plus color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            </View>
          </InteractionTouchButton>
        ) : (
          <>
            <View style={styles.planViewerHeader}>
              <View style={styles.planViewerTitleWrap}>
                <Text numberOfLines={1} style={styles.planViewerTitle}>{t('interaction.panel.planReviewTitle')}</Text>
                <Text numberOfLines={1} style={styles.planViewerHint}>
                  {isEdit ? t('interaction.panel.planEditHint') : t('interaction.panel.planBrowseHint')}
                </Text>
              </View>
              <View style={styles.planToolbar}>
                <InteractionTouchButton
                  accessibilityLabel={isEdit ? t('interaction.panel.planEditExit') : t('interaction.panel.planEditToggle')}
                  disabled={resolveBusy}
                  onPress={() => updateViewerState(isEdit ? 'expanded' : 'edit')}
                  selected={isEdit}
                  style={[styles.planToolbarButton, isEdit && styles.planToolbarButtonActive]}
                  testID="interaction.plan.editTab"
                >
                  <Pencil color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </InteractionTouchButton>
                <InteractionTouchButton
                  accessibilityLabel={t('interaction.panel.planCollapse')}
                  disabled={resolveBusy}
                  onPress={() => updateViewerState('minimized')}
                  style={styles.planToolbarButton}
                  testID="interaction.plan.minimizeButton"
                >
                  <Minus color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </InteractionTouchButton>
                <InteractionTouchButton
                  accessibilityLabel={viewerState === 'half' ? t('interaction.panel.planExpandArea') : t('interaction.panel.planHalf')}
                  disabled={resolveBusy}
                  onPress={() => updateViewerState(viewerState === 'half' ? 'expanded' : 'half')}
                  selected={expandedPlan}
                  style={[styles.planToolbarButton, expandedPlan && styles.planToolbarButtonActive]}
                  testID="interaction.plan.sizeButton"
                >
                  {expandedPlan ? (
                    <Minimize2 color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                  ) : (
                    <Maximize2 color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                  )}
                </InteractionTouchButton>
              </View>
            </View>
            <View
              style={[
                styles.planViewerBody,
                fillAvailableHeight && styles.planViewerBodyFullHeight,
                {
                  gap: touchLayout.cardGap,
                  paddingHorizontal: touchLayout.cardPadding,
                  paddingVertical: touchLayout.cardPadding,
                },
              ]}
            >
              {isEdit ? (
                <TextInput
                  accessibilityLabel={t('interaction.panel.planEditorAccessibility')}
                  multiline
                  onChangeText={setPlanText}
                  placeholder={t('interaction.panel.planEditorPlaceholder')}
                  placeholderTextColor={colors.textPlaceholder}
                  style={[
                    styles.planEditor,
                    fillAvailableHeight
                      ? styles.planEditorFullHeight
                      : { minHeight: planViewportHeight },
                  ]}
                  testID="interaction.plan.editor"
                  value={planText}
                />
              ) : (
                <>
                  {evidence.outlineItems.length > 0 ? (
                    <ScrollView
                      horizontal
                      nestedScrollEnabled
                      showsHorizontalScrollIndicator={false}
                      style={styles.planOutlineScroll}
                      testID="interaction.plan.outline"
                    >
                      <View style={styles.planOutlineRow}>
                        <Text style={styles.planOutlineLabel}>{t('interaction.panel.planOutline')}</Text>
                        {evidence.outlineItems.map((entry) => {
                          const active = entry.id === activeOutlineId;
                          return (
                            <InteractionTouchButton
                              accessibilityLabel={t('interaction.panel.planJumpTo', { title: entry.title })}
                              key={entry.id}
                              onPress={() => jumpToOutline(entry)}
                              selected={active}
                              style={[
                                styles.planOutlineChip,
                                active && styles.planOutlineChipActive,
                              ]}
                              testID="interaction.plan.outlineItem"
                            >
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.planOutlineChipText,
                                  active && styles.planOutlineChipTextActive,
                                ]}
                                testID={active ? 'interaction.plan.outlineTarget' : undefined}
                              >
                                {entry.title}
                              </Text>
                            </InteractionTouchButton>
                          );
                        })}
                        {evidence.outlineOverflowCount > 0 ? (
                          <Text style={styles.planOutlineMore} testID="interaction.plan.outlineMore">
                            +{evidence.outlineOverflowCount}
                          </Text>
                        ) : null}
                      </View>
                    </ScrollView>
                  ) : null}
                  <ScrollView
                    ref={previewScrollRef}
                    style={[
                      styles.planPreview,
                      fillAvailableHeight
                        ? styles.planPreviewFullHeight
                        : { height: planViewportHeight },
                    ]}
                    nestedScrollEnabled
                    testID="interaction.plan.preview"
                  >
                    <Text selectable style={styles.planText}>{planText || t('interaction.panel.planEmpty')}</Text>
                  </ScrollView>
                </>
              )}
            </View>
          </>
        )}
      </View>

      <View
        style={[
          styles.planActionCard,
          {
            paddingHorizontal: touchLayout.cardPadding,
          },
        ]}
        testID="interaction.plan.actionCard"
      >
        <InteractionTouchButton
          accessibilityLabel={t('interaction.panel.planApproveAccessibility')}
          busy={resolveBusy}
          disabled={resolveBusy}
          onPress={approvePlan}
          style={styles.planApproveRow}
          testID="interaction.plan.approveButton"
        >
          <View style={styles.planApproveIcon}>
            <Check color={colors.ctaText} size={iconSize.sm} strokeWidth={iconStroke.bold} />
          </View>
          <Text numberOfLines={1} style={styles.planApproveText}>{t('interaction.panel.planApprove')}</Text>
          <CornerDownLeft color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
        </InteractionTouchButton>

        {feedbackOpen ? (
          <View style={styles.answerComposer}>
            <TextInput
              accessibilityLabel={t('interaction.panel.planFeedbackLabel')}
              multiline
              onChangeText={(value) => {
                feedbackRef.current = value;
                setFeedback(value);
              }}
              placeholder={t('interaction.panel.planFeedbackPlaceholder')}
              placeholderTextColor={colors.textPlaceholder}
              style={styles.answerComposerInput}
              testID="interaction.plan.feedbackInput"
              value={feedback}
            />
            <View style={styles.answerComposerActions}>
              <InteractionTouchButton
                accessibilityHint={feedback.trim().length === 0 ? t('interaction.panel.planFeedbackRequired') : undefined}
                accessibilityLabel={t('interaction.panel.planFeedbackSubmit')}
                busy={resolveBusy}
                disabled={feedback.trim().length === 0 || resolveBusy}
                onPress={denyWithFeedback}
                style={[styles.primaryButton, styles.answerComposerSend]}
                testID="interaction.plan.submitFeedbackButton"
              >
                <PaperPlaneIcon color={feedback.trim() ? colors.ctaText : colors.textSecondary} size={iconSize.lg} />
              </InteractionTouchButton>
            </View>
          </View>
        ) : (
          <InteractionTouchButton
            accessibilityLabel={t('interaction.panel.planFeedbackAccessibility')}
            busy={resolveBusy}
            disabled={resolveBusy}
            onPress={() => setFeedbackOpen(true)}
            style={styles.planFeedbackRow}
            testID="interaction.plan.feedbackButton"
          >
            <Pencil color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            <Text numberOfLines={1} style={styles.planFeedbackPlaceholder}>{t('interaction.panel.planFeedbackPlaceholder')}</Text>
          </InteractionTouchButton>
        )}
      </View>
    </View>
  );
}

export function PluginSetupMessageContent({ request, busy, onCancel, deviceId }: {
  request: PendingInteraction['request']; busy: boolean; onCancel?: () => void; deviceId?: string;
}) {
  const { width } = useWindowDimensions();
  const { t } = useTranslation();
  return <CompanionInteractionContext.Provider value>
    <PluginSetupCard deviceId={deviceId} item={{ request }} requestId={typeof request.requestId === 'string' ? request.requestId : null}
      busy={busy} touchLayout={buildInteractionTouchLayout({ screenWidth: width, actionCount: 1 })}
      cancel={onCancel ? { label: t('interaction.panel.cancelRequest'), accessibilityLabel: t('interaction.panel.cancelRequestAccessibility'), onPress: onCancel } : null} />
  </CompanionInteractionContext.Provider>;
}

function PluginSetupCard({
  deviceId,
  busy,
  cancel,
  item,
  requestId,
  touchLayout,
}: {
  deviceId?: string;
  busy: boolean;
  cancel: { accessibilityLabel: string; label: string; onPress(): void } | null;
  item: PendingInteraction;
  requestId: string | null;
  touchLayout: InteractionTouchLayout;
}) {
  const styles = useInteractionStyles();
  const companion = useContext(CompanionInteractionContext);
  const { t } = useTranslation();
  const presentation = useMemo(
    () => buildRemotePluginSetupPresentation(item.request),
    [item.request],
  );
  const nativeSteps = new Set(deviceId && !isSharedTaskPeer(deviceId) ? mobilePluginSetupActions(item.request).map(action => action.stepId) : []);
  const nativeSetup = nativeSteps.size > 0;
  const title = presentation.ghostName ?? t('interaction.kinds.plugin_setup.title');
  return (
    <View style={cardStyle(styles, touchLayout, companion)} testID="interaction.pluginSetup.card">
      <View style={styles.compactCardHeader}>
        {presentation.iconDataUrl ? (
          <Image
            accessibilityIgnoresInvertColors
            accessibilityElementsHidden
            importantForAccessibility="no"
            source={{ uri: presentation.iconDataUrl }}
            style={styles.pluginSetupIcon}
            testID="interaction.pluginSetup.icon"
          />
        ) : null}
        <View style={styles.compactCardTitleWrap}>
          <Text style={styles.kind}>{t(presentation.terminal || nativeSetup ? 'interaction.kinds.plugin_setup.label' : 'interaction.panel.desktopOnlyKind')}</Text>
          <Text numberOfLines={1} style={styles.compactCardTitle}>{title}</Text>
        </View>
        {presentation.stepCount > 0 && !presentation.terminal ? (
          <Text style={styles.pageText} testID="interaction.pluginSetup.progress">
            {t('interaction.pluginSetup.progress', {
              satisfied: presentation.satisfiedCount,
              total: presentation.stepCount,
            })}
          </Text>
        ) : null}
      </View>
      {presentation.intro && !presentation.terminal ? (
        <Text style={styles.body} numberOfLines={3}>{presentation.intro}</Text>
      ) : null}
      {presentation.groups.map((group) => (
        <View key={group.id} style={styles.pluginSetupGroup}>
          {group.anyOf ? (
            <Text style={styles.pluginSetupGroupHint}>{t('interaction.pluginSetup.chooseOne')}</Text>
          ) : null}
          {group.steps.map((step) => (
            <PluginSetupStepRow key={step.id} step={step} terminal={presentation.terminal} native={nativeSteps.has(step.id)} />
          ))}
        </View>
      ))}
      {deviceId && !isSharedTaskPeer(deviceId) ? <PluginSetupNativeActions request={item.request} deviceId={deviceId} disabled={busy || presentation.terminal} /> : null}
      {presentation.terminal ? null : (
        <Text style={styles.pluginSetupFootnote}>{t(nativeSetup ? 'plugins.nativeSetupHint' : 'interaction.pluginSetup.completeOnDesktop')}</Text>
      )}
      {!presentation.terminal && deviceId && !isSharedTaskPeer(deviceId) ? (
        <PluginSetupRemoteDesktopButton deviceId={deviceId} busy={busy} />
      ) : null}
      {cancel ? (
        <InteractionActions touchLayout={touchLayout}>
          <ResolveButton
            accessibilityLabel={cancel.accessibilityLabel}
            busy={busy}
            label={cancel.label}
            onPress={cancel.onPress}
            requestId={requestId}
            touchStyle={resolveButtonLayoutStyle(touchLayout, 'secondary', companion)}
            testID="interaction.pluginSetup.cancelButton"
            variant="secondary"
          />
        </InteractionActions>
      ) : null}
    </View>
  );
}

function PluginSetupRemoteDesktopButton({ deviceId, busy }: { deviceId: string; busy: boolean }) {
  const push = useGuardedPush();
  const devices = useRemoteDeviceIdentity();
  const styles = useInteractionStyles();
  const { t } = useTranslation();
  const deviceName = deviceDisplayName(deviceId, undefined, devices);
  const label = t('interaction.pluginSetup.remoteDesktop');
  return <InteractionTouchButton accessibilityLabel={label} disabled={busy}
    style={styles.primaryButton} testID="interaction.pluginSetup.remoteDesktop"
    onPress={() => push({ pathname: '/devices/desktop/[deviceId]', params: { deviceId, deviceName } })}>
    <Text style={styles.primaryText}>{label}</Text>
  </InteractionTouchButton>;
}

const PLUGIN_SETUP_RUNNING_PHASES: ReadonlySet<RemotePluginSetupPhase> = new Set([
  'action_running',
  'waiting_external',
  'verifying',
]);

function PluginSetupStepRow({ step, terminal, native }: { step: RemotePluginSetupStep; terminal: boolean; native: boolean }) {
  const styles = useInteractionStyles();
  const { colors } = useTheme();
  const { t } = useTranslation();
  const phaseColor = step.phase === 'satisfied'
    ? colors.statusReady
    : step.phase && PLUGIN_SETUP_RUNNING_PHASES.has(step.phase)
      ? colors.statusAccent
      : colors.textTertiary;
  const phaseText = step.phase ? t(`interaction.pluginSetup.phase.${step.phase}`) : null;
  const actionHint = native ? t('plugins.nativeStepHint') : step.actionKind === 'inline_form'
    ? (step.inlineFieldLabel
      ? t('interaction.pluginSetup.inlineFormAction', { label: step.inlineFieldLabel })
      : t('interaction.pluginSetup.inlineFormActionGeneric'))
    : step.actionKind
      ? t('interaction.pluginSetup.desktopActionHint', {
        action: t(`interaction.pluginSetup.action.${step.actionKind}`),
      })
      : null;
  const visibleActionHint = actionHint && !terminal && step.phase !== 'satisfied' ? actionHint : null;
  const errorText = step.errorCode ? t(`interaction.pluginSetup.error.${step.errorCode}`) : null;
  return (
    <View
      accessible
      accessibilityLabel={[step.title, phaseText, terminal ? null : step.description, visibleActionHint, errorText]
        .filter((part): part is string => !!part)
        .join(t('interaction.pluginSetup.a11ySeparator'))}
      style={styles.pluginSetupStep}
      testID="interaction.pluginSetup.step"
    >
      <View style={styles.pluginSetupStepHeader}>
        <Text numberOfLines={2} style={styles.pluginSetupStepTitle}>{step.title}</Text>
        {phaseText ? (
          <Text style={[styles.pluginSetupPhase, { color: phaseColor }]}>{phaseText}</Text>
        ) : null}
      </View>
      {step.description && !terminal ? (
        <Text numberOfLines={2} style={styles.pluginSetupStepBody}>{step.description}</Text>
      ) : null}
      {visibleActionHint ? (
        <Text style={styles.pluginSetupStepAction}>{visibleActionHint}</Text>
      ) : null}
      {errorText ? (
        <Text style={styles.pluginSetupStepError} testID="interaction.pluginSetup.stepError">
          {errorText}
        </Text>
      ) : null}
    </View>
  );
}

function UnsupportedCard({
  message,
  request,
  touchLayout,
}: {
  message: string;
  request: PendingInteraction['request'];
  touchLayout: InteractionTouchLayout;
}) {
  const styles = useInteractionStyles();
  const companion = useContext(CompanionInteractionContext);
  const { t } = useTranslation();
  const summaryText = contentToPreview(request);
  return (
    <View style={cardStyle(styles, touchLayout, companion)} testID="interaction.unsupported.card">
      <Text style={styles.kind}>{t('interaction.panel.unsupportedKind')}</Text>
      <Text style={styles.cardTitle}>{message}</Text>
      {summaryText ? <Text style={styles.body} numberOfLines={6}>{summaryText}</Text> : null}
    </View>
  );
}

function safePluginInstallRequest<T extends Record<string, unknown>>(request: T): T {
  if (request.toolName !== 'cindy.plugin.install') return request;
  const raw = request.input && typeof request.input === 'object' ? request.input as Record<string, unknown> : {};
  const safe: Record<string, string> = {};
  for (const key of ['ghost_id', 'version', 'operation', 'origin'] as const) if (typeof raw[key] === 'string') safe[key] = raw[key] as string;
  return { ...request, input: safe };
}

function ResolveButton({
  iconOnly = false,
  accessibilityLabel,
  armed,
  busy,
  confirmLabel,
  disabled,
  invalidReason,
  label,
  onPress,
  requestId,
  touchStyle,
  testID,
  variant,
}: {
  accessibilityLabel: string;
  iconOnly?: boolean;
  armed?: boolean;
  busy: boolean;
  confirmLabel?: string;
  disabled?: boolean;
  invalidReason?: string | null;
  label: string;
  onPress(): void;
  requestId: string | null;
  touchStyle?: StyleProp<ViewStyle>;
  testID: string;
  variant: 'primary' | 'secondary' | 'inline';
}) {
  const styles = useInteractionStyles();
  const { colors } = useTheme();
  const companion = useContext(CompanionInteractionContext);
  const stack = useContext(CompanionActionsStackContext);
  const presentation = buildInteractionResolveActionPresentation({
    armed,
    busy,
    confirmLabel,
    invalidReason,
    label,
    requestId,
  }, mobilePresentationLocalizer);
  const buttonStyle = variant === 'primary'
    ? styles.primaryButton
    : variant === 'secondary'
      ? styles.secondaryButton
      : styles.inlineButton;
  const disabledButtonStyle = variant === 'primary' && (disabled || presentation.disabled)
    ? styles.primaryButtonDisabled
    : null;
  const textStyle = variant === 'primary'
    ? styles.primaryText
    : variant === 'secondary'
      ? styles.secondaryText
      : styles.inlineButtonText;
  const disabledTextStyle = variant === 'primary' && (disabled || presentation.disabled)
    ? styles.primaryTextDisabled
    : null;

  return (
    <InteractionTouchButton
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={presentation.disabledReason ?? undefined}
      busy={busy}
      disabled={Boolean(disabled) || presentation.disabled}
      hitSlop={companion ? COMPANION_BUTTON_HIT_SLOP : undefined}
      onPress={onPress}
      style={[buttonStyle, disabledButtonStyle, touchStyle, !iconOnly && stack?.stacked && STACKED_COMPANION_BUTTON, iconOnly && styles.answerComposerSend]}
      testID={testID}
    >
      {iconOnly ? (busy ? <ActivityIndicator color={colors.ctaText} size="small" /> : <PaperPlaneIcon color={disabled || presentation.disabled ? colors.textSecondary : colors.ctaText} size={iconSize.lg} />) : <Text onTextLayout={stack && !stack.stacked ? (event) => { if (event.nativeEvent.lines.length > 1) stack.onWrap(); } : undefined}
        style={[textStyle, disabledTextStyle]}>{presentation.label}</Text>}
    </InteractionTouchButton>
  );
}

function InteractionTouchButton({
  accessibilityHint,
  accessibilityLabel,
  busy = false,
  children,
  disabled = false,
  onPress,
  selected = false,
  expanded,
  hitSlop,
  style,
  testID,
}: {
  accessibilityHint?: string;
  accessibilityLabel: string;
  busy?: boolean;
  children: ReactNode;
  disabled?: boolean;
  hitSlop?: PressableProps['hitSlop'];
  onPress?: () => void;
  selected?: boolean;
  expanded?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const styles = useInteractionStyles();
  const interactionDisabled = disabled || busy || !onPress;
  return (
    <Pressable
      accessibilityHint={accessibilityHint}
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{
        busy,
        disabled: interactionDisabled,
        selected,
        ...(expanded !== undefined ? { expanded } : {}),
      }}
      disabled={interactionDisabled}
      hitSlop={hitSlop}
      onPress={interactionDisabled ? undefined : onPress}
      style={({ pressed }) => [
        style,
        pressed && styles.pressed,
        interactionDisabled && styles.disabled,
      ]}
      testID={testID}
    >
      {children}
    </Pressable>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  companionCaption: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  companionHeaderCopy: { flex: 1, minWidth: 0, gap: spacing.xs },
  askHeaderChip: { alignSelf: 'flex-start', borderRadius: radius.control, backgroundColor: colors.surfaceChip, paddingHorizontal: spacing.sm, paddingVertical: spacing.xs },
  askHeaderChipLabel: { color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  companionDescription: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  companionEvidence: { gap: spacing.sm },
  companionHungRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  companionHungAvatar: { flexShrink: 0, marginTop: 2 },
  companionHungContent: { flex: 1, minWidth: 0 },
  companionCode: { flexGrow: 0, backgroundColor: colors.chatCodeSurface, borderRadius: radius.control },
  companionCodeContent: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  companionMeta: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  companionMetaLabel: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  companionDetailsText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  companionDetailsButton: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, alignSelf: 'flex-start' },
  root: {
    flexShrink: 1,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  rootFill: {
    flex: 1,
    minHeight: 0,
  },
  selfContainedCard: { borderBottomWidth: 0 },
  taskHeaderWrap: {
    gap: spacing.xs,
  },
  queueOverviewBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingBottom: spacing.xs,
  },
  queueOverviewScroll: {
    flex: 1,
    flexGrow: 1,
    minWidth: 0,
  },
  horizontalChipScroll: {
    flexGrow: 0,
    flexShrink: 0,
  },
  queueOverviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  queueCloseAllButton: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
    justifyContent: 'center',
    minHeight: 36,
    paddingHorizontal: spacing.md,
  },
  queueChip: {
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    minHeight: 36,
    maxWidth: 200,
    paddingHorizontal: spacing.md,
  },
  queueChipActive: {
    backgroundColor: colors.cta,
    borderColor: colors.cta,
  },
  queueChipText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  queueChipTextActive: {
    color: colors.ctaText,
  },
  askCardHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.sm,
    minHeight: 24,
  },
  askStepsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  askStepChip: {
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    minHeight: 36,
    maxWidth: 168,
    paddingHorizontal: spacing.md,
  },
  askStepChipCompact: {
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    minHeight: 36,
    minWidth: 36,
    paddingHorizontal: spacing.xs,
  },
  askStepChipActive: {
    backgroundColor: colors.cta,
    borderColor: colors.cta,
  },
  askStepChipText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  askStepChipTextActive: {
    color: colors.ctaText,
  },
  taskHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    minHeight: 44,
  },
  taskHeaderText: {
    alignItems: 'baseline',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minWidth: 0,
  },
  taskEyebrow: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.semibold,
    textTransform: 'uppercase',
  },
  taskTitle: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
    minWidth: 0,
  },
  taskCountPill: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  taskCountText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  taskCollapseButton: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs,
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: spacing.md,
  },
  voiceNotice: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  voiceErrorRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  voiceErrorText: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  voiceRetryButton: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
    justifyContent: 'center',
    minHeight: 28,
    paddingHorizontal: spacing.sm,
  },
  voiceRetryButtonPressed: {
    opacity: 0.7,
  },
  voiceRetryButtonText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  taskCollapseText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  card: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    padding: spacing.md,
  },
  compactCardHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 44,
  },
  compactCardTitleWrap: {
    alignItems: 'baseline',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minWidth: 0,
  },
  compactHeaderActions: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    flexShrink: 0,
  },
  kind: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.semibold,
    textTransform: 'uppercase',
  },
  pageText: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    flexShrink: 0,
  },
  cardTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
  },
  compactCardTitle: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
    minWidth: 0,
  },
  iconControl: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: 44,
    justifyContent: 'center',
    width: 44,
  },
  collapsedInteractionBar: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    minHeight: 44,
    paddingVertical: 0,
  },
  collapsedInteractionText: {
    alignItems: 'baseline',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.md,
    minWidth: 0,
  },
  collapsedInteractionLabel: {
    color: colors.textTertiary,
    flexShrink: 0,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  collapsedInteractionTitle: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
    minWidth: 0,
  },
  collapsedInteractionMeta: {
    color: colors.textTertiary,
    flexShrink: 0,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  body: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  pluginSetupIcon: {
    borderRadius: radius.container,
    flexShrink: 0,
    height: iconSize.xxl,
    width: iconSize.xxl,
  },
  pluginSetupGroup: {
    gap: spacing.sm,
  },
  pluginSetupGroupHint: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  pluginSetupStep: {
    gap: spacing.xs,
  },
  pluginSetupStepHeader: {
    alignItems: 'baseline',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  pluginSetupStepTitle: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },
  pluginSetupPhase: {
    flexShrink: 0,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  pluginSetupStepBody: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  pluginSetupStepAction: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  pluginSetupStepError: {
    color: colors.errorText,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  pluginSetupFootnote: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  askHeaderKind: {
    color: colors.textTertiary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.semibold,
    textTransform: 'uppercase',
  },
  askQuestion: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
  },
  questionWithdrawalNotice: {
    fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textSecondary,
  },
  askMetaCaption: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
  },
  permissionScrollable: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  permissionEvidence: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  permissionEvidenceHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  permissionEvidenceTitleWrap: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  permissionEvidenceTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  permissionEvidenceDetail: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  permissionToolPill: {
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    color: colors.textSecondary,
    flexShrink: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    maxWidth: 112,
    overflow: 'hidden',
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
  },
  permissionDescription: {
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    paddingTop: spacing.sm,
  },
  permissionRiskRow: {
    borderColor: colors.borderStrong,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  permissionRiskRowArmed: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.borderStrong,
  },
  permissionRiskLabel: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  permissionRiskText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  permissionTrustBox: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  permissionTrustCopy: {
    gap: 2,
  },
  permissionTrustTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  permissionTrustBody: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  permissionTrustButton: {
    minHeight: 36,
    width: '100%',
  },
  permissionCodeBlock: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    maxHeight: 112,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  codeText: {
    color: colors.textPrimary,
    fontFamily: monoFont,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
  },
  optionList: {
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sourceJumpRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  sourceJumpPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 30,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  sourceJumpText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  optionRow: {
    alignItems: 'center',
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 52,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  optionRowSelected: {
    backgroundColor: colors.surfaceChip,
  },
  optionRowWithPreview: {
    borderBottomWidth: 0,
  },
  optionPreviewWrap: {
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingBottom: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  optionPreview: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    maxHeight: 192,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
  optionPreviewText: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  optionIndicator: {
    alignItems: 'center',
    borderColor: colors.borderStrong,
    borderWidth: 2,
    height: iconSize.xl,
    justifyContent: 'center',
    width: iconSize.xl,
  },
  optionIndicatorRound: {
    borderRadius: radius.pill,
  },
  optionIndicatorSquare: {
    borderRadius: radius.micro,
  },
  optionIndicatorSelected: {
    backgroundColor: colors.cta,
    borderColor: colors.cta,
  },
  optionCopy: { flex: 1, minWidth: 0 },
  optionTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
  },
  optionDescription: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    marginTop: spacing.xs,
  },
  optionCustom: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontStyle: 'italic',
  },
  answerComposer: {
    width: '100%', minWidth: 0, borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border, borderRadius: radius.control, backgroundColor: colors.surface,
    padding: spacing.sm, gap: spacing.sm,
  },
  answerComposerInput: {
    width: '100%', minHeight: 66, maxHeight: 148, padding: spacing.sm,
    color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body,
    fontWeight: fontWeight.regular, textAlignVertical: 'top',
  },
  answerComposerActions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: spacing.sm },
  askAnswerComposer: {
    width: '100%', minWidth: 0, flexDirection: 'row', alignItems: 'flex-end', gap: spacing.xs,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, borderRadius: radius.control,
    backgroundColor: colors.surface, paddingVertical: spacing.xs, paddingLeft: spacing.sm, paddingRight: spacing.xs,
  },
  askAnswerInput: {
    flex: 1, minWidth: 0, minHeight: 44, maxHeight: 148,
    paddingHorizontal: spacing.xs, paddingTop: (44 - lineHeight.body) / 2, paddingBottom: (44 - lineHeight.body) / 2,
    color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body,
    fontWeight: fontWeight.regular, textAlignVertical: 'top',
  },
  answerComposerSend: { width: 44, height: 44, minWidth: 44, paddingHorizontal: 0, flexGrow: 0, flexShrink: 0 },
  customInputRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.sm,
  },
  customInputRowStacked: {
    alignItems: 'stretch',
    flexDirection: 'column',
  },
  inlineInput: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    minHeight: 44,
    paddingHorizontal: spacing.md,
  },
  inlineButton: {
    backgroundColor: colors.cta,
    borderRadius: radius.pill,
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
  },
  inlineButtonText: {
    color: colors.ctaText,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  planReviewStack: {
    width: '100%',
  },
  planReviewStackFullHeight: {
    flexBasis: 0,
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
  },
  planViewerCard: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  planViewerCardFullHeight: {
    flexBasis: 0,
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
  },
  planViewerCardMinimized: {
    minHeight: 44,
  },
  planMinimizedBar: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    minHeight: 44,
    paddingLeft: spacing.lg,
    paddingRight: spacing.xs,
  },
  planMinimizedTitle: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
    minWidth: 0,
  },
  planViewerHeader: {
    alignItems: 'center',
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    justifyContent: 'space-between',
    minHeight: 44,
    paddingLeft: spacing.lg,
    paddingRight: spacing.xs,
  },
  planViewerTitleWrap: {
    alignItems: 'baseline',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minWidth: 0,
  },
  planViewerTitle: {
    color: colors.textPrimary,
    flexShrink: 0,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
  },
  planViewerHint: {
    color: colors.textTertiary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },
  planToolbar: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs,
  },
  planToolbarButton: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: 44,
    justifyContent: 'center',
    width: 44,
  },
  planToolbarButtonActive: {
    backgroundColor: colors.surfaceChip,
  },
  planViewerBody: {
    backgroundColor: colors.surfaceElevated,
  },
  planViewerBodyFullHeight: {
    flexBasis: 0,
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
  },
  planOutlineScroll: {
    maxHeight: 44,
  },
  planOutlineRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    paddingRight: spacing.md,
  },
  planOutlineLabel: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.semibold,
    paddingHorizontal: spacing.xs,
  },
  planOutlineChip: {
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    minHeight: 44,
    maxWidth: 168,
    paddingHorizontal: spacing.md,
  },
  planOutlineChipActive: {
    backgroundColor: colors.cta,
    borderColor: colors.cta,
  },
  planOutlineChipText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    maxWidth: 144,
  },
  planOutlineChipTextActive: {
    color: colors.ctaText,
  },
  planOutlineMore: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    paddingHorizontal: spacing.sm,
  },
  planPreview: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  planPreviewFullHeight: {
    flexBasis: 0,
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
  },
  planText: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  planEditor: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.bodySmall,
    minHeight: 176,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    textAlignVertical: 'top',
  },
  planEditorFullHeight: {
    flexBasis: 0,
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
  },
  planActionCard: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
    overflow: 'hidden',
  },
  planApproveRow: {
    alignItems: 'center',
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 52,
    paddingVertical: spacing.md,
  },
  planApproveIcon: {
    alignItems: 'center',
    backgroundColor: colors.cta,
    borderRadius: radius.pill,
    height: 20,
    justifyContent: 'center',
    width: 20,
  },
  planApproveText: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.regular,
    minWidth: 0,
  },
  planFeedbackRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 52,
    paddingVertical: spacing.md,
  },
  planFeedbackPlaceholder: {
    color: colors.textTertiary,
    flex: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    minWidth: 0,
  },
  planFeedbackEditorRow: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 52,
    paddingVertical: spacing.md,
  },
  planFeedbackInput: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    maxHeight: 132,
    minHeight: 44,
    padding: 0,
    textAlignVertical: 'top',
  },
  planFeedbackSubmitButton: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: 44,
    justifyContent: 'center',
    width: 44,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    justifyContent: 'flex-end',
  },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: colors.cta,
    borderRadius: radius.pill,
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
  },
  primaryButtonDisabled: {
    backgroundColor: colors.surfaceChip,
  },
  primaryText: {
    color: colors.ctaText,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  primaryTextDisabled: {
    color: colors.textTertiary,
  },
  secondaryButton: {
    alignItems: 'center',
    borderColor: colors.borderStrong,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
  },
  secondaryText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  pressed: {
    opacity: 0.72,
  },
  disabled: {
    opacity: 0.45,
  },
});

const makeCompanionStyles = (colors: ThemeColors) => {
  const base = makeStyles(colors);
  return {
    ...base,
    root: { ...base.root, borderBottomWidth: 0, paddingHorizontal: 0, paddingVertical: spacing.sm },
    taskTitle: { ...base.taskTitle, color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
    taskCollapseButton: { ...base.taskCollapseButton, borderWidth: 0, paddingHorizontal: spacing.sm },
    kind: { ...base.kind, textTransform: 'none' as const, color: colors.textSecondary, fontWeight: fontWeight.medium },
    askHeaderKind: { ...base.askHeaderKind, textTransform: 'none' as const, color: colors.textSecondary, fontWeight: fontWeight.medium },
    compactCardHeader: { ...base.compactCardHeader, minHeight: 0, flexWrap: 'wrap' as const },
    compactCardTitleWrap: { ...base.compactCardTitleWrap, flexDirection: 'column' as const, alignItems: 'flex-start' as const },
    compactCardTitle: { ...base.compactCardTitle, flex: 0, flexShrink: 1 },
    card: { ...base.card, padding: spacing.lg },
    cardTitle: { ...base.cardTitle, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.semibold },
    askQuestion: { ...base.askQuestion, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
    permissionCodeBlock: { ...base.permissionCodeBlock, backgroundColor: colors.chatCodeSurface, borderRadius: radius.control, borderWidth: StyleSheet.hairlineWidth },
    codeText: { ...base.codeText, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
    primaryButton: { ...base.primaryButton, minHeight: COMPANION_BUTTON_HEIGHT, paddingHorizontal: spacing.md },
    secondaryButton: { ...base.secondaryButton, minHeight: COMPANION_BUTTON_HEIGHT, paddingHorizontal: spacing.md, borderWidth: StyleSheet.hairlineWidth, backgroundColor: 'transparent' },
    primaryText: { ...base.primaryText, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, textAlign: 'center' as const },
    secondaryText: { ...base.secondaryText, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, textAlign: 'center' as const },
    permissionRiskRow: { ...base.permissionRiskRow, borderRadius: radius.control },
    permissionTrustBox: { ...base.permissionTrustBox, borderRadius: radius.control },
    optionList: { ...base.optionList, borderRadius: radius.control },
    inlineInput: { ...base.inlineInput, borderRadius: radius.control },
    planEditor: { ...base.planEditor, borderRadius: radius.control },
    optionCustom: { ...base.optionCustom, fontStyle: 'normal' as const },
    pluginSetupStep: { ...base.pluginSetupStep, borderWidth: 0 },
  };
};
