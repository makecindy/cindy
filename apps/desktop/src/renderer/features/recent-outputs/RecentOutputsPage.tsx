import { useEffect, useMemo, useRef, useState } from 'react';
import { FileBox, MessageSquare, MoreHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { useFileChipContextMenu } from '@/components/chat/useFileChipContextMenu';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { FileTypeTile } from '@/components/ui/file-type-tile';
import { SearchInput } from '@/components/ui/search-input';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { useAuth } from '@/contexts/AuthContext';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import type { RecentOutputItem } from '../../../shared/recentOutputs';
import { groupOutputsByDay, type RecentOutputsDay } from './recentOutputsList';
import { useRecentOutputs } from './useRecentOutputs';

function OutputRow({
  item,
  onOpen,
  onOpenTask,
}: {
  item: RecentOutputItem;
  onOpen: (item: RecentOutputItem) => void;
  onOpenTask: (item: RecentOutputItem) => void;
}) {
  const { t, i18n } = useTranslation();
  const { openAt, onContextMenu, menu } = useFileChipContextMenu({
    fileName: item.name,
    getAbsPath: () => item.path,
  });
  const time = new Date(item.createdAt).toLocaleTimeString(i18n.language, {
    hour: '2-digit',
    minute: '2-digit',
  });
  return (
    <li
      className="group flex min-w-0 items-center gap-3 border-b border-[var(--border-default)] px-3 py-2.5 last:border-b-0 hover:bg-[var(--surface-hover)]"
      onContextMenu={item.missing ? undefined : onContextMenu}
    >
      <span className={cn('shrink-0', item.missing && 'opacity-50')}>
        <FileTypeTile name={item.name} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
        {item.missing ? (
          <span className="flex w-full min-w-0 items-baseline gap-2 text-13">
            <span className="min-w-0 truncate text-[var(--text-tertiary)]">{item.name}</span>
            <span className="shrink-0 text-xs text-[var(--text-secondary)]">
              {t('recentOutputs.missing')}
            </span>
          </span>
        ) : (
          <Tip text={item.path}>
            <button
              type="button"
              className="focus-ring max-w-full truncate rounded-sm text-left text-13 font-medium text-[var(--text-primary)] hover:underline"
              onClick={() => onOpen(item)}
            >
              {item.name}
            </button>
          </Tip>
        )}
        <Tip text={item.sessionTitle}>
          <button
            type="button"
            className="focus-ring flex max-w-full items-center gap-1 rounded-sm text-left text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline"
            aria-label={t('recentOutputs.openTaskNamed', { title: item.sessionTitle })}
            onClick={() => onOpenTask(item)}
          >
            <MessageSquare size={12} className="shrink-0" aria-hidden />
            <span className="min-w-0 truncate">{item.sessionTitle}</span>
          </button>
        </Tip>
      </div>
      <time
        className="shrink-0 text-xs tabular-nums text-[var(--text-tertiary)]"
        dateTime={new Date(item.createdAt).toISOString()}
      >
        {time}
      </time>
      <span className="flex w-7 shrink-0 justify-center">
        {item.missing ? null : (
          <Tip text={t('recentOutputs.more')}>
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              size="sm"
              className="w-7 px-0"
              aria-label={t('recentOutputs.moreNamed', { name: item.name })}
              onClick={(event) => {
                const box = event.currentTarget.getBoundingClientRect();
                openAt(box.left, box.bottom, event.currentTarget);
              }}
            >
              <MoreHorizontal size={14} aria-hidden />
            </Button>
          </Tip>
        )}
      </span>
      {menu}
    </li>
  );
}

function CenteredNote({ title, description }: { title: string; description?: string }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--surface-chip)]">
        <FileBox size={28} strokeWidth={1.5} className="text-[var(--text-tertiary)]" aria-hidden />
      </div>
      <h2 className="text-base font-medium text-[var(--text-primary)]">{title}</h2>
      {description ? (
        <p className="max-w-md text-13 text-[var(--text-secondary)]">{description}</p>
      ) : null}
    </div>
  );
}

