import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchInput } from '@/components/ui/search-input';
import { COMMON_TIMEZONES, timezoneOffset } from '@/features/cloud-settings/timezones';
import { cn } from '@/lib/utils';

export interface TimezoneSelectProps {
  label: string;
  value: string;
  systemTimezone: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}

interface TimezoneItem {
  zone: string;
  label: string;
  city: string | null;
  title: string;
  searchText: string;
}

interface TimezoneGroup {
  id: 'common' | 'all';
  label: string;
  options: TimezoneItem[];
}

const ALL_SUPPORTED_TIMEZONES: readonly string[] = (() => {
  try {
    const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
    if (typeof intl.supportedValuesOf === 'function') {
      return intl.supportedValuesOf('timeZone');
    }
  } catch {
    return [];
  }
  return [];
})();

function normalizeTimezoneQuery(raw: string): string {
  return raw
    .replace(/\u2212/g, '-')
    .trim()
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/i\u0307/g, 'i');
}

function shortOffsetFromFull(fullOffset: string): string {
  const match = /^UTC([+-])(\d\d):(\d\d)$/.exec(fullOffset);
  if (!match) return fullOffset;
  const minutes = match[3] === '00' ? '' : `:${match[3]}`;
  return `UTC${match[1] === '-' ? '−' : '+'}${Number(match[2])}${minutes}`;
}

