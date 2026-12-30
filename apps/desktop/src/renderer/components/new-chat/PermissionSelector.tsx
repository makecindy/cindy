import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  History,
  ChevronDown,
  Check,
} from 'lucide-react';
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
import { Tip, TooltipShortcutKbd } from '@/components/ui/tooltip';
import {
  useAgentCapabilities,
  type AgentKind,
  type PermissionModeDescriptor,
} from '@/hooks/useAgentCapabilities';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import { getPermissionModeLabel } from '@/lib/permissionModeCycle';
import type { PermissionMode } from '@/lib/userPreferences.types';
import { permissionModeIcon } from './permissionModeIcon';

const SHORTCUT_HIGHLIGHT_MS = 900;

interface PermissionSelectorProps {
  footer?: ReactNode | ((close: () => void) => ReactNode);
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  vendorKey?: 'cc' | 'codex' | 'pi';
  deviceId?: string;
  disabled?: boolean;
  readOnlySnapshot?: boolean | 'project';
  dense?: boolean;
  iconOnly?: boolean;
  visualVariant?: 'default' | 'create-agent';
  triggerVariant?: 'chip' | 'field';
  useMorphPopover?: boolean;
  ariaContext?: string;
  disabledModes?: Partial<Record<PermissionMode, string>>;
  allowedModes?: readonly PermissionMode[];
  onFollowLast?: () => void;
  fallbackModeLabel?: string;
  pluginEngineModes?: readonly PermissionModeDescriptor[];
  shortcut?: string;
  highlightSignal?: number;
}

function vendorKeyToAgentKind(v: 'cc' | 'codex' | 'pi'): AgentKind {
  if (v === 'codex') return 'codex';
  if (v === 'pi') return 'pi';
  return 'claude-code';
}

function normalizeMode(mode: PermissionMode, options: PermissionModeDescriptor[]): PermissionMode {
  if (options.length === 0) return mode;
  return resolvePermissionModeForOptions(
    mode,
    options.map((o) => o.id),
  ) as PermissionMode;
}

