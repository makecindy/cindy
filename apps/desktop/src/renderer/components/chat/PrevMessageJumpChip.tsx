import { ArrowUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

export interface PrevMessageJumpChipProps {
  preview: string;
  onClick: () => void;
}

export function firstNonEmptyLine(raw: string): string {
  return raw.split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';
}

export function PrevMessageJumpChip({
  preview,
  onClick,
}: PrevMessageJumpChipProps) {
  const { t } = useTranslation();
  const label = t('chat.prevMessageJump', { preview });

  return (
    <button
      type="button"
      aria-label={label}
      title={preview}
      onClick={onClick}
      className={cn(
        'pointer-events-auto',
        'flex items-center justify-center',
        'h-7 w-7 rounded-full',
        'bg-popover text-popover-foreground',
        'border border-border shadow-[shadow:var(--shadow-menu)]',
        'transition-colors',
        'hover:bg-[var(--cmd-palette-item-hover)]',
        'focus-visible:outline-none',
        'animate-float-in',
      )}
    >
      <ArrowUp size={15} className="shrink-0" aria-hidden="true" />
    </button>
  );
}
