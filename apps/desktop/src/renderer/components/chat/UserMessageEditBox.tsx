import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  findSlashCommandToken,
  isSlashCommandRuntimeAlias,
  leadingSlashCommandRange,
  restoreSlashCommandRuntimeAlias,
  slashCommandRangeCoversToken,
} from '@cindy/maker-shared/composer-palette';
import { cn } from '@/lib/utils';
import { ListComposerTextarea } from '@/components/new-chat/ListComposerTextarea';
import { AttachmentRejectionStrip, ThumbnailStrip } from '@/components/new-chat/ComposerAttachments';
import { useAttachments } from '@/hooks/useAttachments';
import { splitPastedAttachments } from '@/lib/fileDrop';
import type { AttachedFile } from '@/lib/fileTypes';
import { toast } from '@/lib/toast';
import { ApiError } from '@/lib/httpClient';
import { rewindPreview } from '@/lib/sessionService';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { readUserMessageEditDraft, writeUserMessageEditDraft } from '@/lib/userMessageEditDrafts';
import {
  readSendFollowCancelGeneration,
  tryRequestFollowLatest,
} from '@/components/chat/autoFollowIntent';
import { commitEditAndResendWithRunningRetry } from '@/lib/editLastUserMessage';
import {
  buildRewindDraftAttachments,
  dropMissingAnnotationSources,
  hasRestorableAnnotationSources,
  type RewindDraftImage,
} from '@/lib/rewindDraftAttachments';
import type { FileRef, PastedTextRange, SlashCommandRange } from '@/lib/imageRef';
import type { AgentInputReference } from '../../../shared/agentInputQueue';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';

const STOP_WAIT_TIMEOUT_MS = 15_000;

interface UserMessageEditBoxProps {
  sessionId: string;
  messageClientId: string;
  initialText: string;
  initialSubmitText?: string;
  images?: readonly RewindDraftImage[];
  files?: readonly FileRef[];
  workingDir: string;
  quotesEncoded?: boolean;
  agentReferences?: readonly AgentInputReference[];
  pastedTextRanges?: readonly PastedTextRange[];
  slashCommandRanges?: readonly SlashCommandRange[];
  sessionRunning?: boolean;
  isPendingPersist?: boolean;
  ownBubble?: boolean;
  focusOnMount?: boolean;
  sendBlockedReason?: string;
  onRequestStop: () => void;
  onCancel: () => void;
  onSent: () => void;
  onCommitOverride?: (submission: {
    text: string;
    attachments?: readonly AttachedFile[];
    quotesEncoded?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
  }) => Promise<void>;
}

