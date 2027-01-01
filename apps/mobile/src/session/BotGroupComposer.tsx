import { useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useComposerResize } from './useComposerResize';
import { useComposerDragOpen } from './useComposerDragOpen';
import { useComposerPillOpen } from './useComposerPillOpen';
import { useComposerCardTransition } from './useComposerCardTransition';
import { useMobileKeyboardState } from './useMobileKeyboardState';
import { buildSessionNativeShellLayout } from './mobileNativeShellLayout';
import { composerGeometry, composerRowChrome } from './composerGeometry';
import { ResizableComposerInputRow } from './ResizableComposerInputRow';
import { MOBILE_COMPOSER_INPUT_MAX_HEIGHT, MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT } from './MobileComposerInputRow';
import type { ComposerPullThroughBridge } from './composerPullThrough';
import type { ScrollViewInstance, TextInputInstance } from 'react-native';
import { Fragment, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { Keyboard, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { GeometryContext } from '@/platform/geometryContext';
import { presentNativeInformationalAlert } from './nativeInformationalAlert';
import { randomUUID } from 'expo-crypto';
import { buildBotGroupPluginCard, type BotGroupPluginCard } from '@cindy/maker-shared/botGroupChat';
import { useAuth } from '@/auth/AuthContext';
import { readOrganizationGroupPlugin } from '@/plugins/groupPluginShare';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { GroupPluginPicker } from './GroupPluginShare';
import { Camera, Puzzle, Circle, CircleCheck, Folder, Image as ImageIcon, Plus, Square, Users, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useConfirmLeaveWhileUploading } from '@/session/useConfirmLeaveWhileUploading';
import { BOT_GROUP_MESSAGE_MAX_CHARS, formatBotGroupSelectionQuotes, normalizeBotGroupTopicTitle, type BotGroupMemberView, type BotGroupMention, type BotGroupQuoteView, type BotGroupSelectionQuote, type BotGroupSlowmodeScope } from '@cindy/maker-shared/botGroupChat';
import { useTopicTitleInput } from './useTopicTitleInput';
import { formatMobileBotGroupSlowmodeDuration, useMobileBotGroupSlowmodeCooldown } from './botGroupSlowmode';
import {
  ambiguousBotGroupMentionLabels,
  findBotGroupMentionQuery,
  insertBotGroupMention,
  botGroupReplyMention,
  resolveBotGroupMentions,
  retainBotGroupTrackedMentions,
  type BotGroupTrackedMention,
} from '@cindy/maker-shared/botGroupMentions';
import { createBotGroupMentionSearch } from '@cindy/maker-shared/botGroupMemberSearch';
import {
  botGroupMentionOptions,
  canMentionBotGroupMember,
  type BotGroupMentionContextInput,
  type BotGroupMentionOption as MentionOption,
  chatGroupMentionRoster,
  collectBotGroupMentionContextIds,
  isActiveBotGroupMember,
  sortBotGroupMentionCandidates,
  type BotGroupComposerPlanState,
} from '@cindy/maker-shared/botGroupPresentation';
import {
  BOT_GROUP_MENTION_PICKER_ROW_HEIGHT,
  BOT_GROUP_MENTION_PICKER_STRIP_HEIGHT,
  BOT_GROUP_MENTION_PICKER_VISIBLE_ROWS,
  computeBotGroupMentionPickerLayout,
} from './botGroupMentions';
import { Text, TextInput } from '@/components/AppText';
import { PaperPlaneIcon } from '@/components/PaperPlaneIcon';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { iconStroke, motionDuration, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { BOT_GROUP_STEP_AVATAR_SIZE, BotGroupAvatar } from './BotGroupAvatars';
import type { BotGroupIdentityLookup } from './BotGroupPlan';
import { ComposerAttachmentCollapsedBadge, ComposerAttachmentTray } from './ComposerAttachmentTray';
import { useComposerPendingImagePreview } from './useComposerPendingImagePreview';
import { ContextSheet, ContextSheetGroup, ContextSheetRow } from './ContextSheet';
import { ContextSheetMediaAddButton, useContextSheetMediaSelection } from './ContextSheetMediaSelection';
import { RecentPhotosStrip } from './ContextSheetMediaViews';
import { ComposerAttachmentPreview } from './ComposerAttachmentPreview';
import { ComposerToolbarLeftGroup, ComposerToolbarSpacer } from './MobileComposerInputRow';
import { CompanionFadeIn } from './CompanionEntering';
import { nextBotGroupSendAttempt, type BotGroupSendAttempt } from './botGroupRemote';
import {
  attachBotGroupPendingSubmissionAttempt,
  beginBotGroupPendingSubmission,
  BotGroupDraftStorageError,
  deferBotGroupDraftToRecovered,
  failBotGroupPendingSubmission,
  getBotGroupComposerDraftEpoch,
  getBotGroupReplyQuoteDraftEpoch,
  isBotGroupDraftHydrated,
  queueBotGroupPreHydrationDraftTransform,
  readBotGroupDraft,
  readBotGroupDraftSync,
  saveBotGroupComposerDraft,
  saveBotGroupComposerDraftFields,
  setBotGroupComposerHasAttachments,
  settleBotGroupPendingSubmission,
  subscribeBotGroupDraft,
  type BotGroupComposerDraftPartialPatch,
  type BotGroupComposerDraftPatch,
  type BotGroupDraft,
  type BotGroupDraftPlugin,
  type BotGroupDraftScope,
} from './botGroupDraftStore';
import { canBrowsePhotoLibraryDirectly } from './photoLibraryPolicy';
import type { RemoteSerializedAttachment } from './types';
import { useBotGroupComposerAttachments } from './useBotGroupComposerAttachments';
import { useIncomingShareComposer } from './useIncomingShareComposer';
import { useRecentPhotosPrefetch } from './useRecentPhotosPrefetch';
import type { UseMobileLocalAttachmentsOptions } from './useMobileLocalAttachments';
import { incomingShareSlotOrder } from './mobileLocalAttachmentUpload';
import type {
  MobileAttachmentHandoff,
  MobileAttachmentHandoffReleaseOptions,
  PreparedOutboxAttachment,
} from './mobileLocalAttachmentUpload';

const CONTROL_SIZE = 34;
const CONTROL_HIT_SLOP = { top: 8, bottom: 8, left: 8, right: 8 } as const;
const PICKER_VISIBLE_ROWS = BOT_GROUP_MENTION_PICKER_VISIBLE_ROWS;

export interface BotGroupSendInput {
  pluginCard?: BotGroupPluginCard;
  text: string;
  title?: string;
  quote?: BotGroupQuoteView | null;
  mentions: BotGroupMention;
  clientId: string;
  division: boolean;
  attachments: RemoteSerializedAttachment[];
  pendingUploads?: PreparedOutboxAttachment[];
  attachmentOrder?: number[];
  onUploadsCommitted?: (adopt?: MobileAttachmentHandoffReleaseOptions['adopt']) => void;
  alsoSendToMain?: true;
}

const mentionHintKeys = {
  all: 'groupChat.mention.allHint',
  allBots: 'groupChat.mention.allBotsHint',
  assistant: 'groupChat.mention.groupBuddyTag',
  ownBuddy: 'groupChat.mention.myBuddyTag',
  buddy: 'groupChat.groupSettings.teammateTag',
  owner: 'groupChat.settings.roles.owner',
  admin: 'groupChat.settings.roles.admin',
  thread: 'groupChat.mention.inThreadHint',
  recent: 'groupChat.mention.recentHint',
} as const;

export interface BotGroupComposerHandle {
  mentionMember(botId: string): void;
  replyToAuthor(authorId: string | null): void;
  addSelectionQuote(quote: BotGroupSelectionQuote): void;
  syncReplyQuote?(quote: BotGroupQuoteView | null): void;
}

function focusFromTimeline(input: TextInputInstance | null) {
  if (!input) return;
  if (Platform.OS === 'android' && input.isFocused() && !Keyboard.isVisible()) input.blur();
  input.focus();
}

type ComposerDraftField = 'text' | 'title' | 'selectionQuotes' | 'plugin' | 'alsoSendToMain';

function hasVisibleTopicDraft(draft: BotGroupDraft | undefined): boolean {
  if (!draft) return false;
  return (
    draft.text.length > 0
    || (draft.title?.length ?? 0) > 0
    || (draft.selectionQuotes?.length ?? 0) > 0
    || Boolean(draft.plugin)
    || Boolean(draft.replyTo)
  );
}

export function BotGroupComposer({
  resolveRemoteMedia, resolveServerMedia, ref, screenFocused = true, pullThrough, groupId, topicId, members, assistantEnabled = false, conversationKind, identityFor, deviceId, online, hidden = false, allowMentionAll = true, allowMentionAllBots = false, mentionContext = null, topChromeReserve, running, canStop = true, stopPending = false, planState, attachmentsSupported, pluginCardsSupported, supportsOutboxUploadHandoff = false, uploadAttachment, quoteMessageId, replyQuote, onClearReplyQuote, incomingShareDestination, onSend, onStop, topic = false, topicMode = false, allowAlsoSend = true, placeholder: placeholderOverride, maskIndicator, postingNotice, slowmodeSeconds = 0, slowmodeScope, slowmodeSelfLastSentAt, onParticipate,
}: {
  ref?: Ref<BotGroupComposerHandle>;
  resolveRemoteMedia?: import('./remoteMedia').ResolveRemoteMediaFn;
  resolveServerMedia?: import('@/chat/chatServerClient').ResolveChatServerMedia;
  screenFocused?: boolean;
  pullThrough?: ComposerPullThroughBridge;
  groupId?: string;
  topicId?: string;
  maskIndicator?: import('react').ReactNode;
  postingNotice?: import('react').ReactNode;
  slowmodeSeconds?: number;
  slowmodeScope?: BotGroupSlowmodeScope;
  slowmodeSelfLastSentAt?: number | null;
  onParticipate?(): void;
  members: readonly BotGroupMemberView[];
  assistantEnabled?: boolean;
  conversationKind?: 'direct';
  allowMentionAll?: boolean;
  allowMentionAllBots?: boolean;
  mentionContext?: BotGroupMentionContextInput | null;
  topChromeReserve?: number;
  identityFor: BotGroupIdentityLookup;
  deviceId: string;
  online: boolean;
  hidden?: boolean;
  running: boolean;
  canStop?: boolean;
  stopPending?: boolean;
  planState: BotGroupComposerPlanState | null;
  attachmentsSupported: boolean;
  pluginCardsSupported: boolean;
  supportsOutboxUploadHandoff?: boolean;
  uploadAttachment?: UseMobileLocalAttachmentsOptions['upload'];
  topic?: boolean;
  topicMode?: boolean;
  allowAlsoSend?: boolean;
  placeholder?: string;
  quoteMessageId?: string;
  replyQuote?: BotGroupQuoteView | null;
  onClearReplyQuote?(quote: BotGroupQuoteView): void;
  incomingShareDestination?: string;
  onSend(input: BotGroupSendInput): Promise<void>;
  onStop(): Promise<void>;
}) {
  const { t } = useTranslation();
  const { apiFetch } = useAuth();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const showTopicTitleControls = topicMode && !topic;
  const draftScope = useMemo<BotGroupDraftScope | null>(
    () => (groupId ? { deviceId, groupId, topicId: topicId ?? '' } : null),
    [deviceId, groupId, topicId],
  );
  const draftOwnerRef = useRef(getMobileAuthOwner());
  const mountedRef = useRef(true);
  const composerDirtyRef = useRef(false);
  const lastSavedComposerEpochRef = useRef<number | null>(null);
  const hasAttachmentsRef = useRef(false);
  const attachmentOwnerTokenRef = useRef<symbol | null>(null);
  if (!attachmentOwnerTokenRef.current) {
    attachmentOwnerTokenRef.current = Symbol('bot-group-composer-attachments');
  }
  const hasReplyQuoteProp = replyQuote !== undefined;
  const replyQuoteRef = useRef<BotGroupQuoteView | null>(replyQuote ?? null);
  replyQuoteRef.current = replyQuote ?? null;
  const quoteMessageIdRef = useRef(quoteMessageId);
  quoteMessageIdRef.current = quoteMessageId;
  const onClearReplyQuoteRef = useRef(onClearReplyQuote);
  onClearReplyQuoteRef.current = onClearReplyQuote;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const conversationKindRef = useRef(conversationKind);
  conversationKindRef.current = conversationKind;
  const draftScopeKey = draftScope
    ? `${draftScope.deviceId}\0${draftScope.groupId}\0${draftScope.topicId ?? ''}`
    : null;
  const [initialDraft] = useState<BotGroupDraft | undefined>(() => readBotGroupDraftSync(draftScope));
  const [draftHydrated, setDraftHydrated] = useState(
    () => !draftScope || Boolean(initialDraft) || isBotGroupDraftHydrated(draftScope),
  );
  const draftHydratedRef = useRef(draftHydrated);
  draftHydratedRef.current = draftHydrated;
  const hydratedScopeKeyRef = useRef<string | null>(draftHydrated ? draftScopeKey : null);
  const dirtyFieldsRef = useRef<Set<ComposerDraftField>>(new Set());
  const queuedTransformFieldsRef = useRef<Set<ComposerDraftField>>(new Set());
  const [text, setText] = useState(() => initialDraft?.text ?? '');
  const [selectionQuotes, setSelectionQuotes] = useState<readonly BotGroupSelectionQuote[]>(() => initialDraft?.selectionQuotes ?? []);
  const [title, setTitle] = useState(() => (showTopicTitleControls ? (initialDraft?.title ?? '') : ''));
  const [topicComposerOpen, setTopicComposerOpen] = useState(() => showTopicTitleControls && hasVisibleTopicDraft(initialDraft));
  const [caret, setCaret] = useState(() => initialDraft?.text.length ?? 0);
  const [forcedSelection, setForcedSelection] = useState<{ start: number; end: number } | undefined>(undefined);
  const [focused, setFocused] = useState(false);
  const focusedRef = useRef(false);
  const suppressBlurAutocorrectRef = useRef(false);
  const trackedMentions = useRef<BotGroupTrackedMention[]>(initialDraft?.trackedMentions ? [...initialDraft.trackedMentions] : []);
  const [alsoSendToMain, setAlsoSendToMain] = useState(() => (topic && allowAlsoSend ? Boolean(initialDraft?.alsoSendToMain) : false));
  const [sending, setSending] = useState(false);
  const [waitingUploads, setWaitingUploads] = useState(false);
  const waitForLeaveDecision = useConfirmLeaveWhileUploading(waitingUploads);
  const [stopping, setStopping] = useState(false);
  const inputRef = useRef<TextInputInstance>(null);
  const textRef = useRef(text);
  const titleRef = useRef(title);
  const selectionQuotesRef = useRef(selectionQuotes);
  const alsoSendToMainRef = useRef(alsoSendToMain);
  const showTopicTitleControlsRef = useRef(showTopicTitleControls);
  showTopicTitleControlsRef.current = showTopicTitleControls;
  const allowAlsoSendRef = useRef(topic && allowAlsoSend);
  allowAlsoSendRef.current = topic && allowAlsoSend;
  const [sheetOpen, setSheetOpen] = useState(false);
  const [choosingPlugin, setChoosingPlugin] = useState(false);
  const [plugin, setPlugin] = useState<BotGroupDraftPlugin | undefined>(() => initialDraft?.plugin);
  const pluginRef = useRef(plugin);
  const inFlightPluginRef = useRef<BotGroupDraftPlugin | undefined>(undefined);
  const inFlightAlsoSendRef = useRef(false);
  const selectionRef = useRef({ start: initialDraft?.text.length ?? 0, end: initialDraft?.text.length ?? 0 });
  const sendingRef = useRef(false);
  const stoppingRef = useRef(false);
  const attemptRef = useRef<BotGroupSendAttempt | null>(
    initialDraft?.sendAttempt
      ? { ...initialDraft.sendAttempt, attachmentIds: [...initialDraft.sendAttempt.attachmentIds] }
      : null,
  );
  const buildComposerDraftPatch = (): BotGroupComposerDraftPatch => ({
    text: textRef.current,
    title: showTopicTitleControlsRef.current ? titleRef.current : undefined,
    trackedMentions: trackedMentions.current,
    selectionQuotes: selectionQuotesRef.current,
    plugin: inFlightPluginRef.current && pluginRef.current === inFlightPluginRef.current ? undefined : pluginRef.current,
    alsoSendToMain: allowAlsoSendRef.current && alsoSendToMainRef.current && !inFlightAlsoSendRef.current,
    sendAttempt: attemptRef.current ?? undefined,
  });
  const buildDirtyComposerDraftPatch = (): BotGroupComposerDraftPartialPatch => {
    const dirty = dirtyFieldsRef.current;
    const patch: BotGroupComposerDraftPartialPatch = {};
    if (dirty.has('text')) {
      patch.text = textRef.current;
      patch.trackedMentions = trackedMentions.current;
    }
    if (dirty.has('title')) {
      patch.title = showTopicTitleControlsRef.current ? titleRef.current : undefined;
    }
    if (dirty.has('selectionQuotes')) {
      patch.selectionQuotes = selectionQuotesRef.current;
    }
    if (dirty.has('plugin')) {
      patch.plugin = inFlightPluginRef.current && pluginRef.current === inFlightPluginRef.current
        ? undefined
        : pluginRef.current;
    }
    if (dirty.has('alsoSendToMain')) {
      patch.alsoSendToMain = allowAlsoSendRef.current && alsoSendToMainRef.current && !inFlightAlsoSendRef.current;
      patch.sendAttempt = undefined;
    }
    return patch;
  };
  const persistComposerDraft = (options?: { immediate?: boolean }) => {
    if (!draftScope || !isMobileAuthOwnerCurrent(draftOwnerRef.current)) return;
    if (!draftHydratedRef.current) {
      if (dirtyFieldsRef.current.size === 0) return;
      saveBotGroupComposerDraftFields(draftScope, buildDirtyComposerDraftPatch(), options);
      lastSavedComposerEpochRef.current = getBotGroupComposerDraftEpoch(draftScope);
      return;
    }
    saveBotGroupComposerDraft(draftScope, buildComposerDraftPatch(), options);
    lastSavedComposerEpochRef.current = getBotGroupComposerDraftEpoch(draftScope);
  };
  const updateText = (value: string) => {
    textRef.current = value;
    setText(value);
  };
  const updateTitle = (value: string, persist = true) => {
    titleRef.current = value;
    setTitle(value);
    if (persist) {
      dirtyFieldsRef.current.add('title');
      composerDirtyRef.current = true;
      persistComposerDraft();
    }
  };
  const updateSelectionQuotes = (
    next: readonly BotGroupSelectionQuote[] | ((current: readonly BotGroupSelectionQuote[]) => readonly BotGroupSelectionQuote[]),
    persist = true,
  ) => {
    const resolved = typeof next === 'function' ? next(selectionQuotesRef.current) : next;
    selectionQuotesRef.current = resolved;
    setSelectionQuotes(resolved);
    if (persist) {
      dirtyFieldsRef.current.add('selectionQuotes');
      composerDirtyRef.current = true;
      persistComposerDraft();
    }
  };
  const updatePlugin = (next: BotGroupDraftPlugin | undefined, persist = true) => {
    pluginRef.current = next;
    setPlugin(next);
    if (persist) {
      dirtyFieldsRef.current.add('plugin');
      composerDirtyRef.current = true;
      persistComposerDraft();
    }
  };
  const updateAlsoSendToMain = (
    next: boolean | ((current: boolean) => boolean),
    persist = true,
  ) => {
    const resolved = typeof next === 'function' ? next(alsoSendToMainRef.current) : next;
    const changed = resolved !== alsoSendToMainRef.current;
    alsoSendToMainRef.current = resolved;
    setAlsoSendToMain(resolved);
    if (persist) {
      if (changed) attemptRef.current = null;
      dirtyFieldsRef.current.add('alsoSendToMain');
      composerDirtyRef.current = true;
      persistComposerDraft();
    }
  };
  const titleInput = useTopicTitleInput(title, updateTitle);
  const topicComposerOpenRef = useRef(topicComposerOpen);
  const updateTopicComposerOpen = (open: boolean) => {
    topicComposerOpenRef.current = open;
    setTopicComposerOpen(open);
  };
  useLayoutEffect(() => {
    if (!showTopicTitleControls) {
      if (titleRef.current) updateTitle('', true);
      updateTopicComposerOpen(false);
    }
  }, [showTopicTitleControls]);
  useEffect(() => {
    if (!allowAlsoSend && alsoSendToMainRef.current) updateAlsoSendToMain(false, true);
  }, [allowAlsoSend]);
  const applyRestoredComposerDraft = (
    restored: BotGroupDraft,
    skipFields?: ReadonlySet<ComposerDraftField>,
    preserveAttempt = true,
  ) => {
    if (!skipFields?.has('text')) {
      updateText(restored.text);
      const nextCaret = restored.text.length;
      selectionRef.current = { start: nextCaret, end: nextCaret };
      setCaret(nextCaret);
      trackedMentions.current = restored.trackedMentions ? [...restored.trackedMentions] : [];
    }
    if (!skipFields?.has('selectionQuotes')) {
      updateSelectionQuotes(restored.selectionQuotes ?? [], false);
    }
    if (!skipFields?.has('plugin')) {
      updatePlugin(restored.plugin, false);
    }
    if (showTopicTitleControlsRef.current) {
      if (!skipFields?.has('title')) {
        updateTitle(restored.title ?? '', false);
      }
      if (hasVisibleTopicDraft(restored)) updateTopicComposerOpen(true);
    }
    if (allowAlsoSendRef.current && !skipFields?.has('alsoSendToMain')) {
      updateAlsoSendToMain(Boolean(restored.alsoSendToMain), false);
    }
    if (
      preserveAttempt
      && !skipFields?.has('text')
      && !skipFields?.has('title')
      && !skipFields?.has('selectionQuotes')
      && !skipFields?.has('plugin')
    ) {
      attemptRef.current = restored.sendAttempt
        ? { ...restored.sendAttempt, attachmentIds: [...restored.sendAttempt.attachmentIds] }
        : null;
    }
  };
  const finishHydration = (scopeKey: string, latest: BotGroupDraft | undefined) => {
    if (hydratedScopeKeyRef.current === scopeKey) {
      draftHydratedRef.current = true;
      setDraftHydrated(true);
      return;
    }
    if (latest) {
      const skipFields = new Set(dirtyFieldsRef.current);
      for (const field of queuedTransformFieldsRef.current) {
        skipFields.delete(field);
      }
      const touchedIdentityFields = dirtyFieldsRef.current.has('text')
        || dirtyFieldsRef.current.has('title')
        || dirtyFieldsRef.current.has('selectionQuotes')
        || dirtyFieldsRef.current.has('plugin')
        || queuedTransformFieldsRef.current.has('text')
        || queuedTransformFieldsRef.current.has('selectionQuotes');
      applyRestoredComposerDraft(latest, skipFields, !touchedIdentityFields);
    }
    dirtyFieldsRef.current.clear();
    queuedTransformFieldsRef.current.clear();
    hydratedScopeKeyRef.current = scopeKey;
    draftHydratedRef.current = true;
    setDraftHydrated(true);
  };
  const finishHydrationRef = useRef(finishHydration);
  finishHydrationRef.current = finishHydration;
  useEffect(() => {
    if (!draftScope || !draftScopeKey) {
      hydratedScopeKeyRef.current = null;
      queuedTransformFieldsRef.current.clear();
      draftHydratedRef.current = true;
      setDraftHydrated(true);
      return;
    }
    if (hydratedScopeKeyRef.current === draftScopeKey) {
      draftHydratedRef.current = true;
      setDraftHydrated(true);
      return;
    }
    if (isBotGroupDraftHydrated(draftScope)) {
      finishHydrationRef.current(draftScopeKey, readBotGroupDraftSync(draftScope));
      return;
    }
    draftHydratedRef.current = false;
    setDraftHydrated(false);
    const owner = draftOwnerRef.current;
    let cancelled = false;
    void readBotGroupDraft(draftScope).then((restored) => {
      if (cancelled || !isMobileAuthOwnerCurrent(owner)) return;
      if (!isBotGroupDraftHydrated(draftScope)) return;
      finishHydrationRef.current(draftScopeKey, readBotGroupDraftSync(draftScope) ?? restored);
    }, () => {
      if (cancelled || !isMobileAuthOwnerCurrent(owner)) return;
      draftHydratedRef.current = false;
      setDraftHydrated(false);
    });
    return () => { cancelled = true; };
  }, [draftScope, draftScopeKey]);
  useEffect(() => {
    if (!draftScope || !draftScopeKey) return;
    const owner = draftOwnerRef.current;
    return subscribeBotGroupDraft(draftScope, (restored) => {
      if (!isMobileAuthOwnerCurrent(owner)) return;
      if (!draftHydratedRef.current && isBotGroupDraftHydrated(draftScope)) {
        finishHydrationRef.current(draftScopeKey, readBotGroupDraftSync(draftScope) ?? restored);
        return;
      }
      if (hasAttachmentsRef.current) {
        if (restored && !sendingRef.current) {
          deferBotGroupDraftToRecovered(draftScope);
        }
        return;
      }
      if (
        !restored
        || sendingRef.current
        || textRef.current.length > 0
        || titleRef.current.length > 0
        || selectionQuotesRef.current.length > 0
        || Boolean(pluginRef.current)
        || (Boolean(replyQuoteRef.current) && replyQuoteRef.current?.messageId !== restored.replyTo?.messageId)
      ) {
        return;
      }
      applyRestoredComposerDraft(restored);
      composerDirtyRef.current = false;
      lastSavedComposerEpochRef.current = null;
    });
  }, [draftScope, draftScopeKey]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (!draftScope || !composerDirtyRef.current) return;
      if (!isMobileAuthOwnerCurrent(draftOwnerRef.current)) return;
      if (
        lastSavedComposerEpochRef.current !== null
        && getBotGroupComposerDraftEpoch(draftScope) !== lastSavedComposerEpochRef.current
      ) {
        return;
      }
      persistComposerDraft({ immediate: true });
    };
  }, [draftScope]);
  const pluginDraft = useRef(false);
  useLayoutEffect(() => {
    pluginDraft.current = true;
    return () => { pluginDraft.current = false; };
  }, [groupId, deviceId, topic]);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const focusInput = () => requestAnimationFrame(() => inputRef.current?.focus());
  const tray = useBotGroupComposerAttachments({
    deviceId,
    upload: uploadAttachment,
    onPicked: () => { setSheetOpen(false); focusInput(); },
  });
  const hasLocalAttachments = tray.count > 0
    || tray.attachmentsRef.current.length > 0
    || tray.pendingUploads.length > 0
    || tray.pastePlaceholderCount > 0;
  hasAttachmentsRef.current = hasLocalAttachments;
  useLayoutEffect(() => {
    if (!draftScope || !isMobileAuthOwnerCurrent(draftOwnerRef.current)) return;
    const token = attachmentOwnerTokenRef.current;
    if (!token) return;
    setBotGroupComposerHasAttachments(draftScope, token, hasLocalAttachments, {
      promoteIfIdle: !hasLocalAttachments,
    });
  }, [draftScope, hasLocalAttachments]);
  useLayoutEffect(() => {
    if (!draftScope) return;
    const token = attachmentOwnerTokenRef.current;
    const owner = draftOwnerRef.current;
    return () => {
      if (!token || !isMobileAuthOwnerCurrent(owner)) return;
      setBotGroupComposerHasAttachments(draftScope, token, false, { promoteIfIdle: false });
    };
  }, [draftScope]);
  const mediaSelection = useContextSheetMediaSelection({
    open: sheetOpen && online && !hidden,
    getRemainingSlots: tray.getRemainingSlots,
    onLimitReached: tray.reportLimit,
    onChanged: () => tray.setError(null),
  });
  const pendingImagePreview = useComposerPendingImagePreview(tray, { resolveRemoteMedia, resolveServerMedia });
  const closePendingImagePreview = pendingImagePreview.close;
  useEffect(() => {
    if (online && !hidden) return;
    setSheetOpen(false);
    setChoosingPlugin(false);
    if (hidden) {
      setPreviewId(null);
      closePendingImagePreview();
      const ownedFocus = focusedRef.current || Boolean(inputRef.current?.isFocused?.());
      inputRef.current?.blur();
      focusedRef.current = false;
      setFocused(false);
      if (ownedFocus) Keyboard.dismiss();
    }
  }, [online, hidden, closePendingImagePreview]);
  const attachmentsEnabled = attachmentsSupported && online && !hidden;
  const pasteAllowedRef = useRef(attachmentsEnabled);
  pasteAllowedRef.current = attachmentsEnabled;
  const pastePlaceholderBatchesRef = useRef(0);
  const takePastePlaceholderBatch = () => {
    if (pastePlaceholderBatchesRef.current === 0) return false;
    pastePlaceholderBatchesRef.current -= 1;
    return true;
  };
  const mediaLibraryEnabled = canBrowsePhotoLibraryDirectly(Platform.OS);
  useRecentPhotosPrefetch();

  const activeMembers = useMemo(() => members.filter(isActiveBotGroupMember), [members]);
  const mentionMembers = useMemo(() => chatGroupMentionRoster(members, conversationKind, assistantEnabled), [members, conversationKind, assistantEnabled]);
  const mentionCandidates = useMemo(
    () => sortBotGroupMentionCandidates(mentionMembers.filter(isActiveBotGroupMember)),
    [mentionMembers],
  );
  const mentionCandidatesRef = useRef(mentionCandidates);
  mentionCandidatesRef.current = mentionCandidates;
  const contextIds = useMemo(
    () => collectBotGroupMentionContextIds(mentionCandidates, mentionContext),
    [mentionCandidates, mentionContext],
  );
  const searchMembers = useMemo(
    () => createBotGroupMentionSearch(mentionCandidates, { contextIds }),
    [mentionCandidates, contextIds],
  );
  const allLabel = t('groupChat.mention.all');
  const allBotsLabel = t('groupChat.mention.allBots');
  const allBotLabels = [allBotsLabel, 'bots'];
  const query = focused ? findBotGroupMentionQuery(text, caret, mentionCandidates) : null;
  const queryText = query?.query;
  const options = useMemo<MentionOption[]>(() => {
    if (queryText === undefined || mentionCandidates.length === 0) return [];
    return botGroupMentionOptions(searchMembers(queryText), queryText, {
      allBots: allowMentionAllBots ? allBotsLabel : undefined,
      all: allowMentionAll ? allLabel : undefined,
    }, {
      mode: mentionContext?.mode,
      contextIds,
    });
  }, [mentionCandidates.length, allLabel, allBotsLabel, allowMentionAll, allowMentionAllBots, queryText, searchMembers, mentionContext?.mode, contextIds]);
  const pickerOpen = query !== null && options.length > 0;
  const pickerScrollRef = useRef<ScrollViewInstance>(null);
  const firstOptionKey = options[0]
    ? options[0].kind === 'member' ? `member:${options[0].member.botId}` : options[0].kind
    : '';

  const resolvedSlowmodeScope: BotGroupSlowmodeScope = slowmodeScope ?? (showTopicTitleControls ? 'topic_post' : 'message');
  const slowmodeCooldown = useMobileBotGroupSlowmodeCooldown({
    groupId: groupId ?? '',
    scope: resolvedSlowmodeScope,
    intervalSeconds: slowmodeSeconds,
    selfLastSentAt: slowmodeSelfLastSentAt,
  });
  const outgoingText = formatBotGroupSelectionQuotes(selectionQuotes, text.trim());
  const tooLong = outgoingText.length > BOT_GROUP_MESSAGE_MAX_CHARS;
  const hasMembers = activeMembers.length > 0;
  const hasAttachments = tray.count > 0;
  const canPickPlugin = pluginCardsSupported && conversationKind !== 'direct';
  const canSendDraft = (draft: string) => online && !hidden && !slowmodeCooldown.active && draftHydratedRef.current
    && (draft.length > 0 || !!plugin || hasAttachments)
    && (!plugin || canPickPlugin)
    && draft.length <= BOT_GROUP_MESSAGE_MAX_CHARS && hasMembers && (attachmentsSupported || !hasAttachments);
  const canSend = canSendDraft(outgoingText);
  const showStop = !plugin && canStop && running && outgoingText.length === 0 && !hasAttachments;
  const adaptive = useContext(GeometryContext);
  const window = useWindowDimensions();
  const viewportHeight = adaptive?.height ?? window.height;
  const viewportWidth = adaptive?.width ?? window.width;
  const insets = useSafeAreaInsets();
  const keyboard = useMobileKeyboardState(screenFocused);
  const [contentHeight, setContentHeight] = useState(MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT);
  const [accessoryHeight, setAccessoryHeight] = useState(0);
  const [measuredComposerHeight, setMeasuredComposerHeight] = useState(0);
  const pill = useComposerPillOpen(Platform.OS === 'ios' && online && !hidden && hasMembers, () => inputRef.current?.focus());
  const { composerDragOpen, handleComposerDragOpenChange, handleComposerDragOpenCommit } =
    useComposerDragOpen(focused, () => inputRef.current?.focus());
  const cardActive = !!plugin || focused || pill.opening || composerDragOpen || sheetOpen || (showTopicTitleControls && topicComposerOpen)
    || (waitingUploads && (tray.pendingUploads.length > 0 || tray.pastePlaceholderCount > 0));
  useComposerCardTransition(cardActive, keyboard, sheetOpen);
  const shell = buildSessionNativeShellLayout({
    screenHeight: viewportHeight, screenWidth: viewportWidth,
    platform: Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web',
    keyboardHeight: keyboard.height, keyboardVisible: keyboard.visible,
    safeAreaBottomInset: insets.bottom, attachmentPickerOpen: false, paletteOpen: pickerOpen,
  });
  const chromeHeight = (cardActive ? composerRowChrome.expanded : composerRowChrome.collapsed) + composerRowChrome.verticalPadding + accessoryHeight;
  const pickerLayout = computeBotGroupMentionPickerLayout({
    viewportHeight,
    keyboardHeight: keyboard.height,
    keyboardVisible: keyboard.visible,
    topReserve: topChromeReserve ?? (insets.top + 56),
    bottomReserve: insets.bottom,
    composerHeight: measuredComposerHeight > 0 ? measuredComposerHeight : chromeHeight + contentHeight,
    chromeHeight,
    singleLineInputHeight: MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
    baseComposerMaxHeight: shell.composerMaxHeight,
    optionCount: options.length,
  });
  const effectiveComposerMaxHeight = pickerOpen ? pickerLayout.composerAutoMaxHeight : shell.composerMaxHeight;
  useEffect(() => {
    if (!pickerOpen) return;
    pickerScrollRef.current?.scrollTo({ x: 0, y: 0, animated: false });
  }, [pickerOpen, queryText, firstOptionKey, pickerLayout.orientation]);
  const shellScrolls = shell.composerScrollEnabled && hasAttachments;
  const resize = useComposerResize({
    autoMaxContentHeight: Math.max(MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
      Math.min(MOBILE_COMPOSER_INPUT_MAX_HEIGHT, effectiveComposerMaxHeight - chromeHeight)),
    collapsed: !cardActive, composerChromeHeight: chromeHeight, contentHeight,
    keyboardHeight: keyboard.visible ? keyboard.height : 0,
    singleLineContentHeight: MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT, windowHeight: viewportHeight,
    bodyDragEnabled: online && hasMembers && (!cardActive || !shellScrolls),
    onDragOpenChange: handleComposerDragOpenChange, onDragOpenCommit: handleComposerDragOpenCommit,
    onSnapToAuto: () => { inputRef.current?.blur(); setFocused(false); },
    pullThrough,
  });
  const resetResize = resize.reset;
  useEffect(() => { if (!text) resetResize(); }, [text, resetResize]);


  const applyTextAndCaret = (next: { text: string; caret: number }) => {
    updateText(next.text);
    selectionRef.current = { start: next.caret, end: next.caret };
    setCaret(next.caret);
    setForcedSelection({ start: next.caret, end: next.caret });
  };

  useIncomingShareComposer({
    destination: incomingShareDestination ?? '',
    ready: Boolean(incomingShareDestination) && online && !topic && hasMembers && !sending && draftHydrated,
    attachmentsSupported,
    appendText: (incoming) => {
      if (showTopicTitleControls) updateTopicComposerOpen(true);
      const next = [textRef.current, incoming].filter(Boolean).join('\n\n');
      applyTextAndCaret({ text: next, caret: next.length });
      dirtyFieldsRef.current.add('text');
      composerDirtyRef.current = true;
      persistComposerDraft();
    },
    attachmentCount: tray.attachments.length,
    enqueueUploads: (...args) => {
      if (showTopicTitleControls) updateTopicComposerOpen(true);
      return tray.enqueueUploads(...args);
    },
    getPendingUploadCount: tray.getPendingUploadCount,
    onError: tray.setError,
  });

  const insertMention = (
    option: MentionOption,
    draft: string,
    range: { start: number; end: number },
    immediate = false,
  ) => {
    const next = insertBotGroupMention(draft, range, option.label);
    applyTextAndCaret(next);
    const remaining = retainBotGroupTrackedMentions(draft, next.text, {
      members: mentionMembers,
      allLabels: [allLabel], allBotLabels, tracked: trackedMentions.current, editStart: range.start, editEnd: range.end,
    });
    trackedMentions.current = option.kind === 'member'
      ? [...remaining, { botId: option.member.botId, label: option.label, start: range.start }]
      : remaining;
    dirtyFieldsRef.current.add('text');
    composerDirtyRef.current = true;
    persistComposerDraft(immediate ? { immediate: true } : undefined);
  };

  const choose = (option: MentionOption) => {
    if (!query) return;
    insertMention(option, text, { start: query.start, end: caret });
    inputRef.current?.focus();
  };

  const applyReplyMentionForAuthor = (authorId: string | null, immediate = false) => {
    if (!onlineRef.current || conversationKindRef.current === 'direct') return;
    const author = authorId ? mentionCandidatesRef.current.find(member => member.botId === authorId) : undefined;
    const next = botGroupReplyMention(textRef.current, trackedMentions.current, author);
    if (!next) return;
    applyTextAndCaret(next);
    trackedMentions.current = next.tracked;
    dirtyFieldsRef.current.add('text');
    composerDirtyRef.current = true;
    persistComposerDraft(immediate ? { immediate: true } : undefined);
  };

  useImperativeHandle(ref, () => ({
    syncReplyQuote(quote) {
      replyQuoteRef.current = quote;
    },
    addSelectionQuote(quote) {
      if (!online || hidden) return;
      if (showTopicTitleControls) updateTopicComposerOpen(true);
      if (!draftHydratedRef.current && draftScope && isMobileAuthOwnerCurrent(draftOwnerRef.current)) {
        dirtyFieldsRef.current.delete('selectionQuotes');
        queuedTransformFieldsRef.current.add('selectionQuotes');
        queueBotGroupPreHydrationDraftTransform(draftScope, (draft) => ({
          ...draft,
          selectionQuotes: [...(draft.selectionQuotes ?? []), quote],
        }));
        return;
      }
      updateSelectionQuotes(current => [...current, quote]);
    },
    replyToAuthor(authorId) {
      if (!online || hidden) return;
      if (showTopicTitleControls) updateTopicComposerOpen(true);
      if (!draftHydratedRef.current && draftScope && isMobileAuthOwnerCurrent(draftOwnerRef.current)) {
        if (online && conversationKind !== 'direct') {
          const author = authorId ? mentionCandidates.find(member => member.botId === authorId) : undefined;
          dirtyFieldsRef.current.delete('text');
          queuedTransformFieldsRef.current.add('text');
          queueBotGroupPreHydrationDraftTransform(draftScope, (draft) => {
            const next = botGroupReplyMention(draft.text, draft.trackedMentions ?? [], author);
            if (!next) return draft;
            return {
              ...draft,
              text: next.text,
              trackedMentions: next.tracked,
            };
          });
        }
        focusFromTimeline(inputRef.current);
        return;
      }
      applyReplyMentionForAuthor(authorId);
      focusFromTimeline(inputRef.current);
    },
    mentionMember(botId) {
      if (!online || hidden) return;
      const member = mentionCandidates.find(candidate => candidate.botId === botId);
      if (!canMentionBotGroupMember(member, { assistantEnabled, direct: conversationKind === 'direct' })) return;
      if (showTopicTitleControls) updateTopicComposerOpen(true);
      onParticipate?.();
      if (!draftHydratedRef.current && draftScope && isMobileAuthOwnerCurrent(draftOwnerRef.current)) {
        const membersSnapshot = mentionMembers;
        const allLabelSnapshot = allLabel;
        const allBotLabelsSnapshot = allBotLabels;
        dirtyFieldsRef.current.delete('text');
        queuedTransformFieldsRef.current.add('text');
        queueBotGroupPreHydrationDraftTransform(draftScope, (draft) => {
          const current = draft.text;
          const base = current && !/\s$/.test(current) ? `${current} ` : current;
          const range = { start: base.length, end: base.length };
          const next = insertBotGroupMention(base, range, member.name.trim());
          const remaining = retainBotGroupTrackedMentions(base, next.text, {
            members: membersSnapshot,
            allLabels: [allLabelSnapshot],
            allBotLabels: allBotLabelsSnapshot,
            tracked: draft.trackedMentions ?? [],
            editStart: range.start,
            editEnd: range.end,
          });
          return {
            ...draft,
            text: next.text,
            trackedMentions: [...remaining, { botId: member.botId, label: member.name.trim(), start: range.start }],
          };
        });
        focusFromTimeline(inputRef.current);
        return;
      }
      const current = textRef.current;
      const draft = current && !/\s$/.test(current) ? `${current} ` : current;
      insertMention({ kind: 'member', label: member.name.trim(), member }, draft, { start: draft.length, end: draft.length });
      focusFromTimeline(inputRef.current);
    },
  }));

  const send = async (keepFocus = false) => {
    const keepEditor = keepFocus && !showTopicTitleControls;
    const draft = textRef.current;
    const draftQuotes = selectionQuotesRef.current;
    const draftText = formatBotGroupSelectionQuotes(draftQuotes, draft.trim());
    if (!canSendDraft(draftText) || sendingRef.current) return;
    const draftTitle = showTopicTitleControls ? titleRef.current : '';
    const draftComposerOpen = showTopicTitleControls && topicComposerOpenRef.current;
    const normalizedTitle = showTopicTitleControls ? normalizeBotGroupTopicTitle(draftTitle) : null;
    const draftTracked = trackedMentions.current;
    const draftQuote = replyQuoteRef.current;
    const draftQuoteMessageId = draftQuote?.messageId ?? quoteMessageIdRef.current;
    const sendScope = draftScope;
    const sendOwner = draftOwnerRef.current;
    const [ambiguousName] = ambiguousBotGroupMentionLabels(draft, {
      members: mentionMembers,
      allLabels: [allLabel], allBotLabels, tracked: draftTracked,
    });
    if (ambiguousName) {
      presentNativeInformationalAlert(t('groupChat.errors.mentionAmbiguous', { name: ambiguousName }));
      return;
    }
    sendingRef.current = true;
    setSending(true);
    const sentPlugin = pluginRef.current;
    if (sentPlugin?.organization) {
      const owner = getMobileAuthOwner();
      try {
        await readOrganizationGroupPlugin(sentPlugin.pluginId, apiFetch);
        if (!pluginDraft.current || !isMobileAuthOwnerCurrent(owner) || textRef.current !== draft) {
          sendingRef.current = false;
          setSending(false);
          return;
        }
      } catch {
        sendingRef.current = false;
        setSending(false);
        tray.setError(t('groupChat.composer.sendFailed'));
        return;
      }
    }
    const sentAlsoSendToMain = topic && allowAlsoSend && alsoSendToMainRef.current;
    const priorAttempt = attemptRef.current;
    attemptRef.current = null;
    const submittedDraftPatch: BotGroupComposerDraftPatch = {
      text: draft,
      title: showTopicTitleControls ? draftTitle : undefined,
      trackedMentions: draftTracked,
      selectionQuotes: draftQuotes,
      plugin: sentPlugin,
      alsoSendToMain: sentAlsoSendToMain,
      ...(priorAttempt ? { sendAttempt: priorAttempt } : {}),
    };
    inFlightPluginRef.current = sentPlugin;
    inFlightAlsoSendRef.current = sentAlsoSendToMain;
    updateText('');
    updateSelectionQuotes([], false);
    updateTitle('', false);
    updateTopicComposerOpen(false);
    setCaret(0);
    trackedMentions.current = [];
    inputRef.current?.clear?.();
    if (!keepEditor) {
      pill.finishOpening();
      if (Platform.OS === 'ios' && focusedRef.current) {
        suppressBlurAutocorrectRef.current = true;
      }
      inputRef.current?.blur();
      focusedRef.current = false;
      setFocused(false);
      Keyboard.dismiss();
    }
    const pendingSubmission = sendScope && isMobileAuthOwnerCurrent(sendOwner)
      ? beginBotGroupPendingSubmission(sendScope, {
        ...submittedDraftPatch,
        replyTo: draftQuote ?? undefined,
      })
      : null;
    dirtyFieldsRef.current.clear();
    queuedTransformFieldsRef.current.clear();
    composerDirtyRef.current = false;
    lastSavedComposerEpochRef.current = null;
    let submissionSettled = false;
    const settlePendingSubmission = () => {
      if (submissionSettled) return;
      submissionSettled = true;
      if (pendingSubmission && sendScope && isMobileAuthOwnerCurrent(sendOwner)) {
        settleBotGroupPendingSubmission(sendScope, pendingSubmission.submissionId);
      }
    };
    let submittedAttempt: BotGroupSendAttempt | undefined;
    const restoreDraft = () => {
      submissionSettled = true;
      sendingRef.current = false;
      inFlightPluginRef.current = undefined;
      inFlightAlsoSendRef.current = false;
      const currentComposerEpoch = sendScope ? getBotGroupComposerDraftEpoch(sendScope) : 0;
      const composerEpochMatches = !pendingSubmission || !sendScope
        || currentComposerEpoch === pendingSubmission.composerEpoch
        || (lastSavedComposerEpochRef.current !== null && currentComposerEpoch === lastSavedComposerEpochRef.current);
      const replyQuoteEpochMatches = !pendingSubmission || !sendScope
        || getBotGroupReplyQuoteDraftEpoch(sendScope) === pendingSubmission.replyQuoteEpoch;
      const scopeEpochMatches = composerEpochMatches && replyQuoteEpochMatches;
      const canRestoreIntoMountedComposer = mountedRef.current
        && !textRef.current
        && !titleRef.current
        && selectionQuotesRef.current.length === 0
        && (!pluginRef.current || pluginRef.current === sentPlugin)
        && scopeEpochMatches;
      if (canRestoreIntoMountedComposer) {
        updateSelectionQuotes(current => [...draftQuotes, ...current], false);
        updateText(draft);
        if (draftTitle) updateTitle(draftTitle, false);
        if (draftComposerOpen) updateTopicComposerOpen(true);
        trackedMentions.current = draftTracked;
        attemptRef.current = submittedAttempt ?? priorAttempt ?? null;
      } else if (!mountedRef.current) {
        updateSelectionQuotes(current => [...draftQuotes, ...current], false);
        if (!textRef.current) {
          updateText(draft);
          if (draftTitle) updateTitle(draftTitle, false);
          if (draftComposerOpen) updateTopicComposerOpen(true);
          trackedMentions.current = draftTracked;
        }
      }
      if (sendScope && isMobileAuthOwnerCurrent(sendOwner)) {
        if (mountedRef.current) {
          if (canRestoreIntoMountedComposer) {
            if (pendingSubmission) {
              failBotGroupPendingSubmission(
                sendScope,
                pendingSubmission.submissionId,
                draftQuote
                  ? { replyTo: { quote: draftQuote, expectedEpoch: pendingSubmission.replyQuoteEpoch } }
                  : undefined,
              );
            }
            dirtyFieldsRef.current.add('text');
            composerDirtyRef.current = true;
            saveBotGroupComposerDraft(sendScope, buildComposerDraftPatch(), { immediate: true });
            lastSavedComposerEpochRef.current = getBotGroupComposerDraftEpoch(sendScope);
          } else if (pendingSubmission) {
            failBotGroupPendingSubmission(sendScope, pendingSubmission.submissionId, {
              preserveInRecovered: true,
            });
          }
        } else if (pendingSubmission) {
          failBotGroupPendingSubmission(sendScope, pendingSubmission.submissionId, {
            composer: { patch: submittedDraftPatch, expectedEpoch: pendingSubmission.composerEpoch },
            replyTo: { quote: draftQuote, expectedEpoch: pendingSubmission.replyQuoteEpoch },
          });
        }
      }
    };
    let release: (() => void) | null = null;
    let handoff: MobileAttachmentHandoff | null = null;
    let handoffCommitted = false;
    try {
      const canHandoffPendingUploads = supportsOutboxUploadHandoff
        && attachmentsSupported
        && typeof tray.beginOutboxAttachmentHandoff === 'function'
        && tray.pastePlaceholderCount === 0
        && tray.pendingUploads.length > 0
        && !tray.pendingUploads.some((item) => item.failed);
      let pendingUploads: PreparedOutboxAttachment[] = [];
      let attachments: RemoteSerializedAttachment[] = [];
      if (canHandoffPendingUploads) {
        setWaitingUploads(true);
        handoff = await tray.beginOutboxAttachmentHandoff();
        pendingUploads = await handoff.prepare();
        const discarded = await waitForLeaveDecision();
        setWaitingUploads(false);
        if (discarded) {
          if (draftQuote) {
            onClearReplyQuoteRef.current?.(draftQuote);
            if (replyQuoteRef.current === draftQuote) replyQuoteRef.current = null;
          }
          return;
        }
        attachments = [...tray.attachmentsRef.current];
      } else {
        setWaitingUploads(true);
        const { failedCount, abandoned } = await tray.waitForPendingUploads();
        const discarded = abandoned || await waitForLeaveDecision();
        setWaitingUploads(false);
        if (discarded) {
          if (draftQuote) {
            onClearReplyQuoteRef.current?.(draftQuote);
            if (replyQuoteRef.current === draftQuote) replyQuoteRef.current = null;
          }
          return;
        }
        attachments = attachmentsSupported ? [...tray.attachmentsRef.current] : [];
        if (failedCount > 0 || (!draftText && !sentPlugin && attachments.length === 0)) {
          restoreDraft();
          return;
        }
      }
      if (!draftText && !sentPlugin && attachments.length === 0 && pendingUploads.length === 0) {
        restoreDraft();
        return;
      }
      const attachmentIds = attachments.map((attachment) => attachment.id);
      const attemptAttachmentIds = [
        ...attachmentIds,
        ...pendingUploads.map((item) => item.localId),
      ];
      const mentions = resolveBotGroupMentions(draft, {
        members: mentionMembers,
        allLabels: [allLabel], allBotLabels,
        tracked: draftTracked,
      });
      const pluginCard = sentPlugin ? buildBotGroupPluginCard(sentPlugin.pluginId, sentPlugin.organization ? 'organization' : 'public',
        sentPlugin.name, t(sentPlugin.organization ? 'groupChat.composer.organizationPlugins' : 'plugins.title')) : undefined;
      const attempt = nextBotGroupSendAttempt(
        priorAttempt, draftText, false, randomUUID, attemptAttachmentIds, mentions, draftQuoteMessageId, normalizedTitle ?? undefined, pluginCard,
      );
      submittedAttempt = attempt;
      submittedDraftPatch.sendAttempt = attempt;
      release = tray.holdForSend(attachmentIds);
      if (pendingSubmission && sendScope && isMobileAuthOwnerCurrent(sendOwner)) {
        try {
          await attachBotGroupPendingSubmissionAttempt(sendScope, pendingSubmission.submissionId, attempt);
        } catch (error) {
          if (error instanceof BotGroupDraftStorageError) {
            tray.setError(t('groupChat.composer.sendFailed'));
          }
          throw error;
        }
        if (!isMobileAuthOwnerCurrent(sendOwner)) {
          restoreDraft();
          return;
        }
      }
      const commitHandoff = (adopt?: MobileAttachmentHandoffReleaseOptions['adopt']) => {
        if (!handoff || handoffCommitted) return;
        handoffCommitted = true;
        handoff.release(true, adopt ? { adopt } : undefined);
      };
      await onSend({
        text: attempt.text,
        ...(pluginCard ? { pluginCard } : {}),
        ...(normalizedTitle ? { title: normalizedTitle } : {}),
        ...(hasReplyQuoteProp ? { quote: draftQuote } : {}),
        mentions,
        clientId: attempt.clientId,
        division: attempt.division,
        attachments,
        ...(pendingUploads.length > 0 ? {
          pendingUploads,
          attachmentOrder: incomingShareSlotOrder([
            ...attachments.map((attachment) => tray.getUploadedSource(attachment.id)?.incomingShareOrder),
            ...pendingUploads.map(({ source }) => source.incomingShareOrder),
          ]),
          onUploadsCommitted: commitHandoff,
        } : {}),
        ...(topic && allowAlsoSend && alsoSendToMain ? { alsoSendToMain: true as const } : {}),
      });
      if (handoff && !handoffCommitted) commitHandoff();
      inFlightPluginRef.current = undefined;
      inFlightAlsoSendRef.current = false;
      if (pluginRef.current === sentPlugin) updatePlugin(undefined, false);
      if (sentAlsoSendToMain && alsoSendToMainRef.current) updateAlsoSendToMain(false, false);
      if (draftQuote && replyQuoteRef.current === draftQuote) replyQuoteRef.current = null;
      tray.clearSent(attachmentIds);
      sendingRef.current = false;
      settlePendingSubmission();
    } catch {
      restoreDraft();
    } finally {
      inFlightPluginRef.current = undefined;
      inFlightAlsoSendRef.current = false;
      if (handoff && !handoffCommitted) {
        handoff.release(false);
      }
      setWaitingUploads(false);
      release?.();
      sendingRef.current = false;
      setSending(false);
      settlePendingSubmission();
    }
  };

  const stop = async () => {
    if (stopPending || stoppingRef.current) return;
    stoppingRef.current = true;
    setStopping(true);
    try { await onStop(); } catch { } finally {
      stoppingRef.current = false;
      setStopping(false);
    }
  };

  const slowmodeHint = slowmodeSeconds > 0
    ? slowmodeCooldown.active
      ? t(
        resolvedSlowmodeScope === 'topic_post' ? 'groupChat.composer.slowmodeTopicCooldown' : 'groupChat.composer.slowmodeCooldown',
        { duration: formatMobileBotGroupSlowmodeDuration(slowmodeCooldown.remainingSeconds, t) },
      )
      : t(
        resolvedSlowmodeScope === 'topic_post' ? 'groupChat.composer.slowmodeTopicActive' : 'groupChat.composer.slowmodeActive',
        { duration: formatMobileBotGroupSlowmodeDuration(slowmodeSeconds, t) },
      )
    : null;
  const hint = !hasMembers
    ? t('groupChat.composer.noMembers')
    : tooLong ? t('groupChat.composer.tooLong', { max: BOT_GROUP_MESSAGE_MAX_CHARS }) : tray.error;
  const placeholder = placeholderOverride ?? (!hasMembers
    ? t('groupChat.composer.noMembers')
    : planState?.kind === 'proposed'
        ? t('groupChat.composer.placeholderPlanProposed')
        : planState?.kind === 'running' && planState.botName
          ? t('groupChat.composer.placeholderPlanRunning', { name: planState.botName })
          : planState?.kind === 'waiting' && planState.stepDone && planState.botName
            ? t('groupChat.composer.placeholderPlanWaiting', { name: planState.botName })
            : t('groupChat.composer.placeholder'));

  const moreLabel = t('groupChat.composer.more');
  const plusButton = (onPress: (() => void) | undefined) => <Pressable accessibilityRole="button" accessibilityLabel={moreLabel}
    hitSlop={CONTROL_HIT_SLOP} disabled={!online || hidden} onPress={onPress}
    style={({ pressed }) => [styles.control, styles.plus, pressed && mobileInteractionStyles.pressed, (!online || hidden) && styles.disabled]}
    testID="botGroup.composer.more">
    <Plus size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
  </Pressable>;
  const plus = attachmentsSupported || canPickPlugin ? plusButton(() => {
    if (attachmentsSupported) tray.armMediaTap();
    setChoosingPlugin(false);
    setSheetOpen(true);
  }) : null;
  const leading = hasAttachments ? <View style={styles.leading}>
    {plus}
    <ComposerAttachmentCollapsedBadge attachments={tray.attachments} previews={tray.previews} pendingUploads={tray.pendingUploads}
      pastePlaceholderCount={tray.pastePlaceholderCount} onPress={() => { if (online && !hidden) inputRef.current?.focus(); }}
      testID="botGroup.attachmentCollapsedBadge" />
  </View> : plus;


  const actionDisabled = showStop ? stopping || stopPending : !canSend || sending;
  const trailing = <Pressable accessibilityRole="button"
    accessibilityLabel={showStop ? t('groupChat.composer.stop') : t('groupChat.composer.send')}
    accessibilityState={{ disabled: actionDisabled, busy: sending || stopping || stopPending || undefined }}
    disabled={actionDisabled} hitSlop={CONTROL_HIT_SLOP} onPress={() => void (showStop ? stop() : send(Platform.OS === 'android' && focused))}
    style={({ pressed }) => [styles.control, styles.send, actionDisabled && styles.sendInactive, pressed && mobileInteractionStyles.pressed]}
    testID={showStop ? 'botGroup.composer.stop' : 'botGroup.composer.send'}>
    {showStop
      ? <Square size={iconSize.xs} color={actionDisabled ? colors.textSecondary : colors.ctaText}
        fill={actionDisabled ? colors.textSecondary : colors.ctaText} strokeWidth={iconStroke.thin} />
      : <PaperPlaneIcon color={actionDisabled ? colors.textSecondary : colors.ctaText} size={iconSize.lg} />}
  </Pressable>;

  if (postingNotice) return postingNotice;
  const topicComposerExpanded = !showTopicTitleControls || topicComposerOpen;
  if (!topicComposerExpanded) {
    return <View style={styles.wrap} testID="botGroup.composer">
      <View style={styles.newTopicDock}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('groupChat.composer.newTopic')}
          disabled={!online || hidden || !hasMembers}
          onPress={() => {
            updateTopicComposerOpen(true);
            setFocused(true);
          }}
          style={({ pressed }) => [styles.newTopicButton, (!online || hidden || !hasMembers) && styles.disabled, pressed && mobileInteractionStyles.pressed]}
          testID="botGroup.composer.newTopic"
        >
          <Plus size={iconSize.sm} color={colors.ctaText} strokeWidth={iconStroke.bold} />
          <Text style={styles.newTopicButtonText}>{t('groupChat.composer.newTopic')}</Text>
        </Pressable>
        {slowmodeHint ? <Text accessibilityLiveRegion="polite" style={styles.slowmodeHint} testID="botGroup.composer.slowmode">{slowmodeHint}</Text> : null}
      </View>
    </View>;
  }

  return <View style={[styles.wrap, pickerOpen && pickerLayout.compact && styles.wrapCompact]} testID="botGroup.composer">
    {pickerOpen && query ? <View
      style={[styles.picker, pickerLayout.compact && styles.pickerCompact]}
      accessibilityLabel={t('groupChat.mention.label')}
      testID="botGroup.mentionPicker"
    >
      {pickerLayout.orientation === 'horizontal' ? (
        <ScrollView
          ref={pickerScrollRef}
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="always"
          style={styles.pickerHorizontalScroll}
          contentContainerStyle={styles.pickerHorizontalContent}
          testID="botGroup.mentionPicker.strip"
        >
          {options.map((option) => {
            const hint = option.kind !== 'member'
              ? option.kind
              : option.ownBuddy
                ? 'ownBuddy'
                : option.badge ?? option.recommended ?? null;
            const hintText = hint ? t(mentionHintKeys[hint]) : undefined;
            const key = option.kind === 'member' ? option.member.botId : option.kind;
            return <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityLabel={option.kind === 'member' && hintText ? `${option.label}, ${hintText}` : option.label}
              accessibilityHint={option.kind === 'member' ? undefined : hintText}
              onPress={() => choose(option)}
              style={({ pressed }) => [styles.pickerChip, pressed && mobileInteractionStyles.pressed]}
              testID={`botGroup.mention.${option.kind !== 'member' ? option.kind : option.member.botId}`}
            >
              {option.kind !== 'member'
                ? <View style={styles.everyone}><Users size={iconSize.sm} color={colors.textSecondary} /></View>
                : <BotGroupAvatar deviceId={deviceId} identity={identityFor(option.member.botId, option.member.name)} size={BOT_GROUP_STEP_AVATAR_SIZE} online={online} />}
              <Text numberOfLines={1} style={styles.pickerChipName}>{option.label}</Text>
              {hintText && (option.kind !== 'member' || option.badge === 'assistant' || option.ownBuddy)
                ? <Text numberOfLines={1} style={styles.pickerHint}>{hintText}</Text>
                : null}
            </Pressable>;
          })}
        </ScrollView>
      ) : (
        <ScrollView
          ref={pickerScrollRef}
          keyboardShouldPersistTaps="always"
          style={[styles.pickerScroll, { maxHeight: pickerLayout.scrollMaxHeight }]}
          testID="botGroup.mentionPicker.list"
        >
          {options.map((option, index) => {
            const hint = option.kind !== 'member'
              ? option.kind
              : option.ownBuddy
                ? 'ownBuddy'
                : option.badge ?? option.recommended ?? null;
            const hintText = hint ? t(mentionHintKeys[hint]) : undefined;
            const key = option.kind === 'member' ? option.member.botId : option.kind;
            const row = <Fragment key={key}>
              {option.dividerBefore &&
                <View testID="botGroup.mentionDivider" style={styles.pickerDivider} />}
              <Pressable accessibilityRole="button"
                accessibilityLabel={option.kind === 'member' && hintText ? `${option.label}, ${hintText}` : option.label}
                accessibilityHint={option.kind === 'member' ? undefined : hintText} onPress={() => choose(option)}
                style={({ pressed }) => [styles.pickerRow, pressed && mobileInteractionStyles.pressed]}
                testID={`botGroup.mention.${option.kind !== 'member' ? option.kind : option.member.botId}`}>
                {option.kind !== 'member'
                  ? <View style={styles.everyone}><Users size={iconSize.sm} color={colors.textSecondary} /></View>
                  : <BotGroupAvatar deviceId={deviceId} identity={identityFor(option.member.botId, option.member.name)} size={BOT_GROUP_STEP_AVATAR_SIZE} online={online} />}
                <Text numberOfLines={1} style={styles.pickerName}>{option.label}</Text>
                {hintText && <Text numberOfLines={1} style={styles.pickerHint}>{hintText}</Text>}
              </Pressable>
            </Fragment>;
            return index < PICKER_VISIBLE_ROWS
              ? <CompanionFadeIn key={key} play distance={4} duration={motionDuration.fast} delay={index * 30}>{row}</CompanionFadeIn>
              : row;
          })}
        </ScrollView>
      )}
    </View> : null}
    {hint ? <Text numberOfLines={2} accessibilityLiveRegion="polite" style={styles.hint}>{hint}</Text>
      : slowmodeHint ? <Text accessibilityLiveRegion="polite" style={styles.slowmodeHint} testID="botGroup.composer.slowmode">{slowmodeHint}</Text> : null}
    {selectionQuotes.length > 0 ? <ScrollView keyboardShouldPersistTaps="always" style={styles.selectionQuotes}>
      {selectionQuotes.map((quote, index) => <View key={index} style={styles.selectionQuote} testID="botGroup.composer.selectionQuote">
        <Text numberOfLines={1} style={styles.selectionQuoteText}>{`${quote.authorName}: ${quote.text.slice(0, 200).replace(/\s+/g, ' ')}`}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={t('message.quote.remove')} disabled={sending}
          onPress={() => updateSelectionQuotes(current => current.filter(item => item !== quote))}
          style={({ pressed }) => [styles.selectionQuoteRemove, pressed && mobileInteractionStyles.pressed]}
          testID="botGroup.composer.removeSelectionQuote">
          <X size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
        </Pressable>
      </View>)}
    </ScrollView> : null}
    <View onLayout={(event) => {
      const nextHeight = Math.round(event.nativeEvent.layout.height);
      if (nextHeight > 0 && nextHeight !== measuredComposerHeight) setMeasuredComposerHeight(nextHeight);
    }}><ResizableComposerInputRow
      resize={resize}
      autoMaxHeight={effectiveComposerMaxHeight}
      chromeHeight={chromeHeight}
      pullThrough={pullThrough}
      grabberTestID="botGroup.composerResizeGrabber"
      collapsedHeight={composerGeometry.pillHeight}
      collapsedOverflowText={!cardActive && contentHeight > resize.visibleContentHeight + 1 ? text.trimStart() || undefined : undefined}
      onCollapsedPress={online && !hidden ? pill.onCollapsedPress : undefined}
      expandToken={pill.expandToken}
      bodyScrollEnabled={shellScrolls && !resize.dragging}
      onAccessoryAboveHeightChange={setAccessoryHeight}
      onContentSizeChange={event => setContentHeight(Math.max(MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT, Math.ceil(event.nativeEvent.contentSize.height)))}
      accessibilityLabel={t('groupChat.composer.label')}
      inputRef={inputRef}
      inputTestID="botGroup.composer.input"
      onHardwareSubmit={!actionDisabled && !showStop && !pickerOpen ? () => { void send(true); } : undefined}
      value={text}
      editable={online && !hidden && hasMembers}
      placeholder={placeholder}
      placeholderTextColor={colors.textPlaceholder}
      cursorColor={colors.inputCaret}
      selectionColor={colors.inputCaret}
      selection={forcedSelection}
      onChangeText={(value: string) => {
        if (suppressBlurAutocorrectRef.current) {
          suppressBlurAutocorrectRef.current = false;
          return;
        }
        onParticipate?.();
        const { start: editStart, end: editEnd } = selectionRef.current;
        const previous = textRef.current;
        updateText(value);
        trackedMentions.current = retainBotGroupTrackedMentions(previous, value, {
          members: mentionMembers,
          allLabels: [allLabel], allBotLabels,
          tracked: trackedMentions.current,
          editStart,
          editEnd,
        });
        if (
          !value
          && !titleRef.current
          && selectionQuotesRef.current.length === 0
          && !pluginRef.current
          && tray.attachmentsRef.current.length === 0
        ) {
          attemptRef.current = null;
        }
        dirtyFieldsRef.current.add('text');
        composerDirtyRef.current = true;
        persistComposerDraft();
      }}
      onSelectionChange={(event) => {
        selectionRef.current = event.nativeEvent.selection;
        setForcedSelection(undefined);
        setCaret(event.nativeEvent.selection.end);
      }}
      onFocus={() => {
        suppressBlurAutocorrectRef.current = false;
        focusedRef.current = true;
        setFocused(true);
        pill.finishOpening();
      }}
      onBlur={() => {
        suppressBlurAutocorrectRef.current = false;
        focusedRef.current = false;
        setFocused(false);
      }}
      onPasteImages={(uris) => {
        const hadPlaceholders = takePastePlaceholderBatch();
        if (!pasteAllowedRef.current) {
          tray.dropPastedImages(uris);
          if (hadPlaceholders) tray.settlePastePlaceholders();
          return;
        }
        if (uris.length > 0) tray.addPastedImages(uris);
      }}
      onPasteImagesLoading={(count) => {
        if (!pasteAllowedRef.current) return;
        if (count > 0) {
          pastePlaceholderBatchesRef.current += 1;
          tray.beginPastePlaceholders(count);
        }
      }}
      onPasteImagesLoadFailed={() => {
        const hadPlaceholders = takePastePlaceholderBatch();
        if (pasteAllowedRef.current) tray.failPastePlaceholders();
        else if (hadPlaceholders) tray.settlePastePlaceholders();
      }}
      cardActive={cardActive}
      accessoryAbove={plugin || hasAttachments || showTopicTitleControls ? <View style={styles.accessoryStack}>
        {showTopicTitleControls ? <View style={styles.titleRow} testID="botGroup.composer.titleRow">
          <TextInput
            {...titleInput}
            editable={online && !hidden && hasMembers && !sending}
            placeholder={t('groupChat.composer.titlePlaceholder')}
            placeholderTextColor={colors.textPlaceholder}
            accessibilityLabel={t('groupChat.composer.titlePlaceholder')}
            returnKeyType="next"
            blurOnSubmit={false}
            onSubmitEditing={() => inputRef.current?.focus()}
            style={styles.titleInput}
            testID="botGroup.composer.titleInput"
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('groupChat.composer.closeNewTopic')}
            hitSlop={CONTROL_HIT_SLOP}
            disabled={sending}
            onPress={() => {
              updateTopicComposerOpen(false);
              setFocused(false);
              Keyboard.dismiss();
            }}
            style={({ pressed }) => [styles.titleClose, pressed && mobileInteractionStyles.pressed]}
            testID="botGroup.composer.titleClear"
          >
            <X size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
          </Pressable>
        </View> : null}
        {plugin ? <Pressable accessibilityRole="button" accessibilityLabel={t('groupChat.composer.removePlugin')} disabled={sending}
          onPress={() => updatePlugin(undefined)} style={styles.pickerChip} testID="botGroup.pluginDraft">
          <Puzzle size={iconSize.sm} color={colors.textSecondary} />
          <Text numberOfLines={1} style={styles.pickerChipName}>{plugin.name}</Text>
          <X size={iconSize.sm} color={colors.textSecondary} />
        </Pressable> : null}
        {hasAttachments ? <ComposerAttachmentTray attachments={tray.attachments} previews={tray.previews}
          onPreviewPending={pendingImagePreview.open}
          pendingUploads={tray.pendingUploads} pastePlaceholderCount={tray.pastePlaceholderCount}
          onPreview={setPreviewId} onRemove={tray.removeAttachment} onRemovePending={tray.removePendingUpload}
          onRetryPending={tray.retryPendingUpload} removeDisabled={sending || hidden} testIDPrefix="botGroup" /> : null}
      </View> : null}
      toolbar={cardActive ? <>
        <ComposerToolbarLeftGroup>{plus}{topic && allowAlsoSend ? <Pressable accessibilityRole="checkbox"
          accessibilityState={{ checked: alsoSendToMain, disabled: sending || !online || hidden }} disabled={sending || !online || hidden}
          onPress={() => { attemptRef.current = null; updateAlsoSendToMain(value => !value); }}
          style={styles.topicOption} testID="botGroup.thread.alsoSend">
          {alsoSendToMain ? <CircleCheck size={iconSize.lg} color={colors.textPrimary} /> : <Circle size={iconSize.lg} color={colors.textSecondary} />}
          <Text style={styles.topicOptionText}>{t('groupChat.thread.alsoSend')}</Text>
        </Pressable> : !topic ? maskIndicator : null}</ComposerToolbarLeftGroup>
        <ComposerToolbarSpacer />
        {trailing}
      </> : undefined}
      leading={!topic || hasAttachments ? leading : undefined}
      trailing={trailing}
      testID="botGroup.composer.row"
    /></View>
    <ContextSheet
      visible={sheetOpen && online && !hidden}
      onClose={() => setSheetOpen(false)}
      title={choosingPlugin ? t('groupChat.composer.sendPlugin') : moreLabel}
      onBack={choosingPlugin ? () => setChoosingPlugin(false) : undefined}
      keyboardAvoidingBehavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      error={tray.error}
      media={!choosingPlugin && mediaLibraryEnabled && attachmentsEnabled ? <RecentPhotosStrip busyAssetIds={tray.busyAssetIds}
        enabled={sheetOpen && online && !hidden} onToggleAsset={tray.toggleMediaAsset} selectedAssetIds={tray.selectedAssetIds}
        selection={mediaSelection} testID="botGroup.contextSheetPhotos" /> : null}
      footer={!choosingPlugin && mediaLibraryEnabled && attachmentsEnabled && mediaSelection.assets.length > 0
        ? <ContextSheetMediaAddButton onAddAssets={tray.addMediaAssets} selection={mediaSelection}
          testID="botGroup.contextSheetAddPhotosButton" />
        : undefined}
      testID="botGroup.contextSheet"
    >
      {sheetOpen && choosingPlugin ? <GroupPluginPicker onPick={item => {
        updatePlugin({ pluginId: item.id, name: item.name, organization: item.scope === 'organization' });
        setSheetOpen(false);
        focusInput();
      }} /> : <>
      {attachmentsEnabled ? <ContextSheetGroup label={Platform.OS === 'ios' && mediaLibraryEnabled ? '' : t('session.common.groupAdd')}>
        <ContextSheetRow dismissBeforePress
          icon={<ImageIcon color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
          label={t('session.common.photosAndVideos')} onPress={() => void tray.addImages('library')} testID="botGroup.contextSheetPhotoRow" />
        <ContextSheetRow dismissBeforePress
          icon={<Camera color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
          label={t('session.common.takePhoto')} onPress={() => void tray.addImages('camera')} testID="botGroup.contextSheetCameraRow" />
        <ContextSheetRow dismissBeforePress
          icon={<Folder color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
          label={t('session.common.file')} onPress={() => void tray.addDocument()} testID="botGroup.contextSheetFileRow" />
      </ContextSheetGroup> : null}
      {canPickPlugin ? <ContextSheetGroup label="">
        <ContextSheetRow icon={<Puzzle color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
          label={t('groupChat.composer.sendPlugin')} disabled={sending} onPress={() => setChoosingPlugin(true)} testID="botGroup.contextSheetPluginRow" />
      </ContextSheetGroup> : null}
      </>}
    </ContextSheet>
    {!hidden ? pendingImagePreview.host : null}
    {!hidden && previewId ? <ComposerAttachmentPreview attachments={tray.attachments} images={tray.galleryImages} temporary={pendingImagePreview.temporary} selectedId={previewId}
      resolveRemoteMedia={resolveRemoteMedia} resolveServerMedia={resolveServerMedia} onClose={() => setPreviewId(null)} /> : null}
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  topicOption: { flexDirection: 'row', flexShrink: 1, minWidth: 0, alignItems: 'center', gap: spacing.sm, minHeight: 44 },
  topicOptionText: { flexShrink: 1, color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  selectionQuotes: { flexGrow: 0, maxHeight: 132 },
  selectionQuote: { flexDirection: 'row', alignItems: 'center', minHeight: 44, borderLeftWidth: 2, borderLeftColor: colors.border, paddingLeft: spacing.md },
  selectionQuoteText: { flex: 1, minWidth: 0, color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  selectionQuoteRemove: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  accessoryStack: { gap: spacing.xs },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingBottom: spacing.xs, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  titleInput: { flex: 1, minWidth: 0, color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold, paddingVertical: spacing.xs },
  titleClose: { width: 28, height: 28, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  newTopicDock: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.sm, justifyContent: 'flex-start' },
  newTopicButton: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minHeight: 40, paddingHorizontal: spacing.lg, borderRadius: radius.control, backgroundColor: colors.cta },
  newTopicButtonText: { color: colors.ctaText, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.semibold },
  wrap: { flexShrink: 1, gap: spacing.sm, paddingHorizontal: spacing.lg, paddingTop: spacing.xs, paddingBottom: spacing.sm },
  wrapCompact: { gap: spacing.xs, paddingTop: 0 },
  leading: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  control: { width: CONTROL_SIZE, height: CONTROL_SIZE, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth },
  plus: { backgroundColor: colors.sheetActionSurface, borderColor: colors.sheetActionBorder },
  send: { backgroundColor: colors.cta, borderColor: colors.cta },
  sendInactive: { backgroundColor: colors.surfaceChip, borderColor: colors.border },
  disabled: { opacity: 0.46 },
  hint: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, paddingHorizontal: spacing.xs },
  slowmodeHint: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontVariant: ['tabular-nums'], paddingHorizontal: spacing.xs, flexShrink: 1 },
  picker: { flexShrink: 1, backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container, paddingVertical: spacing.xs, overflow: 'hidden' },
  pickerCompact: { paddingVertical: spacing.xs },
  pickerDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginHorizontal: spacing.md, marginVertical: spacing.sm },
  pickerScroll: { flexShrink: 1, maxHeight: PICKER_VISIBLE_ROWS * BOT_GROUP_MENTION_PICKER_ROW_HEIGHT },
  pickerHorizontalScroll: { flexShrink: 1, maxHeight: BOT_GROUP_MENTION_PICKER_STRIP_HEIGHT },
  pickerHorizontalContent: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingHorizontal: spacing.xs },
  pickerChip: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minHeight: BOT_GROUP_MENTION_PICKER_STRIP_HEIGHT,
    paddingHorizontal: spacing.md, borderRadius: radius.control, backgroundColor: colors.surfaceChip, maxWidth: 220 },
  pickerChipName: { flexShrink: 1, color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
  pickerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: BOT_GROUP_MENTION_PICKER_ROW_HEIGHT, paddingHorizontal: spacing.md },
  everyone: { width: BOT_GROUP_STEP_AVATAR_SIZE, height: BOT_GROUP_STEP_AVATAR_SIZE, borderRadius: radius.pill,
    alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceChip },
  pickerName: { flex: 1, minWidth: 0, color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
  pickerHint: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
});
