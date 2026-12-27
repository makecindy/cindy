import { ChevronRight } from 'lucide-react';
import { useLayoutEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Collapse } from '@/components/ui/collapse';
import { useExpandedBlockMemory } from '@/hooks/useExpandedBlockMemory';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import { cn } from '@/lib/utils';
import { CHAT_CHEVRON_TRANSITION_CLASS, CHAT_COLOR_TRANSITION_CLASS, CHAT_FOCUS_CLASS } from './chatChrome';

export function ProgressDisclosure({ blockId, reveal, children }: {
  blockId: string;
  reveal: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  // Remember only explicit collapses so unseen messages start open.
  const { expanded: collapsed, setExpanded: setCollapsed } = useExpandedBlockMemory(blockId);
  useLayoutEffect(() => {
    if (reveal) setCollapsed(false);
  }, [reveal, setCollapsed]);
  const open = reveal || !collapsed;
  return (
    <>
      <button
        type="button"
        data-scroll-disclosure-header=""
        data-chat-copy-exclude
        {...{ [SHARE_EXCLUDE_ATTR]: '' }}
        aria-expanded={open}
        onClick={() => setCollapsed(open)}
        className={cn(
          'inline-flex cursor-pointer select-none items-center gap-1 rounded-lg px-1 py-0.5 text-12 leading-5',
          'text-[var(--text-secondary)] hover:bg-[var(--msg-code-inline-bg)] hover:text-[var(--text-primary)]',
          CHAT_COLOR_TRANSITION_CLASS, CHAT_FOCUS_CLASS,
        )}
      >
        <ChevronRight size={14} aria-hidden className={cn(CHAT_CHEVRON_TRANSITION_CLASS, open && 'rotate-90')} />
        {open ? t('chat.userMessage.collapseLongMessage') : t('chat.userMessage.expandLongMessage')}
      </button>
      <Collapse open={open}>{children}</Collapse>
    </>
  );
}
