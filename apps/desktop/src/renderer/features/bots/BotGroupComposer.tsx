/**
 * 群聊输入框：长粘贴复用伙伴对话的文本标签；发送正文仍为纯文本。
 * 发送快捷键沿用聊天设置，Shift+Enter 换行，IME 组合中不发送
 * （DESIGN.md §14.3）。输入 `@` 弹出点名候选（useBotGroupMentionPicker，主群与话题回复同一套）。
 *
 * 发送时以正文重新解析点名（见 botGroupMentions.ts），clientId 作为幂等键：同一段
 * 文字发送失败后重发沿用同一个 clientId，main 会返回第一次写入的那条消息。一轮进行
 * 中输入框为空时，发送按钮变成停止；有文字时照常发送——插话本身就会作废当前一轮
 * （docs/product-rules/bot-group-chat.md §4.4）。
 *
 * 只有旧版发件箱的失败消息可能带分工标签，恢复草稿时保留原请求。
 *
 * 「引用回复」（§10）：页面持有当前群的待发引用，输入框上方显示紧凑的引用块，× 或 Esc
 * 只取消引用、不动正文。引用随发送一起交给 main（只带消息 id，摘要由 main 从服务器读），
 * 也是幂等键的一部分；发送失败时与正文一同放回，原消息已不可用时只放回正文。
 *
 * 附件（§3.1）与普通聊天同一套：托盘状态来自页面持有的 `useAttachments`（整页拖入也能
 * 加），缩略图与拒收提示复用 ComposerAttachments；「+」→「添加文件、图片或视频…」、粘贴
 * 文件或截图都进托盘。有附件时可以不写字。发送即交给群聊发件箱，托盘马上空出；发件箱
 * 负责标注烧录、顺序提交、失败后的原样恢复和重试。
 *
 * 草稿随群持久（与普通任务一样存进 composerDraftStore，附件已经在同一个键下）：切走再回来、
 * 分享选择时输入框暂时卸载，文字都还在；群被删除时随草稿一起丢弃。
 *
 * 主群的乐观发送由 botGroupOutbox 统一管理；话题仍用 `onSendStart` / `onSendSettled`
 * 把本地副本与回执交给话题时间线。
 *
 * 话题模式（`mode="thread"`）：同一个输入框用于话题回复，「+」只提供附件（不能安排分工），
 * 没有引用回复，发送键是「发送回复」，失败原因写在输入框上方；文字、附件与按当次成员
 * 解析出的点名目标都不变时，重发沿用同一个 clientId、烧录附件和点名。
 */
