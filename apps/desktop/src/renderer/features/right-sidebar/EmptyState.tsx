/**
 * The welcome panel and + menu present the same creation actions.
 * Only their layout differs; labels, order, availability and handlers come from the host.
 */
import { ChevronRight, LoaderCircle } from 'lucide-react';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Tip } from '@/components/ui/tooltip';
import type { TabCreationMenu, TabCreationSelectionOptions } from './lib/useTabCreationMenu';

export function EmptyState({ menu, selectionOptions }: { menu: TabCreationMenu; selectionOptions?: TabCreationSelectionOptions }) {
  const { t } = useTranslation();
  const descriptionId = useId();
  return (
    <div className="[container-type:inline-size] min-h-0 flex-1 overflow-y-auto">
      <div className="flex w-full min-w-0 flex-col items-start gap-6 px-3 pb-4 pt-6 [@container(min-width:280px)]:gap-8 [@container(min-width:280px)]:px-10 [@container(min-width:280px)]:pb-8 [@container(min-width:280px)]:pt-16">
        <div className="flex w-full flex-col gap-2">
          <span className="truncate text-11 font-semibold uppercase tracking-[0.08em] text-[var(--text-tertiary)]">
            {t('rightSidebar.tabs.empty.eyebrow')}
          </span>
          <span className="truncate text-20 font-medium leading-tight text-[var(--text-primary)]">
            {t('rightSidebar.tabs.empty.title')}
          </span>
          <span className="hidden text-13 leading-relaxed text-[var(--text-tertiary)] [@container(min-width:280px)]:block">
            {t('rightSidebar.tabs.empty.desc')}
          </span>
        </div>
        <div className="flex w-full flex-col">
          {menu.items.map(item => {
            const Icon = item.icon;
            const label = item.labelText ?? t(item.labelKey);
            const { shortcut } = item;
            return (
              <Tip key={item.kind} text={label} shortcut={shortcut} side="left">
                <button
                  type="button"
                  onClick={() => selectionOptions ? menu.select(item.kind, selectionOptions) : menu.select(item.kind)}
                  disabled={item.disabled}
                  aria-label={label}
                  aria-describedby={item.descriptionKey ? `${descriptionId}-${item.kind}` : undefined}
                  aria-busy={item.busy || undefined}
                  className="group flex w-full items-center gap-2 border-b border-[var(--border-default)] px-1 py-3 text-left transition-colors enabled:hover:bg-[var(--surface-hover)] disabled:opacity-60 [@container(min-width:280px)]:gap-3.5"
                >
                  <Icon size={16} className="shrink-0 text-[var(--text-secondary)]" />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-14 font-medium leading-5 text-[var(--text-primary)]">{label}</span>
                    {item.descriptionKey && (
                      <span id={`${descriptionId}-${item.kind}`} className="hidden text-12 leading-5 text-[var(--text-tertiary)] [@container(min-width:280px)]:block">
                        {t(item.descriptionKey)}
                      </span>
                    )}
                  </span>
                  {shortcut && !item.busy ? (
                    <span
                      aria-hidden="true"
                      className="hidden shrink-0 font-mono text-11 font-normal tracking-wider text-[var(--cmd-palette-item-meta)] [@container(min-width:280px)]:inline"
                    >
                      {shortcut}
                    </span>
                  ) : null}
                  {item.busy ? (
                    <span className="inline-flex shrink-0 animate-spin text-[var(--text-tertiary)] motion-reduce:animate-none">
                      <LoaderCircle size={14} />
                    </span>
                  ) : (
                    <ChevronRight size={14} className="hidden shrink-0 text-[var(--text-tertiary)] transition-transform group-hover:translate-x-0.5 [@container(min-width:280px)]:block" />
                  )}
                </button>
              </Tip>
            );
          })}
        </div>
        <p className="hidden px-1 text-11 text-[var(--text-tertiary)] [@container(min-width:280px)]:block">
          {t('rightSidebar.tabs.empty.addMoreHint')}
        </p>
      </div>
    </div>
  );
}
