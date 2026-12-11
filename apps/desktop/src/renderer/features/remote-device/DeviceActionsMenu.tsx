import { useRef, type ReactNode } from 'react';
import { MoreHorizontal, type LucideIcon } from 'lucide-react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export function DeviceActionsMenu({
  label,
  open,
  onOpenChange,
  size = 'card',
  children,
}: {
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  size?: 'card' | 'header';
  children: (handOffFocus: () => void) => ReactNode;
}) {
  const focusHandedOff = useRef(false);
  return (
    <span
      className="inline-flex shrink-0"
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          if (next) focusHandedOff.current = false;
          onOpenChange(next);
        }}
      >
        <Tip text={label}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={label}
              data-settings-search-action="Open the actions menu for this device"
              className={cn(
                'flex shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors',
                'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                'data-[state=open]:bg-[var(--surface-hover)] data-[state=open]:text-[var(--text-primary)]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                size === 'card' ? '-my-[3px] h-6 w-6' : 'h-7 w-7',
              )}
            >
              <MoreHorizontal size={size === 'card' ? 14 : 15} aria-hidden />
            </button>
          </DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent
          align="end"
          className="min-w-[180px]"
          onCloseAutoFocus={(event) => {
            if (focusHandedOff.current) event.preventDefault();
            focusHandedOff.current = false;
          }}
        >
          {children(() => {
            focusHandedOff.current = true;
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

export function DeviceMenuRow({
  icon: Icon,
  label,
  reason,
  danger,
  disabled,
  trailing,
  onSelect,
}: {
  icon: LucideIcon;
  label: string;
  reason?: string | null;
  danger?: boolean;
  disabled?: boolean;
  trailing?: ReactNode;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem
      variant={danger ? 'danger' : 'default'}
      disabled={disabled}
      onSelect={onSelect}
    >
      <Icon size={14} className="mr-2.5 shrink-0" aria-hidden />
      {reason ? (
        <span className="flex min-w-0 flex-col">
          {label}
          <span className="text-11 leading-[1.5] text-[var(--text-tertiary)]">{reason}</span>
        </span>
      ) : (
        label
      )}
      {trailing}
    </DropdownMenuItem>
  );
}
