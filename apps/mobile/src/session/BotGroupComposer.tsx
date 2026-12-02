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
import type { TextInputInstance } from 'react-native';
/**
 * 群聊输入框（对照桌面 BotGroupComposer.tsx，docs/product-rules/bot-group-chat.md §4.1 / §7.2 / §8）。
 *
 * 输入 `@` 在输入框上方弹出点名候选，第一项固定是「所有人」。发送时以正文重新解析点名
 * （与桌面同一套规则，见 @cindy/maker-shared/botGroupMentions），clientId 作为幂等键：同一段
 * 文字、点名目标和附件未变时重试沿用同一个 clientId。支持附件时，「+」打开附件面板。
 */
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { Alert, Keyboard, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { Camera, Circle, CircleCheck, Folder, Image as ImageIcon, Plus, Square, Users } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useConfirmLeaveWhileUploading } from '@/session/useConfirmLeaveWhileUploading';
import { BOT_GROUP_MESSAGE_MAX_CHARS, type BotGroupMemberView, type BotGroupMention } from '@cindy/maker-shared/botGroupChat';
import {
  ambiguousBotGroupMentionLabels,
  filterBotGroupMentionCandidates,
  findBotGroupMentionQuery,
  insertBotGroupMention,
  botGroupReplyMention,
  resolveBotGroupMentions,
  retainBotGroupTrackedMentions,
  type BotGroupTrackedMention,
} from '@cindy/maker-shared/botGroupMentions';
import { createBotGroupMemberSearch } from '@cindy/maker-shared/botGroupMemberSearch';
import {
  botGroupMentionMemberRoleBadge,
  chatGroupMentionRoster,
  isActiveBotGroupMember,
  mergeBotGroupMentionRecency,
  sortBotGroupMentionCandidates,
  type BotGroupComposerPlanState,
  type BotGroupMentionRecency,
} from '@cindy/maker-shared/botGroupPresentation';
import {
  recordMobileBotGroupMentionedTargets,
  useMobileBotGroupMentionRecency,
} from './botGroupMentionRecency';
import { Text } from '@/components/AppText';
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
import { nextBotGroupSendAttempt, type BotGroupSendAttempt } from './botGroupRemote';
import { canBrowsePhotoLibraryDirectly } from './photoLibraryPolicy';
import type { RemoteSerializedAttachment } from './types';
import { useBotGroupComposerAttachments } from './useBotGroupComposerAttachments';
import type { UseMobileLocalAttachmentsOptions } from './useMobileLocalAttachments';

const CONTROL_SIZE = 34;
const CONTROL_HIT_SLOP = { top: 8, bottom: 8, left: 8, right: 8 } as const;
/** Five candidate rows stay visible above the keyboard; the rest scroll. */
const PICKER_MAX_HEIGHT = 5 * 44;

export interface BotGroupSendInput {
  text: string;
  mentions: BotGroupMention;
  clientId: string;
  division: boolean;
  /** Uploaded attachments, in the same shape the task composer sends; empty when none. */
  attachments: RemoteSerializedAttachment[];
  alsoSendToMain?: true;
}

type MentionOption =
  | { kind: 'all' | 'allBots'; label: string }
  | { kind: 'member'; label: string; member: BotGroupMemberView };

export interface BotGroupComposerHandle {
  mentionBot(botId: string): void;
  replyToAuthor(authorId: string | null): void;
}

function focusFromTimeline(input: TextInputInstance | null) {
  if (!input) return;
  // Android can keep the input focused after Back hides the keyboard.
  // Avoid blurring on iOS: resigning first responder commits active IME composition
  // and drops the pending controlled value update until a second long press.
  if (Platform.OS === 'android' && input.isFocused() && !Keyboard.isVisible()) input.blur();
  input.focus();
}

