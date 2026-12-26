import { useRef, useState } from 'react';
import { AtSign, CheckCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { MentionRow } from './BotGroupThreadHint';
import { useGroupMentionPopoverPresence, type GroupMaskMention } from './groupMaskPresentation';

interface Props {
  mentions?: readonly GroupMaskMention[];
  onLocate(entry: GroupMaskMention): void;
  onOpen?: () => void;
  onMarkAllRead?: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  retryRead?: () => void;
  saving?: boolean;
}

export function GroupMentionHistoryButton({ mentions = [], onLocate, onOpen, onMarkAllRead, open: controlledOpen, onOpenChange, retryRead, saving }: Props) {
  const { t } = useTranslation();
  const [internalOpen, setOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  useGroupMentionPopoverPresence(open);
  const locating = useRef(false);
  const title = t('bots.groupChat.mask.catchup.title');
  const changeOpen = (value: boolean) => {
    if (value) onOpen?.();
    if (controlledOpen === undefined) setOpen(value);
    onOpenChange?.(value);
  };
  return <Popover open={open} onOpenChange={changeOpen}>
    <PopoverAnchor asChild><span style={WINDOW_NO_DRAG_STYLE}>
      <ChromeIconButton data-testid="bot-group-mentions-button" className="relative focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]" aria-label={title} aria-haspopup="dialog" aria-expanded={open} onClick={() => changeOpen(!open)}>
        <AtSign size={15} aria-hidden />
        {mentions.length > 0 && <span data-testid="bot-group-mentions-unread-dot" aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-[var(--bot-unread-bg)]" />}
      </ChromeIconButton>
    </span></PopoverAnchor>
    <PopoverContent align="end" aria-label={title} onOpenAutoFocus={event => {
      event.preventDefault();
      if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true });
    }} onCloseAutoFocus={event => {
      if (locating.current) { locating.current = false; event.preventDefault(); }
    }} className="flex max-h-[min(420px,80vh)] w-[380px] max-w-[calc(100vw-32px)] flex-col overflow-hidden p-0">
      {open && <section data-testid="group-mention-list" className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-default)] py-2.5 pl-3.5 pr-2">
          <h3 className="text-13 font-medium text-[var(--text-primary)]">{title}</h3>
          {mentions.length > 0 && onMarkAllRead && (
            <ChromeIconButton
              className="-my-1.5 shrink-0 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-60"
              aria-label={t('bots.groupChat.mask.catchup.markAll')}
              disabled={saving}
              onClick={() => onMarkAllRead()}
            >
              <CheckCheck size={17} aria-hidden />
            </ChromeIconButton>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {retryRead && <ErrorNotice role="alert" className="mx-1.5 mb-1.5"
            message={t('bots.groupChat.mask.catchup.markReadFailed')}
            actions={<Button type="button" size="md" variant="secondary" disabled={saving} onClick={retryRead}>{t('commonUi.retry')}</Button>} />}
          {mentions.map(entry => <MentionRow key={entry.messageId} entry={entry}
            onLocate={() => { locating.current = true; changeOpen(false); onLocate(entry); }} />)}
          {!mentions.length && <p className="px-2 py-3 text-13 text-[var(--text-secondary)]">{t('bots.groupChat.mask.catchup.empty')}</p>}
        </div>
      </section>}
    </PopoverContent>
  </Popover>;
}
