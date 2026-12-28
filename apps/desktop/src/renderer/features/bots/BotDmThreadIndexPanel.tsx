import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { BotDmThreadIndexRows, type IndexedTopic } from './BotDmThreadIndexRows';
import { ThreadPanel } from './ThreadPanel';
import type { ThreadPanelResize } from './useThreadPanelResize';

export interface BotDmThreadIndexRow extends IndexedTopic {
  rootSessionId: string;
  rootClientId: string;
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
        <BotDmThreadIndexRows topics={rows} openingSessionId={openingSessionId} onOpen={onOpen} />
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
