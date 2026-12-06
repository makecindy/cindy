/**
 * 设置卡片里可以拖动排序的几行(2026-11-28 dash：上下箭头不好用，换成手柄，让人一眼看出可以按住拖动)。
 *
 * 每行最左边一个手柄：按住它拖动排序；键盘聚焦手柄后按上、下方向键挪一格。拖动用左栏供应商列表同一个 SortableList，
 * 手柄的提示、读屏名字与挪动后的播报也复用那里的文案(settings.providers.order.*，写法本身不限于供应商)。
 * 行由调用方画(SettingsRow)，这里只包一层、给出手柄。SettingsRow 被包起来以后总是包裹层里的第一个子元素、
 * 自己不再画分割线，行间分割线改由包裹层画(styles/sortable.css 的 .settings-sortable-row，同一位置、同一 token)。
 */
import { useEffect, useId, useState, type ReactNode } from 'react';
import { GripVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { SortableList } from '@/components/sidebar/SortableList';
import { Tip } from '@/components/ui/tooltip';
import { useReducedMotion } from '@/hooks/useReducedMotion';

/** 按给出的 id 先后重排；不在其中的(列表比界面新，多出来的那几项)保持原来的相对顺序排在后面。 */
export function orderByKeys<T>(list: readonly T[], keyOf: (item: T) => string, keys: readonly string[]): T[] {
  const rank = new Map(keys.map((key, index) => [key, index]));
  return [...list].sort((a, b) => (rank.get(keyOf(a)) ?? keys.length) - (rank.get(keyOf(b)) ?? keys.length));
}

export function SortableSettingsRows<T>({ items: saved, getId, nameOf, onReorder, onMove, canMove, busy = false, renderRow, listClassName, rowClassName }: {
  items: readonly T[];
  getId(item: T): string;
  /** 读屏与播报用的名字。 */
  nameOf(item: T, index: number): string;
  /** 拖动落定：按新顺序排好的全部 id。不合规则的顺序由调用方忽略，界面回到原样。 */
  onReorder(ids: string[]): unknown;
  /** 键盘挪一格；不给时按 onReorder 把它与相邻那一项对调。 */
  onMove?(id: string, delta: -1 | 1): unknown;
  /** 这一项往这个方向能不能挪(默认只看是不是到头)；两个方向都不能挪的不给手柄。 */
  canMove?(item: T, index: number, delta: -1 | 1): boolean;
  /** 正在保存：这期间不接受新的拖动与键盘挪动，手柄保持可聚焦(禁用会让焦点掉到页面最上面)。 */
  busy?: boolean;
  /** `handle` 放在这一行最左边；只有一项、或这一项挪不了时是占位或 null。 */
  renderRow(item: T, index: number, handle: ReactNode): ReactNode;
  /**
   * 不是 SettingsRow 的列表(供应商页的账号行自己排网格)用自己的容器与包裹层 class；两个都不给时按设置卡片里的行来画
   * (.settings-sortable-list / .settings-sortable-row：包裹层画行间分割线)。浮起的那一行由 .sortable-settings-clone 统一补背景。
   */
  listClassName?: string;
  rowClassName?: string;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  // 一组一个标识：一行里还能再套一组(合并路由的成员下面有它自己的账号)，手柄只拖自己这一组。
  const scope = useId();
  const [announcement, setAnnouncement] = useState('');
  // 拖完先按拖出来的顺序画，保存回来再换成存下的：不然行会先弹回原处、等保存完再跳过去(组存在另一台电脑上时尤其明显)。
  // 保存结束(成功、失败或调用方没接受这个顺序)就以调用方给的为准。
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
    // 这一行换了位置，React 重排节点时焦点会丢：保存完放回这一行的手柄上，接着按方向键就行。
    void Promise.resolve(result).catch(() => undefined).then(() => requestAnimationFrame(() => {
      [...document.querySelectorAll<HTMLElement>('[data-row-drag-handle]')]
        .find((handle) => handle.dataset.rowDragHandle === scope && handle.dataset.rowDragId === id)?.focus();
    }));
  };
  const handleOf = (item: T, index: number): ReactNode => {
    if (items.length < 2) return null;
    // 挪不了的那一行留出同样的位置，序号与名字仍和别的行对齐。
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
  // 一行也没有时不留容器：后面的那一行(「还没有来源」)才是卡片里的第一行，不画行间分割线。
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
        // 手柄本身是按钮：默认的过滤会把按钮排除在拖动起点之外。
        filter="input, textarea, select, a, [data-no-drag]"
        className={listClassName ?? 'settings-sortable-list'}
        rowClassName={`sortable-settings-clone ${rowClassName ?? 'settings-sortable-row'}`}
      />
      <span className="sr-only" aria-live="polite">{announcement}</span>
    </div>
  );
}
