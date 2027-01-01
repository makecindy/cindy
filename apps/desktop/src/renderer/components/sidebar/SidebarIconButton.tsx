import type { ReactNode, ButtonHTMLAttributes } from 'react';
import type { LucideIcon } from 'lucide-react';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { AttentionDot, type DotTone } from './AttentionDot';
import '../ui/button.css';

const BTN_BASE = 'cindy-button-frame flex shrink-0 items-center justify-center transition-colors';
const RAIL_GEOMETRY = 'h-9 w-9 rounded-full';
const IDLE = 'text-[hsl(var(--titlebar-icon))] enabled:hover:[--button-face-bg:hsl(var(--sidebar-item-hover))] enabled:active:[--button-face-bg:hsl(var(--sidebar-item-hover))]';
const ACTIVE = '[--button-face-bg:var(--chat-input-chip-bg)] text-[var(--msg-assistant-text)]';

export const SIDEBAR_RAIL_ICON_BUTTON_CLASS = cn(
  BTN_BASE,
  RAIL_GEOMETRY,
  IDLE,
  'data-[state=open]:[--button-face-bg:var(--chat-input-chip-bg)] data-[state=open]:text-[var(--msg-assistant-text)]',
);

export interface SidebarIconButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  showDot?: boolean;
  dotTone?: DotTone;
  badge?: ReactNode;
  panelOpen?: boolean;
  running?: boolean;
}

export function SidebarIconButton({
  icon: Icon,
  label,
  active = false,
  showDot = false,
  dotTone = 'done',
  badge,
  className,
  disabled,
  title,
  panelOpen = false,
  running = false,
  ...rest
}: SidebarIconButtonProps) {
  const button = (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      className={cn(
        BTN_BASE,
        badge && 'relative',
        RAIL_GEOMETRY,
        active || panelOpen ? ACTIVE : IDLE,
        className,
      )}
      {...rest}
      aria-hidden={disabled ? true : undefined}
    >
      <Icon size={18} className={running ? 'text-[var(--status-bar-accent)] session-status-breathing' : undefined} />
      {badge && <span className="absolute -right-1 -top-1">{badge}</span>}
      {showDot && <AttentionDot size={6} tone={dotTone} className="absolute right-1.5 top-1.5" />}
    </button>
  );

  return (
    <Tip
      text={title ?? label}
      side="right"
      controlledOpen={panelOpen ? false : undefined}
      resetHoverOnControlChange
    >
      {disabled ? (
        <span
          role="button"
          aria-disabled="true"
          aria-label={title ?? label}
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
