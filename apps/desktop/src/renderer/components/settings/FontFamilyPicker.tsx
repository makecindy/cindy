import { Button } from '@/components/ui/button';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, ChevronLeft, ChevronRight, Search } from 'lucide-react';
import hljs from 'highlight.js/lib/core';
import typescript from 'highlight.js/lib/languages/typescript';

import type { AppearanceFontResource } from '@/../shared/pluginAppearance';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchInput } from '@/components/ui/search-input';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import {
  formatFontFamilyCss,
  isCssFontExpression,
  quoteFontFamily,
  unquoteFontFamily,
} from './fontFamilyValue';
import {
  familyHasUsableGlyphs,
  isBlockedFontFamilyName,
  isFontFamilyInstalled,
  loadLocalFontFamilies,
  searchFontFamilies,
  type LocalFontAvailability,
} from './localFonts';
import { SettingsTextInput } from './SettingsTextInput';

export interface FontPreset {
  id: string;
  labelKey: string;
  family: string;
}

type FontOption = { id: string; label: string; family: string };

type LocalFontsState = { status: 'idle' } | { status: 'loading' } | LocalFontAvailability;

type PickerPanelView = 'root' | 'browse';

const LOCAL_FONT_ROW_HEIGHT = 32;
const LOCAL_FONT_BROWSE_FALLBACK_HEIGHT = 260;
const LOCAL_FONT_BROWSE_CHROME_HEIGHT = 78;
const LOCAL_FONT_OVERSCAN = 8;

hljs.registerLanguage('typescript', typescript);

interface FontFamilyPickerProps {
  'data-setting-id'?: string;
  ariaLabel: string;
  value: string;
  resource?: AppearanceFontResource;
  presets: FontPreset[];
  previewSample: string;
  previewLanguage?: string;
  previewFallbackFamily: string;
  onChange: (family: string) => void;
}

export function FontFamilyResetButton({ value, onReset }: { value: string; onReset: () => void }) {
  return <DefaultOverrideControls isCustomized={Boolean(value.trim())} onReset={onReset} />;
}

interface LocalFontBrowserProps {
  installedFamilies: readonly string[];
  appliedFamily: string;
  showAliasByDefault: boolean;
  unusableFamilies: ReadonlySet<string>;
  blockedMessage: string | null;
  lockedHeight: number | null;
  onClearBlocked: () => void;
  onPreviewChange: (family: string | null) => void;
  onSelect: (family: string) => void;
  onBack: () => void;
}

