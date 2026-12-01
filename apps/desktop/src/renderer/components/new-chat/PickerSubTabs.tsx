/**
 * 模型选择器右侧列表顶部固定的二级菜单(2026-11-30 / 2026-12-01 用户裁决)：留在顶部不随列表滚动消失，一格下面还能再分类时用——
 * 「全部」按全部 / 最近 / 收藏分；聚合供应商(Cindy AI)按厂商分；「智能路由」按自定义路由与合并供应商分。
 * 画法定为「胶囊」：单行一排图标，没有底条；选中的那一格是一枚浅色的胶囊并写出名字，没选中的只有图标、名字在悬停提示里。
 * 与左栏的差别是有意的(方向、选中不用实心强调色、选中时带名字)：这是这一格列表内部的分类，不是又一排来源。
 * 固定单行不换行(2026-12-01 用户裁决方案 B)：厂商多时单行横向滚动(隐藏滚动条、滚轮转横向、左右边缘渐隐 + 悬停轻箭头)，
 * 选中项与键盘聚焦项自动滚入视野；28px 高，与设计规范里的小号图标按钮同一档。
 * 不用 SegmentedControl：这里的项是随目录变的一串东西(厂商、路由)，数量不固定且支持横滑，而分段控件要求固定的几项排在一行
 * (DESIGN.md §4 Desktop segmented controls 末条：动态的对象列表仍是单独的控件；本控件登记在 §4 Tabs)。
 * 读屏与键盘上和左栏的格一样：一组可按下的按钮(aria-pressed)，各自可聚焦，不是 tablist。
 * 容器用 role="toolbar" 而非 role="group"，避免和 listbox 里各模型分组的 role="group" 相撞。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

const EDGE_FADE_PX = 24;

export interface PickerSubTab {
  key: string;
  /** 选中时写在图标旁边的名字；没选中时放在悬停提示里。 */
  label: string;
  /** 悬停提示里比名字多说的一句(如「合并了 4 个来源」)；不给就只写名字。 */
  tip?: string;
  icon: ReactNode;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function PickerSubTabs({ tabs, active, onSelect, disabled = false, label, className }: {
  tabs: readonly PickerSubTab[];
  active: string;
  onSelect: (key: string) => void;
  disabled?: boolean;
  /** 这一排分类的读屏名称。 */
  label: string;
  className?: string;
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(false);
  const [overflow, setOverflow] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const tabsKey = tabs.map((tab) => tab.key).join('\0');

  const syncOverflow = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setOverflow((previous) => (previous.left === left && previous.right === right ? previous : { left, right }));
  }, []);

  const scrollButtonIntoView = useCallback((button: HTMLElement | null, smooth: boolean) => {
    const el = scrollerRef.current;
    if (!el || !button || el.scrollWidth <= el.clientWidth + 1) return;
    const pad = EDGE_FADE_PX + 4;
    const left = button.offsetLeft;
    const right = left + button.offsetWidth;
    let target: number | null = null;
    if (left - pad < el.scrollLeft) {
      target = Math.max(0, left - pad);
    } else if (right + pad > el.scrollLeft + el.clientWidth) {
      target = Math.min(el.scrollWidth - el.clientWidth, right + pad - el.clientWidth);
    }
    if (target === null || Math.abs(target - el.scrollLeft) <= 1) return;
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ left: target, behavior: smooth && !prefersReducedMotion() ? 'smooth' : 'auto' });
    } else {
      el.scrollLeft = target;
    }
  }, []);

  // 选中项或页签集合变化时：同步边缘渐隐，并把当前选中胶囊平滑带入视野(首次打开直接到位不动画)。
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const activeButton = Array.from(el.querySelectorAll<HTMLElement>('[data-picker-sub-tab]'))
      .find((node) => node.dataset.pickerSubTab === active) ?? null;
    scrollButtonIntoView(activeButton, mountedRef.current);
    mountedRef.current = true;
    syncOverflow();
  }, [active, tabsKey, scrollButtonIntoView, syncOverflow]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    syncOverflow();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncOverflow);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [syncOverflow]);

  // 桌面鼠标在顶栏上竖向滚轮自动转为横向滚动；触控板横向手势沿用原生横滑；同时拦截事件避免模态滚动锁吞掉。
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.stopPropagation();
      if (el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
        event.preventDefault();
        el.scrollLeft += event.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const stepScroll = (direction: -1 | 1) => {
    const el = scrollerRef.current;
    if (!el) return;
    const delta = Math.max(120, Math.round(el.clientWidth * 0.55)) * direction;
    if (typeof el.scrollBy === 'function') {
      el.scrollBy({ left: delta, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    } else {
      el.scrollLeft += delta;
    }
  };

  // 用 CSS mask-image 做边缘渐隐，在浅色、深色、米白与壁纸毛玻璃底上都能自然融合，不依赖不透明底色盖层。
  const maskImage = overflow.left && overflow.right
    ? `linear-gradient(to right, transparent 0, black ${EDGE_FADE_PX}px, black calc(100% - ${EDGE_FADE_PX}px), transparent 100%)`
    : overflow.left
      ? `linear-gradient(to right, transparent 0, black ${EDGE_FADE_PX}px, black 100%)`
      : overflow.right
        ? `linear-gradient(to right, black 0, black calc(100% - ${EDGE_FADE_PX}px), transparent 100%)`
        : undefined;

  return (
    <div className="group/subtabs relative w-0 min-w-full">
      <div
        ref={scrollerRef}
        role="toolbar"
        aria-label={label}
        data-picker-sub-tabs
        onScroll={syncOverflow}
        style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}
        className={cn(
          'relative flex flex-nowrap items-center gap-0.5 overflow-x-auto overflow-y-hidden overscroll-x-contain scrollbar-hide px-1 pb-1 pt-2',
          className,
        )}
      >
        {tabs.map((tab) => {
          const selected = tab.key === active;
          return (
            // 选中的那一格已经写着名字：只在有多说的一句时才要提示。
            <Tip key={tab.key} text={tab.tip ?? tab.label} side="bottom" disabled={disabled || (selected && !tab.tip)}>
              <button
                type="button"
                aria-pressed={selected}
                aria-label={tab.tip ?? tab.label}
                data-picker-sub-tab={tab.key}
                disabled={disabled}
                onClick={() => onSelect(tab.key)}
                onFocus={(event) => scrollButtonIntoView(event.currentTarget, true)}
                className={cn(
                  'inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-full text-12 transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  selected
                    ? 'bg-[var(--model-item-hover)] pl-2 pr-2.5 font-medium text-[var(--text-primary)]'
                    : 'px-1.5 text-[var(--text-tertiary)] hover:bg-[var(--model-item-hover)] hover:text-[var(--text-primary)]',
                  disabled && 'cursor-not-allowed opacity-50',
                )}
              >
                <span aria-hidden className="flex h-4 w-4 items-center justify-center [&_svg]:max-h-[14px] [&_svg]:max-w-[14px]">{tab.icon}</span>
                {selected && <span className="whitespace-nowrap">{tab.label}</span>}
              </button>
            </Tip>
          );
        })}
      </div>
      {overflow.left && (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          data-picker-sub-tabs-step="left"
          disabled={disabled}
          onClick={() => stepScroll(-1)}
          className={cn(
            'absolute top-1/2 left-1 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full',
            'border border-[var(--model-dropdown-border)] bg-[var(--model-dropdown-bg)] text-[var(--text-secondary)] shadow-sm',
            'opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover/subtabs:opacity-100',
            disabled && 'pointer-events-none',
          )}
        >
          <ChevronLeft size={13} />
        </button>
      )}
      {overflow.right && (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          data-picker-sub-tabs-step="right"
          disabled={disabled}
          onClick={() => stepScroll(1)}
          className={cn(
            'absolute top-1/2 right-1 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full',
            'border border-[var(--model-dropdown-border)] bg-[var(--model-dropdown-bg)] text-[var(--text-secondary)] shadow-sm',
            'opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover/subtabs:opacity-100',
            disabled && 'pointer-events-none',
          )}
        >
          <ChevronRight size={13} />
        </button>
      )}
    </div>
  );
}
