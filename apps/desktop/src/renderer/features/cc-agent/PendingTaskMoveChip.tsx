import { useSyncExternalStore } from 'react';
import { FolderInput, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Session } from '@/lib/ccAgent.types';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Tip } from '@/components/ui/tooltip';
import {
  getPendingLocalTaskMoveNotice,
  subscribePendingLocalTaskMoveNotice,
} from './sidebar/taskMoveDispatch';

export function PendingTaskMoveChip({
  session,
}: {
  session: Pick<Session, 'id' | 'deviceLinkDeviceId'>;
}) {
  const { t } = useTranslation();
  const pending = useSyncExternalStore(
    subscribePendingLocalTaskMoveNotice,
    () => getPendingLocalTaskMoveNotice(session.id, session.deviceLinkDeviceId),
    () => null,
  );
  if (!pending) return null;

  const fullText = t('taskMove.banner.waiting', { name: pending.name });
  const label = t('taskMove.headerChip.waiting', { name: pending.name });
  const cancelLabel = t('taskMove.banner.cancel');

  return (
    <span
      role="status"
      aria-label={fullText}
      data-pending-task-move-chip=""
      className="ml-1.5 inline-flex h-6 min-w-[44px] max-w-[168px] shrink items-center gap-1 rounded-full bg-[var(--surface-chip)] pl-2 pr-1 text-11 text-[var(--text-secondary)]"
      style={WINDOW_NO_DRAG_STYLE}
    >
      <Tip text={fullText} side="bottom">
        <span className="inline-flex min-w-0 flex-1 items-center gap-1">
          <FolderInput size={12} aria-hidden="true" className="shrink-0" />
          <span className="min-w-0 truncate" title={fullText}>{label}</span>
        </span>
      </Tip>
      <Tip text={cancelLabel} side="bottom">
        <button
          type="button"
          onClick={pending.cancel}
          aria-label={cancelLabel}
          className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <X size={11} strokeWidth={2} aria-hidden="true" />
        </button>
      </Tip>
    </span>
  );
}