import {
  lazy,
  Suspense,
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
import { Paperclip, Plus, Users, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AttachmentRejectionStrip, ThumbnailStrip } from '@/components/new-chat/ComposerAttachments';
import { ComposerCard, COMPOSER_CONTENT_CLASS } from '@/components/new-chat/ComposerCard';
import { SendButton } from '@/components/new-chat/SendButton';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import type { UseAttachmentsReturn } from '@/hooks/useAttachments';
import { resolveComposerEnterIntent, useComposerSendShortcutPreference } from '@/hooks/useComposerSendShortcutPreference';
import { isMultilineComposerText } from '@/components/new-chat/composerDocState';
import {
  areAttachedFileSnapshotsEqual,
  captureDraftDiscardToken,
  getDraft,
  isDraftDiscardTokenCurrent,
  saveDraft,
  subscribeDraftContent,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { isAnnotationBurnInError, materializeAnnotatedAttachmentsForSend } from '@/lib/annotationBurnIn';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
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
  type BotGroupAttachment,
  type BotGroupMemberView,
  type BotGroupMention,
  type BotGroupQuoteDisplay,
  type BotGroupQuoteView,
  type ChatServerResult,
  type ChatServerApi,
} from '../../../shared/botGroupChat';
import { BotGroupQuotePreview } from './BotGroupQuote';
import {
  botGroupAttachmentSignature,
  botGroupAttachmentPreview,
  toBotGroupAttachmentInputs,
  botGroupDraftDoc,
  botGroupDraftText,
} from './botGroupAttachments';
import { chatErrorKey } from './chatError';
import {
  botGroupErrorKey,
  isActiveBotGroupMember,
  type BotGroupComposerPlanState,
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

const BotGroupTextEditor = lazy(() => import('./BotGroupTextEditor').then(module => ({ default: module.BotGroupTextEditor })));

/** 话题 replies also accept the Chat Server's own 「everyone」 spellings. */
const THREAD_ALL_ALIASES = ['所有人', 'all', 'everyone'] as const;

const sameBotGroupMentions = (a: BotGroupMention, b: BotGroupMention) =>
  (a.allBots === true) === (b.allBots === true) && a.all === b.all && a.botIds.length === b.botIds.length && a.botIds.every((botId, index) => botId === b.botIds[index]);

function isComposingKey(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

/** The composer's slice of `useAttachments`, owned by the page so a drop anywhere adds files. */
export type BotGroupComposerAttachments = Pick<
  UseAttachmentsReturn,
  | 'attachments'
  | 'addFiles'
  | 'addClipboardImage'
  | 'rejections'
  | 'dismissRejection'
  | 'removeFile'
  | 'updateFile'
  | 'restoreFiles'
  | 'clearFiles'
>;

/** Real path of a pasted or dropped file; empty for an in-memory bitmap. */
function filePathOf(file: File): string {
  try {
    return window.electronAPI.getFilePath(file);
  } catch {
    return '';
  }
}

/** The local copy of a message being sent, for the timeline to show at once. */
export interface BotGroupOutgoingMessage {
  clientId: string;
  text: string;
  mentions: BotGroupMention;
  attachments: BotGroupAttachment[];
  quote: BotGroupQuoteView | null;
}

export type BotGroupSendOutcome = { ok: true; messageId: string } | { ok: false };

/** Drafts are written this long after the last keystroke (and on unmount). */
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

export function BotGroupComposer({
  ref,
  groupId,
  mode = 'group',
  assistantEnabled,
  conversationKind,
  draftKey,
  members,
  running,
  canStop = true,
  disabled = false,
  planState = null,
  divisionSteps = false,
  allowMentionAll = true,
  allowMentionAllBots = false,
  attachments: attachmentState = NO_ATTACHMENTS,
  attachmentScope = '',
  dragOver = false,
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
  groupId: string;
  assistantEnabled?: boolean;
  conversationKind?: 'direct';
  /** `thread`: a 话题's reply box (attachments, without 分工 or quotes). */
  mode?: 'group' | 'thread';
  /** Where the unsent text is kept (the group's attachment scope, or the 话题's own key). */
  draftKey: string;
  members: readonly BotGroupMemberView[];
  running: boolean;
  canStop?: boolean;
  /** Archived group: nothing can be sent. */
  disabled?: boolean;
  /** The group's open plan, for placeholders and the 「安排分工」 gate. */
  planState?: BotGroupComposerPlanState | null;
  /** Server groups: a 分工 that writes out who does what starts as written; otherwise the organizer arranges it (§7.0). */
  divisionSteps?: boolean;
  allowMentionAll?: boolean;
  allowMentionAllBots?: boolean;
  attachments?: BotGroupComposerAttachments;
  /** Scope for writing annotated images before send (see botGroupAttachmentScope). */
  attachmentScope?: string;
  /** Files are being dragged over the page: the card shows the same drop hint as a task's. */
  dragOver?: boolean;
  /** 引用回复 waiting to go with the next message, and how its original reads right now. */
  quote?: { view: BotGroupQuoteView; display: BotGroupQuoteDisplay } | null;
  onQuoteChange?: (quote: BotGroupQuoteView | null) => void;
  /** Main saved the send: the quote belongs to that message, so the page can clear its copy. */
  onQuoteAccepted?: (quote: BotGroupQuoteView) => void;
  /** Thread mode: posts the reply. */
  sendReply?: (input: Omit<Parameters<ChatServerApi['reply']>[0], 'groupId' | 'rootId'>) => Promise<ChatServerResult<{ messageId: string }>>;
  /** The message is on its way: show its local copy now. */
  onSendStart?: (message: BotGroupOutgoingMessage) => void;
  /** Main answered (or the send failed before reaching it). */
  onSendSettled?: (clientId: string, outcome: BotGroupSendOutcome) => void;
  /** Called after main accepted the message, so the view can re-read at once. */
  onSent?: () => void;
  /** Main-group send was queued; keep the timeline at the bottom. */
  onSending?: () => void;
  footerStart?: (sending: boolean) => ReactNode;
  /** A request waiting on this person, docked above the input like a permission request. */
  aboveCard?: ReactNode;
}) {
  const { t } = useTranslation();
  const { preference: sendShortcutPreference } = useComposerSendShortcutPreference();
  const thread = mode === 'thread';
  const threadAttempt = useBotGroupThreadReplyAttempt(thread ? draftKey : null);
  const groupMask = useGroupMaskControls(groupId);
  const [{ text, richText, initialPaste, foldRestoredValue }, setInput] = useState(() => {
    const text = threadAttempt?.sending ? '' : botGroupDraftText(getDraft(draftKey)?.text);
    const folded = isLongPasteText(text);
    return { text, richText: folded, initialPaste: null as BotGroupInitialPaste | null, foldRestoredValue: folded };
  });
  const setText = (text: string) => setInput(current => current.text === text ? current : {
    ...current, text, initialPaste: text ? current.initialPaste : null, foldRestoredValue: false,
  });
  const restoreDraftText = useCallback((text: string) => {
    const folded = isLongPasteText(text);
    setInput(current => current.text ? current : {
      text, richText: current.richText || folded, initialPaste: null, foldRestoredValue: folded,
    });
  }, []);
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState(false);
  /** Thread send in flight; group sends are owned by the outbox. */
  const [groupSending, setSending] = useState(false);
  const sending = thread ? threadAttempt?.sending === true : groupSending;
  /** 「分工」 tag from 「+」→「安排分工」: this message goes to the organizer for a plan. */
  const [division, setDivision] = useState(false);
  const divisionRef = useRef(division);
  divisionRef.current = division;
  const savedDraft = thread ? undefined : getDraft(draftKey);
  const savedEdit = savedDraft?.botGroupEdit;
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
    onStart: () => groupMask?.participate(),
    maxLength: thread ? BOT_GROUP_MESSAGE_MAX_CHARS : undefined,
    onTooLong: () => toast.warning(t('bots.groupChat.composer.tooLong', { max: BOT_GROUP_MESSAGE_MAX_CHARS })),
    onChange: (value, edit) => {
      textRef.current = value;
      mention.onChange(value, edit);
    },
  });
  // The registered outbox handle survives renders; consult current ownership,
  // including previews that have not yet been committed into textRef.
  const ownsVoiceDraft = voice.ownsDraft;
  // Same @ picker in the group and in a 话题; the 话题 also resolves the server's aliases.
  const mention = useBotGroupMentionPicker({
    text,
    initialTracked: savedDraft?.botGroupMentions,
    disabled: disabled || sending || voice.isBusy,
    onTextChange: (value) => {
      // A 话题 reply is a new attempt as soon as its text changes (even if typed back the same).
      if (thread && threadAttempt && threadAttempt.text !== value.trim()) setBotGroupThreadReplyAttempt(draftKey, null);
      setText(value);
    },
    members,
    assistantEnabled,
    conversationKind,
    textareaRef,
    allLabels: thread ? threadAllLabels : undefined,
    allowMentionAll,
    allowMentionAllBots,
  });
  const mentionMemberRef = useRef((memberId: string): boolean => {
    const mentioned = mention.mentionMember(memberId);
    if (mentioned) groupMask?.participate();
    return mentioned;
  });
  mentionMemberRef.current = (memberId: string): boolean => {
    const mentioned = mention.mentionMember(memberId);
    if (mentioned) groupMask?.participate();
    return mentioned;
  };
  useImperativeHandle(ref, () => ({
    mentionReplyAuthor: mention.mentionReplyAuthor,
    mentionMember: (memberId: string) => mentionMemberRef.current(memberId),
    focus: () => textareaRef.current?.focus(),
  }));
  useEffect(() => {
    if (thread || conversationKind === 'direct') return;
    return registerBotGroupMemberMention(groupId, {
      mentionMember: (memberId) => mentionMemberRef.current(memberId),
      focus: () => textareaRef.current?.focus(),
    });
  }, [groupId, thread, conversationKind]);
  const attachmentsRef = useRef(attachmentState.attachments);
  attachmentsRef.current = attachmentState.attachments;
  const quoteRef = useRef(quote?.view ?? null);
  quoteRef.current = quote?.view ?? null;
  const quoteView = quote?.view ?? null;
  const focusInputOnMenuCloseRef = useRef(false);
  const sendingRef = useRef(false);
  const stoppingRef = useRef(false);
  const inputSnapshot = { text, files: attachmentState.attachments, division, quote: quoteView };
  const inputVersion = useRef({ ...inputSnapshot, revision: 0 });
  if (inputVersion.current.text !== text || inputVersion.current.files !== attachmentState.attachments
    || inputVersion.current.division !== division || inputVersion.current.quote !== quoteView) {
    inputVersion.current = { ...inputSnapshot, revision: inputVersion.current.revision + 1 };
  }

  // A reply can settle in a different mounted composer after the panel was reopened.
  useEffect(() => {
    if (!threadAttempt?.errorKey) return;
    if (!textRef.current) mention.setTracked([...threadAttempt.tracked]);
    restoreDraftText(threadAttempt.draft);
    setError(t(threadAttempt.errorKey));
  }, [threadAttempt?.clientId, threadAttempt?.errorKey]);

  const activeMembers = useMemo(() => members.filter(isActiveBotGroupMember), [members]);

  const trimmed = text.trim();
  const tooLong = trimmed.length > BOT_GROUP_MESSAGE_MAX_CHARS;
  // A 话题 reply goes to the people in it; it does not need an active teammate.
  const hasMembers = thread || activeMembers.length > 0;
  const attachmentCount = attachmentState.attachments.length;
  const tooManyAttachments = attachmentCount > BOT_GROUP_ATTACHMENTS_MAX;
  const canSend =
    !disabled && !voice.isBusy && (trimmed.length > 0 || attachmentCount > 0) && !tooLong && !tooManyAttachments && hasMembers;
  const showStop = !voice.isBusy && !thread && canStop && running && trimmed.length === 0 && attachmentCount === 0;

  // Picking 引用回复 brings the caret here, ready to type the reply; picking the same message
  // again (after clicking elsewhere) does too, since each pick is a new quote.
  useEffect(() => {
    if (quoteView) textareaRef.current?.focus();
  }, [quoteView]);

  // Keep the unsent text with the group (or 话题), like a task's composer draft.
  const discardTokenRef = useRef(captureDraftDiscardToken(draftKey));
  const trackedRef = useRef(mention.tracked);
  trackedRef.current = mention.tracked;
  const persistDraft = useRef((value: string, tracked = trackedRef.current) => {
    if (!isDraftDiscardTokenCurrent(discardTokenRef.current)) return;
    const existing = getDraft(draftKey);
    if (!existing && !value) return;
    saveDraft(
      draftKey,
      { ...existing, attachments: existing?.attachments ?? [], text: value ? botGroupDraftDoc(value) : null,
        botGroupMentions: !thread && value && tracked.length ? tracked : undefined,
        botGroupEdit: groupAttemptRef.current?.editSource
          ? { source: groupAttemptRef.current.editSource, signature: groupAttemptRef.current.signature,
              clientId: groupAttemptRef.current.clientId, enqueueOperationId: groupAttemptRef.current.enqueueOperationId } : undefined },
      { silent: true },
    );
  }).current;
  useEffect(() => {
    if (thread) return;
    const owner = getDataOwnerGeneration();
    return subscribeDraftContent(draftKey, () => {
      if (isDataOwnerGenerationCurrent(owner) && groupAttemptRef.current?.editSource
        && !getDraft(draftKey)?.botGroupEdit) groupAttemptRef.current = null;
    });
  }, [draftKey, thread]);
  useEffect(() => {
    const timer = window.setTimeout(() => persistDraft(text), DRAFT_SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [persistDraft, text, mention.tracked]);
  useEffect(() => () => persistDraft(textRef.current), [persistDraft]);

  // Auto-grow; the CSS max height caps it and turns on scrolling. A width change (window
  // resize, the 话题 panel opening) rewraps the text, so the height is fitted again then.
  useLayoutEffect(() => {
    if (textareaRef.current instanceof HTMLTextAreaElement) fitBotGroupComposerInput(textareaRef.current);
  }, [text, voice.displayText]);
  useRefitBotGroupComposerInputOnResize(textareaRef);

  /**
   * 话题 reply: a retry reuses the attempt only for the same text, files and targets
   * (bot-group-chat.md). Targets are re-resolved against the attempt's own roster: a roster
   * refresh alone changes nothing and the host still rejects a departed target; re-picking
   * someone else gets a new clientId.
   */
  const sendThreadReply = async () => {
    if (!canSend || sendingRef.current || getBotGroupThreadReplyAttempt(draftKey)?.sending || !sendReply) return;
    const files = attachmentState.attachments;
    const attachmentSignature = botGroupAttachmentSignature(files);
    const previous = getBotGroupThreadReplyAttempt(draftKey);
    const retry = previous && previous.text === trimmed
      && previous.attachmentSignature === attachmentSignature
      && sameBotGroupMentions(mention.resolve(text, previous.roster), previous.mentions) ? previous : null;
    // One @ names one member: a typed name several members share stays in the draft to be picked.
    // A retry is read against its own roster, like its targets: a later namesake does not hold it.
    const [ambiguousName] = mention.ambiguous(text, retry?.roster);
    if (ambiguousName) { setError(t('bots.groupChat.errors.mentionAmbiguous', { name: ambiguousName })); return; }
    groupMask?.participate();
    const attempt: BotGroupThreadReplyAttempt =
      retry ?? {
            text: trimmed, draft: text, clientId: crypto.randomUUID(), attachmentSignature, files,
            mentions: mention.resolve(text), roster: members, tracked: mention.tracked, sending: true,
          };
    setBotGroupThreadReplyAttempt(draftKey, { ...attempt, sending: true, errorKey: undefined });
    const draft = text;
    const mentions = attempt.mentions;
    const tracked = mention.tracked;
    sendingRef.current = true;
    setSending(true);
    setError('');
    setText('');
    mention.reset();
    const owner = getDataOwnerGeneration();
    const fail = (errorKey: string) => {
      onSendSettled?.(attempt.clientId, { ok: false });
      if (!textRef.current) mention.setTracked(tracked);
      restoreDraftText(draft);
      setError(t(errorKey));
      const saved = getDraft(draftKey);
      if (!botGroupDraftText(saved?.text)) saveDraft(draftKey, {
        ...saved, text: draft ? botGroupDraftDoc(draft) : null, attachments: saved?.attachments ?? [...files],
      });
      updateBotGroupThreadReplyAttempt(draftKey, attempt.clientId, { errorKey });
    };
    try {
      const prepared = attempt.prepared ?? (files.length
        ? await materializeAnnotatedAttachmentsForSend(files, attachmentScope, { burnFailure: 'abort' }) ?? [] : []);
      if (!isDataOwnerGenerationCurrent(owner) || !isDraftDiscardTokenCurrent(discardTokenRef.current)) return;
      updateBotGroupThreadReplyAttempt(draftKey, attempt.clientId, { prepared });
      onSendStart?.({ clientId: attempt.clientId, text: attempt.text, mentions,
        attachments: prepared.map(botGroupAttachmentPreview), quote: null });
      const result = await sendReply({ text: attempt.text, clientId: attempt.clientId, mentions,
        ...(prepared.length ? { attachments: toBotGroupAttachmentInputs(prepared) } : {}),
      });
      if (!isDataOwnerGenerationCurrent(owner) || !isDraftDiscardTokenCurrent(discardTokenRef.current)) return;
      if (!result.ok) { fail(chatErrorKey(result.errorCode)); return; }
      // A file added by an earlier asynchronous picker while sending stays in the next draft.
      const sentFiles = new Map(files.map(file => [file.id, file]));
      const keepFile = (file: AttachedFile) => {
        const sent = sentFiles.get(file.id);
        return !sent || !areAttachedFileSnapshotsEqual(file, sent);
      };
      const remaining = attachmentsRef.current.filter(keepFile);
      attachmentState.clearFiles();
      if (remaining.length) attachmentState.restoreFiles(remaining);
      // Closing the panel during upload already saved its tray; settle that draft as well.
      const saved = getDraft(draftKey);
      if (saved && isDraftDiscardTokenCurrent(discardTokenRef.current)) {
        saveDraft(draftKey, { ...saved, text: botGroupDraftText(saved.text) === draft ? null : saved.text,
          attachments: saved.attachments.filter(keepFile) });
      }
      setBotGroupThreadReplyAttempt(draftKey, null);
      onSendSettled?.(attempt.clientId, { ok: true, messageId: result.messageId });
      onSent?.();
    } catch (error) {
      if (isDataOwnerGenerationCurrent(owner) && isDraftDiscardTokenCurrent(discardTokenRef.current)) fail(isAnnotationBurnInError(error)
        ? 'chat.media.annotateBurnFailedNotSent' : 'bots.groupChat.server.requestFailed');
    } finally {
      updateBotGroupThreadReplyAttempt(draftKey, attempt.clientId, { sending: false });
      sendingRef.current = false;
      setSending(false);
    }
  };

  // A message that did not go out comes back only into an empty input: never over new
  // text, a new tag or files added meanwhile. Pressing send again reuses its clientId.
  // Registered once per group (mount / group change): re-registering on every render would
  // pull a failed message back in the moment the user clears the input.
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
          if (ownsVoiceDraft() || textRef.current || attachmentsRef.current.length > 0 || divisionRef.current) return null;
          const revision = inputVersion.current.revision;
          return () => !ownsVoiceDraft() && revision === inputVersion.current.revision && !textRef.current
            && attachmentsRef.current.length === 0 && !divisionRef.current;
        },
        restore: (entry) => {
          if (ownsVoiceDraft() || textRef.current || attachmentsRef.current.length > 0 || divisionRef.current) return false;
          groupAttemptRef.current = { clientId: entry.input.clientId, signature: entry.signature,
            ...(entry.editHold ? { editSource: { groupId: entry.input.groupId, clientId: entry.input.clientId,
              revision: entry.editHold.revision } } : {}) };
          textRef.current = entry.draft;
          restoreDraftText(entry.draft);
          mention.setTracked([...entry.tracked]);
          const restoredDivision = entry.input.division === true;
          divisionRef.current = restoredDivision;
          if (restoredDivision) setDivision(true);
          // A quote picked meanwhile wins.
          if (entry.quote && !quoteRef.current) {
            quoteRef.current = entry.quote;
            onQuoteChangeRef.current?.(entry.quote);
          }
          if (entry.files.length > 0) attachmentsRef.current = restoreAttachmentsRef.current(entry.files);
          persistDraft(entry.draft, [...entry.tracked]);
          return true;
        },
        notifyFailed: (errorKey) => toast.error(tRef.current(errorKey)),
      }),
    [groupId, thread, ownsVoiceDraft, restoreDraftText],
  );

  const send = async () => {
    if (thread) { void sendThreadReply(); return; }
    // A second Enter before the cleared input has rendered must not send the same draft twice.
    if (!canSend || sendingRef.current || textRef.current !== text || attachmentsRef.current !== attachmentState.attachments) return;
    if (!botGroupApi()) {
      toast.error(t('bots.groupChat.composer.sendFailed'));
      return;
    }
    // One @ names one member: a typed name several members share stays in the draft to be picked.
    const [ambiguousName] = mention.ambiguous(text);
    if (ambiguousName) {
      toast.error(t('bots.groupChat.errors.mentionAmbiguous', { name: ambiguousName }));
      return;
    }
    groupMask?.participate();
    const files: readonly AttachedFile[] = attachmentState.attachments;
    const mentions = mention.resolve(text);
    const tracked = mention.tracked;
    // Every field main gets is part of the attempt's identity (the tag changes what main does
    // with the text, the quote is part of the message), and so are the attachments that go with it.
    const sentQuote = quoteRef.current;
    const fields = {
      groupId,
      ...(conversationKind ? { conversationKind } : {}),
      text: trimmed,
      mentions,
      ...(division ? { division: true } : {}),
      ...(sentQuote ? { quote: { messageId: sentQuote.messageId } } : {}),
    };
    const signature = botGroupSendSignature({ ...fields, clientId: '' }, botGroupAttachmentSignature(files));
    const previous = groupAttemptRef.current;
    const clientId = previous?.signature === signature ? previous.clientId : crypto.randomUUID();
    const attempt = { clientId, signature,
      enqueueOperationId: previous?.signature === signature && previous.enqueueOperationId ? previous.enqueueOperationId : crypto.randomUUID(),
      ...(previous?.editSource ? { editSource: previous.editSource } : {}) };
    // Retain the exact operation on an unknown/failed enqueue. A later retry is not a new send.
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
      files,
      attachmentScope,
      enqueueOperationId: attempt.enqueueOperationId,
      ...(attempt.editSource ? { editSource: attempt.editSource } : {}),
    });
      if (botGroupApi()?.botGroupOutboxCommand || botGroupApi()?.botGroupOutbox) await saved;
      else void saved.catch(() => undefined);
    } catch {
      toast.error(t('bots.groupChat.composer.sendFailed'));
      return;
    } finally { sendingRef.current = false; setSending(false); }
    // The quote is part of the message now. Clear it by identity so a quote picked while
    // main was saving survives, and so it leaves the saved draft even if this page is gone.
    if (sentQuote) {
      if (quoteRef.current === sentQuote) quoteRef.current = null;
      onQuoteAccepted?.(sentQuote);
    }
    if (groupAttemptRef.current === attempt) groupAttemptRef.current = null;
    // A remounted composer may already hold newer text. Consume only this edit's
    // metadata; its live subscriber also retires the restored attempt.
    if (attempt.editSource && isDataOwnerGenerationCurrent(owner)
      && isDraftDiscardTokenCurrent(discardTokenRef.current)) {
      const saved = getDraft(draftKey);
      const source = saved?.botGroupEdit?.source;
      if (saved && source?.groupId === attempt.editSource.groupId
        && source.clientId === attempt.editSource.clientId && source.revision === attempt.editSource.revision) {
        saveDraft(draftKey, { ...saved, botGroupEdit: undefined }, { silent: true });
      }
    }
    // A durable enqueue may return after another input/target/account has taken its place.
    if (!isDataOwnerGenerationCurrent(owner) || !isDraftDiscardTokenCurrent(discardTokenRef.current)
      || inputVersion.current.revision !== revision) return;
    // Main now owns this snapshot. Clearing the tray does not delete its files.
    textRef.current = '';
    setText('');
    mention.reset();
    setDivision(false);
    divisionRef.current = false;
    if (sentQuote) {
      quoteRef.current = null;
      onQuoteChange?.(null);
    }
    if (files.length > 0) {
      attachmentState.clearFiles();
      attachmentsRef.current = [];
    }
    onSending?.();
  };

  /** Files copied in a file manager attach by path; a screenshot or copied image attaches as an image. */
  const handlePaste = (event: ClipboardEvent<HTMLElement>) => {
    if (disabled || sendingRef.current) return;
    const items = event.clipboardData?.items;

    const filesWithPath: File[] = [];
    let handled = false;
    for (const item of Array.from(items ?? [])) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (!file) continue;
      // A group has no folder reference; a copied folder pastes as its text.
      if (item.webkitGetAsEntry?.()?.isDirectory) continue;
      if (filePathOf(file)) {
        filesWithPath.push(file);
        handled = true;
      } else if (item.type.startsWith('image/')) {
        void attachmentState.addClipboardImage(file);
        handled = true;
      }
    }
    if (filesWithPath.length > 0) void attachmentState.addFiles(filesWithPath);
    // The file is an attachment, not text; text in the same paste is dropped, as in a task.
    if (handled) { event.preventDefault(); return; }
    if (sending || voice.isBusy) return;
    const pasted = event.clipboardData.getData('text/plain');
    const start = textareaRef.current?.selectionStart ?? text.length;
    const end = textareaRef.current?.selectionEnd ?? start;
    const folds = !richText && isLongPasteText(pasted);
    const next = text.slice(0, start) + pasted + text.slice(end);
    // A 话题 reply is capped: a paste past the cap is refused (folded or rich-text paste) or cut
    // (the plain field's maxLength). Say why, as dictation does, instead of nothing happening.
    // The plain field stores a pasted CRLF as one character, so it is measured that way.
    const measured = richText || folds ? next.length : pasted.replace(/\r\n?/g, '\n').length + next.length - pasted.length;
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
    setStopping(true);
    try {
      const result = await api.stopBotGroupRound(groupId);
      if (!result.ok) toast.error(t(botGroupErrorKey(result.errorCode, 'bots.groupChat.composer.stopFailed')));
    } catch {
      toast.error(t('bots.groupChat.composer.stopFailed'));
    } finally {
      stoppingRef.current = false;
      setStopping(false);
    }
  };

  const hint = !hasMembers
    ? t('bots.groupChat.composer.noMembers')
    : tooLong
      ? t('bots.groupChat.composer.tooLong', { max: BOT_GROUP_MESSAGE_MAX_CHARS })
      : tooManyAttachments
        ? t('bots.groupChat.composer.tooManyAttachments', { max: BOT_GROUP_ATTACHMENTS_MAX })
        : null;
  const actionLabel = showStop
    ? t('bots.groupChat.composer.stop')
    : thread ? t('bots.groupChat.server.sendReply') : t('bots.send');
  const moreLabel = t('bots.groupChat.composer.more');
  const removeDivisionLabel = t('bots.groupChat.composer.removeDivision');
  const placeholder = thread
    ? t('bots.groupChat.server.replyPlaceholder')
    : !hasMembers
    ? t('bots.groupChat.composer.noMembers')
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
    // The native shortcut owns its gesture, even when configured as Enter.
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
    // Esc takes the quote off before anything else it would close; the text stays.
    if (event.key === 'Escape' && quote && onQuoteChange) {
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
      // Group delivery already owns interruption; it has no separate queue/steer shortcut.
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
    // Backspace at the very start of an empty input takes the 「分工」 tag off.
    if (event.key === 'Backspace' && division && !text) {
      event.preventDefault();
      setDivision(false);
    }
  };

  return (
    <div data-bot-group-composer className={cn(BOT_GROUP_COMPOSER_DOCK, thread && 'px-4')}
      onCompositionStartCapture={event => {
        if (event.target === botGroupInputElement(textareaRef.current)) mention.composingRef.current = true;
      }}
      onCompositionEndCapture={event => {
        if (event.target === botGroupInputElement(textareaRef.current)) mention.composingRef.current = false;
      }}>
      <div className={cn(BOT_GROUP_COMPOSER_COLUMN, thread && 'max-w-none')}>
        {error ? <p role="alert" className="mb-2 text-13 text-[var(--error-fg)]">{error}</p> : null}
        <FieldVoiceInputNotice
          {...voice.noticeProps}
          className="mb-2"
        />
        {/* Same floating slot above the card as a task's composer: files that did not attach. */}
        {attachmentState.rejections.length > 0 ? (
          <div className="pointer-events-none absolute bottom-full left-0 right-0 z-page-float mb-2 flex flex-col items-center gap-1 px-3">
            <AttachmentRejectionStrip
              rejections={attachmentState.rejections}
              onDismiss={attachmentState.dismissRejection}
            />
          </div>
        ) : null}
        {aboveCard}
        {mention.list}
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
          {quote && onQuoteChange ? (
            <BotGroupQuotePreview
              display={quote.display}
              onRemove={() => {
                onQuoteChange(null);
                textareaRef.current?.focus();
              }}
            />
          ) : null}
          {attachmentCount > 0 ? (
            <ThumbnailStrip
              attachments={attachmentState.attachments}
              onRemove={sending ? noop : attachmentState.removeFile}
              onUpdate={sending ? noop : attachmentState.updateFile}
              annotationDisabled={sending || voice.isBusy}
            />
          ) : null}
          {richText ? <Suspense fallback={<Spinner size={16} data-bot-group-composer-loading={!disabled ? '' : undefined} />}><BotGroupTextEditor value={voice.displayText} initialPaste={initialPaste} inputRef={textareaRef}
            disabled={disabled} readOnly={sending || voice.isBusy} foldRestoredValue={foldRestoredValue && voice.displayText === text}
            label={thread ? t('bots.groupChat.server.replyPlaceholder') : t('bots.groupChat.composer.label')}
            placeholder={placeholder} maxLength={thread ? BOT_GROUP_MESSAGE_MAX_CHARS : undefined}
            onChange={(value, edit) => { mention.onChange(value, edit); groupMask?.participate(); }}
            onKeyDown={handleInputKeyDown} onPaste={handlePaste}
            onFocus={mention.textareaProps.onFocus} onBlur={mention.textareaProps.onBlur} onSelect={mention.textareaProps.onSelect}
            ariaProps={{ 'aria-autocomplete': mention.textareaProps['aria-autocomplete'],
              'aria-controls': mention.textareaProps['aria-controls'], 'aria-activedescendant': mention.textareaProps['aria-activedescendant'] }}
          /></Suspense> : <textarea
            ref={element => { textareaRef.current = element; }}
            value={voice.displayText}
            rows={1}
            disabled={disabled}
            aria-label={thread ? t('bots.groupChat.server.replyPlaceholder') : t('bots.groupChat.composer.label')}
            // The Chat Server caps a 话题 reply; the field enforces it as typing does (a pick obeys it too).
            maxLength={thread ? BOT_GROUP_MESSAGE_MAX_CHARS : undefined}
            {...mention.textareaProps}
            readOnly={sending || voice.isBusy}
            placeholder={placeholder}
            onChange={(event) => { mention.onChange(event.target.value); groupMask?.participate(); }}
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
                  if (files.length > 0) void attachmentState.addFiles(files);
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
                </DropdownMenuContent>
              </DropdownMenu>
              {footerStart?.(sending)}
              {groupMask && !thread && conversationKind !== 'direct' && <GroupMaskIndicator groupId={groupId} onTakeOver={() => textareaRef.current?.focus()} />}
              <span className="min-w-0 truncate text-12 text-[var(--text-tertiary)]" aria-live="polite">
                {hint}
              </span>
            </div>
            {/* A mouse click must not move the caret out of the input (the button disables itself right after). */}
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
  );
}