function LocalFontBrowser({
  installedFamilies,
  appliedFamily,
  showAliasByDefault,
  unusableFamilies,
  blockedMessage,
  lockedHeight,
  onClearBlocked,
  onPreviewChange,
  onSelect,
  onBack,
}: LocalFontBrowserProps) {
  const { t } = useTranslation();
  const listboxId = useId();
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const wheelScrollingRef = useRef(false);
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);

  const initialSelectedIndex = useMemo(() => {
    if (!appliedFamily) return -1;
    const needle = appliedFamily.toLowerCase();
    return installedFamilies.findIndex((family) => family.toLowerCase() === needle);
  }, [appliedFamily, installedFamilies]);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(() =>
    initialSelectedIndex >= 0 ? initialSelectedIndex : 0,
  );

  const matches = useMemo(
    () => searchFontFamilies(installedFamilies, query),
    [installedFamilies, query],
  );

  const safeActiveIndex = matches.length ? Math.min(activeIndex, matches.length - 1) : -1;
  const activeOptionId =
    safeActiveIndex >= 0 ? `${listboxId}-option-${safeActiveIndex}` : undefined;

  const containerHeight = lockedHeight ?? LOCAL_FONT_BROWSE_FALLBACK_HEIGHT;
  const fallbackViewportHeight = Math.max(
    LOCAL_FONT_ROW_HEIGHT * 3,
    containerHeight - LOCAL_FONT_BROWSE_CHROME_HEIGHT,
  );

  const initialOffset = useMemo(() => {
    if (initialSelectedIndex <= 0) return 0;
    const centered =
      initialSelectedIndex * LOCAL_FONT_ROW_HEIGHT -
      (fallbackViewportHeight - LOCAL_FONT_ROW_HEIGHT) / 2;
    return Math.max(0, centered);
  }, [fallbackViewportHeight, initialSelectedIndex]);

  const virtualizer = useVirtualizer({
    count: matches.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => LOCAL_FONT_ROW_HEIGHT,
    overscan: LOCAL_FONT_OVERSCAN,
    getItemKey: (index) => matches[index].family,
    initialRect: { width: 320, height: fallbackViewportHeight },
    initialOffset,
    useFlushSync: false,
    observeElementRect: (instance, cb) =>
      observeElementRect(instance, (rect) => {
        cb(
          rect.height > 0
            ? rect
            : { width: 320, height: fallbackViewportHeight },
        );
      }),
    observeElementOffset: (instance, cb) => {
      const element = instance.scrollElement;
      if (!element) return;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const handler = () => {
        const offset = element.scrollTop;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          cb(offset, false);
        }, instance.options.isScrollingResetDelay);
        cb(offset, true);
      };
      element.addEventListener('scroll', handler, { passive: true });
      return () => {
        if (timer) clearTimeout(timer);
        element.removeEventListener('scroll', handler);
      };
    },
    scrollToFn: (offset, options, instance) => {
      const element = instance.scrollElement;
      if (!element) return;
      if (options.behavior === 'smooth' && typeof element.scrollTo === 'function') {
        element.scrollTo({ top: offset, behavior: 'smooth' });
        return;
      }
      element.scrollTop = offset;
      if (element.clientHeight === 0) {
        element.dispatchEvent(new Event('scroll'));
      }
    },
  });

  const initializedScrollRef = useRef(false);
  const setListElement = (node: HTMLDivElement | null) => {
    listRef.current = node;
    if (node && !initializedScrollRef.current) {
      initializedScrollRef.current = true;
      if (initialOffset > 0) {
        node.scrollTop = initialOffset;
      }
    }
  };

  useLayoutEffect(() => {
    searchInputRef.current?.focus();
    const frame = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const didAutoCenterRef = useRef(false);
  useEffect(() => {
    if (didAutoCenterRef.current) return;
    didAutoCenterRef.current = true;
    if (initialSelectedIndex >= 0 && listRef.current && listRef.current.scrollHeight > 0) {
      virtualizer.scrollToIndex(initialSelectedIndex, { align: 'center' });
    }
  }, [initialSelectedIndex, virtualizer]);

  useEffect(() => {
    return () => {
      if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
    };
  }, []);

  const handleQueryChange = (nextQuery: string) => {
    onClearBlocked();
    setQuery(nextQuery);
    setActiveIndex(0);
    virtualizer.scrollToOffset(0);
    const nextMatches = searchFontFamilies(installedFamilies, nextQuery);
    onPreviewChange(
      nextQuery.trim() && nextMatches[0] ? quoteFontFamily(nextMatches[0].family) : null,
    );
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === 'Escape') event.stopPropagation();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!matches.length) return;
      const next = safeActiveIndex < matches.length - 1 ? safeActiveIndex + 1 : 0;
      setActiveIndex(next);
      onPreviewChange(quoteFontFamily(matches[next].family));
      virtualizer.scrollToIndex(next, { align: 'auto' });
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!matches.length) return;
      const prev = safeActiveIndex > 0 ? safeActiveIndex - 1 : matches.length - 1;
      setActiveIndex(prev);
      onPreviewChange(quoteFontFamily(matches[prev].family));
      virtualizer.scrollToIndex(prev, { align: 'auto' });
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const target = safeActiveIndex >= 0 ? matches[safeActiveIndex] : undefined;
      if (target) onSelect(quoteFontFamily(target.family));
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onBack();
    }
  };

  const handleListWheel = () => {
    wheelScrollingRef.current = true;
    if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
    wheelTimerRef.current = setTimeout(() => {
      wheelScrollingRef.current = false;
    }, 150);
  };

  const handleOptionMouseEnter = (index: number, family: string) => {
    if (wheelScrollingRef.current) return;
    setActiveIndex(index);
    onPreviewChange(quoteFontFamily(family));
  };

  const handleOptionMouseMove = (
    event: MouseEvent<HTMLButtonElement>,
    index: number,
    family: string,
  ) => {
    const prev = lastPointerRef.current;
    if (prev && prev.x === event.clientX && prev.y === event.clientY) return;
    lastPointerRef.current = { x: event.clientX, y: event.clientY };
    wheelScrollingRef.current = false;
    if (safeActiveIndex !== index) setActiveIndex(index);
    onPreviewChange(quoteFontFamily(family));
  };

  const hasQuery = Boolean(query.trim());
  const countLabel = hasQuery
    ? `${matches.length} / ${installedFamilies.length}`
    : `${installedFamilies.length}`;

  return (
    <div
      data-testid="local-font-browser"
      className="flex shrink-0 flex-col gap-1.5"
      style={{ height: containerHeight }}
    >
      <div className="flex h-[24px] shrink-0 items-center justify-between gap-2 px-0.5">
        <button
          type="button"
          data-settings-search-action="local-font-browser-back"
          onClick={onBack}
          className={cn(
            'flex min-w-0 items-center gap-1 rounded-lg px-1.5 py-0.5 text-12 font-medium',
            'text-[var(--text-secondary)] transition-colors hover:bg-[var(--settings-menu-bg-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <ChevronLeft size={14} aria-hidden="true" className="shrink-0" />
          <span className="truncate">{t('settings.appearance.font.browseLocal')}</span>
        </button>
        <span
          aria-hidden="true"
          className="shrink-0 px-1.5 text-11 tabular-nums text-[var(--text-tertiary)]"
        >
          {countLabel}
        </span>
      </div>

      <SearchInput
        surface="panel"
        inputRef={searchInputRef}
        value={query}
        onChange={handleQueryChange}
        onKeyDown={handleSearchKeyDown}
        placeholder={t('settings.appearance.font.browseLocalSearch')}
        ariaLabel={t('settings.appearance.font.browseLocalSearch')}
        role="combobox"
        aria-expanded={true}
        aria-autocomplete="list"
        aria-controls={listboxId}
        aria-activedescendant={activeOptionId}
        inputClassName={cn(
          'bg-[var(--settings-input-bg)] text-[var(--settings-input-text)]',
          'placeholder:text-[var(--settings-input-placeholder)]',
          'border-[var(--settings-input-border)] focus:border-[var(--settings-input-border-focus)]',
        )}
      />

      <div
        ref={setListElement}
        id={listboxId}
        role="listbox"
        data-settings-search-action="local-font-browser-list"
        aria-label={t('settings.appearance.font.browseLocal')}
        onWheel={handleListWheel}
        onMouseLeave={() => onPreviewChange(null)}
        className={cn(
          'min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain rounded-lg border p-1',
          'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]',
          'outline-none focus-visible:outline-none',
        )}
      >
        {matches.length ? (
          <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((vi) => {
              const match = matches[vi.index];
              const isSelected =
                Boolean(appliedFamily) &&
                match.family.toLowerCase() === appliedFamily.toLowerCase();
              const isActive = vi.index === safeActiveIndex;
              const isUnusable = unusableFamilies.has(match.family.toLowerCase());
              const showAlias = Boolean(
                match.alias && (showAliasByDefault || match.matchedByAlias),
              );

              return (
                <button
                  key={vi.key}
                  id={`${listboxId}-option-${vi.index}`}
                  type="button"
                  tabIndex={-1}
                  role="option"
                  data-settings-search-action="local-font-browser-option"
                  aria-label={match.family}
                  aria-selected={isSelected}
                  aria-disabled={isUnusable || undefined}
                  aria-setsize={matches.length}
                  aria-posinset={vi.index + 1}
                  data-active={isActive || undefined}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setActiveIndex(vi.index);
                    onSelect(quoteFontFamily(match.family));
                  }}
                  onMouseEnter={() => handleOptionMouseEnter(vi.index, match.family)}
                  onMouseMove={(event) => handleOptionMouseMove(event, vi.index, match.family)}
                  style={{
                    height: LOCAL_FONT_ROW_HEIGHT,
                    transform: `translateY(${vi.start}px)`,
                  }}
                  className={cn(
                    'absolute left-0 top-0 flex w-full items-center justify-between gap-2 rounded-lg px-2',
                    'transition-colors',
                    isActive
                      ? 'bg-[var(--settings-menu-bg-hover)]'
                      : 'hover:bg-[var(--settings-menu-bg-hover)]',
                    isUnusable && 'cursor-not-allowed opacity-45',
                  )}
                >
                  <span className="min-w-0 flex-1 truncate text-left text-13 text-[var(--settings-input-text)]">
                    {match.family}
                  </span>
                  {showAlias ? (
                    <span
                      aria-hidden="true"
                      className="shrink-0 text-11 text-[var(--text-tertiary)]"
                    >
                      {match.alias}
                    </span>
                  ) : null}
                  {isSelected ? (
                    <Check
                      size={16}
                      aria-hidden="true"
                      className="shrink-0 text-[var(--settings-theme-icon-active)]"
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="flex h-full items-center justify-center px-3 text-center text-11 text-[var(--text-secondary)]">
            {t('settings.appearance.font.browseLocalEmpty')}
          </div>
        )}
      </div>
      {blockedMessage ? (
        <p
          role="alert"
          style={{ fontFamily: 'var(--app-font-ui-default)' }}
          className="shrink-0 truncate px-1.5 text-11 leading-[1.35] text-[var(--error-fg)]"
        >
          {blockedMessage}
        </p>
      ) : null}
    </div>
  );
}

export function FontFamilyPicker({
  'data-setting-id': settingId,
  ariaLabel,
  value,
  resource,
  presets,
  previewSample,
  previewLanguage,
  previewFallbackFamily,
  onChange,
}: FontFamilyPickerProps) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const assetName = resource && 'themeId' in resource.source && resource.family === unquoteFontFamily(value)
    ? resource.reference.slice('asset:'.length)
    : undefined;
  const [customValue, setCustomValue] = useState(assetName ?? value);
  const [previewFamily, setPreviewFamily] = useState<string | null>(null);
  const [blockedFamily, setBlockedFamily] = useState<string | null>(null);
  const [unusableFamilies, setUnusableFamilies] = useState<ReadonlySet<string>>(() => new Set());
  const [localFonts, setLocalFonts] = useState<LocalFontsState>({ status: 'idle' });
  const [panelView, setPanelView] = useState<PickerPanelView>('root');
  const [lockedBrowseHeight, setLockedBrowseHeight] = useState<number | null>(null);
  const [glyphWarning, setGlyphWarning] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const browseTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rootBodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setCustomValue(assetName ?? value);
  }, [assetName, value]);

  useEffect(() => {
    if (open) return;
    setPreviewFamily(null);
    setBlockedFamily(null);
    setLockedBrowseHeight(null);
    setPanelView('root');
    if (assetName) setCustomValue(assetName);
  }, [assetName, open]);

  const presetOptions = useMemo<FontOption[]>(
    () =>
      presets.map((preset) => ({
        id: preset.id,
        label: t(preset.labelKey),
        family: preset.family,
      })),
    [presets, t],
  );

  const selectedLabel = useMemo(() => {
    const normalized = value.trim();
    const preset = presetOptions.find((option) => option.family === normalized);
    if (preset) return preset.label;
    if (!normalized) return t('settings.appearance.font.defaultPreset');
    return assetName ?? unquoteFontFamily(normalized);
  }, [assetName, presetOptions, t, value]);

  const markUnusable = useCallback((family: string) => {
    const key = unquoteFontFamily(family.trim()).toLowerCase();
    if (!key) return;
    setUnusableFamilies((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const canUseFontFamily = useCallback(
    (candidate: string): boolean => {
      const trimmed = candidate.trim();
      if (!trimmed) return true;
      if (presetOptions.some((option) => option.family === trimmed)) return true;
      if (isCssFontExpression(trimmed)) {
        return true;
      }
      const unquoted = unquoteFontFamily(trimmed);
      if (!unquoted) return true;
      if (isBlockedFontFamilyName(unquoted)) return false;
      return familyHasUsableGlyphs(unquoted);
    },
    [presetOptions],
  );

  const handlePreviewChange = useCallback(
    (family: string | null) => {
      setPreviewFamily(family);
      if (!family) return;
      if (!canUseFontFamily(family)) {
        markUnusable(family);
      } else {
        setBlockedFamily(null);
      }
    },
    [canUseFontFamily, markUnusable],
  );

  const handleSelect = (family: string) => {
    const trimmed = family.trim();
    const isPreset = presetOptions.some((option) => option.family === trimmed);
    const nextValue = isPreset ? trimmed : formatFontFamilyCss(trimmed);
    if (!canUseFontFamily(nextValue)) {
      markUnusable(nextValue);
      setPreviewFamily(nextValue);
      setBlockedFamily(nextValue);
      return;
    }
    setBlockedFamily(null);
    onChange(nextValue);
    setOpen(false);
  };

  const buildPreviewFamily = (family: string) => {
    const formatted = formatFontFamilyCss(family);
    return formatted ? `${formatted}, ${previewFallbackFamily}` : previewFallbackFamily;
  };

  const activePreviewFamily = buildPreviewFamily(previewFamily ?? value);
  const customPreview = assetName
    ? (customValue.trim() === assetName ? '' : customValue.trim())
    : customValue.trim() || value.trim();
  const isMultilinePreview = Boolean(previewLanguage) || previewSample.includes('\n');

  const installedFamilies = localFonts.status === 'ready' ? localFonts.families : null;
  const trimmedValue = value.trim();
  const appliedFamily = unquoteFontFamily(trimmedValue);
  const showAliasByDefault = !i18n?.language || i18n.language.toLowerCase().startsWith('zh');

  useEffect(() => {
    const isPreset = presetOptions.some((option) => option.family === trimmedValue);
    if (!appliedFamily || isPreset || Boolean(assetName) || isCssFontExpression(trimmedValue)) {
      setGlyphWarning(false);
      return;
    }
    const timer = setTimeout(() => {
      setGlyphWarning(!canUseFontFamily(trimmedValue));
    }, 120);
    return () => clearTimeout(timer);
  }, [appliedFamily, assetName, canUseFontFamily, presetOptions, trimmedValue]);

  const showMissingFontHint = useMemo(() => {
    if (!installedFamilies) return false;
    if (!appliedFamily) return false;
    if (assetName) return false;
    if (isCssFontExpression(trimmedValue)) return false;
    if (presetOptions.some((option) => option.family === trimmedValue)) return false;
    return !isFontFamilyInstalled(installedFamilies, appliedFamily);
  }, [appliedFamily, assetName, installedFamilies, presetOptions, trimmedValue]);

  const exitBrowseView = () => {
    setPreviewFamily(null);
    setBlockedFamily(null);
    setLockedBrowseHeight(null);
    setPanelView('root');
    requestAnimationFrame(() => {
      browseTriggerRef.current?.focus();
    });
  };

  const handleBrowseLocalFonts = async () => {
    if (localFonts.status === 'loading') return;
    const measuredRootHeight = rootBodyRef.current?.offsetHeight ?? 0;
    const nextLockedHeight = measuredRootHeight > 0 ? measuredRootHeight : null;

    if (localFonts.status === 'ready') {
      setPreviewFamily(null);
      setBlockedFamily(null);
      setLockedBrowseHeight(nextLockedHeight);
      setPanelView('browse');
      return;
    }
    if (localFonts.status === 'unavailable') return;
    setLocalFonts({ status: 'loading' });
    const result = await loadLocalFontFamilies();
    setLocalFonts(result);
    if (result.status === 'ready' && openRef.current) {
      setPreviewFamily(null);
      setBlockedFamily(null);
      setLockedBrowseHeight(nextLockedHeight);
      setPanelView('browse');
    }
  };
  const highlightedPreviewHtml = useMemo(() => {
    if (!previewLanguage) return null;
    try {
      return hljs.highlight(previewSample, {
        language: previewLanguage,
        ignoreIllegals: true,
      }).value;
    } catch {
      return null;
    }
  }, [previewLanguage, previewSample]);

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="secondary"
            size="lg"
            pressFeedback={false}
            aria-label={ariaLabel}
            data-setting-id={settingId}
            className="w-full min-w-0 justify-between gap-2 px-3 font-normal"
          >
            <span className="min-w-0 truncate text-left">{selectedLabel}</span>
            <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          onEscapeKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) {
              event.preventDefault();
              return;
            }
            if (panelView === 'browse') {
              event.preventDefault();
              exitBrowseView();
            }
          }}
          style={{ fontFamily: 'var(--app-font-ui-default)' }}
          className={cn(
            'w-[min(var(--radix-popover-trigger-width),560px)] rounded-xl p-2',
            'max-h-[var(--radix-popover-content-available-height,520px)] overflow-y-auto',
            'border border-[var(--settings-input-border)]',
            'bg-[var(--settings-theme-card-bg)] shadow-[shadow:var(--shadow-menu)]',
          )}
        >
          <div className="flex flex-col gap-2">
            <div
              data-testid="font-family-preview"
              data-wallpaper-opaque={highlightedPreviewHtml ? 'true' : undefined}
              className={cn(
                'relative shrink-0 overflow-hidden rounded-xl border',
                !isMultilinePreview && 'min-h-[52px]',
                'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]',
                'text-13 text-[var(--settings-input-text)]',
              )}
            >
              <div
                aria-hidden="true"
                data-testid="font-family-preview-sizer"
                style={{ fontFamily: previewFallbackFamily }}
                className={cn(
                  'invisible pointer-events-none select-none px-3 py-2.5',
                  isMultilinePreview
                    ? 'leading-[1.5] whitespace-pre'
                    : 'leading-[1.45] whitespace-pre-wrap break-words',
                )}
              >
                {previewSample}
              </div>

              <div
                data-testid="font-family-preview-live"
                style={{ fontFamily: activePreviewFamily }}
                className={cn(
                  'absolute inset-0 flex items-center px-3 py-2',
                  isMultilinePreview
                    ? 'overflow-x-auto overflow-y-hidden overscroll-x-contain leading-[1.45] whitespace-pre'
                    : 'overflow-hidden leading-[1.45] whitespace-pre-wrap break-words',
                )}
              >
                {highlightedPreviewHtml ? (
                  <code
                    className="block min-w-full w-max whitespace-pre"
                    style={{ fontFamily: 'inherit' }}
                    dangerouslySetInnerHTML={{ __html: highlightedPreviewHtml }}
                  />
                ) : (
                  <span
                    className={cn(
                      isMultilinePreview
                        ? 'min-w-full w-max whitespace-pre'
                        : 'w-full line-clamp-2 break-words',
                    )}
                  >
                    {previewSample}
                  </span>
                )}
              </div>
            </div>

            {panelView === 'browse' && installedFamilies ? (
              <LocalFontBrowser
                installedFamilies={installedFamilies}
                appliedFamily={appliedFamily}
                showAliasByDefault={showAliasByDefault}
                unusableFamilies={unusableFamilies}
                blockedMessage={
                  blockedFamily ? t('settings.appearance.font.missingGlyphHint') : null
                }
                lockedHeight={lockedBrowseHeight}
                onClearBlocked={() => setBlockedFamily(null)}
                onPreviewChange={handlePreviewChange}
                onSelect={handleSelect}
                onBack={exitBrowseView}
              />
            ) : (
              <div ref={rootBodyRef} data-testid="font-picker-root-body" className="flex flex-col gap-2">
                <div>
                  <div className="px-2 pb-1 text-11 font-medium uppercase tracking-[0.08em] text-[var(--text-secondary)]">
                    {t('settings.appearance.font.presets')}
                  </div>
                  <div
                    data-setting-id={settingId}
                    className="flex flex-col gap-0.5"
                    role="listbox"
                    aria-label={ariaLabel}
                  >
                    {presetOptions.map((option) => {
                      const isSelected = option.family === value.trim();
                      return (
                        <button
                          data-setting-id={settingId}
                          key={option.id}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          onClick={() => handleSelect(option.family)}
                          onFocus={() => handlePreviewChange(option.family)}
                          onBlur={() => handlePreviewChange(null)}
                          onMouseEnter={() => handlePreviewChange(option.family)}
                          onMouseLeave={() => handlePreviewChange(null)}
                          className={cn(
                            'flex h-[34px] w-full items-center justify-between rounded-lg px-3',
                            'transition-colors hover:bg-[var(--settings-menu-bg-hover)]',
                            isSelected && 'bg-[var(--settings-menu-bg-hover)]',
                          )}
                        >
                          <span
                            className="truncate text-13 text-[var(--settings-input-text)]"
                            style={{ fontFamily: buildPreviewFamily(option.family) }}
                          >
                            {option.label}
                          </span>
                          {isSelected ? (
                            <Check
                              size={16}
                              className="shrink-0 text-[var(--settings-theme-icon-active)]"
                            />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="border-t border-[var(--settings-input-border)] pt-2">
                  <div className="px-2 pb-1 text-11 font-medium uppercase tracking-[0.08em] text-[var(--text-secondary)]">
                    {t('settings.appearance.font.custom')}
                  </div>
                  <div className="flex gap-2">
                    <SettingsTextInput
                      data-setting-id={settingId}
                      value={customValue}
                      onChange={(next) => {
                        setCustomValue(next);
                        if (blockedFamily) {
                          setBlockedFamily(null);
                          setPreviewFamily(null);
                        }
                      }}
                      placeholder={t('settings.appearance.font.customPlaceholder')}
                      size="md"
                      mono
                      className="min-w-0 flex-1"
                    />
                    <Button
                      variant="secondary"
                      size="lg"
                      compact
                      type="button"
                      onClick={() => handleSelect(customPreview)}
                      disabled={!customPreview}
                    >
                      {t('settings.appearance.font.applyCustom')}
                    </Button>
                  </div>

                  <button
                    ref={browseTriggerRef}
                    data-setting-id={settingId}
                    type="button"
                    onClick={() => void handleBrowseLocalFonts()}
                    disabled={localFonts.status === 'loading'}
                    className={cn(
                      'mt-1.5 flex h-[32px] w-full items-center justify-between rounded-lg px-2.5 text-12 font-medium',
                      'text-[var(--text-secondary)] transition-colors',
                      'enabled:hover:bg-[var(--settings-menu-bg-hover)] enabled:hover:text-[var(--text-primary)]',
                      'disabled:opacity-60',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Search size={13} aria-hidden="true" className="shrink-0" />
                      <span className="truncate">
                        {localFonts.status === 'loading'
                          ? t('settings.appearance.font.browseLocalLoading')
                          : t('settings.appearance.font.browseLocal')}
                      </span>
                    </span>
                    <ChevronRight
                      size={14}
                      aria-hidden="true"
                      className="shrink-0 text-[var(--text-tertiary)]"
                    />
                  </button>

                  {blockedFamily ? (
                    <p
                      role="alert"
                      style={{ fontFamily: 'var(--app-font-ui-default)' }}
                      className="mt-1 px-2 text-11 leading-[1.4] text-[var(--error-fg)]"
                    >
                      {t('settings.appearance.font.missingGlyphHint')}
                    </p>
                  ) : null}

                  {localFonts.status === 'unavailable' ? (
                    <p className="mt-1 px-2 text-11 leading-[1.4] text-[var(--text-secondary)]">
                      {t('settings.appearance.font.browseLocalUnavailable')}
                    </p>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </PopoverContent>
      </Popover>
      {showMissingFontHint || glyphWarning ? (
        <div
          className="flex flex-col gap-0.5"
          style={{ fontFamily: 'var(--app-font-ui-default)' }}
        >
          {showMissingFontHint ? (
            <p className="text-11 leading-[1.4] text-[var(--text-secondary)]">
              {t('settings.appearance.font.notInstalledHint')}
            </p>
          ) : null}
          {glyphWarning ? (
            <p className="text-11 leading-[1.4] text-[var(--text-secondary)]">
              {t('settings.appearance.font.missingGlyphHint')}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
