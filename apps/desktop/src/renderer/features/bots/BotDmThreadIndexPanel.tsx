import { Component, createRef, type ReactNode } from 'react';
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

class SteadyRows extends Component<{ rows: readonly BotDmThreadIndexRow[]; children: ReactNode }> {
  private readonly listRef = createRef<HTMLDivElement>();

  private placeOf(row: Element) {
    return row.getBoundingClientRect().top - this.listRef.current!.getBoundingClientRect().top;
  }

  getSnapshotBeforeUpdate(previous: Readonly<{ rows: readonly BotDmThreadIndexRow[] }>) {
    const list = this.listRef.current;
    if (!list || list.scrollTop <= 0 || previous.rows === this.props.rows) return null;
    return [...list.querySelectorAll('[data-topic-session]')]
      .map((row) => ({ row, place: this.placeOf(row), height: row.getBoundingClientRect().height }))
      .filter(({ place, height }) => place + height > 0 && place < list.clientHeight);
  }

  componentDidUpdate(_props: unknown, _state: unknown, seen: ReturnType<SteadyRows['getSnapshotBeforeUpdate']>) {
    const list = this.listRef.current;
    if (!list || !seen) return;
    const shifts = seen.filter(({ row }) => list.contains(row))
      .map(({ row, place }) => this.placeOf(row) - place).sort((a, b) => a - b);
    const lower = shifts[Math.ceil(shifts.length / 2) - 1] ?? 0;
    const upper = shifts[Math.floor(shifts.length / 2)] ?? 0;
    const shift = Math.abs(lower) < Math.abs(upper) ? lower : upper;
    if (shift !== 0) list.scrollTop += shift;
  }

  render() {
    return <div ref={this.listRef} className="min-h-0 flex-1 overflow-y-auto p-2 [overflow-anchor:none]">{this.props.children}</div>;
  }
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
  return (
    <ThreadPanel title={t('bots.groupChat.server.thread.indexTitle')} resize={resize} onClose={onClose}>
      <SteadyRows rows={rows}>
        <BotDmTopicRename topics={rows} deviceId={deviceId}>
          {(topics, pinControls) => (
            <BotDmThreadIndexRows {...pinControls} topics={topics} openingSessionId={openingSessionId} onOpen={onOpen} />
          )}
        </BotDmTopicRename>
        {rows.length === 0 && <p className="p-3 text-13 text-[var(--text-secondary)]">
          {status === 'loading' ? t('bots.groupChat.server.thread.syncingHistory')
            : status === 'failed' ? t('bots.dmThread.openFailed') : t('bots.dmThread.empty')}
        </p>}
        {status === 'failed' && onRetry && (
          <Button variant="secondary" size="sm" className="mx-3" onClick={onRetry}>{t('bots.retry')}</Button>
        )}
      </SteadyRows>
      {onRetryOpen && (
        <div role="alert" className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border-default)] px-5 py-3">
          <p className="text-13 text-[var(--text-secondary)]">{t('bots.dmThread.openFailed')}</p>
          <Button variant="secondary" size="sm" onClick={onRetryOpen}>{t('bots.retry')}</Button>
        </div>
      )}
    </ThreadPanel>
  );
}
