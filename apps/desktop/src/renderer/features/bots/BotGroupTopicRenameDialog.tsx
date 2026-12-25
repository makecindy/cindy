import { useEffect, useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { BOT_GROUP_TOPIC_TITLE_MAX_CHARS, normalizeBotGroupTopicTitle } from '../../../shared/botGroupChat';

export function BotGroupTopicRenameDialog({
  open,
  title,
  busy,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  title: string;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (title: string) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(title);
  useEffect(() => { if (open) setDraft(title); }, [open, title]);
  const inputRef = useRef<HTMLInputElement>(null);
  const normalized = normalizeBotGroupTopicTitle(draft);
  const changed = normalized !== null && normalized !== normalizeBotGroupTopicTitle(title);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!changed || busy) return;
    onSubmit(normalized);
  };
  return (
    <Dialog.Root open={open} onOpenChange={(value) => { if (!busy) onOpenChange(value); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229 || busy) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            inputRef.current?.focus();
            inputRef.current?.select();
          }}
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit w-[min(420px,calc(100vw-32px))] flex-col gap-3 p-4 outline-none"
        >
          <Dialog.Title className="text-16 font-medium text-[var(--confirm-title)]">
            {t('bots.groupChat.timeline.renameTopic')}
          </Dialog.Title>
          <Dialog.Description className="text-13 leading-normal text-[var(--confirm-desc)]">
            {t('bots.groupChat.timeline.renameTopicHint')}
          </Dialog.Description>
          <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
            <Input
              inputRef={inputRef}
              value={draft}
              maxLength={BOT_GROUP_TOPIC_TITLE_MAX_CHARS}
              onChange={setDraft}
              placeholder={t('bots.groupChat.composer.topicTitlePlaceholder')}
              ariaLabel={t('bots.groupChat.composer.topicTitleLabel')}
              disabled={busy}
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
                {t('bots.cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={busy || !changed}>
                {t('bots.groupChat.timeline.renameTopicConfirm')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
