import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useWorktreeForSession } from '@/contexts/WorktreeContext';

export function WorktreeCheckoutNotice({
  sessionId,
  style,
}: {
  sessionId: string;
  style?: React.CSSProperties;
}) {
  const { t } = useTranslation();
  // Reservation state comes from the registry, independent of checkout liveness.
  const worktree = useWorktreeForSession(sessionId, { includeInvalid: true });
  if (!worktree?.pendingCommit || !worktree.branch) return null;

  return (
    <div
      role="status"
      className="mx-auto flex max-w-full items-start gap-2 rounded-xl border border-border bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text-secondary)]"
      style={style}
    >
      <Info aria-hidden="true" size={14} className="mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">
        {t('chat.worktreeCheckoutPending', { branch: worktree.branch })}
      </span>
    </div>
  );
}
