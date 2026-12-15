import { useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChatSnowcap } from './ChatSnow';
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
import type { TextInputInstance } from 'react-native';
import { Fragment, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { Keyboard, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { presentNativeInformationalAlert } from './nativeInformationalAlert';
import { randomUUID } from 'expo-crypto';
import { Camera, Circle, CircleCheck, Folder, Image as ImageIcon, Plus, Square, Users, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useConfirmLeaveWhileUploading } from '@/session/useConfirmLeaveWhileUploading';
import { BOT_GROUP_MESSAGE_MAX_CHARS, BOT_GROUP_TOPIC_TITLE_MAX_CHARS, normalizeBotGroupTopicTitle, type BotGroupMemberView, type BotGroupMention, type BotGroupSlowmodeScope } from '@cindy/maker-shared/botGroupChat';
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
import { createBotGroupMemberSearch } from '@cindy/maker-shared/botGroupMemberSearch';
import {
  botGroupMentionOptions,
  canMentionBotGroupMember,
  type BotGroupMentionOption as MentionOption,
  chatGroupMentionRoster,
  isActiveBotGroupMember,
  sortBotGroupMentionCandidates,
  type BotGroupComposerPlanState,
} from '@cindy/maker-shared/botGroupPresentation';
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
import { ImageLightbox } from './ImageLightbox';
import { ComposerToolbarLeftGroup, ComposerToolbarSpacer } from './MobileComposerInputRow';
import { CompanionFadeIn } from './CompanionEntering';
import type { ResolveChatServerMedia } from '@/chat/chatServerClient';
import { nextBotGroupSendAttempt, type BotGroupSendAttempt } from './botGroupRemote';
import type { BotGroupRejectedDraft } from './botGroupRejectedDrafts';
import { canBrowsePhotoLibraryDirectly } from './photoLibraryPolicy';
import type { RemoteSerializedAttachment } from './types';
import { useBotGroupComposerAttachments } from './useBotGroupComposerAttachments';
import { useIncomingShareComposer } from './useIncomingShareComposer';
import type { UseMobileLocalAttachmentsOptions } from './useMobileLocalAttachments';
import { incomingShareSlotOrder } from './mobileLocalAttachmentUpload';
import type {
  MobileAttachmentHandoff,
  MobileAttachmentHandoffReleaseOptions,
  PreparedOutboxAttachment,
} from './mobileLocalAttachmentUpload';

const CONTROL_SIZE = 34;
const CONTROL_HIT_SLOP = { top: 8, bottom: 8, left: 8, right: 8 } as const;
const PICKER_VISIBLE_ROWS = 5;

export interface BotGroupSendInput {
  text: string;
  title?: string;
  mentions: BotGroupMention;
  clientId: string;
  division: boolean;
  attachments: RemoteSerializedAttachment[];
  pendingUploads?: PreparedOutboxAttachment[];
  attachmentOrder?: number[];
  onUploadsCommitted?: (adopt?: MobileAttachmentHandoffReleaseOptions['adopt']) => void;
  alsoSendToMain?: true;
  draft?: {
    text: string;
    tracked?: BotGroupTrackedMention[];
    topicComposerOpen?: boolean;
    previews?: Record<string, string>;
  };
}

const mentionHintKeys = {
  all: 'groupChat.mention.allHint',
  allBots: 'groupChat.mention.allBotsHint',
  assistant: 'groupChat.mention.groupBuddyTag',
  buddy: 'groupChat.groupSettings.teammateTag',
  owner: 'groupChat.settings.roles.owner',
  admin: 'groupChat.settings.roles.admin',
} as const;

export interface BotGroupRestoredDraftSnapshot {
  text: string;
  title?: string;
  tracked?: BotGroupTrackedMention[];
  alsoSendToMain?: true;
  topicComposerOpen?: boolean;
  attachments: RemoteSerializedAttachment[];
  previews?: Record<string, string>;
  pendingPreviewUris: readonly string[];
}

export interface BotGroupComposerHandle {
  mentionMember(botId: string): void;
  replyToAuthor(authorId: string | null): void;
  restoreDraft(draft: BotGroupRejectedDraft): boolean;
}

function focusFromTimeline(input: TextInputInstance | null) {
  if (!input) return;
  if (Platform.OS === 'android' && input.isFocused() && !Keyboard.isVisible()) input.blur();
  input.focus();
}

export function BotGroupComposer({
  ref, pullThrough, groupId, members, assistantEnabled = false, conversationKind, identityFor, deviceId, online, hidden = false, allowMentionAll = true, allowMentionAllBots = false, running, canStop = true, stopPending = false, planState, attachmentsSupported, supportsOutboxUploadHandoff = false, uploadAttachment, resolveServerMedia, quoteMessageId, incomingShareDestination, onSend, onStop, topic = false, topicMode = false, allowAlsoSend = true, placeholder: placeholderOverride, maskIndicator, postingNotice, slowmodeSeconds = 0, slowmodeScope, slowmodeSelfLastSentAt, slowmodeVerifiedEpoch, onParticipate, onDraftEditing, onDraftEmptyChange, onRestoredDraftChange,
}: {
  ref?: Ref<BotGroupComposerHandle>;
  pullThrough?: ComposerPullThroughBridge;
  groupId?: string;
  maskIndicator?: import('react').ReactNode;
  postingNotice?: import('react').ReactNode;
  slowmodeSeconds?: number;
  slowmodeScope?: BotGroupSlowmodeScope;
  slowmodeSelfLastSentAt?: number | null;
  slowmodeVerifiedEpoch?: number;
  onParticipate?(): void;
  onDraftEditing?(): void;
  onDraftEmptyChange?(empty: boolean): void;
  onRestoredDraftChange?(clientId: string, snapshot: BotGroupRestoredDraftSnapshot): void;
  members: readonly BotGroupMemberView[];
  assistantEnabled?: boolean;
  conversationKind?: 'direct';
  allowMentionAll?: boolean;
  allowMentionAllBots?: boolean;
  identityFor: BotGroupIdentityLookup;
  deviceId: string;
  online: boolean;
  hidden?: boolean;
  running: boolean;
  canStop?: boolean;
  stopPending?: boolean;
  planState: BotGroupComposerPlanState | null;
  attachmentsSupported: boolean;
  supportsOutboxUploadHandoff?: boolean;
  uploadAttachment?: UseMobileLocalAttachmentsOptions['upload'];
  resolveServerMedia?: ResolveChatServerMedia;
  topic?: boolean;
  topicMode?: boolean;
  allowAlsoSend?: boolean;
  placeholder?: string;
  quoteMessageId?: string;
  incomingShareDestination?: string;
  onSend(input: BotGroupSendInput): Promise<void>;
  onStop(): Promise<void>;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [topicComposerOpen, setTopicComposerOpen] = useState(false);
  const [caret, setCaret] = useState(0);
  const [forcedSelection, setForcedSelection] = useState<{ start: number; end: number } | undefined>(undefined);
  const [focused, setFocused] = useState(false);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const [tracked, setTracked] = useState<BotGroupTrackedMention[]>([]);
  const [alsoSendToMain, setAlsoSendToMain] = useState(false);
  const alsoSendToMainRef = useRef(alsoSendToMain);
  alsoSendToMainRef.current = alsoSendToMain;
  const [sending, setSending] = useState(false);
  const [waitingUploads, setWaitingUploads] = useState(false);
  const waitingUploadsRef = useRef(waitingUploads);
  waitingUploadsRef.current = waitingUploads;
  const waitForLeaveDecision = useConfirmLeaveWhileUploading(waitingUploads);
  const [stopping, setStopping] = useState(false);
  const inputRef = useRef<TextInputInstance>(null);
  const textRef = useRef(text);
  const titleRef = useRef(title);
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const updateText = (value: string) => {
    textRef.current = value;
    setText(value);
  };
  const updateTitle = (value: string) => {
    titleRef.current = value;
    setTitle(value);
  };
  const updateAlsoSendToMain = (value: boolean) => {
    alsoSendToMainRef.current = value;
    setAlsoSendToMain(value);
  };
  const showTopicTitleControls = topicMode && !topic;
  useEffect(() => {
    if (!showTopicTitleControls) {
      const pendingTitle = titleRef.current;
      if (pendingTitle) {
        const currentText = textRef.current;
        const prefix = currentText ? `${pendingTitle}\n\n` : pendingTitle;
        const merged = prefix + currentText;
        updateText(merged);
        selectionRef.current = { start: merged.length, end: merged.length };
        setCaret(merged.length);
        setTracked((current) => current.map((mention) => ({ ...mention, start: mention.start + prefix.length })));
      }
      updateTitle('');
      setTopicComposerOpen(false);
    }
  }, [showTopicTitleControls]);
  useEffect(() => {
    if (!allowAlsoSend) updateAlsoSendToMain(false);
  }, [allowAlsoSend]);
  const selectionRef = useRef({ start: 0, end: 0 });
  const sendingRef = useRef(false);
  const stoppingRef = useRef(false);
  const attemptRef = useRef<BotGroupSendAttempt | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const sheetOpenRef = useRef(sheetOpen);
  sheetOpenRef.current = sheetOpen;
  const [pickerSettledCount, setPickerSettledCount] = useState(0);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const focusInput = () => requestAnimationFrame(() => { if (onlineRef.current) inputRef.current?.focus(); });
  const draftEditAction = <Args extends unknown[]>(action: (...args: Args) => void) => (...args: Args) => {
    onDraftEditing?.();
    action(...args);
  };
  const tray = useBotGroupComposerAttachments({
    deviceId,
    upload: uploadAttachment,
    resolveServerMedia,
    onPicked: draftEditAction(() => { setSheetOpen(false); focusInput(); }),
    onPickerSettled: () => setPickerSettledCount((count) => count + 1),
  });
  const mediaSelection = useContextSheetMediaSelection({
    open: sheetOpen,
    getRemainingSlots: tray.getRemainingSlots,
    onLimitReached: tray.reportLimit,
    onChanged: () => tray.setError(null),
  });
  const mediaSelectedCountRef = useRef(mediaSelection.assets.length);
  mediaSelectedCountRef.current = sheetOpen ? mediaSelection.assets.length : 0;
  const pendingImagePreview = useComposerPendingImagePreview(tray);
  const closePendingImagePreview = pendingImagePreview.open;
  useEffect(() => {
    if (online && !hidden) return;
    setSheetOpen(false);
    setPreviewId(null);
    closePendingImagePreview(null);
    if (hidden) {
      const ownedFocus = focusedRef.current || Boolean(inputRef.current?.isFocused?.());
      inputRef.current?.blur();
      setFocused(false);
      if (ownedFocus) Keyboard.dismiss();
    }
  }, [online, hidden, closePendingImagePreview]);
  const attachmentPickerActive = sheetOpen
    || Boolean(tray.hasAttachmentInput?.());
  const composerEmpty = !text && !title && tray.count === 0 && !alsoSendToMain && !sending && !waitingUploads && !attachmentPickerActive;
  const onDraftEmptyChangeRef = useRef(onDraftEmptyChange);
  onDraftEmptyChangeRef.current = onDraftEmptyChange;
  const onRestoredDraftChangeRef = useRef(onRestoredDraftChange);
  onRestoredDraftChangeRef.current = onRestoredDraftChange;
  const restoredDraftIdRef = useRef<string | null>(null);
  const restoredDraftBaselineRef = useRef<string | null>(null);
  useEffect(() => {
    onDraftEmptyChangeRef.current?.(composerEmpty);
  }, [composerEmpty, pickerSettledCount]);
  useEffect(() => {
    const clientId = restoredDraftIdRef.current;
    if (!clientId || sending || waitingUploads) return;
    if (composerEmpty && !quoteMessageId) {
      if (restoredDraftBaselineRef.current !== null) {
        restoredDraftIdRef.current = null;
        restoredDraftBaselineRef.current = null;
      }
      return;
    }
    const draftPreviews: Record<string, string> = {};
    for (const attachment of tray.attachments) {
      const uri = tray.previews[attachment.id];
      if (uri && !/^https?:\/\//i.test(uri)) draftPreviews[attachment.id] = uri;
    }
    const snapshot: BotGroupRestoredDraftSnapshot = {
      text,
      ...(showTopicTitleControls && title ? { title } : {}),
      ...(tracked.length > 0 ? { tracked } : {}),
      ...(topic && allowAlsoSend && alsoSendToMain ? { alsoSendToMain: true as const } : {}),
      ...(showTopicTitleControls && topicComposerOpen ? { topicComposerOpen: true } : {}),
      attachments: tray.attachments,
      ...(Object.keys(draftPreviews).length > 0 ? { previews: draftPreviews } : {}),
      pendingPreviewUris: tray.pendingUploads.map((item) => item.previewUri),
    };
    const serialized = JSON.stringify(snapshot);
    if (restoredDraftBaselineRef.current === null) {
      restoredDraftBaselineRef.current = serialized;
      return;
    }
    if (serialized === restoredDraftBaselineRef.current) return;
    restoredDraftBaselineRef.current = serialized;
    onRestoredDraftChangeRef.current?.(clientId, snapshot);
  }, [
    text,
    title,
    tracked,
    alsoSendToMain,
    topicComposerOpen,
    tray.attachments,
    tray.previews,
    tray.pendingUploads,
    sending,
    waitingUploads,
    composerEmpty,
    quoteMessageId,
    showTopicTitleControls,
    topic,
    allowAlsoSend,
  ]);
  const attachmentsEnabled = attachmentsSupported && online;
  const pasteAllowedRef = useRef(attachmentsSupported);
  pasteAllowedRef.current = attachmentsSupported;
  const mediaLibraryEnabled = canBrowsePhotoLibraryDirectly(Platform.OS);

  const activeMembers = useMemo(() => members.filter(isActiveBotGroupMember), [members]);
  const mentionMembers = useMemo(() => chatGroupMentionRoster(members, conversationKind, assistantEnabled), [members, conversationKind, assistantEnabled]);
  const mentionCandidates = useMemo(
    () => sortBotGroupMentionCandidates(mentionMembers.filter(isActiveBotGroupMember)),
    [mentionMembers],
  );
  const searchMembers = useMemo(() => createBotGroupMemberSearch(mentionCandidates), [mentionCandidates]);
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
    });
  }, [mentionCandidates.length, allLabel, allBotsLabel, allowMentionAll, allowMentionAllBots, queryText, searchMembers]);
  const pickerOpen = query !== null && options.length > 0;

  const resolvedSlowmodeScope: BotGroupSlowmodeScope = slowmodeScope ?? (showTopicTitleControls ? 'topic_post' : 'message');
  const slowmodeCooldown = useMobileBotGroupSlowmodeCooldown({
    groupId: groupId ?? '',
    scope: resolvedSlowmodeScope,
    intervalSeconds: slowmodeSeconds,
    selfLastSentAt: slowmodeSelfLastSentAt,
    verifiedEpoch: slowmodeVerifiedEpoch,
  });
  const trimmed = text.trim();
  const tooLong = trimmed.length > BOT_GROUP_MESSAGE_MAX_CHARS;
  const hasMembers = activeMembers.length > 0;
  const hasAttachments = tray.count > 0;
  const canSend = online && !slowmodeCooldown.active && (trimmed.length > 0 || hasAttachments) && !tooLong && hasMembers
    && (attachmentsSupported || !hasAttachments);
  const showStop = canStop && running && trimmed.length === 0 && !hasAttachments;
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const keyboard = useMobileKeyboardState();
  const [contentHeight, setContentHeight] = useState(MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT);
  const [accessoryHeight, setAccessoryHeight] = useState(0);
  const pill = useComposerPillOpen(Platform.OS === 'ios' && online && hasMembers, () => { if (onlineRef.current) inputRef.current?.focus(); });
  const { composerDragOpen, handleComposerDragOpenChange, handleComposerDragOpenCommit } =
    useComposerDragOpen(focused, () => { if (onlineRef.current) inputRef.current?.focus(); });
  const cardActive = focused || pill.opening || composerDragOpen || sheetOpen || (showTopicTitleControls && topicComposerOpen)
    || (waitingUploads && (tray.pendingUploads.length > 0 || tray.pastePlaceholderCount > 0));
  useComposerCardTransition(cardActive, keyboard, sheetOpen);
  const shell = buildSessionNativeShellLayout({
    screenHeight: window.height, screenWidth: window.width,
    platform: Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web',
    keyboardHeight: keyboard.height, keyboardVisible: keyboard.visible,
    safeAreaBottomInset: insets.bottom, attachmentPickerOpen: false, paletteOpen: pickerOpen,
  });
  const chromeHeight = (cardActive ? composerRowChrome.expanded : composerRowChrome.collapsed) + composerRowChrome.verticalPadding + accessoryHeight;
  const shellScrolls = shell.composerScrollEnabled && hasAttachments;
  const resize = useComposerResize({
    autoMaxContentHeight: Math.max(MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
      Math.min(MOBILE_COMPOSER_INPUT_MAX_HEIGHT, shell.composerMaxHeight - chromeHeight)),
    collapsed: !cardActive, composerChromeHeight: chromeHeight, contentHeight,
    keyboardHeight: keyboard.visible ? keyboard.height : 0,
    singleLineContentHeight: MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT, windowHeight: window.height,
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
  const editTextAndCaret = draftEditAction(applyTextAndCaret);

  useIncomingShareComposer({
    destination: incomingShareDestination ?? '',
    ready: Boolean(incomingShareDestination) && online && !topic && hasMembers && !sending,
    attachmentsSupported,
    appendText: (incoming) => {
      if (showTopicTitleControls) setTopicComposerOpen(true);
      const next = [textRef.current, incoming].filter(Boolean).join('\n\n');
      applyTextAndCaret({ text: next, caret: next.length });
    },
    attachmentCount: tray.attachments.length,
    enqueueUploads: (...args) => {
      if (showTopicTitleControls) setTopicComposerOpen(true);
      return tray.enqueueUploads(...args);
    },
    getPendingUploadCount: tray.getPendingUploadCount,
    onError: tray.setError,
  });

  const insertMention = (option: MentionOption, draft: string, range: { start: number; end: number }) => {
    const next = insertBotGroupMention(draft, range, option.label);
    editTextAndCaret(next);
    setTracked(current => {
      const remaining = retainBotGroupTrackedMentions(draft, next.text, {
        members: mentionMembers,
        allLabels: [allLabel], allBotLabels, tracked: current, editStart: range.start, editEnd: range.end,
      });
      return option.kind === 'member' ? [...remaining, { botId: option.member.botId, label: option.label, start: range.start }] : remaining;
    });
  };

  const choose = (option: MentionOption) => {
    if (!query) return;
    insertMention(option, text, { start: query.start, end: caret });
    inputRef.current?.focus();
  };

  useImperativeHandle(ref, () => ({
    replyToAuthor(authorId) {
      if (!online) return;
      if (showTopicTitleControls) setTopicComposerOpen(true);
      if (conversationKind !== 'direct') {
        const author = mentionCandidates.find(member => member.botId === authorId);
        const next = botGroupReplyMention(textRef.current, tracked, author);
        if (next) {
          editTextAndCaret(next);
          setTracked(next.tracked);
        }
      }
      focusFromTimeline(inputRef.current);
    },
    mentionMember(botId) {
      if (!online) return;
      const member = mentionCandidates.find(candidate => candidate.botId === botId);
      if (!canMentionBotGroupMember(member, { assistantEnabled, direct: conversationKind === 'direct' })) return;
      if (showTopicTitleControls) setTopicComposerOpen(true);
      onParticipate?.();
      const current = textRef.current;
      const draft = current && !/\s$/.test(current) ? `${current} ` : current;
      insertMention({ kind: 'member', label: member.name.trim(), member }, draft, { start: draft.length, end: draft.length });
      focusFromTimeline(inputRef.current);
    },
    restoreDraft(draft) {
      if (
        textRef.current.length > 0
        || titleRef.current.length > 0
        || tray.attachmentsRef.current.length > 0
        || tray.getPendingUploadCount() > 0
        || alsoSendToMainRef.current
        || sendingRef.current
        || waitingUploadsRef.current
        || sheetOpenRef.current
        || mediaSelectedCountRef.current > 0
        || Boolean(tray.hasAttachmentInput?.())
      ) {
        return false;
      }
      attemptRef.current = null;
      restoredDraftIdRef.current = draft.clientId;
      restoredDraftBaselineRef.current = null;
      const inlineTitlePrefix = !showTopicTitleControls && draft.title
        ? (draft.text ? `${draft.title}\n\n` : draft.title)
        : '';
      const restoredText = inlineTitlePrefix + draft.text;
      updateText(restoredText);
      const caretPos = restoredText.length;
      selectionRef.current = { start: caretPos, end: caretPos };
      setCaret(caretPos);
      setForcedSelection({ start: caretPos, end: caretPos });
      if (showTopicTitleControls) {
        updateTitle(draft.title ?? '');
        setTopicComposerOpen(true);
      }
      setTracked(
        draft.tracked
          ? draft.tracked.map((mention) => ({ ...mention, start: mention.start + inlineTitlePrefix.length }))
          : [],
      );
      if (topic && allowAlsoSend && draft.alsoSendToMain) {
        updateAlsoSendToMain(true);
      }
      if (draft.attachments.length > 0 || (draft.pendingFiles?.length ?? 0) > 0) {
        tray.restoreAttachments(
          draft.attachments,
          draft.previews,
          draft.pendingFiles,
          draft.attachmentSlots,
          {
            accountId: draft.accountId,
            roomId: draft.roomId,
            threadRootId: draft.threadRootId,
            clientId: draft.clientId,
            previewFileKeys: draft.previewFileKeys,
          },
        );
      }
      return true;
    },
  }));

  const send = async (keepFocus = false) => {
    if (!canSend || sendingRef.current) return;
    const draft = text;
    const draftText = trimmed;
    const draftTitle = showTopicTitleControls ? title : '';
    const draftComposerOpen = showTopicTitleControls && topicComposerOpen;
    const normalizedTitle = showTopicTitleControls ? normalizeBotGroupTopicTitle(draftTitle) : null;
    const draftTracked = tracked;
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
    if (!keepFocus) {
      inputRef.current?.blur();
      setFocused(false);
      Keyboard.dismiss();
    }
    updateText('');
    updateTitle('');
    setTopicComposerOpen(false);
    setCaret(0);
    setTracked([]);
    const restoreDraft = () => {
      if (textRef.current) return;
      updateText(draft);
      if (draftTitle) updateTitle(draftTitle);
      if (draftComposerOpen) setTopicComposerOpen(true);
      setTracked(draftTracked);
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
        if (discarded) return;
        attachments = [...tray.attachmentsRef.current];
      } else {
        setWaitingUploads(true);
        const { failedCount, abandoned } = await tray.waitForPendingUploads();
        const discarded = abandoned || await waitForLeaveDecision();
        setWaitingUploads(false);
        if (discarded) return;
        attachments = attachmentsSupported ? [...tray.attachmentsRef.current] : [];
        if (failedCount > 0 || (!draftText && attachments.length === 0)) {
          restoreDraft();
          return;
        }
      }
      if (!draftText && attachments.length === 0 && pendingUploads.length === 0) {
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
      const attempt = nextBotGroupSendAttempt(attemptRef.current, draftText, false, randomUUID, attemptAttachmentIds, mentions, quoteMessageId);
      attemptRef.current = attempt;
      release = tray.holdForSend(attachmentIds);
      const commitHandoff = (adopt?: MobileAttachmentHandoffReleaseOptions['adopt']) => {
        if (!handoff || handoffCommitted) return;
        handoffCommitted = true;
        handoff.release(true, adopt ? { adopt } : undefined);
      };
      const draftPreviews: Record<string, string> = {};
      for (const attachment of attachments) {
        const uri = tray.previews[attachment.id];
        if (uri && !/^https?:\/\//i.test(uri)) draftPreviews[attachment.id] = uri;
      }
      const hasExtraDraftMetadata = draft !== attempt.text
        || draftTracked.length > 0
        || draftComposerOpen
        || Object.keys(draftPreviews).length > 0;
      await onSend({
        text: attempt.text,
        ...(normalizedTitle ? { title: normalizedTitle } : {}),
        mentions,
        clientId: attempt.clientId,
        division: attempt.division,
        attachments,
        ...(pendingUploads.length > 0 ? {
          pendingUploads,
          attachmentOrder: incomingShareSlotOrder([
            ...attachments.map((attachment) => tray.getAttachmentOrder(attachment.id)),
            ...pendingUploads.map(({ source }) => source.incomingShareOrder),
          ]),
          onUploadsCommitted: commitHandoff,
        } : {}),
        ...(topic && allowAlsoSend && alsoSendToMain ? { alsoSendToMain: true as const } : {}),
        ...(hasExtraDraftMetadata ? {
          draft: {
            text: draft,
            ...(draftTracked.length > 0 ? { tracked: draftTracked } : {}),
            ...(draftComposerOpen ? { topicComposerOpen: true } : {}),
            ...(Object.keys(draftPreviews).length > 0 ? { previews: draftPreviews } : {}),
          },
        } : {}),
      });
      if (handoff && !handoffCommitted) commitHandoff();
      attemptRef.current = null;
      restoredDraftIdRef.current = null;
      restoredDraftBaselineRef.current = null;
      updateAlsoSendToMain(false);
      tray.clearSent(attachmentIds);
      if (!keepFocus && !textRef.current) {
        inputRef.current?.blur();
        setFocused(false);
        Keyboard.dismiss();
      }
    } catch {
      restoreDraft();
    } finally {
      if (handoff && !handoffCommitted) {
        handoff.release(false);
      }
      setWaitingUploads(false);
      release?.();
      sendingRef.current = false;
      setSending(false);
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

  const slowmodeHint = slowmodeSeconds > 0 || slowmodeCooldown.active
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
    hitSlop={CONTROL_HIT_SLOP} disabled={!online} onPress={onPress}
    style={({ pressed }) => [styles.control, styles.plus, pressed && mobileInteractionStyles.pressed, !online && styles.disabled]}
    testID="botGroup.composer.more">
    <Plus size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
  </Pressable>;
  const plus = attachmentsSupported ? plusButton(() => { tray.armMediaTap(); setSheetOpen(true); }) : null;
  const leading = hasAttachments ? <View style={styles.leading}>
    {plus}
    <ComposerAttachmentCollapsedBadge attachments={tray.attachments} previews={tray.previews} pendingUploads={tray.pendingUploads}
      pastePlaceholderCount={tray.pastePlaceholderCount} onPress={() => { if (online) inputRef.current?.focus(); }}
      testID="botGroup.attachmentCollapsedBadge" />
  </View> : plus;
  const previewUrl = previewId ? tray.galleryImages.find((image) => image.key === previewId)?.url ?? null : null;

  const actionDisabled = showStop ? stopping || stopPending : !canSend || sending;
  const trailing = <Pressable accessibilityRole="button"
    accessibilityLabel={showStop ? t('groupChat.composer.stop') : t('groupChat.composer.send')}
    accessibilityState={{ disabled: actionDisabled, busy: sending || stopping || stopPending || undefined }}
    disabled={actionDisabled} hitSlop={CONTROL_HIT_SLOP} onPress={() => void (showStop ? stop() : send())}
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
          disabled={!online || !hasMembers}
          onPress={draftEditAction(() => {
            setTopicComposerOpen(true);
            setFocused(true);
          })}
          style={({ pressed }) => [styles.newTopicButton, (!online || !hasMembers) && styles.disabled, pressed && mobileInteractionStyles.pressed]}
          testID="botGroup.composer.newTopic"
        >
          <Plus size={iconSize.sm} color={colors.ctaText} strokeWidth={iconStroke.bold} />
          <Text style={styles.newTopicButtonText}>{t('groupChat.composer.newTopic')}</Text>
        </Pressable>
        {slowmodeHint ? <Text accessibilityLiveRegion="polite" style={styles.slowmodeHint} testID="botGroup.composer.slowmode">{slowmodeHint}</Text> : null}
      </View>
    </View>;
  }

  return <View style={styles.wrap} testID="botGroup.composer">
    {pickerOpen && query ? <View style={styles.picker} accessibilityLabel={t('groupChat.mention.label')} testID="botGroup.mentionPicker">
      <ScrollView keyboardShouldPersistTaps="always" style={styles.pickerScroll}>
        {options.map((option, index) => {
          const hint = option.kind === 'member' ? option.badge : option.kind;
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
    </View> : null}
    {hint ? <Text accessibilityLiveRegion="polite" style={styles.hint}>{hint}</Text>
      : slowmodeHint ? <Text accessibilityLiveRegion="polite" style={styles.slowmodeHint} testID="botGroup.composer.slowmode">{slowmodeHint}</Text> : null}
    <View><ResizableComposerInputRow
      resize={resize}
      autoMaxHeight={shell.composerMaxHeight}
      chromeHeight={chromeHeight}
      pullThrough={pullThrough}
      grabberTestID="botGroup.composerResizeGrabber"
      collapsedHeight={composerGeometry.pillHeight}
      collapsedOverflowText={!cardActive && contentHeight > resize.visibleContentHeight + 1 ? text.trimStart() || undefined : undefined}
      onCollapsedPress={online ? pill.onCollapsedPress : undefined}
      expandToken={pill.expandToken}
      bodyScrollEnabled={shellScrolls && !resize.dragging}
      onAccessoryAboveHeightChange={setAccessoryHeight}
      onContentSizeChange={event => setContentHeight(Math.max(MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT, Math.ceil(event.nativeEvent.contentSize.height)))}
      accessibilityLabel={t('groupChat.composer.label')}
      inputRef={inputRef}
      inputTestID="botGroup.composer.input"
      onHardwareSubmit={!actionDisabled && !showStop && !pickerOpen ? () => { void send(true); } : undefined}
      value={text}
      editable={online && hasMembers}
      placeholder={placeholder}
      placeholderTextColor={colors.textPlaceholder}
      cursorColor={colors.inputCaret}
      selectionColor={colors.inputCaret}
      selection={forcedSelection}
      onChangeText={draftEditAction((value: string) => {
        onParticipate?.();
        const { start: editStart, end: editEnd } = selectionRef.current;
        const previous = textRef.current;
        updateText(value);
        setTracked(current => retainBotGroupTrackedMentions(previous, value, {
          members: mentionMembers,
          allLabels: [allLabel], allBotLabels,
          tracked: current,
          editStart,
          editEnd,
        }));
      })}
      onSelectionChange={(event) => {
        selectionRef.current = event.nativeEvent.selection;
        setForcedSelection(undefined);
        setCaret(event.nativeEvent.selection.end);
      }}
      onFocus={() => { setFocused(true); onDraftEditing?.(); }}
      onBlur={() => setFocused(false)}
      onPasteImages={(uris) => {
        if (!pasteAllowedRef.current) { tray.dropPastedImages(uris); return; }
        if (uris.length > 0) draftEditAction(tray.addPastedImages)(uris);
      }}
      onPasteImagesLoading={(count) => {
        if (!pasteAllowedRef.current) return;
        if (count > 0) draftEditAction(tray.beginPastePlaceholders)(count);
      }}
      onPasteImagesLoadFailed={() => { if (pasteAllowedRef.current) tray.failPastePlaceholders(); }}
      cardActive={cardActive}
      accessoryAbove={hasAttachments || showTopicTitleControls ? <View style={styles.accessoryStack}>
        {showTopicTitleControls ? <View style={styles.titleRow} testID="botGroup.composer.titleRow">
          <TextInput
            value={title}
            onChangeText={draftEditAction(updateTitle)} onFocus={onDraftEditing}
            maxLength={BOT_GROUP_TOPIC_TITLE_MAX_CHARS}
            editable={online && hasMembers && !sending}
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
            onPress={draftEditAction(() => {
              setTopicComposerOpen(false);
              setFocused(false);
              Keyboard.dismiss();
            })}
            style={({ pressed }) => [styles.titleClose, pressed && mobileInteractionStyles.pressed]}
            testID="botGroup.composer.titleClear"
          >
            <X size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
          </Pressable>
        </View> : null}
        {hasAttachments ? <ComposerAttachmentTray attachments={tray.attachments} previews={tray.previews}
          onPreviewPending={pendingImagePreview.open}
          pendingUploads={tray.pendingUploads} pastePlaceholderCount={tray.pastePlaceholderCount}
          onPreview={setPreviewId} onRemove={draftEditAction(tray.removeAttachment)} onRemovePending={draftEditAction(tray.removePendingUpload)}
          onRetryPending={draftEditAction(tray.retryPendingUpload)} removeDisabled={sending || !online} testIDPrefix="botGroup" /> : null}
      </View> : null}
      toolbar={cardActive ? <>
        <ComposerToolbarLeftGroup>{plus}{topic && allowAlsoSend ? <Pressable accessibilityRole="checkbox"
          accessibilityState={{ checked: alsoSendToMain, disabled: sending || !online }} disabled={sending || !online}
          onPress={draftEditAction(() => { updateAlsoSendToMain(!alsoSendToMainRef.current); attemptRef.current = null; })}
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
    />
    <ChatSnowcap />
    </View>
    <ContextSheet
      visible={sheetOpen && online}
      onClose={() => setSheetOpen(false)}
      title={moreLabel}
      keyboardAvoidingBehavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      error={tray.error}
      media={mediaLibraryEnabled && attachmentsEnabled ? <RecentPhotosStrip busyAssetIds={tray.busyAssetIds}
        enabled={sheetOpen && online} onToggleAsset={tray.toggleMediaAsset} selectedAssetIds={tray.selectedAssetIds}
        selection={mediaSelection} testID="botGroup.contextSheetPhotos" /> : null}
      footer={mediaLibraryEnabled && attachmentsEnabled && mediaSelection.assets.length > 0
        ? <ContextSheetMediaAddButton onAddAssets={tray.addMediaAssets} selection={mediaSelection}
          testID="botGroup.contextSheetAddPhotosButton" />
        : undefined}
      testID="botGroup.contextSheet"
    >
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
    </ContextSheet>
    {online ? pendingImagePreview.host : null}
    {online && previewUrl ? <ImageLightbox images={tray.galleryImages} initialUrl={previewUrl} onClose={() => setPreviewId(null)} /> : null}
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  topicOption: { flexDirection: 'row', flexShrink: 1, minWidth: 0, alignItems: 'center', gap: spacing.sm, minHeight: 44 },
  topicOptionText: { flexShrink: 1, color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  accessoryStack: { gap: spacing.xs },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingBottom: spacing.xs, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  titleInput: { flex: 1, minWidth: 0, color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold, paddingVertical: spacing.xs },
  titleClose: { width: 28, height: 28, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  newTopicDock: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.sm, justifyContent: 'flex-start' },
  newTopicButton: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minHeight: 40, paddingHorizontal: spacing.lg, borderRadius: radius.control, backgroundColor: colors.cta },
  newTopicButtonText: { color: colors.ctaText, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.semibold },
  wrap: { flexShrink: 1, gap: spacing.sm, paddingHorizontal: spacing.lg, paddingTop: spacing.xs, paddingBottom: spacing.sm },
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
  pickerDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginHorizontal: spacing.md, marginVertical: spacing.sm },
  pickerScroll: { maxHeight: PICKER_VISIBLE_ROWS * 44 },
  pickerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44, paddingHorizontal: spacing.md },
  everyone: { width: BOT_GROUP_STEP_AVATAR_SIZE, height: BOT_GROUP_STEP_AVATAR_SIZE, borderRadius: radius.pill,
    alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceChip },
  pickerName: { flex: 1, minWidth: 0, color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
  pickerHint: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
});
