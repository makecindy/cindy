import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Keyboard, Settings2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  APP_SHORTCUT_DEFINITIONS,
  APP_SHORTCUT_GROUPS,
  SWITCH_SESSION_SHORTCUT_IDS,
  formatAppShortcutCombo,
  isAppShortcutAvailableOnPlatform,
  type AppShortcutGroup,
  type AppShortcutId,
} from '../../../shared/appShortcuts';
import {
  getAppShortcutCombos,
  getAppShortcutOverrides,
  getAppShortcutPlatform,
  subscribeAppShortcuts,
} from '@/lib/appShortcutStore';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { SearchInput } from '@/components/ui/search-input';
import { cn } from '@/lib/utils';

export interface ShortcutCheatSheetDialogProps {
  open: boolean;
  onClose: () => void;
}

const SWITCH_SESSION_SET = new Set<AppShortcutId>(SWITCH_SESSION_SHORTCUT_IDS);

export function ShortcutCheatSheetDialog({ open, onClose }: ShortcutCheatSheetDialogProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const platform = getAppShortcutPlatform();
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const overridesJson = useSyncExternalStore(
    subscribeAppShortcuts,
    () => JSON.stringify(getAppShortcutOverrides()),
    () => '{}',
  );

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery('');
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  const closeAndRestore = useCallback(
    (restore: boolean) => {
      onClose();
      if (restore) {
        const previous = previousFocusRef.current;
        if (previous && previous.isConnected) {
          requestAnimationFrame(() => previous.focus());
        }
      }
    },
    [onClose],
  );

  const sections = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const terms = normalized ? normalized.split(/\s+/).filter(Boolean) : [];
    const byGroup = new Map<
      AppShortcutGroup,
      Array<{ id: string; label: string; display: string; unset: boolean }>
    >();
    for (const group of APP_SHORTCUT_GROUPS) byGroup.set(group, []);

    let addedSwitchSummary = false;
    for (const def of APP_SHORTCUT_DEFINITIONS) {
      if (!isAppShortcutAvailableOnPlatform(def.id, platform)) continue;
      if (SWITCH_SESSION_SET.has(def.id)) {
        if (!addedSwitchSummary && terms.length === 0) {
          addedSwitchSummary = true;
          const firstCombo = getAppShortcutCombos('switch-session-1')[0];
          const lastCombo = getAppShortcutCombos('switch-session-9')[0];
          const rangeDisplay =
            firstCombo && lastCombo
              ? `${formatAppShortcutCombo(firstCombo, platform)} – ${formatAppShortcutCombo(lastCombo, platform)}`
              : '';
          byGroup.get('navigation')?.push({
            id: 'switch-session-range',
            label: t('settings.shortcuts.quickSwitchRange.label'),
            display: rangeDisplay,
            unset: !rangeDisplay,
          });
          continue;
        }
        if (terms.length === 0) continue;
      }
      const combos = getAppShortcutCombos(def.id);
      const display = combos.map((c) => formatAppShortcutCombo(c, platform)).join(' / ');
      const label = t(def.labelKey, { defaultValue: def.id });
      const description = t(def.descriptionKey, { defaultValue: '' });
      if (terms.length > 0) {
        const haystack = `${label} ${description} ${def.id} ${display}`.toLowerCase();
        if (!terms.every((term) => haystack.includes(term))) continue;
      } else if (combos.length === 0) {
        // Default-unset items stay visible when searching, keeping the overview scannable.
        continue;
      }
      byGroup.get(def.group)?.push({
        id: def.id,
        label,
        display,
        unset: combos.length === 0,
      });
    }

    return APP_SHORTCUT_GROUPS.map((group) => ({
      group,
      title: t(`settings.shortcuts.groups.${group}`),
      items: byGroup.get(group) ?? [],
    })).filter((section) => section.items.length > 0);
    // overridesJson ensures recalculation on live binding changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overridesJson, platform, query, t]);

  if (!open) return null;

  return (
    <div
      className="modal-scrim fixed inset-0 z-modal flex items-center justify-center p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeAndRestore(true);
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('shortcuts.cheatsheet.title')}
        data-testid="shortcut-cheatsheet-dialog"
        style={WINDOW_NO_DRAG_STYLE}
        className={cn(
          'flex max-h-[82vh] w-full max-w-[780px] flex-col overflow-hidden rounded-xl',
          'border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
          'shadow-[shadow:var(--cmd-palette-shadow)]',
        )}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeAndRestore(true);
          }
        }}
      >
        <div className="flex items-center justify-between gap-3 border-b border-[var(--cmd-palette-border)] px-4 py-3">
          <div className="flex items-center gap-2">
            <Keyboard size={16} className="text-[var(--cmd-palette-item-meta)]" aria-hidden />
            <h2 className="text-15 font-medium text-[var(--cmd-palette-item-text)]">
              {t('shortcuts.cheatsheet.title')}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              compact
              onClick={() => {
                closeAndRestore(false);
                navigate('/settings?tab=shortcuts');
              }}
            >
              <Settings2 size={14} aria-hidden />
              {t('shortcuts.cheatsheet.customize')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              size="sm"
              className="w-7 px-0"
              aria-label={t('common.dismiss')}
              onClick={() => closeAndRestore(true)}
            >
              <X size={15} aria-hidden />
            </Button>
          </div>
        </div>

        <div className="border-b border-[var(--cmd-palette-border)] px-4 py-2.5">
          <SearchInput
            surface="panel"
            inputRef={inputRef}
            value={query}
            onChange={setQuery}
            placeholder={t('shortcuts.cheatsheet.searchPlaceholder')}
            aria-label={t('shortcuts.cheatsheet.searchPlaceholder')}
          />
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {sections.length === 0 ? (
            <div className="py-10 text-center text-13 text-[var(--cmd-palette-item-meta)]">
              {t('shortcuts.cheatsheet.empty')}
            </div>
          ) : (
            <div className="columns-1 gap-4 md:columns-2">
              {sections.map((section) => (
                <section
                  key={section.group}
                  className="mb-4 flex break-inside-avoid flex-col rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3"
                >
                  <h3 className="mb-2 text-12 font-medium text-[var(--text-tertiary)]">
                    {section.title}
                  </h3>
                  <div className="flex flex-col divide-y divide-[var(--border-default)]">
                    {section.items.map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 py-1.5 text-13"
                      >
                        <span className="min-w-0 truncate text-[var(--text-primary)]">
                          {item.label}
                        </span>
                        {item.unset ? (
                          <span className="shrink-0 text-12 text-[var(--text-tertiary)]">
                            {t('settings.shortcuts.none')}
                          </span>
                        ) : (
                          <Kbd className="shrink-0">{item.display}</Kbd>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--cmd-palette-border)] px-4 py-2 text-11 text-[var(--cmd-palette-item-meta)]">
          <span>{t('shortcuts.cheatsheet.hint')}</span>
          <span className="inline-flex items-center gap-1">
            <Kbd>Esc</Kbd>
            {t('shortcuts.palette.footerClose')}
          </span>
        </div>
      </div>
    </div>
  );
}
