import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { BOT_GROUP_EDIT_TEXT_MAX_CHARS } from '../../../shared/botGroupChat';
import { Button } from '@/components/ui/button';
import { isMultilineComposerText } from '@/components/new-chat/composerDocState';
import { ListComposerTextarea } from '@/components/new-chat/ListComposerTextarea';
import {
  resolveComposerEnterIntent,
  useComposerSendShortcutPreference,
} from '@/hooks/useComposerSendShortcutPreference';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';
import { cn } from '@/lib/utils';
import type { BotGroupInlineEditProps } from './useBotGroupMessageEdit';

export interface BotGroupMessageEditBoxProps {
  edit: BotGroupInlineEditProps;
  quote?: ReactNode;
  attachments?: ReactNode;
  ownBubble?: boolean;
}

export function BotGroupMessageEditBox({
  edit,
  quote,
  attachments,
  ownBubble = false,
}: BotGroupMessageEditBoxProps) {
  const { t } = useTranslation();
  const [text, setText] = useState(() => edit.getDraftText?.() ?? edit.loadText);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const lastLoadNonceRef = useRef(edit.loadNonce);
  const { preference: sendShortcut } = useComposerSendShortcutPreference();

  const updateText = useCallback(
    (next: string) => {
      setText(next);
      edit.onDraftTextChange?.(next);
    },
    [edit.onDraftTextChange],
  );

  useEffect(() => {
    if (lastLoadNonceRef.current === edit.loadNonce) return;
    lastLoadNonceRef.current = edit.loadNonce;
    setText(edit.loadText);
    const frame = requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [edit.loadNonce, edit.loadText]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollIntoView?.({ block: 'nearest' });
  }, []);

  const voice = useFieldVoiceInput({
    draftKey: `bot-group-msg-edit:${edit.messageId}`,
    inputRef: textareaRef,
    value: text,
    onChange: updateText,
    disabled: edit.saving,
  });

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [voice.displayText]);

  const busy = edit.saving || stoppingVoice;
  const trimmed = voice.displayText.trim();
  const tooLong = trimmed.length > BOT_GROUP_EDIT_TEXT_MAX_CHARS;
  const canSave = Boolean(
    !busy
    && !tooLong
    && !edit.conflict
    && (trimmed.length > 0 || edit.hasAttachments)
    && trimmed !== edit.baselineText.trim(),
  );
  const canOverwrite = Boolean(
    !busy
    && !tooLong
    && edit.conflict
    && typeof edit.conflict.latestRevision === 'number'
    && (trimmed.length > 0 || edit.hasAttachments),
  );

  const commit = useCallback(
    async (options?: { overwriteConflict?: boolean }) => {
      if (busy || tooLong) return;
      if (options?.overwriteConflict ? !canOverwrite : !canSave) return;
      let finalText = text;
      if (voice.isBusy) {
        setStoppingVoice(true);
        try {
          const stopped = await voice.stop();
          if (stopped === null) return;
          finalText = stopped;
        } finally {
          setStoppingVoice(false);
        }
      }
      await edit.onSubmit(finalText, options);
    },
    [busy, tooLong, canOverwrite, canSave, text, voice.isBusy, voice.stop, edit.onSubmit],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229 || composingRef.current) return;
      if (event.key === 'Escape') {
        if (voice.isBusy) return;
        event.preventDefault();
        if (!busy) edit.onCancel();
        return;
      }
      const isMultiline = event.key === 'Enter'
        && sendShortcut === 'smart'
        && isMultilineComposerText(voice.displayText);
      const intent = resolveComposerEnterIntent(event.nativeEvent, sendShortcut, {
        turnRunning: false,
        platform: window.electronAPI?.platform,
        multiline: isMultiline,
      });
      if (intent === 'ignore') {
        event.preventDefault();
        return;
      }
      if (intent === 'queue') {
        event.preventDefault();
        if (!edit.conflict) void commit();
      }
    },
    [voice.isBusy, voice.displayText, busy, edit.onCancel, edit.conflict, sendShortcut, commit],
  );

  const errorMessage = tooLong
    ? t('bots.groupChat.composer.tooLong', { max: BOT_GROUP_EDIT_TEXT_MAX_CHARS })
    : edit.error;

  return (
    <div
      data-testid="bot-group-edit-box"
      className={cn(
        ownBubble && 'chat-own-bubble',
        'flex w-full flex-col gap-2 rounded-xl',
        'border border-[var(--msg-user-border)]',
        'bg-[var(--msg-user-bg)]',
        'px-4 pt-3 pb-2.5',
      )}
    >
      {quote}
      <ListComposerTextarea
        ref={textareaRef}
        data-testid="bot-group-edit-input"
        aria-label={t('bots.groupChat.server.edit.bannerTitle')}
        value={voice.displayText}
        readOnly={voice.isBusy}
        onChange={(event) => updateText(event.target.value)}
        onKeyDown={handleKeyDown}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
        disabled={edit.saving}
        spellCheck={false}
        rows={1}
        className={cn(
          'chat-content-text block w-full resize-none border-none bg-transparent p-0 outline-none',
          'max-h-[40vh] overflow-y-auto',
          'text-15 font-normal leading-[1.6] text-[var(--msg-user-text)]',
          'disabled:opacity-60',
        )}
      />
      {attachments}
      <FieldVoiceInputNotice {...voice.noticeProps} />
      {errorMessage ? (
        <p role="alert" className="text-12 leading-[1.333] text-[var(--status-error)]">
          {errorMessage}
        </p>
      ) : null}
      {edit.conflict ? (
        <div
          data-testid="bot-group-edit-conflict"
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-2"
        >
          <span className="text-12 text-[var(--warning-fg,var(--text-primary))]">
            {t('bots.groupChat.server.edit.conflictNotice')}
          </span>
          <div className="flex items-center gap-1.5">
            {typeof edit.conflict.latestText === 'string' ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                compact
                disabled={busy}
                onClick={() => edit.onReloadLatest()}
              >
                {t('bots.groupChat.server.edit.reloadLatest')}
              </Button>
            ) : null}
            {typeof edit.conflict.latestRevision === 'number' ? (
              <Button
                type="button"
                variant="cta"
                size="sm"
                compact
                loading={busy}
                disabled={!canOverwrite}
                onClick={() => void commit({ overwriteConflict: true })}
              >
                {t('bots.groupChat.server.edit.overwrite')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        {edit.activeWorkMode !== 'none' ? (
          <span
            data-testid="bot-group-edit-active-work"
            data-mode={edit.activeWorkMode}
            className="min-w-0 flex-1 text-left text-11 leading-[1.455] text-[var(--text-tertiary)]"
          >
            {t(
              edit.activeWorkMode === 'rerun'
                ? 'bots.groupChat.server.edit.activeWorkWarning'
                : 'bots.groupChat.server.edit.activeWorkStopOnly',
            )}
          </span>
        ) : null}
        <VoiceInputButton {...voice.buttonProps} testId="bot-group-edit-voice" tipSide="top" />
        <Button
          variant="secondary"
          size="sm"
          compact
          type="button"
          onClick={() => edit.onCancel()}
          disabled={busy}
          className="shrink-0"
        >
          {t('bots.groupChat.server.edit.cancel')}
        </Button>
        {!edit.conflict ? (
          <Button
            variant="cta"
            size="sm"
            compact
            loading={busy}
            type="button"
            onClick={() => void commit()}
            disabled={!canSave}
            className="shrink-0"
          >
            {t('bots.groupChat.server.edit.save')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
