import { useState, type ReactNode } from 'react';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import { useInRouterContext, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { readMemoryReadReceipts, type MemoryReadReceipt } from '@cindy/maker-shared/memory-reads';
import { CHAT_BUBBLE_COLUMN_CLASS } from '@/components/chat/ChatBubble';
import { useMemoryEntryInspector } from '@/components/memory/memoryEntryInspectorContext';
import { memoryEntriesRoute } from '@/components/settings/memoryEntriesRoute';
import type { LearningFooterSurface } from '@/features/bots/BotLearningFooter';
import { cn } from '@/lib/utils';
import type { MakerMemoryTaskLocation } from '../../../shared/makerMemoryEntries';

const TOGGLE_CLASS =
  'flex min-h-7 max-w-full items-center gap-1.5 text-left text-12 text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]';
const ITEM_CLASS =
  'flex min-h-6 max-w-full items-center gap-1.5 text-left text-12 text-[var(--text-tertiary)]';

export function MemoryReadsFooter({
  reads,
  surface = 'task',
  task,
  remoteDeviceId = null,
  compactTop = false,
}: {
  reads: unknown;
  surface?: LearningFooterSurface;
  task?: MakerMemoryTaskLocation;
  remoteDeviceId?: string | null;
  compactTop?: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const inRouter = useInRouterContext();
  const inspector = useMemoryEntryInspector();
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

  const canOpenItem = (item: MemoryReadReceipt): boolean => {
    if (surface === 'task-readonly') return false;
    const opensMakerMemory = surface === 'task' || item.scope === 'user';
    if (!opensMakerMemory) return inRouter;
    if (!item.scope) return !remoteDeviceId && inRouter;
    return remoteDeviceId ? Boolean(inspector) : Boolean(inspector) || inRouter;
  };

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
        <Chevron size={12} className="shrink-0" aria-hidden />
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
            const clickable = canOpenItem(item);
            return (
              <li key={key} className="w-full min-w-0">
                {clickable ? (
                  <OpenReadRow
                    item={item}
                    surface={surface}
                    task={task}
                    remoteDeviceId={remoteDeviceId}
                    inRouter={inRouter}
                  >
                    <span className="min-w-0 truncate underline underline-offset-4" title={label}>
                      {item.title}
                    </span>
                    {scopeText ? (
                      <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
                        {scopeText}
                      </span>
                    ) : null}
                  </OpenReadRow>
                ) : (
                  <p className={ITEM_CLASS} title={label}>
                    <span className="min-w-0 truncate">{item.title}</span>
                    {scopeText ? (
                      <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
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
  remoteDeviceId,
  inRouter,
  children,
}: {
  item: MemoryReadReceipt;
  surface: LearningFooterSurface;
  task?: MakerMemoryTaskLocation;
  remoteDeviceId?: string | null;
  inRouter: boolean;
  children: ReactNode;
}) {
  const inspector = useMemoryEntryInspector();
  if (inRouter) {
    return (
      <RoutedOpenReadRow
        item={item}
        surface={surface}
        task={task}
        remoteDeviceId={remoteDeviceId}
      >
        {children}
      </RoutedOpenReadRow>
    );
  }
  return (
    <button
      type="button"
      className={cn(ITEM_CLASS, 'hover:text-[var(--text-secondary)]')}
      onClick={() => {
        if (!inspector || !item.scope) return;
        inspector.open({
          deviceId: remoteDeviceId,
          scope: item.scope,
          task: item.scope === 'project' ? task : null,
          filename: item.key,
          title: item.title,
        });
      }}
    >
      {children}
    </button>
  );
}

function RoutedOpenReadRow({
  item,
  surface,
  task,
  remoteDeviceId,
  children,
}: {
  item: MemoryReadReceipt;
  surface: LearningFooterSurface;
  task?: MakerMemoryTaskLocation;
  remoteDeviceId?: string | null;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const [, setSearchParams] = useSearchParams();
  const inspector = useMemoryEntryInspector();
  return (
    <button
      type="button"
      className={cn(ITEM_CLASS, 'hover:text-[var(--text-secondary)]')}
      onClick={() => {
        if (surface === 'task' || item.scope === 'user') {
          if (inspector && item.scope) {
            inspector.open({
              deviceId: remoteDeviceId,
              scope: item.scope,
              task: item.scope === 'project' ? task : null,
              filename: item.key,
              title: item.title,
            });
            return;
          }
          if (!remoteDeviceId) {
            navigate(
              memoryEntriesRoute(
                item.scope === 'project' ? task : null,
                item.scope ? item.key : null,
              ),
            );
          }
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
