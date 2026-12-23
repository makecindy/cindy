import { ArrowUp } from 'lucide-react';
import { useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { usePrevUserMessageInView } from './usePrevUserMessageInView';

export interface PrevMessageJumpChipHostProps {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  portalTarget: HTMLElement | null;
  userMessageIds: readonly string[];
  previewById: ReadonlyMap<string, string>;
  resetKey?: string;
  enabled: boolean;
  onJump: (clientId: string) => void;
}

export function PrevMessageJumpChipHost({
  scrollRef,
  portalTarget,
  userMessageIds,
  previewById,
  resetKey,
  enabled,
  onJump,
}: PrevMessageJumpChipHostProps) {
  const { displayId, suppressAfterClick } = usePrevUserMessageInView({
    scrollRef,
    userMessageIds,
    resetKey,
    enabled,
  });
  const preview = displayId != null ? firstNonEmptyLine(previewById.get(displayId) ?? '') : '';
  const onClick = useCallback(() => {
    if (displayId == null) return;
    onJump(displayId);
    suppressAfterClick();
  }, [displayId, onJump, suppressAfterClick]);
  if (!portalTarget || displayId == null) return null;
  return createPortal(
    <PrevMessageJumpChip preview={preview} onClick={onClick} />,
    portalTarget,
  );
}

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