export function UserMessageEditBox({
  sessionId,
  messageClientId,
  initialText,
  initialSubmitText,
  images,
  files,
  workingDir,
  quotesEncoded,
  agentReferences,
  pastedTextRanges,
  slashCommandRanges,
  sessionRunning,
  isPendingPersist,
  ownBubble = false,
  focusOnMount = true,
  sendBlockedReason,
  onRequestStop,
  onCancel,
  onSent,
  onCommitOverride,
}: UserMessageEditBoxProps) {
  const { t } = useTranslation();
  const [draftOwner] = useState(getDataOwnerGeneration);
  const [text, setText] = useState(
    () => readUserMessageEditDraft(sessionId, messageClientId) ?? initialText,
  );
  const draftSessionIdRef = useRef(sessionId);
  const [submitting, setSubmitting] = useState(false);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  const submittingRef = useRef(false);
  const sendBlockedReasonRef = useRef(sendBlockedReason);
  sendBlockedReasonRef.current = sendBlockedReason;
  const pendingSendRef = useRef(false);
  const pendingCommitTextRef = useRef<string | null>(null);
  const pendingStopRequestedRef = useRef(false);
  const pendingWaitKindRef = useRef<'persist' | 'stop' | null>(null);
  const waitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [rollbackHint, setRollbackHint] = useState<
    { kind: 'files'; count: number } | { kind: 'conversation-only' } | null
  >(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const {
    attachments,
    addFiles,
    addClipboardImage,
    removeFile,
    updateFile,
    restoreFiles,
    rejections,
    dismissRejection,
  } = useAttachments(sessionId, undefined, { ephemeral: true });
  const seededRef = useRef(false);
  const [attachmentsSeeded, setAttachmentsSeeded] = useState(false);

  useEffect(() => {
    if (seededRef.current) return;
    seededRef.current = true;
    const originalImages = images ?? [];
    const seed = (restorableImages: readonly RewindDraftImage[]) => {
      restoreFiles(
        buildRewindDraftAttachments({ images: restorableImages, files }).map((file) => ({
          ...file,
          cacheUrlShared: true,
          stagedPathShared: true,
        })),
      );
      setAttachmentsSeeded(true);
    };
    if (!hasRestorableAnnotationSources(originalImages)) {
      seed(originalImages);
      return;
    }
    void dropMissingAnnotationSources(originalImages).then(seed);
  }, [images, files, restoreFiles]);

  const voice = useFieldVoiceInput({
    draftKey: `user-msg-edit:${sessionId}:${messageClientId}`,
    inputRef: textareaRef,
    value: text,
    onChange: (next) => setText(next),
    disabled: submitting,
  });

  useEffect(() => {
    if (draftSessionIdRef.current !== sessionId) {
      writeUserMessageEditDraft(draftSessionIdRef.current, messageClientId, null, draftOwner);
      draftSessionIdRef.current = sessionId;
    }
    writeUserMessageEditDraft(
      sessionId,
      messageClientId,
      text === initialText ? null : text,
      draftOwner,
    );
  }, [sessionId, messageClientId, text, initialText, draftOwner]);

  const discardDraft = useCallback(() => {
    writeUserMessageEditDraft(sessionId, messageClientId, null, draftOwner);
  }, [sessionId, messageClientId, draftOwner]);

  const handleCancel = useCallback(() => {
    discardDraft();
    onCancel();
  }, [discardDraft, onCancel]);

  useEffect(() => {
    if (sessionRunning || isPendingPersist) return;
    let cancelled = false;
    rewindPreview(sessionId, messageClientId)
      .then((result) => {
        if (cancelled) return;
        const fileCount = result.filesChanged?.length ?? 0;
        if (result.canRewind && fileCount > 0) {
          setRollbackHint({ kind: 'files', count: fileCount });
        } else if (result.canRewind && result.conversationOnly) {
          setRollbackHint({ kind: 'conversation-only' });
        }
      })
      .catch(() => {
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, messageClientId, sessionRunning, isPendingPersist]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || !focusOnMount) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [focusOnMount]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [voice.displayText]);

  const hasAttachments = attachments.length > 0;
  const busy = submitting || stoppingVoice;
  const canSend = (voice.displayText.trim().length > 0 || hasAttachments) && !busy && attachmentsSeeded;

  const startWaitTimeout = useCallback((kind: 'persist' | 'stop') => {
    if (waitTimeoutRef.current) clearTimeout(waitTimeoutRef.current);
    pendingWaitKindRef.current = kind;
    waitTimeoutRef.current = setTimeout(() => {
      if (!pendingSendRef.current) return;
      pendingSendRef.current = false;
      pendingCommitTextRef.current = null;
      pendingStopRequestedRef.current = false;
      const waitKind = pendingWaitKindRef.current;
      pendingWaitKindRef.current = null;
      waitTimeoutRef.current = null;
      submittingRef.current = false;
      setSubmitting(false);
      toast.error(
        waitKind === 'persist'
          ? t('chat.userMessage.editPendingPersist')
          : t('chat.userMessage.editStopTimeout'),
      );
    }, STOP_WAIT_TIMEOUT_MS);
  }, [t]);

  const doCommit = useCallback(async (overrideText?: string, stopAlreadyRequested = false) => {
    const commitText = overrideText ?? text;
    try {
      const visibleTextUnchanged = commitText === initialText;
      const originalWireText = initialSubmitText ?? initialText;
      const originalHadConfirmedRange = slashCommandRangeCoversToken(
        slashCommandRanges,
        findSlashCommandToken(originalWireText),
      );
      const submitText = visibleTextUnchanged
        ? originalWireText
        : restoreSlashCommandRuntimeAlias(originalWireText, commitText, slashCommandRanges);
      const preserveQuoteMetadata = quotesEncoded && visibleTextUnchanged;
      const preservedAgentReferences =
        visibleTextUnchanged && agentReferences && agentReferences.length > 0
          ? [...agentReferences]
          : undefined;
      const preservedPastedTextRanges =
        visibleTextUnchanged && pastedTextRanges && pastedTextRanges.length > 0
          ? [...pastedTextRanges]
          : undefined;
      const rebuiltSlashRange = leadingSlashCommandRange(submitText);
      const submitTokenIsRuntimeAlias = rebuiltSlashRange
        ? isSlashCommandRuntimeAlias(submitText.slice(rebuiltSlashRange.start, rebuiltSlashRange.end))
        : false;
      const preservedSlashCommandRanges = visibleTextUnchanged && slashCommandRanges !== undefined
        ? [...slashCommandRanges]
        : submitTokenIsRuntimeAlias && originalHadConfirmedRange && rebuiltSlashRange
          ? [rebuiltSlashRange]
          : undefined;
      const followStartGeneration = readSendFollowCancelGeneration(sessionId);
      tryRequestFollowLatest({
        sourceSessionId: sessionId,
        currentSessionId: sessionId,
        startGeneration: followStartGeneration,
      });
      if (onCommitOverride) {
        await onCommitOverride({
          text: submitText,
          attachments,
          ...(preserveQuoteMetadata ? { quotesEncoded: true } : {}),
          ...(preservedAgentReferences ? { agentReferences: preservedAgentReferences } : {}),
          ...(preservedPastedTextRanges ? { pastedTextRanges: preservedPastedTextRanges } : {}),
          ...(preservedSlashCommandRanges !== undefined ? { slashCommandRanges: preservedSlashCommandRanges } : {}),
        });
      } else {
        await commitEditAndResendWithRunningRetry({
          sessionId,
          clientId: messageClientId,
          text: submitText,
          attachments,
          fallbackWorkingDir: workingDir,
          ...(preserveQuoteMetadata ? { quotesEncoded: true } : {}),
          ...(preservedAgentReferences ? { agentReferences: preservedAgentReferences } : {}),
          ...(preservedPastedTextRanges ? { pastedTextRanges: preservedPastedTextRanges } : {}),
          ...(preservedSlashCommandRanges !== undefined ? { slashCommandRanges: preservedSlashCommandRanges } : {}),
          ...(rollbackHint?.kind === 'conversation-only' ? { allowFileRestore: false } : {}),
          ...(!stopAlreadyRequested ? { onSessionRunning: onRequestStop } : {}),
        });
      }
      submittingRef.current = false;
      setSubmitting(false);
      discardDraft();
      onSent();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'UNKNOWN';
      const msg =
        code === 'SESSION_RUNNING'
          ? t('chat.userMessage.editStopTimeout')
          : code === 'EDIT_MESSAGE_NOT_PERSISTED'
            ? t('chat.userMessage.editPendingPersist')
            : code === 'EDIT_QUEUE_NOT_EMPTY'
              ? t('chat.userMessage.editQueueNotEmpty')
              : code === 'EDIT_NOT_LAST_MESSAGE' || code === 'REWIND_TARGET_NOT_LATEST'
                ? t('chat.userMessage.editNotLast')
                : code === 'NO_LIVE_QUERY'
                  ? t('chat.rewind.errors.noLiveQuery')
                  : code === 'NO_PRIOR_ASSISTANT'
                    ? t('chat.rewind.errors.noPriorAssistantCommit')
                    : t('chat.userMessage.editFailed');
      toast.error(msg);
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [sessionId, messageClientId, text, initialText, initialSubmitText, attachments, workingDir, quotesEncoded, agentReferences, pastedTextRanges, slashCommandRanges, rollbackHint, onRequestStop, onSent, onCommitOverride, discardDraft, t]);

  const handleSend = useCallback(async () => {
    if (!canSend || submittingRef.current) return;
    if (sendBlockedReason) {
      toast.error(sendBlockedReason);
      return;
    }
    submittingRef.current = true;
    let finalText = text;
    if (voice.isBusy) {
      setStoppingVoice(true);
      try {
        const stoppedText = await voice.stop();
        if (stoppedText === null) {
          submittingRef.current = false;
          return;
        }
        finalText = stoppedText;
      } finally {
        setStoppingVoice(false);
      }
      if (!finalText.trim() && !hasAttachments) {
        submittingRef.current = false;
        return;
      }
      if (sendBlockedReasonRef.current) {
        submittingRef.current = false;
        toast.error(sendBlockedReasonRef.current);
        return;
      }
    }
    setSubmitting(true);
    if (isPendingPersist && !onCommitOverride) {
      pendingCommitTextRef.current = finalText;
      pendingSendRef.current = true;
      pendingStopRequestedRef.current = false;
      startWaitTimeout('persist');
      return;
    }
    if (sessionRunning) {
      onRequestStop();
      pendingCommitTextRef.current = finalText;
      pendingSendRef.current = true;
      pendingStopRequestedRef.current = true;
      startWaitTimeout('stop');
      return;
    }
    void doCommit(finalText, false);
  }, [canSend, sendBlockedReason, text, voice.isBusy, voice.stop, hasAttachments, isPendingPersist, onCommitOverride, sessionRunning, onRequestStop, startWaitTimeout, doCommit]);

  useEffect(() => {
    if (!pendingSendRef.current) return;
    if (sendBlockedReason) {
      pendingSendRef.current = false;
      pendingCommitTextRef.current = null;
      pendingStopRequestedRef.current = false;
      pendingWaitKindRef.current = null;
      if (waitTimeoutRef.current) {
        clearTimeout(waitTimeoutRef.current);
        waitTimeoutRef.current = null;
      }
      submittingRef.current = false;
      setSubmitting(false);
      toast.error(sendBlockedReason);
      return;
    }
    if (isPendingPersist && !onCommitOverride) return;
    if (sessionRunning) {
      if (!pendingStopRequestedRef.current) {
        pendingStopRequestedRef.current = true;
        onRequestStop();
        startWaitTimeout('stop');
      }
      return;
    }
    const stopAlreadyRequested = pendingStopRequestedRef.current;
    pendingSendRef.current = false;
    pendingStopRequestedRef.current = false;
    pendingWaitKindRef.current = null;
    const queuedText = pendingCommitTextRef.current ?? undefined;
    pendingCommitTextRef.current = null;
    if (waitTimeoutRef.current) {
      clearTimeout(waitTimeoutRef.current);
      waitTimeoutRef.current = null;
    }
    void doCommit(queuedText, stopAlreadyRequested);
  }, [sendBlockedReason, isPendingPersist, onCommitOverride, sessionRunning, onRequestStop, startWaitTimeout, doCommit]);

  useEffect(
    () => () => {
      if (waitTimeoutRef.current) clearTimeout(waitTimeoutRef.current);
    },
    [],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Escape') {
        if (voice.isBusy) return;
        e.preventDefault();
        if (!busy) handleCancel();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void handleSend();
      }
    },
    [voice.isBusy, busy, handleCancel, handleSend],
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (submitting) return;
      const pasted = splitPastedAttachments(e.clipboardData, (file) =>
        window.electronAPI.getFilePath(file),
      );
      if (pasted.files.length === 0 && pasted.images.length === 0) return;
      e.preventDefault();
      if (pasted.files.length > 0) void addFiles(pasted.files);
      for (const image of pasted.images) void addClipboardImage(image);
    },
    [submitting, addFiles, addClipboardImage],
  );

  return (
    <div
      data-user-message-edit=""
      className={cn(
        ownBubble && 'chat-own-bubble',
        'w-full rounded-xl',
        'border border-[var(--msg-user-border)]',
        'bg-[var(--msg-user-bg)]',
        'px-4 pt-3 pb-2.5',
      )}
    >
      {attachments.length > 0 && (
        <ThumbnailStrip
          attachments={attachments}
          onRemove={busy ? () => undefined : removeFile}
          onUpdate={busy ? () => undefined : updateFile}
        />
      )}
      {rejections.length > 0 && (
        <AttachmentRejectionStrip rejections={rejections} onDismiss={dismissRejection} />
      )}
      <ListComposerTextarea
        ref={textareaRef}
        value={voice.displayText}
        readOnly={voice.isBusy}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        disabled={submitting}
        spellCheck={false}
        rows={1}
        className={cn(
          'chat-content-text block w-full resize-none outline-none border-none bg-transparent p-0',
          'max-h-[40vh] overflow-y-auto',
          'text-15 font-normal leading-[1.6] text-[var(--msg-user-text)]',
          'disabled:opacity-60',
        )}
      />
      <FieldVoiceInputNotice {...voice.noticeProps} className="mt-1.5" />
      <div className="mt-2 flex items-center justify-end gap-2">
        {rollbackHint?.kind === 'files' && (
          <span className="min-w-0 flex-1 truncate text-left text-11 text-[var(--text-tertiary)]">
            {t('chat.userMessage.editRollbackHint', { count: rollbackHint.count })}
          </span>
        )}
        {rollbackHint?.kind === 'conversation-only' && (
          <span className="min-w-0 flex-1 truncate text-left text-11 text-[var(--text-tertiary)]">
            {t('chat.userMessage.editConversationOnlyHint')}
          </span>
        )}
        <VoiceInputButton {...voice.buttonProps} testId="user-message-edit-voice" tipSide="top" />
        <Button
          variant="secondary"
          size="sm"
          compact
          type="button"
          onClick={handleCancel}
          disabled={busy}
          className="shrink-0"
        >
          {t('chat.userMessage.editCancel')}
        </Button>
        <Button
          variant="cta"
          size="sm"
          compact
          loading={busy}
          type="button"
          onClick={() => void handleSend()}
          disabled={!canSend}
          className="shrink-0"
        >
          {t('chat.userMessage.editSend')}
        </Button>
      </div>
    </div>
  );
}
