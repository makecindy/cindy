import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { currentFocusedRow } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';
import { MorphPopover } from '@/components/ui/morph-popover';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { MakerVendor } from '@/lib/ccAgent.types';

import { AGENT_OPTIONS, agentOptionOf } from './agentOptions';

const FIELD_PANEL_MIN_H = 28 + AGENT_OPTIONS.length * 36 + 16;

interface AgentSelectProps {
  value: MakerVendor;
  onChange: (next: MakerVendor) => void;
  disabled?: boolean;
  className?: string;
  maxLabelWidth?: number;
  iconOnly?: boolean;
  visualVariant?: 'default' | 'create-agent';
  hiddenVendors?: readonly MakerVendor[];
  side?: 'top' | 'bottom';
  ariaContext?: string;
  reselectEmitsChange?: boolean;
  triggerVariant?: 'toolbar' | 'field';
  dense?: boolean;
  useMorphPopover?: boolean;
  overlayContentClassName?: string;
}

export function AgentSelect({
  value,
  onChange,
  disabled = false,
  className,
  maxLabelWidth,
  iconOnly = false,
  visualVariant = 'default',
  hiddenVendors,
  side = 'top',
  ariaContext,
  reselectEmitsChange = false,
  triggerVariant = 'toolbar',
  dense = false,
  useMorphPopover = true,
  overlayContentClassName,
}: AgentSelectProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [autoSide, setAutoSide] = useState<'top' | 'bottom' | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useMenuPanel(listRef, {
    lockWidth: false,
    options: { current: currentFocusedRow },
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selectedOptionRef = useRef<HTMLButtonElement>(null);
  const isCreateAgent = visualVariant === 'create-agent';
  const isField = triggerVariant === 'field';
  const morphEnabled = useMorphPopover;
  const current = agentOptionOf(value);
  const visibleOptions =
    hiddenVendors && hiddenVendors.length > 0
      ? AGENT_OPTIONS.filter((opt) => opt.vendor === value || !hiddenVendors.includes(opt.vendor))
      : AGENT_OPTIONS;

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (!morphEnabled || !isField || !open) return;
    const close = (): void => setOpen(false);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [isField, morphEnabled, open]);

  const resolveFieldSide = (): 'top' | 'bottom' => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return side;
    const below = window.innerHeight - rect.bottom;
    if (below >= FIELD_PANEL_MIN_H) return 'bottom';
    return below >= rect.top ? 'bottom' : 'top';
  };

  const select = (next: MakerVendor) => {
    setOpen(false);
    if (next !== value || reselectEmitsChange) onChange(next);
  };

  const handleOpenChange = (next: boolean): void => {
    if (disabled) {
      setOpen(false);
      return;
    }
    if (morphEnabled && isField && next) setAutoSide(resolveFieldSide());
    setOpen(next);
  };

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [],
    );
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowDown'
            ? (at + 1 + items.length) % items.length
            : (at - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      disabled={disabled}
      onMouseDown={morphEnabled ? (e) => e.preventDefault() : undefined}
      onClick={morphEnabled ? () => handleOpenChange(!open) : undefined}
      aria-expanded={open && !disabled}
      aria-haspopup="listbox"
      aria-label={
        ariaContext
          ? `${ariaContext} · ${t('newChat.agentSelect.trigger.aria', { agent: current.label })}`
          : t('newChat.agentSelect.trigger.aria', { agent: current.label })
      }
      title={current.label}
      className={cn(
        'flex items-center gap-1.5 rounded-full transition-colors',
        isField
          ? cn('w-full min-w-0 px-3', dense ? 'h-9' : 'h-10')
          : cn(
              'shrink-0',
              'h-[30px]',
              iconOnly ? 'w-[34px] min-w-[34px] justify-center px-0' : 'px-2.5',
            ),
        isCreateAgent
          ? [
              'border border-[var(--create-agent-control-border)]',
              'bg-[var(--create-agent-control-bg)] text-[var(--create-agent-control-text)]',
            ]
          : [
              'border border-[var(--border-default)]',
              isField
                ? 'bg-[var(--settings-input-bg)]'
                : 'bg-[var(--composer-pill-bg)]',
              'text-[var(--text-primary)]',
            ],
        isCreateAgent
          ? [
              'hover:bg-[var(--create-agent-control-bg-hover)]',
              'active:bg-[var(--create-agent-control-bg-pressed)]',
            ]
          : ['hover:bg-[var(--model-trigger-hover)]', 'active:bg-[var(--surface-hover)]'],
        'focus-visible:outline-none focus-visible:ring-2',
        isCreateAgent
          ? 'focus-visible:ring-[var(--create-agent-focus-ring)]'
          : 'focus-visible:ring-[var(--focus-ring)]',
        disabled && 'pointer-events-none opacity-50',
        className,
      )}
    >
      <current.Mark size={13} className="shrink-0" />
      {!iconOnly && (
        <>
          <span
            className={cn(
              'min-w-0 truncate text-left font-medium leading-none',
              isField ? 'flex-1 text-13' : 'text-12',
            )}
            style={maxLabelWidth ? { maxWidth: maxLabelWidth } : undefined}
          >
            <span className="inline-block translate-y-[0.5px]">{current.label}</span>
          </span>
          <ChevronDown
            size={8}
            className={cn(
              'shrink-0',
              isCreateAgent
                ? 'text-[var(--create-agent-control-icon)]'
                : 'text-[var(--composer-pill-icon)]',
            )}
          />
        </>
      )}
    </button>
  );

  const optionsList = (
    <div
      ref={panelRef}
      role="listbox"
      aria-label={t('newChat.agentSelect.label')}
      onKeyDown={onListKeyDown}
      {...menuPanelAttrs}
      className="relative flex flex-col gap-0.5"
    >
        <MenuHighlightLayer />
        <div className="px-2.5 pb-2 pt-1.5 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta)]">
          {t('newChat.agentSelect.label')}
        </div>
        {visibleOptions.map((opt) => {
          const selected = opt.vendor === value;
          return (
            <button
              ref={selected ? selectedOptionRef : undefined}
              key={opt.vendor}
              type="button"
              role="option"
              aria-selected={selected}
              data-agent-selected={selected ? 'true' : undefined}
              data-morph-autofocus={selected ? 'true' : undefined}
              data-testid={`agent-select-option-${opt.vendor}`}
              onClick={() => select(opt.vendor)}
              {...menuRowAttrs({ checked: selected })}
              className={cn(COMPOSER_MENU_ROW, 'flex w-full items-center gap-2.5 px-3 py-2 text-left')}
            >
              {withMenuLabels(
                <>
                  <opt.Mark size={14} className="shrink-0 text-[var(--text-secondary)]" />
                  <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                  {selected && (
                    <Check size={15} className="shrink-0 text-[var(--model-item-check)]" />
                  )}
                </>,
              )}
            </button>
          );
        })}
    </div>
  );

  if (morphEnabled) {
    return (
      <MorphPopover
        open={open && !disabled}
        onOpenChange={handleOpenChange}
        side={isField ? (autoSide ?? side) : side}
        align="start"
        {...(isField ? { panelWidthMode: 'trigger' as const } : { panelWidth: 196 })}
        panelClassName="p-2"
        panelAriaLabel={t('newChat.agentSelect.label')}
        startBg={
          isCreateAgent ? 'var(--create-agent-control-bg)' : 'var(--composer-pill-bg)'
        }
        startBorderColor={
          isCreateAgent ? 'var(--create-agent-control-border)' : 'var(--border-default)'
        }
        wrapperClassName={isField ? 'w-full min-w-0' : 'shrink-0'}
        trigger={trigger}
      >
        {optionsList}
      </MorphPopover>
    );
  }

  return (
    <Popover open={open && !disabled} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        side={side}
        align="start"
        sideOffset={6}
        collisionPadding={8}
        onOpenAutoFocus={(event) => {
          if (!selectedOptionRef.current) return;
          event.preventDefault();
          selectedOptionRef.current.focus({ preventScroll: true });
        }}
        className={cn(
          isField ? 'w-[var(--radix-popover-trigger-width)]' : 'w-[196px]',
          'overflow-hidden rounded-xl border p-2 shadow-[shadow:var(--shadow-menu)]',
          'border-[var(--model-dropdown-border)] bg-[var(--model-dropdown-bg)]',
          overlayContentClassName,
        )}
      >
        {optionsList}
      </PopoverContent>
    </Popover>
  );
}
