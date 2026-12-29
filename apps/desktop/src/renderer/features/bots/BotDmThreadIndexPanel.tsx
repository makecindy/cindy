import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { BotDmThreadIndexRows, type IndexedTopic } from './BotDmThreadIndexRows';
import { BotDmTopicRename } from './BotDmTopicRename';
import { ThreadPanel } from './ThreadPanel';
import type { ThreadPanelResize } from './useThreadPanelResize';

export interface BotDmThreadIndexRow extends IndexedTopic {
  rootSessionId: string;
  rootClientId: string;
}

function useSteadyRows(rows: readonly BotDmThreadIndexRow[]) {
  const listRef = useRef<HTMLDivElement>(null);
  const placed = useRef(new Map<Element, { top: number; bottom: number }>());
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const origin = list.getBoundingClientRect().top - list.scrollTop;
    const next = new Map([...list.querySelectorAll('[data-topic-session]')].map((row) => {
      const { top, bottom } = row.getBoundingClientRect();
      return [row, { top: top - origin, bottom: bottom - origin }] as const;
    }));
    const shifts = list.scrollTop > 0 ? [...placed.current].flatMap(([row, before]) => {
      const after = next.get(row);
      return after && before.bottom > list.scrollTop && before.top < list.scrollTop + list.clientHeight
        ? [after.top - before.top] : [];
    }).sort((a, b) => a - b) : [];
    placed.current = next;
    const lower = shifts[Math.ceil(shifts.length / 2) - 1] ?? 0;
    const upper = shifts[Math.floor(shifts.length / 2)] ?? 0;
    const shift = Math.abs(lower) < Math.abs(upper) ? lower : upper;
    if (shift !== 0) list.scrollTop += shift;
  }, [rows]);
  return listRef;
}

export function BotDmThreadIndexPanel({ deviceId, rows, status, resize, openingSessionId, onOpen, onRetryOpen, onRetry, onClose }: {
  deviceId?: string;
  rows: readonly BotDmThreadIndexRow[];
  status: 'loading' | 'failed' | 'ready';
  resize: ThreadPanelResize;
  openingSessionId?: string | null;
  onOpen: (row: BotDmThreadIndexRow) => void;
  onRetryOpen?: () => void;
  onRetry?: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const listRef = useSteadyRows(rows);
  return (
    <ThreadPanel title={t('bots.groupChat.server.thread.indexTitle')} resize={resize} onClose={onClose}>
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-2 [overflow-anchor:none]">
        <BotDmTopicRename topics={rows} deviceId={deviceId}>
          {(topics) => <BotDmThreadIndexRows topics={topics} openingSessionId={openingSessionId} onOpen={onOpen} />}
        </BotDmTopicRename>
        {rows.length === 0 && <p className="p-3 text-13 text-[var(--text-secondary)]">
          {status === 'loading' ? t('bots.groupChat.server.thread.syncingHistory')
            : status === 'failed' ? t('bots.dmThread.openFailed') : t('bots.dmThread.empty')}
        </p>}
        {status === 'failed' && onRetry && (
          <Button variant="secondary" size="sm" className="mx-3" onClick={onRetry}>{t('bots.retry')}</Button>
        )}
      </div>
      {onRetryOpen && (
        <div role="alert" className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border-default)] px-5 py-3">
          <p className="text-13 text-[var(--text-secondary)]">{t('bots.dmThread.openFailed')}</p>
          <Button variant="secondary" size="sm" onClick={onRetryOpen}>{t('bots.retry')}</Button>
        </div>
      )}
    </ThreadPanel>
  );
}
