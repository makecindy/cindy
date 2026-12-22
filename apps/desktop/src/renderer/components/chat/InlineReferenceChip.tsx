import type { KeyboardEventHandler, MouseEventHandler, ReactNode, Ref } from 'react';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { activateInlineLinkFromKeyboard } from './linkInteraction';

export interface InlineReferenceChipProps {
  label: string;
  icon?: ReactNode;
  tooltip?: ReactNode;
  tooltipMono?: boolean;
  tooltipContentClassName?: string;
  selected?: boolean;
  onClick?: MouseEventHandler<HTMLSpanElement>;
  onMouseDown?: MouseEventHandler<HTMLSpanElement>;
  onAuxClick?: MouseEventHandler<HTMLSpanElement>;
  onContextMenu?: MouseEventHandler<HTMLSpanElement>;
  chipRef?: Ref<HTMLSpanElement>;
  ariaLabel?: string;
  className?: string;
  labelClassName?: string;
  splitPaneRouteAction?: boolean;
  textSelectable?: boolean;
}

export function InlineReferenceChip({
  label,
  icon,
  tooltip = label,
  tooltipMono = false,
  tooltipContentClassName,
  selected = false,
  onClick,
  onMouseDown,
  onAuxClick,
  onContextMenu,
  chipRef,
  ariaLabel,
  className,
  labelClassName,
  splitPaneRouteAction = false,
  textSelectable = true,
}: InlineReferenceChipProps) {
  const interactive = Boolean(onClick);
  const focusable = interactive || Boolean(onContextMenu);
  const sharedClassName = cn(
    'inline-flex min-w-0 max-w-full items-center',
    !textSelectable && 'select-none',
    'gap-1.5 rounded-full border px-2 py-0.5 text-12 font-normal leading-5',
    'bg-[var(--surface-chip)] text-[var(--text-primary)]',
    interactive && 'cursor-pointer underline underline-offset-2 transition-colors hover:bg-[var(--surface-hover)]',
    className,
  );
  const style = {
    borderColor: selected ? 'var(--focus-ring)' : 'var(--border-default)',
  };
  const contents = (
    <>
      {icon ? (
        <span
          aria-hidden
          className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center [&>svg]:h-3.5 [&>svg]:w-3.5"
        >
          {icon}
        </span>
      ) : null}
      <span className={cn('min-w-0 truncate', !textSelectable && 'select-none', labelClassName)}>{label}</span>
    </>
  );
  const handleKeyDown: KeyboardEventHandler<HTMLSpanElement> = (e) => {
    if (!onClick && e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
    activateInlineLinkFromKeyboard(e);
  };
  const trigger = (
    <span
      ref={chipRef}
      role={interactive ? 'button' : undefined}
      tabIndex={focusable ? 0 : undefined}
      aria-label={ariaLabel}
      onClick={onClick}
      onMouseDown={onMouseDown}
      onAuxClick={onAuxClick}
      onContextMenu={onContextMenu}
      onKeyDown={focusable ? handleKeyDown : undefined}
      className={sharedClassName}
      style={style}
      data-inline-reference-chip=""
      data-split-pane-route-action={splitPaneRouteAction ? '' : undefined}
    >
      {contents}
    </span>
  );

  return (
    <Tip
      text={tooltip}
      mono={tooltipMono}
      delay={300}
      contentClassName={tooltipContentClassName}
    >
      {trigger}
    </Tip>
  );
}
