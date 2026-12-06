import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { makerApiForSticky } from '@/lib/makerTransport';
import { makerChatStore, type QueuedMessage } from '@/lib/makerChatStore';
import type { QueueSteerPreview } from '../../../shared/agentInputQueue';
import { getPendingQueueRowPresentation } from './pendingQueueRowPresentation';

export function QueueSteerAllButton({ sessionId, queue, available, permissionMode, onRetain }: { sessionId: string; queue: QueuedMessage[]; available: boolean; permissionMode?: string | null; onRetain: (running: boolean) => void }) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<QueueSteerPreview | null>(null);
  const [previewQueue, setPreviewQueue] = useState<QueuedMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const api = makerApiForSticky(sessionId).input;
  const eligible = preview?.rows.filter((row) => !row.reason) ?? [];
  const remaining = preview?.rows.filter((row) => row.reason) ?? [];
  const otherSourceCount = previewQueue.filter((row) => row.origin?.kind !== 'session').length;
  const textFor = (id: string) => {
    const row = previewQueue.find((item) => item.clientId === id);
    if (!row) return '';
    const presentation = getPendingQueueRowPresentation(row);
    if (presentation.isSyntheticTrigger || preview?.rows.find((item) => item.clientId === id)?.reason === 'synthetic') return t('newChat.pendingQueue.steerAllReason.synthetic');
    return presentation.displayText;
  };
  const load = async () => {
    setBusy(true);
    setPreview(null);
    const rows = queue.filter(row => row.origin?.kind === 'session');
    setPreviewQueue(queue);
    try {
      const result = await api.previewQueueSteer(sessionId);
      // Optimistic local rows are not yet owned by the host; never include them
      // in the selection even if a delayed enqueue ACK arrives while loading.
      const pendingIds = new Set(rows.filter((row) => row.isPendingEnqueue).map((row) => row.clientId));
      setPreview({ ...result, rows: [
        ...result.rows.filter((row) => rows.some((entry) => entry.clientId === row.clientId)).map((row) => pendingIds.has(row.clientId) ? { ...row, reason: 'pending' as const } : row),
        ...rows.filter((row) => pendingIds.has(row.clientId) && !result.rows.some((entry) => entry.clientId === row.clientId))
          .map((row) => ({ clientId: row.clientId, reason: 'pending' as const })),
      ] });
    } catch {
      setOpen(false);
      onRetain(false);
      toast.error(t('newChat.pendingQueue.steerAllError'));
    } finally { setBusy(false); }
  };
  const confirm = async () => {
    if (!preview?.token || busy) return;
    setBusy(true);
    onRetain(true);
    try {
      const result = await api.executeQueueSteer(sessionId, preview.token, eligible.map((row) => row.clientId));
      setOpen(false);
      if (result.remaining) toast.info(t('newChat.pendingQueue.steerAllResult', { ...result }));
      void makerChatStore.refreshInputProjection(sessionId);
    } catch { toast.error(t('newChat.pendingQueue.steerAllError')); }
    finally { setBusy(false); setOpen(false); onRetain(false); }
  };
  return (
    <div className="flex justify-end py-2">
      <Popover open={open} onOpenChange={(next) => { if (busy) return; setOpen(next); onRetain(next); if (next) void load(); }}>
        <Tip text={t('newChat.pendingQueue.steerAllHint')} side="top"><PopoverTrigger asChild>
          <Button variant="secondary" size="sm" disabled={!available || busy}>{t('newChat.pendingQueue.steerAll')}</Button>
        </PopoverTrigger></Tip>
        <PopoverContent align="end" className="w-80 max-w-[90vw]">
          {preview && (
            <div className="flex max-h-[50vh] flex-col gap-4 overflow-y-auto">
              <div className="flex flex-col gap-2">
                <div className="text-12 font-medium text-[var(--cmd-palette-item-meta)]">{t('newChat.pendingQueue.steerAllIncluded', { count: eligible.length })}</div>
                {eligible.map((row) => <div className="truncate text-12" key={row.clientId}>{textFor(row.clientId)}</div>)}
              </div>
              <div className="flex flex-col gap-2">
                <div className="text-12 font-medium text-[var(--cmd-palette-item-meta)]">{t('newChat.pendingQueue.steerAllExcluded', { count: remaining.length + otherSourceCount })}</div>
                {remaining.map((row) => <div key={row.clientId} className="text-12">
                  <div className="truncate">{textFor(row.clientId)}</div>
                  <div className="text-[var(--text-secondary)]">{t('newChat.pendingQueue.steerAllReason.' + row.reason)}</div>
                </div>)}
                {otherSourceCount > 0 && <div className="text-12 text-[var(--text-secondary)]">{t('newChat.pendingQueue.steerAllOtherSources', { count: otherSourceCount })}</div>}
              </div>
              {permissionMode === 'auto' && eligible.length >= 2 && (
                <p className="text-12 text-[var(--text-secondary)]">{t('newChat.pendingQueue.steerAllAutoReviewNotice')}</p>
              )}
              <Button disabled={busy || !available || !preview.token || eligible.length < 2} onClick={() => void confirm()}>{t('newChat.pendingQueue.steerAllConfirm', { count: eligible.length })}</Button>
            </div>
          )}
          {!preview && busy && <div role="status" className="flex min-h-12 items-center justify-center gap-2 text-13 text-[var(--text-secondary)]"><Spinner size={16} />{t('ccAgent.common.loading')}</div>}
        </PopoverContent>
      </Popover>
    </div>
  );
}