export function TimezoneSelect({
  label,
  value,
  systemTimezone,
  onValueChange,
  disabled = false,
  className,
}: TimezoneSelectProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isComposingRef = useRef(false);

  const orderedZones = useMemo(() => {
    if (!open) return { common: [] as string[], remaining: [] as string[] };
    const common: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (zone: string) => {
      if (!zone || seen.has(zone)) return;
      seen.add(zone);
      common.push(zone);
    };
    if (!COMMON_TIMEZONES[value]) pushUnique(value);
    if (!COMMON_TIMEZONES[systemTimezone]) pushUnique(systemTimezone);
    for (const zone of Object.keys(COMMON_TIMEZONES)) pushUnique(zone);
    const remaining = ALL_SUPPORTED_TIMEZONES.filter((zone) => !seen.has(zone));
    return { common, remaining };
  }, [open, systemTimezone, value]);

  const offsetsByZone = useMemo(() => {
    const map = new Map<string, { fullOffset: string; offset: string }>();
    const now = new Date();
    const addOffset = (zone: string) => {
      if (!zone || map.has(zone)) return;
      const fullOffset = timezoneOffset(zone, now);
      map.set(zone, { fullOffset, offset: shortOffsetFromFull(fullOffset) });
    };
    addOffset(value);
    if (open) {
      for (const zone of orderedZones.common) addOffset(zone);
      for (const zone of orderedZones.remaining) addOffset(zone);
    }
    return map;
  }, [open, orderedZones, value]);

  const buildTimezoneItem = useCallback((zone: string): TimezoneItem => {
    const cityKey = COMMON_TIMEZONES[zone];
    const city = cityKey ? t(`cloudSettings.instance.timezoneCities.${cityKey}`) : null;
    const cached = offsetsByZone.get(zone);
    const fullOffset = cached ? cached.fullOffset : timezoneOffset(zone);
    const offset = cached ? cached.offset : shortOffsetFromFull(fullOffset);
    const displayLabel = zone === 'UTC'
      ? 'UTC'
      : city
        ? offset
          ? t('cloudSettings.instance.zoneWithOffset', { city, offset })
          : city
        : offset
          ? t('cloudSettings.instance.zoneWithOffset', { city: zone, offset })
          : zone;
    const title = zone === 'UTC' ? 'UTC' : `${zone}${offset ? ` (${offset})` : ''}`;
    const gmtShort = offset ? offset.replace(/^UTC/i, 'GMT') : '';
    const gmtFull = fullOffset ? fullOffset.replace(/^UTC/i, 'GMT') : '';
    const searchText = normalizeTimezoneQuery(
      [
        zone,
        zone.replace(/[_/]+/g, ' '),
        city ?? '',
        displayLabel,
        offset,
        fullOffset,
        gmtShort,
        gmtFull,
      ].join(' '),
    );
    return {
      zone,
      label: displayLabel,
      city,
      title,
      searchText,
    };
  }, [offsetsByZone, t]);

  const activeItem = useMemo(() => buildTimezoneItem(value), [buildTimezoneItem, value]);

  const allItems = useMemo(() => {
    if (!open) return { common: [] as TimezoneItem[], remaining: [] as TimezoneItem[] };
    return {
      common: orderedZones.common.map(buildTimezoneItem),
      remaining: orderedZones.remaining.map(buildTimezoneItem),
    };
  }, [buildTimezoneItem, open, orderedZones]);

  const normalizedQuery = useMemo(() => normalizeTimezoneQuery(query), [query]);
  const tokens = useMemo(
    () => normalizedQuery.split(/\s+/).filter(Boolean),
    [normalizedQuery],
  );

  const filteredGroups = useMemo<TimezoneGroup[]>(() => {
    if (!open) return [];
    const matches = (item: TimezoneItem) =>
      tokens.length === 0 || tokens.every((token) => item.searchText.includes(token));
    const groups: TimezoneGroup[] = [];
    const commonMatches = allItems.common.filter(matches);
    if (commonMatches.length > 0) {
      groups.push({
        id: 'common',
        label: t('scheduler.editor.timezone.common'),
        options: commonMatches,
      });
    }
    const remainingMatches = allItems.remaining.filter(matches);
    if (remainingMatches.length > 0) {
      groups.push({
        id: 'all',
        label: t('scheduler.editor.timezone.all'),
        options: remainingMatches,
      });
    }
    return groups;
  }, [allItems, open, t, tokens]);

  const flatOptions = useMemo(
    () => filteredGroups.flatMap((group) => group.options),
    [filteredGroups],
  );

  const indexedGroups = useMemo(() => {
    let offset = 0;
    return filteredGroups.map((group) => {
      const startIndex = offset;
      offset += group.options.length;
      return { ...group, startIndex };
    });
  }, [filteredGroups]);

  const flatOptionsCount = flatOptions.length;
  const selectedOptionIndex = useMemo(
    () => flatOptions.findIndex((item) => item.zone === value),
    [flatOptions, value],
  );

  useEffect(() => {
    optionRefs.current.length = flatOptionsCount;
    if (!open || flatOptionsCount === 0) {
      setHighlightedIndex(-1);
      return;
    }
    if (normalizedQuery.length === 0) {
      setHighlightedIndex(selectedOptionIndex >= 0 ? selectedOptionIndex : 0);
      return;
    }
    setHighlightedIndex(0);
  }, [flatOptionsCount, normalizedQuery, open, selectedOptionIndex, value]);

  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    optionRefs.current[highlightedIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [highlightedIndex, open]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      isComposingRef.current = false;
      setQuery('');
      setHighlightedIndex(-1);
    }
  }, []);

  const selectOption = useCallback((zone: string) => {
    onValueChange(zone);
    handleOpenChange(false);
    triggerRef.current?.focus();
  }, [handleOpenChange, onValueChange]);

  const optionId = (index: number) => `${listboxId}-option-${index}`;
  const activeOptionId = highlightedIndex >= 0 && highlightedIndex < flatOptions.length
    ? optionId(highlightedIndex)
    : undefined;

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (
      isComposingRef.current
      || event.nativeEvent.isComposing
      || event.keyCode === 229
      || event.nativeEvent.keyCode === 229
    ) {
      return;
    }
    const count = flatOptions.length;
    if (event.key === 'ArrowDown') {
      if (count === 0) return;
      event.preventDefault();
      setHighlightedIndex((prev) => (prev < 0 ? 0 : (prev + 1) % count));
      return;
    }
    if (event.key === 'ArrowUp') {
      if (count === 0) return;
      event.preventDefault();
      setHighlightedIndex((prev) => (prev <= 0 ? count - 1 : prev - 1));
      return;
    }
    if (event.key === 'Home') {
      if (count === 0) return;
      event.preventDefault();
      setHighlightedIndex(0);
      return;
    }
    if (event.key === 'End') {
      if (count === 0) return;
      event.preventDefault();
      setHighlightedIndex(count - 1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (highlightedIndex >= 0 && flatOptions[highlightedIndex]) {
        selectOption(flatOptions[highlightedIndex]!.zone);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      handleOpenChange(false);
      triggerRef.current?.focus();
    }
  };

  const searchPlaceholder = t('scheduler.editor.timezone.searchPlaceholder');

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          pressFeedback={false}
          variant="secondary"
          size="md"
          disabled={disabled}
          aria-label={label}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          title={activeItem.title}
          className={cn(
            'min-w-0 max-w-full w-[220px] justify-between gap-2 px-3 font-normal [-webkit-app-region:no-drag]',
            className,
          )}
        >
          <span className="min-w-0 truncate text-left">{activeItem.label}</span>
          <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={4}
        collisionPadding={8}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          searchInputRef.current?.focus();
        }}
        onEscapeKeyDown={(event) => {
          if (isComposingRef.current || event.isComposing || event.keyCode === 229) {
            event.preventDefault();
          }
        }}
        className="flex max-h-[var(--radix-popover-content-available-height)] w-[280px] max-w-[calc(100vw-32px)] flex-col gap-1.5 overflow-hidden border-[var(--border-default)] bg-[var(--surface-elevated)] p-1.5 text-13 text-[var(--text-primary)] [-webkit-app-region:no-drag]"
      >
        <SearchInput
          surface="panel"
          value={query}
          onChange={setQuery}
          inputRef={searchInputRef}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          role="combobox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={handleSearchKeyDown}
        />
        <div
          id={listboxId}
          role="listbox"
          aria-label={label}
          className="min-h-0 max-h-64 min-w-0 overflow-y-auto overscroll-contain"
        >
          {indexedGroups.length === 0 ? (
            <p className="px-2 py-3 text-center text-12 text-[var(--text-secondary)]">
              {t('scheduler.editor.timezone.noResults')}
            </p>
          ) : (
            indexedGroups.map((group) => (
              <div key={group.id} role="group" aria-label={group.label}>
                <p className="px-2 pb-1 pt-2 text-12 font-medium text-[var(--text-tertiary)]">
                  {group.label}
                </p>
                {group.options.map((option, localIndex) => {
                  const flatIndex = group.startIndex + localIndex;
                  const selected = option.zone === value;
                  const highlighted = flatIndex === highlightedIndex;
                  return (
                    <button
                      key={option.zone}
                      ref={(node) => {
                        optionRefs.current[flatIndex] = node;
                      }}
                      id={optionId(flatIndex)}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      data-value={option.zone}
                      aria-selected={selected}
                      title={option.title}
                      onMouseEnter={() => setHighlightedIndex(flatIndex)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => selectOption(option.zone)}
                      className={cn(
                        'relative flex min-h-8 w-full cursor-pointer select-none items-center justify-between gap-2 rounded-lg py-1.5 pl-2 pr-2 text-left text-13 leading-[1.38] text-[var(--text-primary)] outline-none transition-colors',
                        highlighted && 'bg-[var(--surface-hover)]',
                        selected && 'font-medium',
                      )}
                    >
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">{option.label}</span>
                        {option.city && option.zone !== 'UTC' ? (
                          <span className="truncate text-12 font-normal leading-[1.33] text-[var(--text-secondary)]">
                            {option.zone}
                          </span>
                        ) : null}
                      </span>
                      {selected ? (
                        <Check size={14} className="shrink-0 text-[var(--text-primary)]" aria-hidden="true" />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