export function RecentOutputsPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { dataOwnerId } = useAuth();
  const [search, setSearch] = useState('');
  const view = useRecentOutputs(search, dataOwnerId);
  const { items, started, loading, failed, hasMore, loadMore, recheck } = view;
  const days = useMemo(() => groupOutputsByDay(items), [items]);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const end = endRef.current;
    if (!end || loading || failed || !hasMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore();
      },
      { rootMargin: '400px' },
    );
    observer.observe(end);
    return () => observer.disconnect();
  }, [failed, hasMore, items.length, loadMore, loading]);

  const openFile = async (item: RecentOutputItem) => {
    const result = await window.electronAPI.openPath(item.path)
      .catch(() => ({ success: false }));
    if (!shouldShowOpenPathError(result)) return;
    toast.error(t('recentOutputs.openFailed', { name: item.name }));
    await recheck(item);
  };

  const openTask = async (item: RecentOutputItem) => {
    const route = await resolveSessionRoute(item.sessionId);
    navigate(route, item.anchor
      ? { state: { searchJump: {
          kind: 'conversation-search',
          sessionId: item.sessionId,
          messageId: item.anchor.messageId,
          messageClientId: item.anchor.messageClientId,
        } } }
      : undefined);
  };

  const dayLabel = (day: RecentOutputsDay) => {
    if (day.daysAgo === 0) return t('ccAgent.sidebar.dateGroup.today');
    if (day.daysAgo === 1) return t('ccAgent.sidebar.dateGroup.yesterday');
    return day.date.toLocaleDateString(i18n.language, {
      ...(day.date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
      month: 'long',
      day: 'numeric',
      weekday: 'short',
    });
  };

  const settledEmpty = started && !items.length && !hasMore && !loading && !failed;
  return (
    <div className="app-wallpaper-surface flex h-full w-full flex-col bg-[hsl(var(--content-area))]">
      <header
        className="flex min-h-[52px] shrink-0 items-center justify-between gap-4 border-b border-[var(--border-default)] px-5 py-2.5"
        style={WINDOW_DRAG_STYLE}
      >
        <div className="flex shrink-0 items-center gap-2.5" style={WINDOW_NO_DRAG_STYLE}>
          <FileBox size={17} strokeWidth={1.75} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
          <h1 className="whitespace-nowrap text-base font-medium leading-none text-[var(--text-primary)]">
            {t('recentOutputs.title')}
          </h1>
        </div>
        <div className="w-60 min-w-0 shrink" style={WINDOW_NO_DRAG_STYLE}>
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder={t('recentOutputs.searchPlaceholder')}
            aria-label={t('recentOutputs.searchPlaceholder')}
          />
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 [scrollbar-gutter:stable_both-edges]">
        <div className="mx-auto flex w-full max-w-[800px] flex-col gap-5">
          {days.map((day) => (
            <section key={day.key} className="flex flex-col gap-2">
              <h2 className="px-1 text-xs font-medium text-[var(--text-secondary)]">{dayLabel(day)}</h2>
              <ul className="overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--surface)]">
                {day.items.map((item) => (
                  <OutputRow
                    key={item.key}
                    item={item}
                    onOpen={(target) => void openFile(target)}
                    onOpenTask={(target) => void openTask(target)}
                  />
                ))}
              </ul>
            </section>
          ))}
          {settledEmpty ? (
            view.query ? (
              <CenteredNote title={t('recentOutputs.noMatch', { query: view.query })} />
            ) : (
              <CenteredNote
                title={t('recentOutputs.emptyTitle')}
                description={t('recentOutputs.emptyDescription')}
              />
            )
          ) : null}
          {failed ? (
            <div role="alert" className="flex items-center justify-center gap-3 py-4 text-13 text-[var(--text-secondary)]">
              {t('recentOutputs.loadFailed')}
              <Button type="button" variant="secondary" size="sm" onClick={loadMore}>
                {t('commonUi.retry')}
              </Button>
            </div>
          ) : null}
          {loading ? (
            <div role="status" className="flex items-center justify-center gap-2 py-4 text-xs text-[var(--text-tertiary)]">
              <Spinner size={14} />
              {t(started ? 'recentOutputs.lookingBack' : 'recentOutputs.loading')}
            </div>
          ) : null}
          <div ref={endRef} aria-hidden />
        </div>
      </div>
    </div>
  );
}
