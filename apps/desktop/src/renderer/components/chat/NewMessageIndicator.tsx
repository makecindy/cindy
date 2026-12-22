import { ArrowDown } from 'lucide-react';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

export interface NewMessageIndicatorProps {
  visible: boolean;
  count: number;
  onClick: () => void;
  bottomOffset: number;
}

export function NewMessageIndicator({
  visible,
  count,
  onClick,
  bottomOffset,
}: NewMessageIndicatorProps) {
  const { t } = useTranslation();
  const displayedCount = useRef(count);
  if (visible && count > 0) displayedCount.current = count;
  const label = t('chat.newMessageIndicator.aria', { count: displayedCount.current });

  return (
    <div
      aria-live="polite"
      aria-atomic="true"
      aria-hidden={!visible}
      style={{ bottom: bottomOffset }}
      className={cn(
        'absolute left-1/2 z-page-top w-max max-w-[calc(100%-1rem)] -translate-x-1/2',
        'transition-[transform,opacity] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
        visible
          ? 'pointer-events-auto translate-y-0 opacity-100'
          : 'pointer-events-none translate-y-2 opacity-0',
      )}
    >
      <button
        type="button"
        aria-label={label}
        title={label}
        tabIndex={visible ? 0 : -1}
        onClick={onClick}
        className={cn(
          'flex h-8 max-w-full items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5',
          'border border-[var(--msg-tool-card-border)]',
          'bg-[hsl(var(--content-area))] shadow-[shadow:var(--shadow-menu)]',
          'text-12 font-medium leading-none text-[var(--msg-tool-text)]',
          'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
          'hover:[background-image:linear-gradient(var(--cmd-palette-item-hover),var(--cmd-palette-item-hover))] active:scale-[0.98]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))]',
        )}
      >
        <ArrowDown size={14} className="shrink-0" />
        <span className="min-w-0 translate-y-[0.5px] truncate">
          {t('chat.newMessageIndicator.label', { count: displayedCount.current })}
        </span>
      </button>
    </div>
  );
}
