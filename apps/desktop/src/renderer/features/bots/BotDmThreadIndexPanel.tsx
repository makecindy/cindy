import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { ThreadPanel } from './ThreadPanel';
import type { ThreadPanelResize } from './useThreadPanelResize';

export interface BotDmThreadIndexRow {
  sessionId: string;
  rootSessionId: string;
  rootClientId: string;
  title: string;
  updatedAt: number;
}

export function BotDmThreadIndexPanel({ rows, status, resize, openingSessionId, onOpen, onRetryOpen, onRetry, onClose }: {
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
  return (
    <ThreadPanel title={t('bots.groupChat.server.thread.indexTitle')} resize={resize} onClose={onClose}>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {rows.map(row => (
          <button key={row.sessionId} type="button"
            aria-busy={row.sessionId === openingSessionId || undefined}
            className="block w-full rounded-lg px-3 py-2 text-left hover:bg-[var(--surface-hover)] aria-busy:bg-[var(--surface-hover)]"
            onClick={() => onOpen(row)}>
            <span className="block truncate text-13 text-[var(--text-primary)]">{row.title || t('bots.groupChat.server.topic')}</span>
            <span className="text-12 text-[var(--text-secondary)]">{new Date(row.updatedAt).toLocaleDateString()}</span>
          </button>
        ))}
        {rows.length === 0 && <p className="p-3 text-13 text-[var(--text-secondary)]">
          {status === 'loading' ? t('bots.groupChat.server.thread.syncingHistory')
            : status === 'failed' ? t('bots.dmThread.openFailed') : t('bots.groupChat.server.thread.indexEmptySearch')}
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
