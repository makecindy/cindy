/**
 * 模型选择器列表顶上的二级菜单(2026-11-30 用户裁决，示意见 model-selector 的讨论)：一格下面还能再分类时用——
 * 一个供应商里有好几家厂商的模型(Cindy AI)，按厂商分；「智能路由」那一格按自定义路由、各个合并的供应商分。
 * 画法定为「胶囊」：一排图标，没有底条；选中的那一格是一枚浅色的胶囊并写出名字，没选中的只有图标、名字在悬停提示里。
 * 与左栏的差别是有意的(方向、选中不用实心强调色、选中时带名字)：这是这一格列表内部的分类，不是又一排来源。
 * 放不下时换行；28px 高，与设计规范里的小号图标按钮同一档。
 * 不用 SegmentedControl：这里的项是随目录变的一串东西(厂商、路由)，多了要换行，而分段控件要求固定的几项排在一行
 * (DESIGN.md §4 Desktop segmented controls 末条：动态的对象列表、会换行的选项仍是单独的控件；本控件登记在 §4 Tabs)。
 * 读屏与键盘上和左栏的格一样：一组可按下的按钮(aria-pressed)，各自可聚焦，不是 tablist。
 */
import type { ReactNode } from 'react';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export interface PickerSubTab {
  key: string;
  /** 选中时写在图标旁边的名字；没选中时放在悬停提示里。 */
  label: string;
  /** 悬停提示里比名字多说的一句(如「合并了 4 个来源」)；不给就只写名字。 */
  tip?: string;
  icon: ReactNode;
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
  return (
    <div role="group" aria-label={label} data-picker-sub-tabs className={cn('flex flex-wrap gap-0.5 px-1 pb-1 pt-2', className)}>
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
  );
}
