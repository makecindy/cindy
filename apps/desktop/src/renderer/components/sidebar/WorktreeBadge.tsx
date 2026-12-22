import { GitBranch } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { useWorktreeForSession } from '@/contexts/WorktreeContext';
import { createLogger } from '@/lib/logger';

const log = createLogger('WorktreeBadge');

export interface WorktreeBadgeProps {
  sessionId: string;
  size?: number;
  className?: string;
}

export function WorktreeBadge({
  sessionId,
  size = 14,
  className,
}: WorktreeBadgeProps) {
  const meta = useWorktreeForSession(sessionId);
  if (!meta) return null;

  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          aria-label={`worktree: ${meta.branch}`}
          onClick={(e) => {
            e.stopPropagation();
            window.electronAPI
              .worktreeReveal({ path: meta.path })
              .catch((err) => {
                log.warn('reveal failed:', err);
              });
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className={cn(
            'shrink-0 inline-flex items-center justify-center rounded-lg',
            'size-5 text-sidebar-action-icon hover:text-foreground',
            'transition-colors focus:outline-none',
            className,
          )}
        >
          <GitBranch size={size} strokeWidth={1.5} />
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content side="top" variant="mono">
        <div className="flex flex-col gap-0.5">
          <span>branch: {meta.branch}</span>
          <span>path: {meta.path}</span>
        </div>
      </Tooltip.Content>
    </Tooltip.Root>
  );
}
