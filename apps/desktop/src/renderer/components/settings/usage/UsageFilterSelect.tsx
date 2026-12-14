import React from 'react';
import { SelectParts as Select, SELECT_WIDTHS } from '@/components/ui/select';
import { Check, ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';

import { cn } from '@/lib/utils';

export interface UsageFilterOption {
  value: string;
  label: string;
  detail?: string | null;
}

const itemClassName =
  'flex w-full cursor-pointer select-none items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-13 text-[var(--text-primary)] outline-none data-[state=checked]:font-medium data-[state=checked]:text-[var(--settings-menu-text-selected)] data-[disabled]:cursor-default data-[disabled]:opacity-50';

export function UsageFilterSelect({
  value,
  options,
  onValueChange,
  ariaLabel,
  disabled = false,
  className,
}: {
  value: string;
  options: readonly UsageFilterOption[];
  onValueChange: (value: string) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
}): React.JSX.Element {
  return (
    <Select.Root value={value} onValueChange={onValueChange} disabled={disabled}>
      <Select.Trigger data-settings-search-action="Filter the usage view by this dimension" asChild>
        <Button data-settings-search-action="Filter the usage view by this dimension"
          pressFeedback={false}
          variant="secondary"
          size="lg"
          aria-label={ariaLabel}
          className={cn(SELECT_WIDTHS.sm, 'min-w-0 max-w-full justify-between gap-2 px-3 font-normal', className)}
        >
          <span className="min-w-0 truncate text-left">
            <Select.Value />
          </span>
          <Select.Icon asChild>
            <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
          </Select.Icon>
        </Button>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          position="popper"
          side="bottom"
          align="end"
          sideOffset={4}
          className="max-h-[var(--radix-select-content-available-height)] w-[var(--radix-select-trigger-width)] overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1.5"
        >
          <Select.Viewport>
            {options.map((option) => (
              <Select.Item key={option.value} value={option.value} className={itemClassName}>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">
                    <Select.ItemText>{option.label}</Select.ItemText>
                  </span>
                  {option.detail ? (
                    <span className="whitespace-normal break-words text-12 font-normal text-[var(--text-tertiary)]">
                      {option.detail}
                    </span>
                  ) : null}
                </span>
                <Select.ItemIndicator>
                  <Check size={14} strokeWidth={2.25} />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}
