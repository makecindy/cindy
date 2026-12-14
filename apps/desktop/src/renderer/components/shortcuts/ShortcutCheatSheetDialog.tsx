import { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Keyboard, Settings2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  APP_SHORTCUT_DEFINITIONS,
  APP_SHORTCUT_GROUPS,
  SWITCH_SESSION_SHORTCUT_IDS,
  appShortcutCombosEqual,
  getAppShortcutDefinition,
  isAppShortcutAvailableOnPlatform,
  matchesAppShortcutSearch,
  type AppShortcutCombo,
  type AppShortcutGroup,
  type AppShortcutId,
} from '../../../shared/appShortcuts';
import {
  getAppShortcutCombos,
  getAppShortcutLinuxX11,
  getAppShortcutOverrides,
  getAppShortcutPlatform,
  subscribeAppShortcuts,
} from '@/lib/appShortcutStore';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { SearchInput } from '@/components/ui/search-input';
import { ShortcutCombo } from '@/components/ui/shortcut-combo';

export interface ShortcutCheatSheetDialogProps {
  open: boolean;
  onClose: () => void;
}

const SWITCH_SESSION_SET = new Set<AppShortcutId>(SWITCH_SESSION_SHORTCUT_IDS);

export function ShortcutCheatSheetDialog({ open, onClose }: ShortcutCheatSheetDialogProps) {
  return open ? <ShortcutCheatSheetContent onClose={onClose} /> : null;
}

function ShortcutCheatSheetContent({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const platform = getAppShortcutPlatform();
  const linuxX11 = getAppShortcutLinuxX11();
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const bindingsJson = useSyncExternalStore(
    subscribeAppShortcuts,
    () => JSON.stringify({
      overrides: getAppShortcutOverrides(),
      quickSwitch: SWITCH_SESSION_SHORTCUT_IDS.map(getAppShortcutCombos),
    }),
    () => '{}',
  );

  const restoreFocusRef = useRef(true);

  const sections = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const terms = normalized ? normalized.split(/\s+/).filter(Boolean) : [];
    const byGroup = new Map<
      AppShortcutGroup,
      Array<{
        id: string;
        label: string;
        combos: AppShortcutCombo[];
        separator?: '/' | '–';
      }>
    >();
    for (const group of APP_SHORTCUT_GROUPS) byGroup.set(group, []);

    // A range implies every intervening shortcut has its usual binding.
    const showSwitchRange = terms.length === 0 && SWITCH_SESSION_SHORTCUT_IDS.every((id) => {
      const [defaultCombo] = getAppShortcutDefinition(id).getDefaultCombos(platform);
      const effective = getAppShortcutCombos(id);
      return effective.length === 1 && defaultCombo && appShortcutCombosEqual(defaultCombo, effective[0]);
    });
    let addedSwitchSummary = false;
    for (const def of APP_SHORTCUT_DEFINITIONS) {
      if (!isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11)) continue;
      if (showSwitchRange && SWITCH_SESSION_SET.has(def.id)) {
        if (!addedSwitchSummary) {
          addedSwitchSummary = true;
          const firstCombo = getAppShortcutCombos('switch-session-1')[0];
          const lastCombo = getAppShortcutCombos('switch-session-9')[0];
          byGroup.get('navigation')?.push({
            id: 'switch-session-range',
            label: t('settings.shortcuts.quickSwitchRange.label'),
            combos: [firstCombo, lastCombo],
            separator: '–',
          });
        }
        continue;
      }
      const combos = getAppShortcutCombos(def.id);
      const label = t(def.labelKey, { defaultValue: def.id });
      const description = t(def.descriptionKey, { defaultValue: '' });
      if (terms.length > 0) {
        if (!matchesAppShortcutSearch(query, `${label} ${description} ${def.id}`, combos, platform)) {
          continue;
        }
      } else if (combos.length === 0) {
        continue;
      }
      byGroup.get(def.group)?.push({ id: def.id, label, combos });
    }

    return APP_SHORTCUT_GROUPS.map((group) => ({
      group,
      title: t(`settings.shortcuts.groups.${group}`),
      items: byGroup.get(group) ?? [],
    })).filter((section) => section.items.length > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linuxX11, bindingsJson, platform, query, t]);

  return (
    <Dialog.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          aria-describedby={undefined}
          data-testid="shortcut-cheatsheet-dialog"
          style={WINDOW_NO_DRAG_STYLE}
          className="modal-panel fixed inset-4 z-modal m-auto flex h-fit max-h-[82vh] max-w-[780px] flex-col overflow-hidden"
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.isComposing) {
              event.preventDefault();
              return;
            }
            event.stopPropagation();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.stopPropagation();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            previousFocusRef.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (restoreFocusRef.current && document.activeElement === document.body) {
              previousFocusRef.current?.focus();
            }
          }}
        >
          <div className="flex items-center justify-between gap-3 border-b border-[var(--cmd-palette-border)] px-4 py-3">
            <div className="flex items-center gap-2">
              <Keyboard size={16} className="text-[var(--cmd-palette-item-meta)]" aria-hidden />
              <Dialog.Title className="text-15 font-medium text-[var(--confirm-title)]">
                {t('shortcuts.cheatsheet.title')}
              </Dialog.Title>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                compact
                onClick={() => {
                  restoreFocusRef.current = false;
                  onClose();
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
                onClick={onClose}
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
                          {item.combos.length === 0 ? (
                            <span className="shrink-0 text-12 text-[var(--text-tertiary)]">
                              {t('settings.shortcuts.none')}
                            </span>
                          ) : (
                            <ShortcutCombo
                              combos={item.combos}
                              platform={platform}
                              size="sm"
                              separator={item.separator}
                              className="shrink-0"
                            />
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
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
