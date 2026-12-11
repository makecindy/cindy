import { useEffect, useId, useState, type ReactNode } from 'react';
import { GripVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { SortableList } from '@/components/sidebar/SortableList';
import { Tip } from '@/components/ui/tooltip';
import { useReducedMotion } from '@/hooks/useReducedMotion';

export function orderByKeys<T>(list: readonly T[], keyOf: (item: T) => string, keys: readonly string[]): T[] {
  const rank = new Map(keys.map((key, index) => [key, index]));
  return [...list].sort((a, b) => (rank.get(keyOf(a)) ?? keys.length) - (rank.get(keyOf(b)) ?? keys.length));
}

export function SortableSettingsRows<T>({ items: saved, getId, nameOf, onReorder, onMove, canMove, busy = false, renderRow, listClassName, rowClassName }: {
  items: readonly T[];
  getId(item: T): string;
  nameOf(item: T, index: number): string;
  onReorder(ids: string[]): unknown;
  onMove?(id: string, delta: -1 | 1): unknown;
  canMove?(item: T, index: number, delta: -1 | 1): boolean;
  busy?: boolean;
  renderRow(item: T, index: number, handle: ReactNode): ReactNode;
  listClassName?: string;
  rowClassName?: string;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const scope = useId();
  const [announcement, setAnnouncement] = useState('');
  const [dropped, setDropped] = useState<string[] | null>(null);
  const savedOrder = saved.map(getId).join('\u0000');
  useEffect(() => { setDropped(null); }, [savedOrder]);
  const items = dropped ? orderByKeys(saved, getId, dropped) : saved;
  const reorder = (ids: string[]) => {
    setDropped(ids);
    const result = onReorder(ids);
    void Promise.resolve(result).catch(() => undefined).then(() => setDropped((current) => (current === ids ? null : current)));
    return result;
  };
  const movable = (item: T, index: number, delta: -1 | 1) => {
    const to = index + delta;
    return to >= 0 && to < items.length && (canMove ? canMove(item, index, delta) : true);
  };
  const moveWithKeyboard = (item: T, index: number, delta: -1 | 1) => {
    if (busy || !movable(item, index, delta)) return;
    const id = getId(item);
    let result: unknown;
    if (onMove) result = onMove(id, delta);
    else {
      const ids = items.map(getId);
      ids.splice(index, 1);
      ids.splice(index + delta, 0, id);
      result = reorder(ids);
    }
    setAnnouncement(t('settings.providers.order.moved', { provider: nameOf(item, index), position: index + delta + 1, total: items.length }));
    void Promise.resolve(result).catch(() => undefined).then(() => requestAnimationFrame(() => {
      [...document.querySelectorAll<HTMLElement>('[data-row-drag-handle]')]
        .find((handle) => handle.dataset.rowDragHandle === scope && handle.dataset.rowDragId === id)?.focus();
    }));
  };
  const handleOf = (item: T, index: number): ReactNode => {
    if (items.length < 2) return null;
    if (!movable(item, index, -1) && !movable(item, index, 1)) return <span aria-hidden className="-ml-2 h-8 w-6 shrink-0" />;
    return (
      <Tip text={t('settings.providers.order.hint')}>
        <button
          type="button"
          data-row-drag-handle={scope}
          data-row-drag-id={getId(item)}
          data-settings-search-action="Drags one row to a new position in its list, or moves it with the arrow keys"
          aria-label={t('settings.providers.order.handle', { provider: nameOf(item, index), position: index + 1, total: items.length })}
          aria-keyshortcuts="ArrowUp ArrowDown"
          aria-busy={busy || undefined}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            moveWithKeyboard(item, index, event.key === 'ArrowUp' ? -1 : 1);
          }}
          className="-ml-2 flex h-8 w-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-full text-[var(--text-tertiary)] outline-none transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
        >
          <GripVertical size={16} aria-hidden />
        </button>
      </Tip>
    );
  };
  if (saved.length === 0) return null;
  return (
    <div className="settings-sortable-rows">
      <SortableList
        items={items}
        getId={getId}
        onReorder={(ids) => { if (!busy) void reorder(ids); }}
        renderItem={(item, index) => renderRow(item, index, handleOf(item, index))}
        disabled={busy || items.length < 2}
        reducedMotion={reducedMotion}
        handle={`[data-row-drag-handle="${scope}"]`}
        filter="input, textarea, select, a, [data-no-drag]"
        className={listClassName ?? 'settings-sortable-list'}
        rowClassName={`sortable-settings-clone ${rowClassName ?? 'settings-sortable-row'}`}
      />
      <span className="sr-only" aria-live="polite">{announcement}</span>
    </div>
  );
}