export function PermissionSelector({
  footer,
  permissionMode,
  onPermissionModeChange,
  vendorKey = 'cc',
  deviceId,
  disabled = false,
  readOnlySnapshot = false,
  dense = false,
  iconOnly = false,
  visualVariant = 'default',
  triggerVariant = 'chip',
  useMorphPopover = true,
  ariaContext,
  disabledModes,
  allowedModes,
  onFollowLast,
  fallbackModeLabel,
  pluginEngineModes,
  shortcut,
  highlightSignal,
}: PermissionSelectorProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const footerContent = open && !disabled
    ? typeof footer === 'function' ? footer(() => setOpen(false)) : footer
    : null;
  const [focusedOptionId, setFocusedOptionId] = useState<string | null>(null);
  const selectedOptionRef = useRef<HTMLButtonElement>(null);
  const listRef = useMenuPanel<HTMLDivElement>(undefined, {
    lockWidth: false,
    options: { current: currentFocusedRow },
  });
  const agentKind = vendorKeyToAgentKind(vendorKey);
  const { capabilities } = useAgentCapabilities(pluginEngineModes ? null : agentKind, deviceId);
  const labelNamespace = pluginEngineModes ? 'acp' : agentKind;

  const options: PermissionModeDescriptor[] = (pluginEngineModes ?? capabilities?.permissionModes ?? []).filter(
    (option) => allowedModes === undefined || allowedModes.includes(option.id),
  );
  const followLastId = 'followLast';
  const followingLast = Boolean(onFollowLast) && permissionMode === followLastId;
  const effectiveMode =
    options.length > 0 && !followingLast && !fallbackModeLabel ? normalizeMode(permissionMode, options) : permissionMode;
  const current = options.find((o) => o.id === effectiveMode);
  const followLast = { id: followLastId, displayName: t('settings.newChatDefaults.followLast') };
  const menuOptions = onFollowLast ? [followLast, ...options] : options;
  const TriggerIcon = followingLast ? History : permissionModeIcon(effectiveMode);
  const labelOf = (option: PermissionModeDescriptor | undefined, fallbackId: string) => {
    const id = option?.id ?? fallbackId;
    if (onFollowLast && id === followLastId) return followLast.displayName;
    return getPermissionModeLabel(
      t,
      id as PermissionMode,
      option ? [option] : options,
      labelNamespace,
    );
  };
  const descriptionOf = (option: PermissionModeDescriptor | undefined, fallbackId: string) => {
    const id = option?.id ?? fallbackId;
    if (onFollowLast && id === followLastId) return '';
    return t(`newChat.permissionSelector.modes.${labelNamespace}.${id}.description`, {
      defaultValue: option?.description ?? '',
    });
  };
  const triggerLabel = !current && fallbackModeLabel ? fallbackModeLabel : labelOf(current, effectiveMode);
  const triggerDescription = descriptionOf(current, effectiveMode);
  const isCreateAgentVariant = visualVariant === 'create-agent';
  const isFieldTrigger = triggerVariant === 'field';
  const anchoredPopover = isFieldTrigger || !useMorphPopover;
  const previousOptionsLengthRef = useRef(options.length);
  const isIconOnly = iconOnly && !isFieldTrigger;
  const [shortcutHighlighted, setShortcutHighlighted] = useState(false);
  const previousHighlightSignalRef = useRef(highlightSignal ?? 0);

  useEffect(() => {
    const nextSignal = highlightSignal ?? 0;
    if (isFieldTrigger || nextSignal <= previousHighlightSignalRef.current) {
      previousHighlightSignalRef.current = nextSignal;
      setShortcutHighlighted(false);
      return;
    }
    previousHighlightSignalRef.current = nextSignal;
    setShortcutHighlighted(true);
    const timer = setTimeout(() => {
      setShortcutHighlighted(false);
    }, SHORTCUT_HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [highlightSignal, isFieldTrigger]);

  useEffect(() => {
    if (!open) {
      setFocusedOptionId(null);
    }
  }, [open]);

  useEffect(() => {
    const previousLength = previousOptionsLengthRef.current;
    previousOptionsLengthRef.current = options.length;
    if (!open || previousLength !== 0 || options.length === 0) return;

    setFocusedOptionId(effectiveMode);
    const frame = requestAnimationFrame(() => {
      selectedOptionRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, options.length, effectiveMode]);

  const triggerContent = (
    <>
      <TriggerIcon
        size={isIconOnly ? 16 : isCreateAgentVariant ? 11 : dense ? 13 : 14}
        className="shrink-0 text-current"
      />
      {!isIconOnly && (
        <span
          className={cn(
            'min-w-0 font-normal text-current',
            'truncate',
            isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
          )}
        >
          {triggerLabel}
        </span>
      )}
      {!isIconOnly && (
        <div className={cn('pt-0.5', isFieldTrigger && 'ml-auto')}>
          <ChevronDown
            size={isCreateAgentVariant ? 8 : dense ? 13 : 14}
            className="shrink-0 text-current"
          />
        </div>
      )}
    </>
  );

  const triggerTooltipText = isIconOnly ? (
    t('newChat.permissionSelector.triggerAria', { label: triggerLabel })
  ) : shortcut && triggerDescription ? (
    <span className="flex flex-col gap-0.5">
      <span className="inline-flex items-center justify-between gap-2 font-medium">
        <span>{triggerLabel}</span>
        <TooltipShortcutKbd shortcut={shortcut} />
      </span>
      <span className="text-[color-mix(in_srgb,var(--tooltip-text)_82%,transparent)]">
        {triggerDescription}
      </span>
    </span>
  ) : (
    triggerDescription
  );
  const triggerButton = (
        <Tip
          text={triggerTooltipText}
          shortcut={isIconOnly || !triggerDescription ? shortcut : undefined}
          side="top"
          contentClassName="max-w-[280px] whitespace-normal break-words text-left"
        >
          <button
            type="button"
            disabled={disabled}
            onClick={anchoredPopover ? undefined : () => setOpen((prev) => (disabled ? false : !prev))}
            aria-expanded={open && !disabled}
            aria-haspopup="listbox"
            title={isFieldTrigger ? triggerLabel : undefined}
            data-shortcut-highlighted={shortcutHighlighted && !isFieldTrigger ? 'true' : undefined}
            className={cn(
              'flex min-w-0 items-center gap-1 overflow-hidden transition-[color,background-color,border-color,box-shadow] motion-reduce:transition-none',
              isFieldTrigger
                ? cn(
                    'w-full rounded-full border border-[var(--border-default)] bg-[var(--settings-input-bg)] px-3',
                    dense ? 'h-9' : 'h-10',
                    'text-[var(--text-primary)] hover:bg-[var(--surface-hover-soft)]',
                  )
                : cn(
                    'rounded-full',
                    isIconOnly
                      ? 'h-[30px] w-7 min-w-7 justify-center px-0'
                      : 'h-[30px] min-w-[72px] max-w-full shrink px-2.5',
                    'border border-transparent bg-transparent',
                    'hover:border-[var(--border-default)] hover:bg-[var(--composer-pill-bg)]',
                    isIconOnly
                      ? 'text-[var(--composer-pill-icon)]'
                      : 'text-[var(--text-primary)]',
                    shortcutHighlighted &&
                      'border-[var(--focus-ring)] bg-[var(--composer-pill-bg)] text-[var(--text-primary)] ring-1 ring-inset ring-[var(--focus-ring)]',
                  ),
              disabled && 'pointer-events-none opacity-50',
            )}
            aria-label={
              ariaContext
                ? `${ariaContext}:${t('newChat.permissionSelector.triggerAria', { label: triggerLabel })}`
                : t('newChat.permissionSelector.triggerAria', { label: triggerLabel })
            }
          >
            {triggerContent}
          </button>
        </Tip>
  );

  const snapshotStatus = readOnlySnapshot && (
    <span className="shrink-0 whitespace-nowrap text-12 text-[var(--text-secondary)]">
      {readOnlySnapshot === 'project' ? t('chat.recoveredWorktree.status') : t('newChat.permissionSelector.readOnlySnapshot')}
    </span>
  );
  const snapshotDescription = readOnlySnapshot && (
    <p className="px-3 py-2 text-12 text-[var(--text-secondary)]">
      {t('newChat.permissionSelector.readOnlySnapshotDescription')}
    </p>
  );

  const optionsList = (
      <div
        ref={listRef}
        role="listbox"
        aria-label={t('newChat.permissionSelector.listAria')}
        {...menuPanelAttrs}
        className="relative flex flex-col gap-0.5"
        onKeyDown={(event) => {
          if (
            event.key !== 'ArrowDown' &&
            event.key !== 'ArrowUp' &&
            event.key !== 'Home' &&
            event.key !== 'End'
          ) {
            return;
          }

          const enabledOptions = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>(
              '[role="option"]:not([disabled])',
            ),
          );
          if (enabledOptions.length === 0) return;

          event.preventDefault();
          const activeIndex = enabledOptions.indexOf(document.activeElement as HTMLButtonElement);
          let nextIndex: number;
          if (event.key === 'Home') {
            nextIndex = 0;
          } else if (event.key === 'End') {
            nextIndex = enabledOptions.length - 1;
          } else if (event.key === 'ArrowDown') {
            nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % enabledOptions.length;
          } else {
            nextIndex =
              activeIndex < 0
                ? enabledOptions.length - 1
                : (activeIndex - 1 + enabledOptions.length) % enabledOptions.length;
          }
          const nextOption = enabledOptions[nextIndex];
          if (!nextOption) return;
          setFocusedOptionId(nextOption.dataset.permissionMode ?? null);
          nextOption.focus({ preventScroll: true });
        }}
      >
        <MenuHighlightLayer />
        {menuOptions.map((option) => {
          const Icon = option === followLast ? History : permissionModeIcon(option.id);
          const isSelected = effectiveMode === option.id;
          const label = labelOf(option, option.id);
          const description = descriptionOf(option, option.id);
          const disabledReason = disabledModes?.[option.id];
          return (
              <button
                key={option.id}
                type="button"
                ref={isSelected ? selectedOptionRef : undefined}
                data-morph-autofocus={isSelected ? '' : undefined}
                aria-disabled={Boolean(disabledReason)}
                disabled={Boolean(disabledReason) && !isSelected}
                onClick={() => {
                  if (disabledReason) return;
                  if (option === followLast && onFollowLast) onFollowLast();
                  else onPermissionModeChange(option.id);
                  setOpen(false);
                }}
                aria-label={label}
                aria-description={disabledReason ?? description}
                role="option"
                aria-selected={isSelected}
                data-permission-mode={option.id}
                tabIndex={(focusedOptionId ?? effectiveMode) === option.id ? 0 : -1}
                {...menuRowAttrs({ checked: isSelected, disabled: Boolean(disabledReason) })}
                className={cn(
                  COMPOSER_MENU_ROW,
                  'flex w-full items-center gap-3 px-3 py-2',
                  disabledReason && 'cursor-not-allowed opacity-45',
                )}
              >
                {withMenuLabels(
                  <>
                    <Icon size={17} className="shrink-0" />
                    <span className="min-w-0 flex-1 text-left">
                      <span className="block">{label}</span>
                      <span className="mt-1 block whitespace-normal text-12 font-normal leading-relaxed text-[var(--text-secondary)]">
                        {disabledReason ?? description}
                      </span>
                    </span>
                    {isSelected && (
                      <Check
                        size={13}
                        className={cn(
                          'shrink-0',
                          'text-[var(--text-secondary)]',
                        )}
                      />
                    )}
                  </>,
                )}
              </button>
          );
        })}
      </div>
  );

  const selector = anchoredPopover ? (
    <Popover open={open && !disabled} onOpenChange={(next) => setOpen(disabled ? false : next)}>
      <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
      <PopoverContent
        side="bottom"
        align={isFieldTrigger ? 'end' : 'start'}
        sideOffset={4}
        collisionPadding={8}
        onOpenAutoFocus={(event) => {
          if (selectedOptionRef.current) {
            event.preventDefault();
            selectedOptionRef.current.focus({ preventScroll: true });
          }
        }}
        className={cn(
          isFieldTrigger
            ? 'w-[var(--radix-popover-trigger-width)]'
            : 'w-[300px] max-w-[calc(100vw-16px)]',
          'max-h-[var(--radix-popover-content-available-height)] overflow-y-auto',
          'rounded-xl p-2',
          'bg-[var(--model-dropdown-bg)]',
          'border border-[var(--model-dropdown-border)]',
        )}
      >
        {snapshotDescription}
        {optionsList}
        {footerContent}
      </PopoverContent>
    </Popover>
  ) : (
    <MorphPopover
      open={open && !disabled}
      onOpenChange={(next) => setOpen(disabled ? false : next)}
      panelWidth={300}
      panelClassName="p-2"
      panelAriaLabel={t('newChat.permissionSelector.listAria')}
      startBg="var(--composer-pill-bg)"
      startBorderColor="var(--border-default)"
      wrapperClassName={cn('max-w-full shrink', isIconOnly ? 'min-w-[34px]' : 'min-w-[72px]')}
      trigger={triggerButton}
    >
      {snapshotDescription}
      {optionsList}
      {footerContent}
    </MorphPopover>
  );

  return (
    <>
      {selector}
      {snapshotStatus}
    </>
  );
}
