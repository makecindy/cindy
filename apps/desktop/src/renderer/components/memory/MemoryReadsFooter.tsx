import { useState, type ReactNode } from 'react';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import { useInRouterContext, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { readMemoryReadReceipts, type MemoryReadReceipt } from '@cindy/maker-shared/memory-reads';
import { CHAT_BUBBLE_COLUMN_CLASS } from '@/components/chat/ChatBubble';
import { memoryEntriesRoute } from '@/components/settings/memoryEntriesRoute';
import type { LearningFooterSurface } from '@/features/bots/BotLearningFooter';
import { cn } from '@/lib/utils';
import type { MakerMemoryTaskLocation } from '../../../shared/makerMemoryEntries';

const TOGGLE_CLASS =
  'flex min-h-7 max-w-full items-center gap-1.5 text-left text-12 text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]';
const ITEM_CLASS =
  'flex min-h-6 max-w-full items-center gap-1.5 text-left text-12 text-[var(--text-tertiary)]';

/**
 * Quiet collapsible receipt under a reply whose turn called `memory_read`.
 * Collapsed by default ("Read N memories"); expanding lists the shard titles and scope labels,
 * and clicking an item on this computer jumps directly to that entry in the saved memories page.
 */
export function MemoryReadsFooter({
  reads,
  surface = 'task',
  task,
  compactTop = false,
}: {
  reads: unknown;
  surface?: LearningFooterSurface;
  /** Ordinary tasks: where the task runs, so a project receipt opens that project's memory. */
  task?: MakerMemoryTaskLocation;
  /** Use tighter top spacing when mounted right beneath a save receipt footer. */
  compactTop?: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const canOpen = useInRouterContext() && surface !== 'task-readonly';
  const items = readMemoryReadReceipts(reads);
  if (!items.length) return null;

  const summary = t('bots.learning.memoryReads', { count: items.length });
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const scopeLabel = (scope?: 'user' | 'project') =>
    scope === 'user'
      ? t('settings.memory.entries.userScope')
      : scope === 'project'
        ? t('bots.learning.memoryScopeProject')
        : null;

  return (
    <div
      className={cn(
        compactTop ? 'mt-1' : 'mt-2',
        'flex w-full min-w-0 flex-col items-start gap-0.5',
        CHAT_BUBBLE_COLUMN_CLASS,
      )}
      data-memory-reads-footer
    >
      <button
        type="button"
        className={TOGGLE_CLASS}
        aria-expanded={expanded}
        data-memory-reads-toggle
        onClick={() => setExpanded((value) => !value)}
      >
        <Brain size={13} className="shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{summary}</span>
        <Chevron size={12} className="shrink-0 opacity-75" aria-hidden />
      </button>
      {expanded ? (
        <ul
          className="flex w-full min-w-0 flex-col items-start gap-0.5 pl-5"
          data-memory-reads-list
        >
          {items.map((item) => {
            const scopeText = scopeLabel(item.scope);
            const key = `${item.scope ?? 'other'}:${item.key}`;
            const label = scopeText ? `${item.title} · ${scopeText}` : item.title;
            return (
              <li key={key} className="w-full min-w-0">
                {canOpen ? (
                  <OpenReadRow item={item} surface={surface} task={task}>
                    <span className="min-w-0 truncate underline underline-offset-4" title={label}>
                      {item.title}
                    </span>
                    {scopeText ? (
                      <span className="shrink-0 text-11 text-[var(--text-tertiary)] opacity-80">
                        {scopeText}
                      </span>
                    ) : null}
                  </OpenReadRow>
                ) : (
                  <p className={ITEM_CLASS} title={label}>
                    <span className="min-w-0 truncate">{item.title}</span>
                    {scopeText ? (
                      <span className="shrink-0 text-11 text-[var(--text-tertiary)] opacity-80">
                        {scopeText}
                      </span>
                    ) : null}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function OpenReadRow({
  item,
  surface,
  task,
  children,
}: {
  item: MemoryReadReceipt;
  surface: LearningFooterSurface;
  task?: MakerMemoryTaskLocation;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const [, setSearchParams] = useSearchParams();
  return (
    <button
      type="button"
      className={cn(ITEM_CLASS, 'hover:text-[var(--text-secondary)]')}
      onClick={() => {
        if (surface === 'task' || item.scope === 'user') {
          navigate(
            memoryEntriesRoute(
              item.scope === 'project' ? task : null,
              item.scope ? item.key : null,
            ),
          );
          return;
        }
        setSearchParams((current) => {
          const next = new URLSearchParams(current);
          next.set('settings', '1');
          next.set('settingsPage', 'memory');
          return next;
        });
      }}
    >
      {children}
    </button>
  );
}
