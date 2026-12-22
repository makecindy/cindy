import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { ListComposerTextarea } from '@/components/new-chat/ListComposerTextarea';
import { useTranslation } from 'react-i18next';

import { GHOST_CARD_ACTION_PROMPT_MAX_LEN } from '@/../shared/ghost';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';

function BlockingScrim() {
  return (
    <div
      className="fixed inset-0 z-page-top"
      data-testid="ghost-card-scrim"
      onMouseDown={(e) => e.preventDefault()}
    />
  );
}

export function GhostCardPromptPanel({
  top,
  left,
  placeholder,
  text,
  submitDisabled,
  onTextChange,
  onSubmit,
  onCancel,
}: {
  top: number;
  left: number;
  placeholder: string;
  text: string;
  submitDisabled?: boolean;
  onTextChange: (text: string) => void;
  onSubmit: (overrideText?: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const submittingVoiceRef = useRef(false);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  const [viewportPos, setViewportPos] = useState<{ top: number; left: number }>({ top, left });

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const syncPosition = () => {
      const rect = anchor.getBoundingClientRect();
      setViewportPos((prev) =>
        prev.top === rect.top && prev.left === rect.left
          ? prev
          : { top: rect.top, left: rect.left },
      );
    };
    syncPosition();
    const scrollOptions = { capture: true, passive: true } as const;
    window.addEventListener('scroll', syncPosition, scrollOptions);
    window.addEventListener('resize', syncPosition);
    return () => {
      window.removeEventListener('scroll', syncPosition, scrollOptions);
      window.removeEventListener('resize', syncPosition);
    };
  }, [top, left]);

  const voice = useFieldVoiceInput({
    draftKey: 'ghost-card-prompt',
    inputRef: textareaRef,
    value: text,
    onChange: (next) => onTextChange(next),
    maxLength: GHOST_CARD_ACTION_PROMPT_MAX_LEN,
  });

  const canSend = !!voice.displayText.trim() && !stoppingVoice && !submitDisabled;

  const handleSubmit = useCallback(async () => {
    if (!canSend || submittingVoiceRef.current) return;
    if (voice.isBusy) {
      submittingVoiceRef.current = true;
      setStoppingVoice(true);
      let finalText = text;
      try {
        const stoppedText = await voice.stop();
        if (stoppedText === null) return;
        finalText = stoppedText;
      } finally {
        submittingVoiceRef.current = false;
        setStoppingVoice(false);
      }
      if (!finalText.trim()) return;
      onSubmit(finalText);
      return;
    }
    onSubmit();
  }, [canSend, onSubmit, text, voice.isBusy, voice.stop]);

  const overlay = (
    <>
      <BlockingScrim />
      <div
        data-testid="ghost-card-prompt-panel"
        className="fixed z-50 w-72 rounded-xl border p-2"
        style={{
          top: viewportPos.top,
          left: viewportPos.left,
          backgroundColor: 'var(--surface-elevated)',
          borderColor: 'var(--border-default)',
          boxShadow: 'var(--shadow-menu)',
        }}
      >
        <div
          className="flex flex-col rounded-lg border"
          style={{
            backgroundColor: 'var(--msg-tool-card-bg)',
            borderColor: 'var(--msg-tool-card-border)',
          }}
        >
          <ListComposerTextarea
            ref={textareaRef}
            autoFocus
            rows={2}
            value={voice.displayText}
            readOnly={voice.isBusy}
            maxLength={GHOST_CARD_ACTION_PROMPT_MAX_LEN}
            onChange={(e) => onTextChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              } else if (e.key === 'Escape') {
                if (voice.isBusy) return;
                onCancel();
              }
            }}
            placeholder={placeholder || t('chat.mivoAction.promptPlaceholder')}
            className="w-full resize-none bg-transparent px-2 pt-1.5 pb-1 text-xs outline-none placeholder:text-[var(--text-placeholder)]"
            style={{ color: 'var(--msg-tool-card-text)' }}
          />
          <div className="flex items-center justify-end px-1.5 pb-1.5 pt-0.5">
            <VoiceInputButton {...voice.buttonProps} testId="ghost-card-prompt-voice" tipSide="top" />
          </div>
        </div>
        <FieldVoiceInputNotice
          {...voice.noticeProps}
          className="mt-1.5"
        />
        <div className="mt-1.5 flex items-center justify-end gap-1.5">
          <Button variant="secondary" tone="quiet" size="xs" compact onClick={onCancel} disabled={stoppingVoice}>
            {t('chat.mivoAction.promptCancel')}
          </Button>
          <Button
            variant="secondary"
            size="xs"
            compact
            loading={stoppingVoice}
            onClick={() => void handleSubmit()}
            disabled={!canSend}
          >
            {t('chat.mivoAction.promptSend')}
          </Button>
        </div>
      </div>
    </>
  );

  return (
    <>
      <span
        ref={anchorRef}
        aria-hidden
        data-testid="ghost-card-prompt-anchor"
        className="pointer-events-none absolute"
        style={{ top, left, width: 0, height: 0 }}
      />
      {typeof document !== 'undefined' && document.body
        ? createPortal(overlay, document.body)
        : overlay}
    </>
  );
}
