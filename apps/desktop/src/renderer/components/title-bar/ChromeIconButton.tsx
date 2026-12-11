import type { ButtonHTMLAttributes, ReactNode } from 'react';

import { Tip, type TipProps } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import '../ui/button.css';

const CHROME_ICON_BUTTON_CLASS =
  'cindy-button-frame inline-flex h-7 w-7 items-center justify-center rounded-full text-[hsl(var(--titlebar-icon))] transition-colors enabled:hover:[--button-face-bg:var(--surface-hover)] enabled:active:[--button-face-bg:var(--surface-hover)] enabled:hover:text-[var(--text-primary)]';

export function ChromeIconButton({
  children,
  className,
  tooltip,
  tooltipShortcut,
  disabledTooltip,
  tooltipSide,
  tooltipDelay,
  title,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  children?: ReactNode;
  tooltip?: ReactNode;
  tooltipShortcut?: string;
  disabledTooltip?: ReactNode;
  tooltipSide?: TipProps['side'];
  tooltipDelay?: number;
}) {
  const accessibleLabel = rest['aria-label'];
  const effectiveShortcut = rest.disabled ? undefined : tooltipShortcut;
  const tooltipText =
    (rest.disabled ? disabledTooltip : undefined) ??
    tooltip ??
    title ??
    (typeof accessibleLabel === 'string' ? accessibleLabel : undefined);
  const disabledLabel =
    typeof tooltipText === 'string'
      ? tooltipText
      : typeof accessibleLabel === 'string'
        ? accessibleLabel
        : undefined;
  const button = (
    <button
      type="button"
      className={cn(CHROME_ICON_BUTTON_CLASS, className)}
      {...rest}
      aria-hidden={rest.disabled ? true : undefined}
    >
      {children}
    </button>
  );

  return (
    <Tip text={tooltipText} shortcut={effectiveShortcut} side={tooltipSide} delay={tooltipDelay}>
      {rest.disabled ? (
        <span
          role="button"
          aria-disabled="true"
          aria-label={disabledLabel}
          tabIndex={0}
          className="inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          {button}
        </span>
      ) : (
        button
      )}
    </Tip>
  );
}
