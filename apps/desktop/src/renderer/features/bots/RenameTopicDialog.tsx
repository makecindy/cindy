import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { useTranslation } from 'react-i18next';
import { BOT_GROUP_TOPIC_TITLE_MAX_CHARS, normalizeBotGroupTopicTitle } from '@cindy/maker-shared/botGroupChat';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useHeldWhileBlockingPrompt } from '@/components/ui/blocking-prompt-hold';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';
import { useTopicTitleInput } from './useTopicTitleInput';

export interface RenameTopicDialogProps {
  open: boolean;
  initialTitle?: string | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (title: string) => Promise<boolean> | boolean;
}

export function RenameTopicDialog({
  open: requestedOpen,
  initialTitle,
  onOpenChange,
  onConfirm,
}: RenameTopicDialogProps) {
  const { t } = useTranslation();
  const open = useHeldWhileBlockingPrompt(requestedOpen);
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(initialTitle ?? '');
  const [openedTitle, setOpenedTitle] = useState(initialTitle ?? '');
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(true);
  const initialTitleRef = useRef(initialTitle);
  initialTitleRef.current = initialTitle;
  const titleInput = useTopicTitleInput(inputRef, open, draft, next => {
    setDraft(next);
    setTouched(true);
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const seed = initialTitleRef.current ?? '';
    setDraft(seed);
    setOpenedTitle(seed);
    setTouched(false);
    setSaving(false);
    const frame = window.requestAnimationFrame(() => {
      const node = inputRef.current;
      if (!node) return;
      node.focus();
      node.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const normalized = normalizeBotGroupTopicTitle(draft);
  const initialNormalized = normalizeBotGroupTopicTitle(openedTitle);
  const displayed = titleInput.value;
  const charCount = Array.from(displayed).length;
  const emptyError = touched && !normalizeBotGroupTopicTitle(displayed);
  const canSave = Boolean(normalized) && normalized !== initialNormalized && !saving;

  const handleClose = () => {
    if (saving) return;
    onOpenChange(false);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (!normalized) {
      setTouched(true);
      return;
    }
    if (normalized === initialNormalized) {
      onOpenChange(false);
      return;
    }
    setSaving(true);
    try {
      const ok = await onConfirm(normalized);
      if (mountedRef.current && ok) {
        onOpenChange(false);
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => { if (!next) handleClose(); }}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay
          style={{ ...WINDOW_DRAG_STYLE, zIndex: Z_INDEX_LAYERS.modal }}
          className="modal-scrim fixed inset-0 z-modal"
        />
        <AlertDialog.Content
          style={{ ...WINDOW_NO_DRAG_STYLE, zIndex: Z_INDEX_LAYERS.modal }}
          data-testid="bot-group-rename-topic-dialog"
          onEscapeKeyDown={(event) => {
            if (saving) event.preventDefault();
          }}
          className="modal-panel fixed left-1/2 top-1/2 z-modal w-[calc(100vw-2rem)] max-w-[420px] -translate-x-1/2 -translate-y-1/2 p-5 outline-none"
        >
          <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <AlertDialog.Title className="text-15 font-medium text-[var(--text-primary)]">
                {t('bots.groupChat.timeline.renameTopicTitle')}
              </AlertDialog.Title>
              <AlertDialog.Description className="text-13 text-[var(--text-secondary)]">
                {t('bots.groupChat.timeline.renameTopicHint')}
              </AlertDialog.Description>
            </div>
            <div className="flex flex-col gap-1.5">
              <Input
                id={inputId}
                inputRef={inputRef}
                {...titleInput}
                disabled={saving}
                aria-label={t('bots.groupChat.timeline.renameTopicTitle')}
                aria-invalid={emptyError || undefined}
                placeholder={t('bots.groupChat.timeline.renameTopicPlaceholder')}
                data-testid="bot-group-rename-topic-input"
                onKeyDown={event => {
                  if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
                }}
              />
              <div className="flex min-h-4 items-center justify-between gap-2 text-12">
                <span className="text-[var(--error-fg)]" role={emptyError ? 'alert' : undefined}>
                  {emptyError ? t('bots.groupChat.timeline.renameTopicEmpty') : ''}
                </span>
                <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">
                  {charCount}/{BOT_GROUP_TOPIC_TITLE_MAX_CHARS}
                </span>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={saving}
                data-testid="bot-group-rename-topic-cancel"
                onClick={handleClose}
              >
                {t('bots.cancel')}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={saving}
                disabled={!canSave}
                data-testid="bot-group-rename-topic-save"
              >
                {t('bots.save')}
              </Button>
            </div>
          </form>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