export function BotGroupComposer({
  ref, pullThrough, groupId, members, recentMentionedAt, assistantEnabled = false, conversationKind, identityFor, deviceId, online, allowMentionAll = true, allowMentionAllBots = false, running, canStop = true, stopPending = false, planState, attachmentsSupported, uploadAttachment, quoteMessageId, onSend, onStop, topic = false, placeholder: placeholderOverride, maskIndicator, onParticipate,
}: {
  ref?: Ref<BotGroupComposerHandle>;
  pullThrough?: ComposerPullThroughBridge;
  maskIndicator?: import('react').ReactNode;
  onParticipate?(): void;
  groupId?: string;
  members: readonly BotGroupMemberView[];
  recentMentionedAt?: BotGroupMentionRecency | null;
  assistantEnabled?: boolean;
  conversationKind?: 'direct';
  allowMentionAll?: boolean;
  allowMentionAllBots?: boolean;
  identityFor: BotGroupIdentityLookup;
  deviceId: string;
  online: boolean;
  running: boolean;
  canStop?: boolean;
  stopPending?: boolean;
  planState: BotGroupComposerPlanState | null;
  /** The active server/computer path takes attachments on send. */
  attachmentsSupported: boolean;
  uploadAttachment?: UseMobileLocalAttachmentsOptions['upload'];
  topic?: boolean;
  placeholder?: string;
  /** The message being replied to; part of the send intent. */
  quoteMessageId?: string;
  /** Rejects with the host's error; the draft comes back and the attachments stay. */
  onSend(input: BotGroupSendInput): Promise<void>;
  onStop(): Promise<void>;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [forcedSelection, setForcedSelection] = useState<{ start: number; end: number } | undefined>(undefined);
  const [focused, setFocused] = useState(false);
  const [tracked, setTracked] = useState<BotGroupTrackedMention[]>([]);
  const [alsoSendToMain, setAlsoSendToMain] = useState(false);
  const [sending, setSending] = useState(false);
  const [waitingUploads, setWaitingUploads] = useState(false);
  const waitForLeaveDecision = useConfirmLeaveWhileUploading(waitingUploads);
  const [stopping, setStopping] = useState(false);
  const inputRef = useRef<TextInputInstance>(null);
  const textRef = useRef(text);
  const updateText = (value: string) => {
    textRef.current = value;
    setText(value);
  };
  const selectionRef = useRef({ start: 0, end: 0 });
  const sendingRef = useRef(false);
  const stoppingRef = useRef(false);
  const attemptRef = useRef<BotGroupSendAttempt | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const focusInput = () => requestAnimationFrame(() => inputRef.current?.focus());
  const tray = useBotGroupComposerAttachments({
    deviceId,
    upload: uploadAttachment,
    onPicked: () => { setSheetOpen(false); focusInput(); },
  });
  // Photos picked with their selection circles wait in the sheet until its bottom button adds them.
  const mediaSelection = useContextSheetMediaSelection({
    open: sheetOpen,
    getRemainingSlots: tray.getRemainingSlots,
    onLimitReached: tray.reportLimit,
    onChanged: () => tray.setError(null),
  });
  const pendingImagePreview = useComposerPendingImagePreview(tray);
  const attachmentsEnabled = attachmentsSupported && online;
  // Paste handlers stay mounted for the whole screen (the input would remount otherwise); they
  // check support when an image actually arrives.
  const pasteAllowedRef = useRef(attachmentsSupported);
  pasteAllowedRef.current = attachmentsSupported;
  const mediaLibraryEnabled = canBrowsePhotoLibraryDirectly(Platform.OS);

  const activeMembers = useMemo(() => members.filter(isActiveBotGroupMember), [members]);
  const mentionMembers = useMemo(() => chatGroupMentionRoster(members, conversationKind, assistantEnabled), [members, conversationKind, assistantEnabled]);
  const selfActorId = useMemo(() => members.find(member => member.isSelf === true)?.actorId, [members]);
  const recencyScopeKey = selfActorId || deviceId || 'local';
  const persistedMentionRecency = useMobileBotGroupMentionRecency(
    recencyScopeKey, groupId, !deviceId && selfActorId && conversationKind !== 'direct' ? recentMentionedAt : undefined,
  );
  const effectiveMentionRecency = useMemo(
    () => mergeBotGroupMentionRecency(persistedMentionRecency, recentMentionedAt),
    [persistedMentionRecency, recentMentionedAt],
  );
  const mentionCandidates = useMemo(
    () => sortBotGroupMentionCandidates(mentionMembers.filter(isActiveBotGroupMember), effectiveMentionRecency),
    [mentionMembers, effectiveMentionRecency],
  );
  const searchMembers = useMemo(() => createBotGroupMemberSearch(mentionCandidates), [mentionCandidates]);
  const allLabel = t('groupChat.mention.all');
  const allBotsLabel = t('groupChat.mention.allBots');
  const allBotLabels = [allBotsLabel, 'bots'];
  const query = focused ? findBotGroupMentionQuery(text, caret, mentionCandidates) : null;
  const queryText = query?.query;
  const options = useMemo<MentionOption[]>(() => {
    if (queryText === undefined || mentionCandidates.length === 0) return [];
    const everyone: MentionOption[] = allowMentionAll && filterBotGroupMentionCandidates(queryText, [{ name: allLabel }]).length > 0
      ? [{ kind: 'all', label: allLabel }]
      : [];
    const people = searchMembers(queryText)
      .map((member): MentionOption => ({ kind: 'member', label: member.name, member }));
    const allBots: MentionOption[] = allowMentionAllBots && filterBotGroupMentionCandidates(queryText, [{ name: allBotsLabel }]).length
      ? [{ kind: 'allBots', label: allBotsLabel }] : [];
    return [...everyone, ...allBots, ...people];
  }, [mentionCandidates.length, allLabel, allBotsLabel, allowMentionAll, allowMentionAllBots, queryText, searchMembers]);
  const pickerOpen = query !== null && options.length > 0;

  const trimmed = text.trim();
  const tooLong = trimmed.length > BOT_GROUP_MESSAGE_MAX_CHARS;
  const hasMembers = activeMembers.length > 0;
  const hasAttachments = tray.count > 0;
  // Attachments picked while the computer said yes stay unsendable if it later says no.
  const canSend = online && (trimmed.length > 0 || hasAttachments) && !tooLong && hasMembers
    && (attachmentsSupported || !hasAttachments);
  const showStop = canStop && running && trimmed.length === 0 && !hasAttachments;
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const keyboard = useMobileKeyboardState();
  const [contentHeight, setContentHeight] = useState(MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT);
  const [accessoryHeight, setAccessoryHeight] = useState(0);
  const pill = useComposerPillOpen(Platform.OS === 'ios' && online && hasMembers, () => inputRef.current?.focus());
  const { composerDragOpen, handleComposerDragOpenChange, handleComposerDragOpenCommit } =
    useComposerDragOpen(focused, () => inputRef.current?.focus());
  const cardActive = focused || pill.opening || composerDragOpen || sheetOpen
    || (waitingUploads && (tray.pendingUploads.length > 0 || tray.pastePlaceholderCount > 0));
  useComposerCardTransition(cardActive, keyboard);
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

  const insertMention = (option: MentionOption, draft: string, range: { start: number; end: number }) => {
    const next = insertBotGroupMention(draft, range, option.label);
    applyTextAndCaret(next);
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
      if (online && conversationKind !== 'direct') {
        const author = mentionCandidates.find(member => member.botId === authorId);
        const next = botGroupReplyMention(textRef.current, tracked, author);
        if (next) {
          applyTextAndCaret(next);
          setTracked(next.tracked);
        }
      }
      focusFromTimeline(inputRef.current);
    },
    mentionBot(botId) {
      if (!online) return;
      const member = mentionCandidates.find(candidate => candidate.botId === botId && candidate.actorKind !== 'human');
      if (!member?.name.trim()) return;
      onParticipate?.();
      const current = textRef.current;
      // A timeline gesture keeps the whole draft, including any selected text.
      const draft = current && !/\s$/.test(current) ? `${current} ` : current;
      insertMention({ kind: 'member', label: member.name.trim(), member }, draft, { start: draft.length, end: draft.length });
      focusFromTimeline(inputRef.current);
    },
  }));

  const send = async () => {
    if (!canSend || sendingRef.current) return;
    const draft = text;
    const draftText = trimmed;
    const draftTracked = tracked;
    // One @ names one member: a typed name several members share stays in the draft to be picked.
    const [ambiguousName] = ambiguousBotGroupMentionLabels(draft, {
      members: mentionMembers,
      allLabels: [allLabel], allBotLabels, tracked: draftTracked,
    });
    if (ambiguousName) {
      Alert.alert(t('groupChat.errors.mentionAmbiguous', { name: ambiguousName }));
      return;
    }
    sendingRef.current = true;
    setSending(true);
    // 点击发送后先收起软键盘，不等附件上传或发送返回；仍有待上传附件时托盘保持可见，键盘不再遮挡。
    inputRef.current?.blur();
    setFocused(false);
    Keyboard.dismiss();
    // Clear at once like any chat; a failed send puts the draft back if nothing new was typed.
    updateText('');
    setCaret(0);
    setTracked([]);
    const restoreDraft = () => {
      if (textRef.current) return;
      updateText(draft);
      setTracked(draftTracked);
      // The tag comes back only with its own draft, never onto newly typed text.
    };
    let release: (() => void) | null = null;
    try {
      // A photo picked a moment ago may still be uploading; it goes with this message. A failed
      // upload stays in the tray with 重试 and nothing is sent. Leaving meanwhile asks first;
      // once the chat is gone the upload is dropped, so nothing is sent either.
      setWaitingUploads(true);
      const { failedCount, abandoned } = await tray.waitForPendingUploads();
      const discarded = abandoned || await waitForLeaveDecision();
      setWaitingUploads(false);
      if (discarded) return;
      const attachments = attachmentsSupported ? [...tray.attachmentsRef.current] : [];
      if (failedCount > 0 || (!draftText && attachments.length === 0)) {
        restoreDraft();
        return;
      }
      const attachmentIds = attachments.map((attachment) => attachment.id);
      const mentions = resolveBotGroupMentions(draft, {
        members: mentionMembers,
        allLabels: [allLabel], allBotLabels,
        tracked: draftTracked,
      });
      // Targets and attachments are part of the same send intent.
      const attempt = nextBotGroupSendAttempt(attemptRef.current, draftText, false, randomUUID, attachmentIds, mentions, quoteMessageId);
      attemptRef.current = attempt;
      release = tray.holdForSend(attachmentIds);
      await onSend({ text: attempt.text, mentions, clientId: attempt.clientId, division: attempt.division, attachments,
        ...(topic && alsoSendToMain ? { alsoSendToMain: true as const } : {}) });
      // Computer-backed sends have a receipt here; direct Chat Server sends are still queued.
      if (deviceId && mentions.botIds.length > 0) recordMobileBotGroupMentionedTargets(recencyScopeKey, groupId, mentions.botIds);
      attemptRef.current = null;
      setAlsoSendToMain(false);
      tray.clearSent(attachmentIds);
      // 发出后再次兜底收起输入框与软键盘(与下拉收起同口径),把屏幕让给群聊;等待期间又打了字就不打断。
      if (!textRef.current) {
        inputRef.current?.blur();
        setFocused(false);
        Keyboard.dismiss();
      }
    } catch {
      restoreDraft();
    } finally {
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
    try { await onStop(); } catch { /* the screen reports the failure */ } finally {
      stoppingRef.current = false;
      setStopping(false);
    }
  };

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
      pastePlaceholderCount={tray.pastePlaceholderCount} onPress={() => inputRef.current?.focus()}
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

  return <View style={styles.wrap} testID="botGroup.composer">
    {pickerOpen && query ? <View style={styles.picker} accessibilityLabel={t('groupChat.mention.label')} testID="botGroup.mentionPicker">
      <ScrollView keyboardShouldPersistTaps="always" style={styles.pickerScroll}>
        {/* M9: candidates ease in one after another, 30ms apart, fast 150ms from 4pt below. */}
        {options.map((option, index) => <CompanionFadeIn key={option.kind !== 'member' ? option.kind : option.member.botId} play distance={4}
          duration={motionDuration.fast} delay={index * 30}>
          <Pressable accessibilityRole="button"
          accessibilityLabel={option.label} onPress={() => choose(option)}
          style={({ pressed }) => [styles.pickerRow, pressed && mobileInteractionStyles.pressed]}
          testID={`botGroup.mention.${option.kind !== 'member' ? option.kind : option.member.botId}`}>
          {option.kind !== 'member'
            ? <View style={styles.everyone}><Users size={iconSize.sm} color={colors.textSecondary} /></View>
            : <BotGroupAvatar deviceId={deviceId} identity={identityFor(option.member.botId, option.member.name)} size={BOT_GROUP_STEP_AVATAR_SIZE} online={online} />}
          <Text numberOfLines={1} style={styles.pickerName}>{option.label}</Text>
          {(() => {
            const trailingHint = option.kind !== 'member'
              ? t(option.kind === 'allBots' ? 'groupChat.mention.allBotsHint' : 'groupChat.mention.allHint')
              : (() => {
                  const badge = botGroupMentionMemberRoleBadge(option.member);
                  if (!badge) return null;
                  return t(badge === 'buddy' ? 'groupChat.groupSettings.teammateTag' : `groupChat.settings.roles.${badge}`);
                })();
            return trailingHint ? <Text numberOfLines={1} style={styles.pickerHint}>{trailingHint}</Text> : null;
          })()}
          </Pressable>
        </CompanionFadeIn>)}
      </ScrollView>
    </View> : null}
    {hint ? <Text accessibilityLiveRegion="polite" style={styles.hint}>{hint}</Text> : null}
    <ResizableComposerInputRow
      resize={resize}
      autoMaxHeight={shell.composerMaxHeight}
      chromeHeight={chromeHeight}
      pullThrough={pullThrough}
      grabberTestID="botGroup.composerResizeGrabber"
      collapsedHeight={composerGeometry.pillHeight}
      // Text longer than the folded pill reads from its first non-blank line; same overflow rule the resize uses.
      collapsedOverflowText={!cardActive && contentHeight > resize.visibleContentHeight + 1 ? text.trimStart() || undefined : undefined}
      onCollapsedPress={pill.onCollapsedPress}
      expandToken={pill.expandToken}
      bodyScrollEnabled={shellScrolls && !resize.dragging}
      onAccessoryAboveHeightChange={setAccessoryHeight}
      onContentSizeChange={event => setContentHeight(Math.max(MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT, Math.ceil(event.nativeEvent.contentSize.height)))}
      accessibilityLabel={t('groupChat.composer.label')}
      inputRef={inputRef}
      inputTestID="botGroup.composer.input"
      value={text}
      editable={online && hasMembers}
      placeholder={placeholder}
      placeholderTextColor={colors.textPlaceholder}
      cursorColor={colors.inputCaret}
      selectionColor={colors.inputCaret}
      selection={forcedSelection}
      onChangeText={(value) => {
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
      }}
      onSelectionChange={(event) => {
        selectionRef.current = event.nativeEvent.selection;
        setForcedSelection(undefined);
        setCaret(event.nativeEvent.selection.end);
      }}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPasteImages={(uris) => {
        if (pasteAllowedRef.current) void tray.addPastedImages(uris);
        else tray.dropPastedImages(uris);
      }}
      onPasteImagesLoading={(count) => { if (pasteAllowedRef.current) tray.beginPastePlaceholders(count); }}
      onPasteImagesLoadFailed={() => { if (pasteAllowedRef.current) tray.failPastePlaceholders(); }}
      cardActive={cardActive}
      accessoryAbove={hasAttachments ? <ComposerAttachmentTray attachments={tray.attachments} previews={tray.previews}
        onPreviewPending={pendingImagePreview.open}
        pendingUploads={tray.pendingUploads} pastePlaceholderCount={tray.pastePlaceholderCount}
        onPreview={setPreviewId} onRemove={tray.removeAttachment} onRemovePending={tray.removePendingUpload}
        onRetryPending={tray.retryPendingUpload} removeDisabled={sending} testIDPrefix="botGroup" /> : null}
      toolbar={cardActive ? <>
        <ComposerToolbarLeftGroup>{plus}{topic ? <Pressable accessibilityRole="checkbox"
          accessibilityState={{ checked: alsoSendToMain, disabled: sending || !online }} disabled={sending || !online}
          onPress={() => { setAlsoSendToMain(value => !value); attemptRef.current = null; }}
          style={styles.topicOption} testID="botGroup.thread.alsoSend">
          {alsoSendToMain ? <CircleCheck size={iconSize.lg} color={colors.textPrimary} /> : <Circle size={iconSize.lg} color={colors.textSecondary} />}
          <Text style={styles.topicOptionText}>{t('groupChat.thread.alsoSend')}</Text>
        </Pressable> : maskIndicator}</ComposerToolbarLeftGroup>
        <ComposerToolbarSpacer />
        {trailing}
      </> : undefined}
      leading={!topic || hasAttachments ? leading : undefined}
      trailing={trailing}
      testID="botGroup.composer.row"
    />
    <ContextSheet
      visible={sheetOpen}
      onClose={() => setSheetOpen(false)}
      title={moreLabel}
      keyboardAvoidingBehavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      error={tray.error}
      // If attachment access goes away while open, keep only supported group actions.
      media={mediaLibraryEnabled && attachmentsEnabled ? <RecentPhotosStrip busyAssetIds={tray.busyAssetIds}
        enabled={sheetOpen} onToggleAsset={tray.toggleMediaAsset} selectedAssetIds={tray.selectedAssetIds}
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
    {pendingImagePreview.host}
    {previewUrl ? <ImageLightbox images={tray.galleryImages} initialUrl={previewUrl} onClose={() => setPreviewId(null)} /> : null}
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  topicOption: { flexDirection: 'row', flexShrink: 1, minWidth: 0, alignItems: 'center', gap: spacing.sm, minHeight: 44 },
  topicOptionText: { flexShrink: 1, color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  wrap: { gap: spacing.sm, paddingHorizontal: spacing.lg, paddingTop: spacing.xs, paddingBottom: spacing.sm },
  // The badge brings its own trailing margin (shared with the task composer).
  leading: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  control: { width: CONTROL_SIZE, height: CONTROL_SIZE, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth },
  plus: { backgroundColor: colors.sheetActionSurface, borderColor: colors.sheetActionBorder },
  send: { backgroundColor: colors.cta, borderColor: colors.cta },
  sendInactive: { backgroundColor: colors.surfaceChip, borderColor: colors.border },
  disabled: { opacity: 0.46 },
  hint: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, paddingHorizontal: spacing.xs },
  picker: { backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container, paddingVertical: spacing.xs, overflow: 'hidden' },
  pickerScroll: { maxHeight: PICKER_MAX_HEIGHT },
  pickerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44, paddingHorizontal: spacing.md },
  everyone: { width: BOT_GROUP_STEP_AVATAR_SIZE, height: BOT_GROUP_STEP_AVATAR_SIZE, borderRadius: radius.pill,
    alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceChip },
  pickerName: { flex: 1, minWidth: 0, color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
  pickerHint: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
});
