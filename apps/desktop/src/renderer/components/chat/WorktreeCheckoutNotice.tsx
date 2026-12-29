import { useLayoutEffect, useRef, useState } from 'react';
import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useRefreshWorktreeForSession, useWorktreeForSession } from '@/contexts/WorktreeContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { Button } from '@/components/ui/button';
import { isRecoveredProjectReservation } from '../../../shared/managedWorktreePaths';
import { dismissWorktreeRestoreBanner, isWorktreeRestoreBannerDismissed } from '@/lib/worktreeRestoreBannerDismissal';

interface NoticeProps {
  sessionId: string;
  busy?: boolean;
  style?: React.CSSProperties;
}

function RecoveredProjectNotice({ sessionId, generation, busy, style }: NoticeProps & { generation: string }) {
  const { t } = useTranslation();
  const refresh = useRefreshWorktreeForSession();
  const key = 'recovered-project:' + sessionId;
  const [dismissed, setDismissed] = useState(() => isWorktreeRestoreBannerDismissed(key, generation));
  const [phase, setPhase] = useState<'idle' | 'creating' | 'failed'>('idle');
  const active = useRef(false);
  const pending = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  if (dismissed) return null;
  const creating = phase === 'creating';
  const checkout = async () => {
    if (pending.current || busy) return;
    const owner = getDataOwnerGeneration();
    pending.current = true;
    setPhase('creating');
    try {
      const result = await window.electronAPI.worktreeCheckoutRecovered(sessionId, generation);
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (active.current) {
        if (result.ok) setDismissed(true);
        else setPhase('failed');
      }
      await refresh(sessionId);
    } catch {
      if (active.current && isDataOwnerGenerationCurrent(owner)) setPhase('failed');
    } finally {
      pending.current = false;
    }
  };
  return (
    <div role="status" style={style}
      className="mx-auto flex max-w-full flex-wrap items-center gap-2 rounded-xl border border-border bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text-secondary)]">
      <div className="flex min-w-0 flex-1 basis-64 items-start gap-2">
        <Info aria-hidden="true" size={14} className="mt-0.5 shrink-0" />
        <span className="min-w-0 break-words">
          {phase === 'failed' ? t('chat.recoveredWorktree.failed') : t('chat.recoveredWorktree.notice')}
        </span>
      </div>
      <div className="ml-auto flex flex-wrap justify-end gap-2">
        <Button type="button" size="xs" compact tone="quiet" disabled={creating} onClick={() => {
          dismissWorktreeRestoreBanner(key, generation);
          setDismissed(true);
        }}>{t('chat.recoveredWorktree.dismiss')}</Button>
        <Button type="button" size="xs" compact variant="secondary" disabled={busy || creating} loading={creating}
          onClick={() => void checkout()}>{t('chat.recoveredWorktree.create')}</Button>
      </div>
    </div>
  );
}

export function WorktreeCheckoutNotice({
  sessionId,
  busy,
  style,
}: NoticeProps) {
  const { t } = useTranslation();
  const worktree = useWorktreeForSession(sessionId, { includeInvalid: true });
  if (!worktree?.pendingCommit || !worktree.branch) return null;
  if (isRecoveredProjectReservation(worktree)) {
    return <RecoveredProjectNotice key={worktree.generation} sessionId={sessionId}
      generation={worktree.generation} busy={busy} style={style} />;
  }

  return (
    <div
      role="status"
      className="mx-auto flex max-w-full items-start gap-2 rounded-xl border border-border bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text-secondary)]"
      style={style}
    >
      <Info aria-hidden="true" size={14} className="mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">
        {t('chat.worktreeCheckoutPending', { workspace: worktree.name, branch: worktree.branch })}
      </span>
    </div>
  );
}
