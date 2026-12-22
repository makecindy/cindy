import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { formatTaskElapsed, useNowTicker } from '@/components/chat/AgentTaskLiveDetails';
import { formatWorktreeCreationProgress } from '@/lib/worktreeCreationStore';
import type { WorktreeProvisioningProgress } from '../../../shared/worktreeProvisioning';

const ELAPSED_VISIBLE_AFTER_MS = 3_000;

interface WorktreeCreatingOverlayProps {
  branchName: string;
  startedAt?: number;
  progress?: WorktreeProvisioningProgress;
}

export function WorktreeCreatingOverlay({ branchName, startedAt, progress }: WorktreeCreatingOverlayProps) {
  const { t } = useTranslation();
  const now = useNowTicker(startedAt !== undefined);
  const elapsedMs = startedAt === undefined ? 0 : Math.max(0, now - startedAt);
  const showElapsed = startedAt !== undefined && elapsedMs >= ELAPSED_VISIBLE_AFTER_MS;
  const progressText = formatWorktreeCreationProgress(progress, t);
  const subtitle = progressText
    ? `${t('newChat.worktreeCreatingOverlay.subtitle', { branch: branchName })} · ${progressText}`
    : t('newChat.worktreeCreatingOverlay.subtitle', { branch: branchName });

  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'flex w-full items-center justify-between gap-3',
        'h-[90px] rounded-xl px-4',
        'bg-[hsl(var(--content-area))]',
        'border border-[hsl(var(--sidebar-border))]',
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <div
          className={cn(
            'flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
            'bg-[hsl(var(--sidebar-item-hover))]',
          )}
        >
          <Spinner size={16} className="text-[var(--workingdir-icon)]" />
        </div>
        <div className="flex min-w-0 flex-col gap-0.5">
          <div
            className="truncate text-14 font-medium leading-tight text-[var(--msg-assistant-text)]"
            title={t('newChat.worktreeCreatingOverlay.heading')}
          >
            {t('newChat.worktreeCreatingOverlay.heading')}
          </div>
          <div
            className="truncate text-12 font-normal leading-tight text-[var(--workingdir-text)]"
            title={subtitle}
          >
            {subtitle}
          </div>
        </div>
      </div>
      {showElapsed ? (
        <div
          aria-hidden
          className="shrink-0 text-12 font-normal leading-tight tabular-nums text-[var(--workingdir-text)]"
        >
          {t('newChat.worktreeCreatingOverlay.elapsed', { duration: formatTaskElapsed(elapsedMs, t) })}
        </div>
      ) : (
        <div aria-hidden className="h-8 w-8 shrink-0" />
      )}
    </div>
  );
}
