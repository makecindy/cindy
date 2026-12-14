import { type Ref } from 'react';
import { GitBranch } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { CountBadge } from '@/components/ui/badge';
import { Tip } from '@/components/ui/tooltip';
import { useReviewDirtySummary } from '@/features/right-sidebar/plugins/review/useReviewGitState';

export interface ChangesToggleButtonProps {
  sessionId: string;
  deviceId: string | null;
  onToggle: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
}

export function ChangesToggleButton({ sessionId, deviceId, onToggle, buttonRef }: ChangesToggleButtonProps) {
  const { t } = useTranslation();
  const summary = useReviewDirtySummary(sessionId, deviceId);
  const count = summary.data?.dirty ? summary.data.totalFiles : 0;
  const label =
    count > 0
      ? t('ccAgent.workdirBrowse.changes.toggleWithCount', { count })
      : t('ccAgent.workdirBrowse.changes.toggle');
  return (
    <Tip text={label}>
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        onClick={onToggle}
        className={cn(
          'flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full',
          'text-sidebar-action-icon transition-colors',
          'hover:bg-sidebar-item-active hover:text-sidebar-item-active-foreground',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          count > 0 && 'gap-1 px-1',
        )}
      >
        <GitBranch size={14} strokeWidth={2} />
        {count > 0 && <CountBadge count={count} tone="unread" className="pointer-events-none" />}
      </button>
    </Tip>
  );
}
