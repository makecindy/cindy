import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  type Ref,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import { botGroupPluginCardSignature, buildBotGroupPluginCard, type BotGroupPluginCard } from '@cindy/maker-shared/botGroupChat';
import { GroupPluginPicker, readOrganizationPlugin } from './GroupPluginShare';
import { Paperclip, Plus, Puzzle, Users, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AttachmentRejectionStrip, ThumbnailStrip } from '@/components/new-chat/ComposerAttachments';
import { ComposerCard, COMPOSER_CONTENT_CLASS } from '@/components/new-chat/ComposerCard';
import { SendButton } from '@/components/new-chat/SendButton';
import type { PetActivity } from '@/cindy-brain/ComposerPetSlot';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import type { AttachmentRejection, UseAttachmentsReturn } from '@/hooks/useAttachments';
import { resolveComposerEnterIntent, useComposerSendShortcutPreference } from '@/hooks/useComposerSendShortcutPreference';
import { isMultilineComposerText } from '@/components/new-chat/composerDocState';
import {
  areAttachedFileSnapshotsEqual,
  captureDraftDiscardToken,
  getDraft,
  holdDraftInlineImages,
  isDraftDiscardTokenCurrent,
  saveDraft,
  subscribeDraftContent,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { isAnnotationBurnInError } from '@/lib/annotationBurnIn';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { ErrorNotice } from '@/components/ui/error-notice';
import {
  BOT_GROUP_COMPOSER_COLUMN,
  BOT_GROUP_COMPOSER_DOCK,
  BOT_GROUP_COMPOSER_FOOTER,
  BOT_GROUP_COMPOSER_FOOTER_START,
  BOT_GROUP_COMPOSER_INPUT,
  fitBotGroupComposerInput,
  keepBotGroupComposerInputFocus,
  useRefitBotGroupComposerInputOnResize,
} from './botGroupComposerChrome';
import {
  BOT_GROUP_ATTACHMENTS_MAX,
  BOT_GROUP_MESSAGE_MAX_CHARS,
  limitBotGroupTopicTitleEdit,
  formatBotGroupSelectionQuotes,
  normalizeBotGroupTopicTitle,
  type BotGroupAttachment,
  type BotGroupMemberView,
  type BotGroupMention,
  type BotGroupQuoteDisplay,
  type BotGroupQuoteView,
  type BotGroupSlowmodeScope,
  type ChatServerResult,
  type ChatServerApi,
} from '../../../shared/botGroupChat';
import {
  formatBotGroupSlowmodeDuration,
  recordBotGroupSlowmodeLimit,
  recordBotGroupSlowmodeSent,
  useBotGroupSlowmodeCooldown,
} from './botGroupSlowmode';
import { BotGroupQuotePreview, BotGroupSelectionQuoteChips } from './BotGroupQuote';
import { useBotGroupSelectionQuotes } from './botGroupSelectionQuotes';
import { useTopicTitleInput } from './useTopicTitleInput';
import {
  botGroupAttachmentSignature,
  botGroupAttachmentPreview,
  BotGroupAttachmentPrepareError,
  prepareBotGroupAttachmentsForSend,
  toBotGroupAttachmentInputs,
  botGroupDraftDoc,
  botGroupDraftText,
} from './botGroupAttachments';
import { chatErrorKey } from './chatError';
import {
  botGroupErrorKey,
  isActiveBotGroupMember,
  type BotGroupComposerPlanState,
  type BotGroupMentionContextInput,
} from './botGroupPresentation';
import { botGroupApi } from './botGroupStore';
import { botGroupSendSignature, enqueueBotGroupSend, registerBotGroupComposer } from './botGroupOutbox';
import {
  getBotGroupThreadReplyAttempt, setBotGroupThreadReplyAttempt, updateBotGroupThreadReplyAttempt,
  useBotGroupThreadReplyAttempt, type BotGroupThreadReplyAttempt,
} from './botGroupThreadReplies';
import { GroupMaskIndicator } from './GroupMaskControls';
import { useGroupMaskControls } from './groupMaskPresentation';
import { useBotGroupMentionPicker } from './useBotGroupMentionPicker';
import { useBotGroupVoiceInput } from './useBotGroupVoiceInput';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';
import { isVoiceInputShortcutMatch } from '@/voice-input/shortcut';
import { hasOpenLightboxLayer } from '@/lib/lightboxLayer';
import { getVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import { botGroupInputElement, registerBotGroupMemberMention, type BotGroupInitialPaste, type BotGroupTextInput } from './botGroupTextInput';
import { isLongPasteText } from '@/components/new-chat/longPasteText';
import { BotGroupTextEditor } from './BotGroupTextEditor';
import { botGroupListDoc } from './botGroupEditorText';
import { computeTextareaBackspace, computeTextareaContinuation } from '@/lib/composerListTextarea';
import { useUnsentWork } from '@/lib/unsentWork';

const THREAD_ALL_ALIASES = ['所有人', 'all', 'everyone'] as const;

const sameBotGroupMentions = (a: BotGroupMention, b: BotGroupMention) =>
  (a.allBots === true) === (b.allBots === true) && a.all === b.all && a.botIds.length === b.botIds.length && a.botIds.every((botId, index) => botId === b.botIds[index]);

function isComposingKey(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

export type BotGroupComposerAttachments = Pick<
  UseAttachmentsReturn,
  | 'attachments'
  | 'pendingFiles'
  | 'pendingImages'
  | 'addFiles'
  | 'addClipboardImage'
  | 'rejections'
  | 'dismissRejection'
  | 'removeFile'
  | 'updateFile'
  | 'restoreFiles'
  | 'clearFiles'
>;

function filePathOf(file: File): string {
  try {
    return window.electronAPI.getFilePath(file);
  } catch {
    return '';
  }
}

export interface BotGroupOutgoingMessage {
  pluginCard?: BotGroupPluginCard;
  clientId: string;
  text: string;
  mentions: BotGroupMention;
  attachments: BotGroupAttachment[];
  quote: BotGroupQuoteView | null;
}

export type BotGroupSendOutcome = { ok: true; messageId: string } | { ok: false };

const DRAFT_SAVE_DELAY_MS = 300;

const NO_ATTACHMENTS: BotGroupComposerAttachments = {
  attachments: [],
  addFiles: async () => undefined,
  addClipboardImage: async () => undefined,
  rejections: [],
  dismissRejection: () => undefined,
  removeFile: () => undefined,
  updateFile: () => undefined,
  restoreFiles: () => undefined,
  clearFiles: () => undefined,
} as unknown as BotGroupComposerAttachments;

export interface BotGroupComposerHandle {
  mentionReplyAuthor(authorId: string | null): void;
  mentionMember(memberId: string): boolean;
  focus(): void;
}

export interface GroupPetTarget {
  scope: string;
  field: HTMLDivElement | null;
  activity: PetActivity;
}

export function BotGroupComposer({
  ref,
  onPetChange,
  groupId,
  mode = 'group',
  assistantEnabled,
  conversationKind,
  draftKey,
  members,
  running,
  canStop = true,
  stopping: stopAccepted = false,
  disabled = false,
  topicMode = false,
  canPostTopic = true,
  slowmodeSeconds = 0,
  slowmodeScope,
  slowmodeSelfLastSentAt = null,
  planState = null,
  divisionSteps = false,
  allowMentionAll = true,
  allowMentionAllBots = false,
  mentionContext = null,
  attachments: attachmentState = NO_ATTACHMENTS,
  attachmentScope = '',
  dragOver = false,
  extraRejections,
  onDismissExtraRejection,
  onClearExtraRejections,
  quote = null,
  onQuoteChange,
  onQuoteAccepted,
  sendReply,
  onSendStart,
  onSendSettled,
  onSent,
  onSending,
  footerStart,
  aboveCard,
}: {
  ref?: Ref<BotGroupComposerHandle>;
  onPetChange?: (target: GroupPetTarget) => void;
  groupId: string;
  assistantEnabled?: boolean;
  conversationKind?: 'direct';
  mode?: 'group' | 'thread';
  draftKey: string;
  members: readonly BotGroupMemberView[];
  running: boolean;
  canStop?: boolean;
  stopping?: boolean;
  disabled?: boolean;
  topicMode?: boolean;
  canPostTopic?: boolean;
  slowmodeSeconds?: number;
  slowmodeScope?: BotGroupSlowmodeScope;
  slowmodeSelfLastSentAt?: number | null;
  planState?: BotGroupComposerPlanState | null;
  divisionSteps?: boolean;
  allowMentionAll?: boolean;
  allowMentionAllBots?: boolean;
  mentionContext?: BotGroupMentionContextInput | null;
  attachments?: BotGroupComposerAttachments;
  attachmentScope?: string;
  dragOver?: boolean;
  extraRejections?: readonly AttachmentRejection[];
  onDismissExtraRejection?: (id: string) => void;
  onClearExtraRejections?: () => void;
  quote?: { view: BotGroupQuoteView; display: BotGroupQuoteDisplay } | null;
  onQuoteChange?: (quote: BotGroupQuoteView | null) => void;
  onQuoteAccepted?: (quote: BotGroupQuoteView) => void;
  sendReply?: (input: Omit<Parameters<ChatServerApi['reply']>[0], 'groupId' | 'rootId'>) => Promise<ChatServerResult<{ messageId: string }>>;
  onSendStart?: (message: BotGroupOutgoingMessage) => void;
  onSendSettled?: (clientId: string, outcome: BotGroupSendOutcome) => void;
  onSent?: () => void;
  onSending?: () => void;
  footerStart?: (sending: boolean) => ReactNode;
  aboveCard?: ReactNode;
}) {
  const { t } = useTranslation();
  const { preference: sendShortcutPreference } = useComposerSendShortcutPreference();
  const thread = mode === 'thread';
  const threadAttempt = useBotGroupThreadReplyAttempt(thread ? draftKey : null);
  const groupMask = useGroupMaskControls(groupId);
  const savedDraft = threadAttempt?.sending ? undefined : getDraft(draftKey);
  const [{ text, richText, initialPaste, initialListSelection, foldRestoredValue }, setInput] = useState(() => {
    const text = botGroupDraftText(savedDraft?.text);
    const folded = isLongPasteText(text);
    return {
      text,
      richText: folded || Boolean(botGroupListDoc(text)),
      initialPaste: null as BotGroupInitialPaste | null,
      initialListSelection: null as { start: number; end: number } | null,
      foldRestoredValue: folded,
    };
  });
  const setText = (text: string) => setInput(current => current.text === text ? current : {
    ...current, text, initialPaste: text ? current.initialPaste : null, foldRestoredValue: false,
  });
  const restoreDraftText = useCallback((text: string) => {
    const folded = isLongPasteText(text);
    setInput(current => current.text ? current : {
      text, richText: current.richText || folded || Boolean(botGroupListDoc(text)),
      initialPaste: null, initialListSelection: null, foldRestoredValue: folded,
    });
  }, []);
  const { quotes: selectionQuotes, setQuotes: setSelectionQuotes, removeQuotes: removeSelectionQuotes } = useBotGroupSelectionQuotes(draftKey);
  const selectionQuotesRef = useRef(selectionQuotes);
  selectionQuotesRef.current = selectionQuotes;
  const [error, setError] = useState('');
  const activity = running ? 'running' : error ? 'failed' : 'idle';
  const registerPetField = useCallback((field: HTMLDivElement | null) => {
    if (!thread) onPetChange?.({ scope: groupId, field, activity });
  }, [thread, onPetChange, groupId, activity]);
  const [stopSending, setStopSending] = useState(false);
  const stopping = stopSending || stopAccepted;
  const [groupSending, setSending] = useState(false);
  const sending = groupSending || (thread && threadAttempt?.sending === true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [plugin, setPlugin] = useState<BotGroupThreadReplyAttempt['plugin']>(() =>
    threadAttempt?.errorKey ? threadAttempt.plugin : savedDraft?.botGroupPlugin);
  const pluginRef = useRef(plugin);
  pluginRef.current = plugin;
  const activeDraft = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeDraft.current = draftKey;
    return () => { activeDraft.current = null; };
  }, [draftKey]);
  const [division, setDivision] = useState(false);
  const divisionRef = useRef(division);
  divisionRef.current = division;
  const [topicTitle, setTopicTitle] = useState(() => thread ? '' : limitBotGroupTopicTitleEdit(savedDraft?.botGroupTopicTitle ?? ''));
  const [topicComposerOpen, setTopicComposerOpen] = useState(false);
  const topicTitleRef = useRef(topicTitle);
  topicTitleRef.current = topicTitle;
  const topicTitleInputRef = useRef<HTMLInputElement>(null);
  const titleInput = useTopicTitleInput(topicTitleInputRef, topicComposerOpen, topicTitle, next => {
    topicTitleRef.current = next;
    setTopicTitle(next);
  });
  const savedEdit = thread ? undefined : savedDraft?.botGroupEdit;
  const groupAttemptRef = useRef<{ clientId: string; signature: string; enqueueOperationId?: string;
    editSource?: { groupId: string; clientId: string; revision: number } } | null>(
      savedEdit?.source.groupId === groupId
        ? { clientId: savedEdit.clientId, signature: savedEdit.signature, editSource: savedEdit.source,
            enqueueOperationId: savedEdit.enqueueOperationId } : null);
  const [menuOpen, setMenuOpen] = useState(false);
  const textareaRef = useRef<BotGroupTextInput | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const allLabel = t('bots.groupChat.mention.all');
  const threadAllLabels = useMemo(() => [allLabel, ...THREAD_ALL_ALIASES], [allLabel]);
  const textRef = useRef(text);
  textRef.current = text;
  const voice = useBotGroupVoiceInput({
    draftKey, textareaRef, text, disabled: disabled || sending,
    onStart: () => {
      groupMask?.participate();
    },
    maxLength: thread ? BOT_GROUP_MESSAGE_MAX_CHARS : undefined,
    onTooLong: () => toast.warning(t('bots.groupChat.composer.tooLong', { max: BOT_GROUP_MESSAGE_MAX_CHARS })),
    onChange: (value, edit) => {
      textRef.current = value;
      mention.onChange(value, edit);
    },
  });
  const ownsVoiceDraft = voice.ownsDraft;
  const mention = useBotGroupMentionPicker({
    text,
    initialTracked: savedDraft?.botGroupMentions,
    disabled: disabled || sending || voice.isBusy,
    onTextChange: (value) => {
      if (thread && threadAttempt && threadAttempt.text !== formatBotGroupSelectionQuotes(selectionQuotes, value.trim())) setBotGroupThreadReplyAttempt(draftKey, null);
      setText(value);
    },
    members,
    assistantEnabled,
    conversationKind,
    textareaRef,
    allLabels: thread ? threadAllLabels : undefined,
    allowMentionAll,
    allowMentionAllBots,
    mentionContext,
  });
  const openTopicComposer = useCallback((focusTarget: 'title' | 'body' = 'body') => {
    setTopicComposerOpen(true);
    requestAnimationFrame(() => {
      if (focusTarget === 'title' && topicTitleInputRef.current) {
        topicTitleInputRef.current.focus();
      } else {
        textareaRef.current?.focus();
      }
    });
  }, []);
  const mentionMember = (memberId: string): boolean => {
    if (topicMode && !thread) setTopicComposerOpen(true);
    const mentioned = mention.mentionMember(memberId);
    if (mentioned) {
      groupMask?.participate();
    }
    return mentioned;
  };
  const mentionMemberRef = useRef(mentionMember);
  mentionMemberRef.current = mentionMember;
  useImperativeHandle(ref, () => ({
    mentionReplyAuthor: mention.mentionReplyAuthor,
    mentionMember: (memberId: string) => mentionMemberRef.current(memberId),
    focus: () => {
      if (topicMode && !thread) {
        openTopicComposer('body');
        return;
      }
      textareaRef.current?.focus();
    },
  }));
  useEffect(() => {
    if (thread || conversationKind === 'direct') return;
    return registerBotGroupMemberMention(groupId, {
      mentionMember: (memberId) => mentionMemberRef.current(memberId),
      focus: () => {
        if (topicMode) {
          openTopicComposer('body');
          return;
        }
        textareaRef.current?.focus();
      },
    });
  }, [groupId, thread, conversationKind, topicMode, openTopicComposer]);
  const attachmentsRef = useRef(attachmentState.attachments);
  attachmentsRef.current = attachmentState.attachments;
  const activeQuote = topicMode && !thread ? null : quote;
  const activeQuoteView = activeQuote?.view ?? null;
  const quoteRef = useRef(activeQuoteView);
  quoteRef.current = activeQuoteView;
  const quoteView = quote?.view ?? null;
  const focusInputOnMenuCloseRef = useRef(false);
  const sendingRef = useRef(false);
  const stoppingRef = useRef(false);
  const pendingImages = attachmentState.pendingImages;
  const pendingAttachmentCount = attachmentState.pendingFiles?.length ?? pendingImages?.length ?? 0;
  const hasPendingAttachments = pendingAttachmentCount > 0;
  const pendingAttachmentsRef = useRef(hasPendingAttachments);
  pendingAttachmentsRef.current = hasPendingAttachments;
  const inputSnapshot = { text, topicTitle, pluginId: plugin?.pluginId, files: attachmentState.attachments, pendingImages, division, quote: quoteView, selectionQuotes };
  const inputVersion = useRef({ ...inputSnapshot, revision: 0 });
  if (inputVersion.current.topicTitle !== topicTitle || inputVersion.current.text !== text || inputVersion.current.files !== attachmentState.attachments
    || inputVersion.current.pendingImages !== pendingImages || inputVersion.current.pluginId !== plugin?.pluginId
    || inputVersion.current.division !== division || inputVersion.current.quote !== quoteView
    || inputVersion.current.selectionQuotes !== selectionQuotes) {
    inputVersion.current = { ...inputSnapshot, revision: inputVersion.current.revision + 1 };
  }

  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const restoreFailedTextAndQuote = (draft: string, tracked: BotGroupThreadReplyAttempt['tracked'], restoredQuote: BotGroupQuoteView | null) => {
    if (!draft || textRef.current) return;
    mention.setTracked([...tracked]);
    textRef.current = draft;
    restoreDraftText(draft);
    if (quoteRef.current?.messageId !== restoredQuote?.messageId) {
      quoteRef.current = restoredQuote;
      onQuoteChangeRef.current?.(restoredQuote);
    }
  };

  useEffect(() => {
    if (!threadAttempt?.errorKey) return;
    if (!threadAttempt.restored) {
      setPlugin(threadAttempt.plugin);
      restoreFailedTextAndQuote(threadAttempt.draft, threadAttempt.tracked, threadAttempt.quote ?? null);
      updateBotGroupThreadReplyAttempt(draftKey, threadAttempt.clientId, { restored: true });
    }
    setError(t(threadAttempt.errorKey));
  }, [threadAttempt?.clientId, threadAttempt?.errorKey]);

  const activeMembers = useMemo(() => members.filter(isActiveBotGroupMember), [members]);

  const caption = formatBotGroupSelectionQuotes(selectionQuotes, text.trim());
  const tooLong = caption.length > BOT_GROUP_MESSAGE_MAX_CHARS;
  const hasMembers = thread || activeMembers.length > 0;
  const attachmentCount = attachmentState.attachments.length;
  const totalAttachmentCount = attachmentCount + pendingAttachmentCount;
  const previousAttachmentCount = useRef(totalAttachmentCount);
  useEffect(() => {
    if (topicMode && !thread && totalAttachmentCount > previousAttachmentCount.current) setTopicComposerOpen(true);
    previousAttachmentCount.current = totalAttachmentCount;
  }, [totalAttachmentCount, thread, topicMode]);
  const effectiveSlowmodeScope: BotGroupSlowmodeScope = slowmodeScope ?? (topicMode && !thread ? 'topic_post' : 'message');
  const slowmodeCooldown = useBotGroupSlowmodeCooldown({
    groupId,
    scope: effectiveSlowmodeScope,
    intervalSeconds: slowmodeSeconds,
    selfLastSentAt: slowmodeSelfLastSentAt,
  });
  const tooManyAttachments = attachmentCount > BOT_GROUP_ATTACHMENTS_MAX;
  const canSend =
    !disabled && !hasPendingAttachments && !voice.isBusy && !slowmodeCooldown.active && (caption.length > 0 || !!plugin || attachmentCount > 0) && !tooLong && !tooManyAttachments && hasMembers;
  const showStop = !voice.isBusy && !thread && canStop && running && !plugin && caption.length === 0 && attachmentCount === 0 && !hasPendingAttachments;

  useEffect(() => {
    if (activeQuoteView) textareaRef.current?.focus();
  }, [activeQuoteView]);
  const previousSelectionQuoteCount = useRef(0);
  useEffect(() => {
    if (selectionQuotes.length > previousSelectionQuoteCount.current) {
      if (topicMode && !thread) openTopicComposer();
      else textareaRef.current?.focus();
    }
    previousSelectionQuoteCount.current = selectionQuotes.length;
  }, [selectionQuotes.length, topicMode, thread, openTopicComposer]);

  const discardTokenRef = useRef(captureDraftDiscardToken(draftKey));
  const trackedRef = useRef(mention.tracked);
  trackedRef.current = mention.tracked;
  const persistDraft = useRef((value: string, tracked = trackedRef.current) => {
    if (!isDraftDiscardTokenCurrent(discardTokenRef.current)) return;
    const existing = getDraft(draftKey);
    if (!existing && !value && !topicTitleRef.current && !pluginRef.current) return;
    saveDraft(
      draftKey,
      { ...existing, attachments: existing?.attachments ?? [], text: value ? botGroupDraftDoc(value) : null,
        botGroupTopicTitle: thread ? undefined : topicTitleRef.current || undefined,
        botGroupPlugin: pluginRef.current,
        botGroupMentions: value && tracked.length ? tracked : undefined,
        botGroupEdit: groupAttemptRef.current?.editSource
          ? { source: groupAttemptRef.current.editSource, signature: groupAttemptRef.current.signature,
              clientId: groupAttemptRef.current.clientId, enqueueOperationId: groupAttemptRef.current.enqueueOperationId } : undefined },
      { silent: true },
    );
  }).current;
  useEffect(() => {
    if (thread) return;
    const owner = getDataOwnerGeneration();
    const restored = getDraft(draftKey);
    return subscribeDraftContent(draftKey, () => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const saved = getDraft(draftKey);
      if (groupAttemptRef.current?.editSource && !saved?.botGroupEdit) groupAttemptRef.current = null;
      if (restored?.botGroupPlugin && pluginRef.current === restored.botGroupPlugin && !saved?.botGroupPlugin
        && !saved?.text && !saved?.botGroupTopicTitle && textRef.current === botGroupDraftText(restored.text)
        && topicTitleRef.current === (restored.botGroupTopicTitle ?? '')) {
        pluginRef.current = undefined;
        textRef.current = topicTitleRef.current = '';
        setPlugin(undefined);
        setText('');
        setTopicTitle('');
        mention.reset();
      }
    });
  }, [draftKey, thread]);
  useEffect(() => {
    const timer = window.setTimeout(() => persistDraft(text), DRAFT_SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [persistDraft, text, mention.tracked, topicTitle, plugin]);
  useEffect(() => () => persistDraft(textRef.current), [persistDraft]);
  useUnsentWork('draft', Boolean(text.trim() || topicTitle.trim() || plugin));

  useLayoutEffect(() => {
    if (textareaRef.current instanceof HTMLTextAreaElement) fitBotGroupComposerInput(textareaRef.current);
  }, [text, voice.displayText]);
  useRefitBotGroupComposerInputOnResize(textareaRef);

  const explainPeopleOnlyBroadcast = (mentions: BotGroupMention, roster = members) => {
    if (!allowMentionAll || !allowMentionAllBots || !mentions.all || mentions.allBots) return;
    if (mentions.botIds.length) {
      const named = new Set(mentions.botIds);
      if (roster.some(member => member.actorKind !== 'human' && named.has(member.botId))) return;
    }
    toast.info(t('bots.groupChat.mention.peopleOnlyNotice'), { duration: 5000 });
  };

  const dismissSentRejections = () => {
    for (const { id } of attachmentState.rejections) attachmentState.dismissRejection(id);
    for (const { id } of extraRejections ?? []) onDismissExtraRejection?.(id);
  };

  const sendThreadReply = async (outgoingText: string, pluginCard?: BotGroupPluginCard) => {
    if (!canSend || pendingAttachmentsRef.current || sendingRef.current || getBotGroupThreadReplyAttempt(draftKey)?.sending || !sendReply) return;
    const files = attachmentState.attachments;
    const attachmentSignature = botGroupAttachmentSignature(files);
    const previous = getBotGroupThreadReplyAttempt(draftKey);
    const pluginSignature = botGroupPluginCardSignature(pluginCard);
    const retry = previous && previous.text === outgoingText && previous.pluginSignature === pluginSignature
      && previous.quoteMessageId === quoteView?.messageId
      && previous.attachmentSignature === attachmentSignature
      && sameBotGroupMentions(mention.resolve(text, previous.roster), previous.mentions) ? previous : null;
    const [ambiguousName] = mention.ambiguous(text, retry?.roster);
    if (ambiguousName) { setError(t('bots.groupChat.errors.mentionAmbiguous', { name: ambiguousName })); return; }
    groupMask?.participate();
    const attempt: BotGroupThreadReplyAttempt =
      retry ?? {
            text: outgoingText, draft: text, clientId: crypto.randomUUID(), attachmentSignature, files,
            quoteMessageId: quoteView?.messageId, quote: quoteView,
            plugin, pluginSignature,
            mentions: mention.resolve(text), roster: members, tracked: mention.tracked, sending: true,
          };
    setBotGroupThreadReplyAttempt(draftKey, { ...attempt, sending: true, errorKey: undefined, restored: false });
    const draft = text;
    const mentions = attempt.mentions;
    const tracked = mention.tracked;
    sendingRef.current = true;
    setSending(true);
    setError('');
    textRef.current = '';
    setText('');
    mention.reset();
    const owner = getDataOwnerGeneration();
    const releaseInlineImages = holdDraftInlineImages(draftKey);
    const fail = (errorKey: string) => {
      onSendSettled?.(attempt.clientId, { ok: false });
      const restoredQuote = attempt.quote ?? null;
      const shouldSave = Boolean(draft) && (!mountedRef.current || !textRef.current);
      if (mountedRef.current) {
        restoreFailedTextAndQuote(draft, tracked, restoredQuote);
        setError(t(errorKey));
      }
      if (shouldSave) {
        const saved = getDraft(draftKey);
        if (!botGroupDraftText(saved?.text)) saveDraft(draftKey, {
          ...saved, text: botGroupDraftDoc(draft), attachments: saved?.attachments ?? [...files],
          botGroupMentions: tracked.length ? tracked : undefined,
          botGroupQuote: restoredQuote ?? undefined,
        });
      }
      updateBotGroupThreadReplyAttempt(draftKey, attempt.clientId, { errorKey, ...(mountedRef.current ? { restored: true } : {}) });
    };
    try {
      const prepared = attempt.prepared ?? (files.length
        ? await prepareBotGroupAttachmentsForSend(files, attachmentScope) : []);
      if (!isDataOwnerGenerationCurrent(owner) || !isDraftDiscardTokenCurrent(discardTokenRef.current)) return;
      updateBotGroupThreadReplyAttempt(draftKey, attempt.clientId, { prepared });
      onSendStart?.({ clientId: attempt.clientId, text: attempt.text, mentions, pluginCard,
        attachments: prepared.map(botGroupAttachmentPreview), quote: quoteView });
      explainPeopleOnlyBroadcast(mentions, attempt.roster);
      const result = await sendReply({ text: attempt.text, clientId: attempt.clientId, mentions,
        ...(pluginCard ? { pluginCard } : {}),
        ...(quoteView ? { quote: { messageId: quoteView.messageId } } : {}),
        ...(prepared.length ? { attachments: toBotGroupAttachmentInputs(prepared) } : {}),
      });
      if (!isDataOwnerGenerationCurrent(owner) || !isDraftDiscardTokenCurrent(discardTokenRef.current)) return;
      if (!result.ok) {
        if (result.errorCode === 'SLOWMODE_LIMITED') {
          const retryAt = result.retryAt ?? (result.retryAfterMs ? Date.now() + result.retryAfterMs : Date.now() + 5_000);
          recordBotGroupSlowmodeLimit(groupId, result.slowmodeScope ?? 'message', retryAt);
        }
        fail(chatErrorKey(result.errorCode));
        return;
      }
      pluginRef.current = undefined;
      setPlugin(undefined);
      recordBotGroupSlowmodeSent(groupId, 'message');
      const sentFiles = new Map(files.map(file => [file.id, file]));
      const keepFile = (file: AttachedFile) => {
        const sent = sentFiles.get(file.id);
        return !sent || !areAttachedFileSnapshotsEqual(file, sent);
      };
      const remaining = attachmentsRef.current.filter(keepFile);
      attachmentState.clearFiles({ keepPending: true, keepRejections: true });
      if (remaining.length) attachmentState.restoreFiles(remaining);
      dismissSentRejections();
      const saved = getDraft(draftKey);
      if (saved && isDraftDiscardTokenCurrent(discardTokenRef.current)) {
        saveDraft(draftKey, { ...saved,
          ...(saved.botGroupPlugin?.pluginId === plugin?.pluginId ? { botGroupPlugin: undefined } : {}),
          ...(botGroupDraftText(saved.text) === draft ? { text: null, botGroupMentions: undefined } : {}),
          attachments: saved.attachments.filter(keepFile) });
      }
      if (quoteView) onQuoteAccepted?.(quoteView);
      removeSelectionQuotes(selectionQuotes);
      setBotGroupThreadReplyAttempt(draftKey, null);
      onSendSettled?.(attempt.clientId, { ok: true, messageId: result.messageId });
      onSent?.();
    } catch (error) {
      if (isDataOwnerGenerationCurrent(owner) && isDraftDiscardTokenCurrent(discardTokenRef.current)) fail(
        isAnnotationBurnInError(error)
          ? 'chat.media.annotateBurnFailedNotSent'
          : error instanceof BotGroupAttachmentPrepareError
            ? 'bots.groupChat.composer.attachmentsFailed'
            : 'bots.groupChat.server.requestFailed',
      );
    } finally {
      releaseInlineImages();
      updateBotGroupThreadReplyAttempt(draftKey, attempt.clientId, { sending: false });
      sendingRef.current = false;
      setSending(false);
    }
  };

  const restoreAttachmentsRef = useRef(attachmentState.restoreFiles);
  restoreAttachmentsRef.current = attachmentState.restoreFiles;
  const tRef = useRef(t);
  tRef.current = t;
  const onQuoteChangeRef = useRef(onQuoteChange);
  onQuoteChangeRef.current = onQuoteChange;
  useEffect(
    () => thread ? undefined :
      registerBotGroupComposer(groupId, {
        prepareRestore: () => {
          if (ownsVoiceDraft() || textRef.current || topicTitleRef.current || inputVersion.current.pluginId || attachmentsRef.current.length > 0 || pendingAttachmentsRef.current || divisionRef.current || quoteRef.current || selectionQuotesRef.current.length > 0) return null;
          const revision = inputVersion.current.revision;
          return () => !ownsVoiceDraft() && revision === inputVersion.current.revision && !textRef.current && !topicTitleRef.current
            && attachmentsRef.current.length === 0 && !pendingAttachmentsRef.current && !divisionRef.current && !quoteRef.current && selectionQuotesRef.current.length === 0;
        },
        restore: (entry) => {
          if (ownsVoiceDraft() || textRef.current || topicTitleRef.current || inputVersion.current.pluginId || attachmentsRef.current.length > 0 || pendingAttachmentsRef.current || divisionRef.current || quoteRef.current || selectionQuotesRef.current.length > 0) return false;
          groupAttemptRef.current = { clientId: entry.input.clientId, signature: entry.signature,
            ...(entry.editHold ? { editSource: { groupId: entry.input.groupId, clientId: entry.input.clientId,
              revision: entry.editHold.revision } } : {}) };
          const card = entry.input.pluginCard;
          if (card) {
            const organization = card.data.scope === 'organization';
            pluginRef.current = { pluginId: card.data.pluginId, organization,
              name: organization ? tRef.current('bots.groupChat.composer.organizationPlugins') : card.fallback.replace(/^\[[^\]]+\] /, '') };
            setPlugin(pluginRef.current);
          }
          textRef.current = entry.draft;
          restoreDraftText(entry.draft);
          mention.setTracked([...entry.tracked]);
          const restoredDivision = entry.input.division === true;
          divisionRef.current = restoredDivision;
          if (restoredDivision) setDivision(true);
          if (entry.input.title) {
            topicTitleRef.current = entry.input.title;
            setTopicTitle(entry.input.title);
          }
          if (topicMode && !thread) setTopicComposerOpen(true);
          if (!topicMode && entry.quote && !quoteRef.current) {
            quoteRef.current = entry.quote;
            onQuoteChangeRef.current?.(entry.quote);
          }
          if (entry.selectionQuotes?.length) setSelectionQuotes(entry.selectionQuotes);
          if (entry.files.length > 0) attachmentsRef.current = restoreAttachmentsRef.current(entry.files);
          persistDraft(entry.draft, [...entry.tracked]);
          return true;
        },
        notifyFailed: (errorKey) => toast.error(tRef.current(errorKey)),
      }),
    [groupId, thread, topicMode, ownsVoiceDraft, restoreDraftText],
  );

  const send = async () => {
    const sentQuote = quoteRef.current;
    if (plugin?.organization) {
      if (!canSend || sendingRef.current) return;
      const owner = getDataOwnerGeneration();
      const revision = inputVersion.current.revision;
      sendingRef.current = true;
      setSending(true);
      setError('');
      try {
        await readOrganizationPlugin(plugin.pluginId);
        if (activeDraft.current !== draftKey || !isDataOwnerGenerationCurrent(owner)
          || !isDraftDiscardTokenCurrent(discardTokenRef.current) || revision !== inputVersion.current.revision) return;
      } catch {
        setError(t('bots.groupChat.composer.sendFailed'));
        return;
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    }
    const pluginCard = plugin ? buildBotGroupPluginCard(plugin.pluginId, plugin.organization ? 'organization' : 'public',
      plugin.name, t(plugin.organization ? 'bots.groupChat.composer.organizationPlugins' : 'settings.tabs.ghosts')) : undefined;
    const outgoingText = caption;
    if (outgoingText.length > BOT_GROUP_MESSAGE_MAX_CHARS) return;
    if (thread) { void sendThreadReply(outgoingText, pluginCard); return; }
    if (!canSend || pendingAttachmentsRef.current || sendingRef.current || textRef.current !== text || attachmentsRef.current !== attachmentState.attachments) return;
    if (!botGroupApi()) {
      toast.error(t('bots.groupChat.composer.sendFailed'));
      return;
    }
    const [ambiguousName] = mention.ambiguous(text);
    if (ambiguousName) {
      toast.error(t('bots.groupChat.errors.mentionAmbiguous', { name: ambiguousName }));
      return;
    }
    groupMask?.participate();
    const files: readonly AttachedFile[] = attachmentState.attachments;
    const mentions = mention.resolve(text);
    const tracked = mention.tracked;
    const sentTitle = topicMode && !thread ? normalizeBotGroupTopicTitle(topicTitleRef.current) : null;
    const fields = {
      groupId,
      ...(conversationKind ? { conversationKind } : {}),
      text: outgoingText,
      ...(pluginCard ? { pluginCard } : {}),
      ...(sentTitle ? { title: sentTitle } : {}),
      mentions,
      ...(!topicMode && division ? { division: true } : {}),
      ...(!topicMode && sentQuote ? { quote: { messageId: sentQuote.messageId } } : {}),
    };
    const signature = botGroupSendSignature({ ...fields, clientId: '' }, botGroupAttachmentSignature(files));
    const previous = groupAttemptRef.current;
    const clientId = previous?.signature === signature ? previous.clientId : crypto.randomUUID();
    const attempt = { clientId, signature,
      enqueueOperationId: previous?.signature === signature && previous.enqueueOperationId ? previous.enqueueOperationId : crypto.randomUUID(),
      ...(previous?.editSource ? { editSource: previous.editSource } : {}) };
    groupAttemptRef.current = attempt;
    const owner = getDataOwnerGeneration();
    const revision = inputVersion.current.revision;
    sendingRef.current = true; setSending(true);
    try { const saved = enqueueBotGroupSend({
      input: { ...fields, clientId },
      signature,
      draft: text,
      tracked,
      quote: sentQuote,
      ...(selectionQuotes.length ? { selectionQuotes } : {}),
      files,
      attachmentScope,
      slowmodeScope: effectiveSlowmodeScope,
      enqueueOperationId: attempt.enqueueOperationId,
      ...(attempt.editSource ? { editSource: attempt.editSource } : {}),
    });
      if (botGroupApi()?.botGroupOutboxCommand || botGroupApi()?.botGroupOutbox) await saved;
      else void saved.catch(() => undefined);
    } catch {
      toast.error(t('bots.groupChat.composer.sendFailed'));
      return;
    } finally { sendingRef.current = false; setSending(false); }
    if (sentQuote) {
      if (quoteRef.current === sentQuote) quoteRef.current = null;
      onQuoteAccepted?.(sentQuote);
    }
    removeSelectionQuotes(selectionQuotes);
    if (groupAttemptRef.current === attempt) groupAttemptRef.current = null;
    if (attempt.editSource && isDataOwnerGenerationCurrent(owner)
      && isDraftDiscardTokenCurrent(discardTokenRef.current)) {
      const saved = getDraft(draftKey);
      const source = saved?.botGroupEdit?.source;
      if (saved && source?.groupId === attempt.editSource.groupId
        && source.clientId === attempt.editSource.clientId && source.revision === attempt.editSource.revision) {
        saveDraft(draftKey, { ...saved, botGroupEdit: undefined }, { silent: true });
      }
    }
    if (!isDataOwnerGenerationCurrent(owner) || !isDraftDiscardTokenCurrent(discardTokenRef.current)
      || inputVersion.current.revision !== revision) return;
    if (plugin && activeDraft.current !== draftKey) {
      const saved = getDraft(draftKey);
      if (!saved || saved.botGroupPlugin !== pluginRef.current || botGroupDraftText(saved.text) !== text
        || (saved.botGroupTopicTitle ?? '') !== topicTitle) return;
    }
    pluginRef.current = undefined;
    setPlugin(undefined);
    if (!fields.division) explainPeopleOnlyBroadcast(mentions);
    textRef.current = '';
    setText('');
    mention.reset();
    setDivision(false);
    divisionRef.current = false;
    setTopicTitle('');
    setTopicComposerOpen(false);
    topicTitleRef.current = '';
    if (plugin) persistDraft('', []);
    if (sentQuote && !onQuoteAccepted) onQuoteChange?.(null);
    if (files.length > 0) {
      attachmentState.clearFiles({ keepRejections: true });
      attachmentsRef.current = [];
    }
    dismissSentRejections();
    onSending?.();
  };

  const addDraftAttachments = (files: File[], clipboardImages: File[] = []) => {
    if (files.length === 0 && clipboardImages.length === 0) return false;
    onClearExtraRejections?.();
    for (const image of clipboardImages) void attachmentState.addClipboardImage(image);
    if (files.length > 0) void attachmentState.addFiles(files);
    return true;
  };

  const handlePaste = (event: ClipboardEvent<HTMLElement>) => {
    if (disabled || sendingRef.current) return;
    const items = event.clipboardData?.items;

    const filesWithPath: File[] = [];
    const clipboardImages: File[] = [];
    for (const item of Array.from(items ?? [])) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (!file) continue;
      if (item.webkitGetAsEntry?.()?.isDirectory) continue;
      if (filePathOf(file)) {
        filesWithPath.push(file);
      } else if (item.type.startsWith('image/')) {
        clipboardImages.push(file);
      }
    }
    if (addDraftAttachments(filesWithPath, clipboardImages)) { event.preventDefault(); return; }
    if (sending || voice.isBusy || richText) return;
    const pasted = event.clipboardData.getData('text/plain');
    const start = textareaRef.current?.selectionStart ?? text.length;
    const end = textareaRef.current?.selectionEnd ?? start;
    const folds = isLongPasteText(pasted);
    const next = text.slice(0, start) + pasted + text.slice(end);
    const measured = folds ? next.length : pasted.replace(/\r\n?/g, '\n').length + next.length - pasted.length;
    const overLimit = thread && measured > BOT_GROUP_MESSAGE_MAX_CHARS;
    if (overLimit) toast.warning(t('bots.groupChat.composer.tooLong', { max: BOT_GROUP_MESSAGE_MAX_CHARS }));
    if (folds) {
      event.preventDefault();
      if (overLimit) return;
      setInput(current => ({
        ...current,
        richText: true,
        initialPaste: { before: text.slice(0, start), text: pasted, selected: text.slice(start, end), after: text.slice(end) },
      }));
      mention.onChange(next, { start, end, caret: start + pasted.length });
      groupMask?.participate();
    }
  };

  const stop = async () => {
    if (stoppingRef.current) return;
    const api = botGroupApi();
    if (!api) return;
    stoppingRef.current = true;
    setStopSending(true);
    try {
      const result = await api.stopBotGroupRound(groupId);
      if (!result.ok) toast.error(t(botGroupErrorKey(result.errorCode, 'bots.groupChat.composer.stopFailed')));
    } catch {
      toast.error(t('bots.groupChat.composer.stopFailed'));
    } finally {
      stoppingRef.current = false;
      setStopSending(false);
    }
  };

  const slowmodeHint = slowmodeCooldown.active
    ? t(effectiveSlowmodeScope === 'topic_post' ? 'bots.groupChat.composer.slowmodeTopicCooldown' : 'bots.groupChat.composer.slowmodeCooldown', {
        duration: formatBotGroupSlowmodeDuration(slowmodeCooldown.remainingSeconds, t),
      })
    : slowmodeSeconds > 0
      ? t(effectiveSlowmodeScope === 'topic_post' ? 'bots.groupChat.composer.slowmodeTopicActive' : 'bots.groupChat.composer.slowmodeActive', {
          duration: formatBotGroupSlowmodeDuration(slowmodeSeconds, t),
        })
      : null;
  const hint = !hasMembers
    ? t('bots.groupChat.composer.noMembers')
    : tooLong
      ? t('bots.groupChat.composer.tooLong', { max: BOT_GROUP_MESSAGE_MAX_CHARS })
      : tooManyAttachments
        ? t('bots.groupChat.composer.tooManyAttachments', { max: BOT_GROUP_ATTACHMENTS_MAX })
        : slowmodeHint;
  const actionLabel = showStop
    ? t('bots.groupChat.composer.stop')
    : thread ? t('bots.groupChat.server.sendReply') : t('bots.send');
  const moreLabel = t('bots.groupChat.composer.more');
  const removeDivisionLabel = t('bots.groupChat.composer.removeDivision');
  const placeholder = thread
    ? t('bots.groupChat.server.replyPlaceholder')
    : !hasMembers
    ? t('bots.groupChat.composer.noMembers')
    : topicMode
      ? t('bots.groupChat.composer.topicPlaceholder')
    : division
      ? t(divisionSteps ? 'bots.groupChat.composer.placeholderDivisionSteps' : 'bots.groupChat.composer.placeholderDivision')
      : planState?.kind === 'proposed'
        ? t('bots.groupChat.composer.placeholderPlanProposed')
        : planState?.kind === 'running' && planState.botName
          ? t(planState.talk ? 'bots.groupChat.composer.placeholderQueueRunning' : 'bots.groupChat.composer.placeholderPlanRunning', { name: planState.botName })
          : planState?.kind === 'waiting' && planState.stepDone && planState.botName
            ? t('bots.groupChat.composer.placeholderPlanWaiting', { name: planState.botName })
            : t('bots.groupChat.composer.placeholder');

  const noop = () => undefined;

  const handleInputKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isComposingKey(event) || mention.composingRef.current) return;
    if (isVoiceInputShortcutMatch(event.nativeEvent, getVoiceInputSettings().shortcut)) {
      event.preventDefault();
      return;
    }
    if (voice.isBusy) {
      if (event.key === 'Escape') {
        if (hasOpenLightboxLayer()) return;
        event.preventDefault();
        event.stopPropagation();
        void voice.cancel();
      } else if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        if (voice.isListening) void voice.stop();
      }
      return;
    }
    if (mention.onKeyDown(event)) return;
    if (event.key === 'Escape' && activeQuote && onQuoteChange) {
      event.preventDefault();
      onQuoteChange(null);
      return;
    }
    const isMultiline =
      event.key === 'Enter' &&
      sendShortcutPreference === 'smart' &&
      (textareaRef.current?.isMultiline
        ? textareaRef.current.isMultiline()
        : isMultilineComposerText(voice.displayText));
    const enterIntent = resolveComposerEnterIntent(event.nativeEvent, sendShortcutPreference, {
      turnRunning: false,
      platform: window.electronAPI?.platform,
      multiline: isMultiline,
    });
    if (enterIntent === 'ignore') {
      event.preventDefault();
      return;
    }
    if (enterIntent === 'queue') {
      event.preventDefault();
      void send();
      return;
    }
    if (
      !richText &&
      !sending &&
      !voice.isBusy &&
      textareaRef.current instanceof HTMLTextAreaElement &&
      !textareaRef.current.readOnly &&
      !textareaRef.current.disabled
    ) {
      const el = textareaRef.current;
      const selStart = el.selectionStart;
      const selEnd = el.selectionEnd;
      if (selStart !== null && selEnd !== null) {
        const isPlainNewlineKey =
          event.key === 'Enter' &&
          !event.metaKey &&
          !event.ctrlKey &&
          (enterIntent === 'native' || event.shiftKey || event.altKey);
        if (isPlainNewlineKey) {
          const edit = computeTextareaContinuation(el.value, selStart, selEnd);
          if (edit && (!thread || edit.value.length <= BOT_GROUP_MESSAGE_MAX_CHARS)) {
            event.preventDefault();
            mention.onChange(edit.value);
            groupMask?.participate();
            requestAnimationFrame(() => {
              if (textareaRef.current === el) el.setSelectionRange(edit.caret, edit.caret);
            });
            return;
          }
        }
        if (event.key === 'Backspace' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
          const edit = computeTextareaBackspace(el.value, selStart, selEnd);
          if (edit) {
            event.preventDefault();
            mention.onChange(edit.value);
            groupMask?.participate();
            requestAnimationFrame(() => {
              if (textareaRef.current === el) el.setSelectionRange(edit.caret, edit.caret);
            });
            return;
          }
        }
      }
    }
    if (event.key === 'Backspace' && division && !text) {
      event.preventDefault();
      setDivision(false);
    }
  };

  if (topicMode && !thread && !canPostTopic) {
    return (
      <div data-bot-group-composer className={BOT_GROUP_COMPOSER_DOCK}>
        <div className={BOT_GROUP_COMPOSER_COLUMN}>
          <p role="status" className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3 text-center text-13 text-[var(--text-secondary)]">
            {t('bots.groupChat.composer.topicPostManagersOnly')}
          </p>
        </div>
      </div>
    );
  }

  const rejectionStrip =
    attachmentState.rejections.length > 0 || (extraRejections?.length ?? 0) > 0 ? (
      <div className="pointer-events-none absolute bottom-full left-0 right-0 z-page-float mb-2 flex flex-col items-center gap-1 px-3">
        <AttachmentRejectionStrip
          rejections={
            extraRejections?.length
              ? [...attachmentState.rejections, ...extraRejections]
              : attachmentState.rejections
          }
          onDismiss={(id) => {
            if (extraRejections?.some((item) => item.id === id)) {
              onDismissExtraRejection?.(id);
              return;
            }
            attachmentState.dismissRejection(id);
          }}
        />
      </div>
    ) : null;

  const topicComposerExpanded = !topicMode || thread || topicComposerOpen;
  if (!topicComposerExpanded) {
    return (
      <div data-bot-group-composer className={BOT_GROUP_COMPOSER_DOCK}>
        <div className={cn(BOT_GROUP_COMPOSER_COLUMN, 'relative flex items-center justify-start gap-3')}>
          {rejectionStrip}
          <button
            type="button"
            data-testid="bot-group-new-topic-button"
            disabled={disabled}
            onClick={() => openTopicComposer('body')}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent-cta-bg)] px-4 text-13 font-medium text-[var(--surface-on-card)] transition-colors hover:bg-[var(--accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-50"
          >
            <Plus size={15} strokeWidth={2.2} aria-hidden />
            <span>{t('bots.groupChat.composer.newTopic')}</span>
          </button>
          {slowmodeHint ? (
            <span data-testid="bot-group-slowmode-hint" className="min-w-0 truncate text-12 tabular-nums text-[var(--text-tertiary)]" aria-live="polite">
              {slowmodeHint}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div data-bot-group-composer className={cn(BOT_GROUP_COMPOSER_DOCK, thread && 'px-4')}
      onCompositionStartCapture={event => {
        if (event.target === botGroupInputElement(textareaRef.current)) mention.composingRef.current = true;
      }}
      onCompositionEndCapture={event => {
        if (event.target === botGroupInputElement(textareaRef.current)) {
          mention.composingRef.current = false;
          if (
            !richText &&
            !sending &&
            !voice.isBusy &&
            !mention.list &&
            textareaRef.current instanceof HTMLTextAreaElement
          ) {
            const el = textareaRef.current;
            if (!el.readOnly && !el.disabled && document.activeElement === el && botGroupListDoc(el.value)) {
              setInput(current => ({
                ...current,
                richText: true,
                initialListSelection: { start: el.selectionStart, end: el.selectionEnd },
              }));
            }
          }
        }
      }}>
      <div className={cn(BOT_GROUP_COMPOSER_COLUMN, thread && 'max-w-none')}>
        {error ? <ErrorNotice role="alert" className="mb-2" message={error} onDismiss={() => setError('')} /> : null}
        <FieldVoiceInputNotice
          {...voice.noticeProps}
          className="mb-2"
        />
        {rejectionStrip}
        {aboveCard}
        {mention.list}
        <div ref={registerPetField} className="relative w-full">
          <ComposerCard className={cn(COMPOSER_CONTENT_CLASS, 'gap-2')}>
          {dragOver ? (
            <div
              data-testid="bot-group-drop-hint"
              className="pointer-events-none absolute inset-0 z-raised rounded-xl"
              style={{
                backgroundColor: 'var(--drop-overlay-bg)',
                border: '2px dashed var(--drop-overlay-border)',
              }}
            />
          ) : null}
          {division ? (
            <div className="flex">
              <span
                data-testid="bot-group-division-tag"
                className="inline-flex h-6 select-none items-center gap-1 rounded-full bg-[var(--surface-chip)] pl-2 pr-0.5 text-12 font-medium text-[var(--text-primary)]"
              >
                <Users size={12} aria-hidden className="text-[var(--text-secondary)]" />
                {t('bots.groupChat.composer.divisionTag')}
                <Tip text={removeDivisionLabel}>
                  <button
                    type="button"
                    aria-label={removeDivisionLabel}
                    onClick={() => {
                      setDivision(false);
                      textareaRef.current?.focus();
                    }}
                    className="flex h-5 w-5 items-center justify-center rounded-full text-[var(--text-tertiary)] outline-none transition-colors hover:bg-[var(--button-primary-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    <X size={12} />
                  </button>
                </Tip>
              </span>
            </div>
          ) : null}
          {activeQuote && onQuoteChange ? (
            <BotGroupQuotePreview
              display={activeQuote.display}
              onRemove={() => {
                onQuoteChange(null);
                textareaRef.current?.focus();
              }}
            />
          ) : null}
          {selectionQuotes.length ? (
            <BotGroupSelectionQuoteChips
              quotes={selectionQuotes}
              disabled={sending}
              onRemove={quote => {
                removeSelectionQuotes([quote]);
                textareaRef.current?.focus();
              }}
            />
          ) : null}
          {topicMode && !thread ? (
            <div className="flex items-center gap-2 border-b border-[var(--border-default)] pb-2">
              <input
                ref={topicTitleInputRef}
                type="text"
                data-testid="bot-group-topic-title-input"
                {...titleInput}
                disabled={disabled || sending}
                placeholder={t('bots.groupChat.composer.topicTitlePlaceholder')}
                aria-label={t('bots.groupChat.composer.topicTitleLabel')}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !isComposingKey(event)) {
                    event.preventDefault();
                    textareaRef.current?.focus();
                  }
                }}
                onChange={event => titleInput.onChange(event.currentTarget.value)}
                className="min-w-0 flex-1 bg-transparent text-15 font-medium text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] outline-none"
              />
              <button
                type="button"
                data-testid="bot-group-topic-composer-close"
                aria-label={t('bots.groupChat.composer.closeNewTopic')}
                disabled={disabled || sending}
                onClick={() => setTopicComposerOpen(false)}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <X size={13} aria-hidden />
              </button>
            </div>
          ) : null}
          {pickerOpen && <GroupPluginPicker onClose={() => setPickerOpen(false)} onPick={item => {
            if (threadAttempt) setBotGroupThreadReplyAttempt(draftKey, null);
            setPlugin({ pluginId: item.pluginId, name: item.name, organization: item.scope === 'organization' });
            setPickerOpen(false);
            requestAnimationFrame(() => textareaRef.current?.focus());
          }} />}
          {plugin && <div className="mb-2 flex w-fit max-w-full items-center gap-2 rounded-lg bg-[var(--surface-chip)] px-2 py-1 text-13">
            <Puzzle size={16} className="shrink-0" aria-hidden /><span className="truncate">{plugin.name}</span>
            <button type="button" disabled={sending} className="rounded p-1 hover:bg-[var(--surface-hover)]" aria-label={t('bots.groupChat.composer.removePlugin')}
              onClick={() => {
                if (threadAttempt) setBotGroupThreadReplyAttempt(draftKey, null);
                setPlugin(undefined);
              }}><X size={14} /></button>
          </div>}
          {attachmentCount > 0 || hasPendingAttachments ? (
            <ThumbnailStrip
              attachments={attachmentState.attachments}
              pendingImages={pendingImages}
              onRemove={sending ? noop : (id) => { attachmentState.removeFile(id); }}
              onUpdate={sending ? noop : (id, update) => { attachmentState.updateFile(id, update); }}
            />
          ) : null}
          {richText ? <BotGroupTextEditor value={voice.displayText} initialPaste={initialPaste}
            initialListSelection={initialListSelection} inputRef={textareaRef}
            disabled={disabled} readOnly={sending || voice.isBusy} foldRestoredValue={foldRestoredValue && voice.displayText === text}
            label={thread ? t('bots.groupChat.server.replyPlaceholder') : t('bots.groupChat.composer.label')}
            placeholder={placeholder} maxLength={thread ? BOT_GROUP_MESSAGE_MAX_CHARS : undefined}
            onChange={(value, edit) => { mention.onChange(value, edit); groupMask?.participate(); }}
            onKeyDown={handleInputKeyDown} onPaste={handlePaste}
            onPasteTooLong={() => toast.warning(t('bots.groupChat.composer.tooLong', { max: BOT_GROUP_MESSAGE_MAX_CHARS }))}
            onFocus={mention.textareaProps.onFocus} onBlur={mention.textareaProps.onBlur} onSelect={mention.textareaProps.onSelect}
            ariaProps={{ 'aria-autocomplete': mention.textareaProps['aria-autocomplete'],
              'aria-controls': mention.textareaProps['aria-controls'], 'aria-activedescendant': mention.textareaProps['aria-activedescendant'] }}
          /> : <textarea
            ref={element => { textareaRef.current = element; }}
            value={voice.displayText}
            rows={1}
            disabled={disabled}
            aria-label={thread ? t('bots.groupChat.server.replyPlaceholder') : t('bots.groupChat.composer.label')}
            maxLength={thread ? BOT_GROUP_MESSAGE_MAX_CHARS : undefined}
            {...mention.textareaProps}
            readOnly={sending || voice.isBusy}
            placeholder={placeholder}
            onChange={event => {
              const { value, selectionStart, selectionEnd } = event.currentTarget;
              mention.onChange(value);
              if (!mention.composingRef.current && !voice.isBusy && botGroupListDoc(value)) {
                setInput(current => ({
                  ...current, richText: true,
                  initialListSelection: { start: selectionStart, end: selectionEnd },
                }));
              }
              groupMask?.participate();
            }}
            onPaste={handlePaste}
            onKeyDown={handleInputKeyDown}
            className={BOT_GROUP_COMPOSER_INPUT}
          />}
          <div className={BOT_GROUP_COMPOSER_FOOTER}>
            <div className={BOT_GROUP_COMPOSER_FOOTER_START}>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                disabled={disabled || sending}
                className="hidden"
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = '';
                  addDraftAttachments(files);
                }}
              />
              <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <Tip text={moreLabel}>
                    <button
                      type="button"
                      aria-label={moreLabel}
                      disabled={disabled || sending}
                      className={cn(
                        'flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                        menuOpen && 'bg-[var(--surface-chip)] text-[var(--text-primary)]',
                      )}
                    >
                      <Plus size={16} />
                    </button>
                  </Tip>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  side="top"
                  align="start"
                  sideOffset={8}
                  className="w-72"
                  onCloseAutoFocus={(event) => {
                    if (!focusInputOnMenuCloseRef.current) return;
                    focusInputOnMenuCloseRef.current = false;
                    event.preventDefault();
                    textareaRef.current?.focus();
                  }}
                >
                  <DropdownMenuItem
                    className={cn(MENU_ITEM_CLASS, 'gap-2.5')}
                    onSelect={() => {
                      focusInputOnMenuCloseRef.current = true;
                      fileInputRef.current?.click();
                    }}
                  >
                    <Paperclip size={16} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
                    <span className="min-w-0 truncate">
                      {t('extraDirs.addFiles')}
                    </span>
                  </DropdownMenuItem>
                  {conversationKind !== 'direct' && <DropdownMenuItem className={cn(MENU_ITEM_CLASS, 'gap-2.5')} onSelect={() => setPickerOpen(true)}>
                    <Puzzle size={16} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
                    {t('bots.groupChat.composer.sendPlugin')}
                  </DropdownMenuItem>}
                </DropdownMenuContent>
              </DropdownMenu>
              {footerStart?.(sending)}
              {groupMask && !thread && conversationKind !== 'direct' && <GroupMaskIndicator groupId={groupId} onTakeOver={() => textareaRef.current?.focus()} />}
              <span data-testid={slowmodeHint && hint === slowmodeHint ? 'bot-group-slowmode-hint' : undefined} className="min-w-0 truncate text-12 tabular-nums text-[var(--text-tertiary)]" aria-live="polite">
                {hint}
              </span>
            </div>
            <span className="inline-flex items-center gap-1 rounded-full" onMouseDown={keepBotGroupComposerInputFocus(textareaRef)}>
              <VoiceInputButton
                samplesRef={voice.samplesRef}
                state={voice.state}
                disabled={disabled || sending}
                shortcutLabel={voice.shortcutLabel}
                emptyComposer={!voice.displayText.trim()}
                onStart={() => {
                  textareaRef.current?.focus();
                  return voice.start();
                }}
                onStop={() => {
                  void voice.stop();
                }}
              />
              <Tip text={actionLabel}>
                <SendButton
                  disabled={showStop ? stopping : sending || !canSend}
                  isStreaming={showStop}
                  ariaLabel={actionLabel}
                  onClick={() => void (showStop ? stop() : send())}
                />
              </Tip>
            </span>
          </div>
          </ComposerCard>
        </div>
      </div>
    </div>
  );
}
