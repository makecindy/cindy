/**
 * DeviceActionsMenu —— 设备卡片与详情抽屉共用的「⋯」操作菜单。
 * ---------------------------------------------------------------------------
 * 卡片右上角的按钮、右键卡片、详情标题栏打开的是同一份菜单；菜单行由调用方按设备状态给出，
 * 这里只负责触发按钮、受控开合、事件隔离与焦点归还。
 *
 * - 菜单内容经 Portal 渲染，但 React 事件仍沿组件树冒泡：外层 span 截住 click / contextmenu，
 *   避免点菜单项时连带触发卡片的「选中 / 打开详情」。
 * - 菜单项把焦点交给别处（重命名输入框、确认弹窗、更新弹窗）时先调用 handOffFocus()，
 *   关闭时不再把焦点抢回触发按钮。
 */

import { useRef, type ReactNode } from 'react';
import { MoreHorizontal, type LucideIcon } from 'lucide-react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export function DeviceActionsMenu({
  label,
  open,
  onOpenChange,
  size = 'card',
  children,
}: {
  /** 触发按钮的可读名称与悬停提示（含设备名，网格里每张卡的按钮可区分）。 */
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** card：卡片顶行的小按钮；header：详情标题栏，与关闭按钮同尺寸。 */
  size?: 'card' | 'header';
  children: (handOffFocus: () => void) => ReactNode;
}) {
  const focusHandedOff = useRef(false);
  return (
    <span
      className="inline-flex shrink-0"
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          if (next) focusHandedOff.current = false;
          onOpenChange(next);
        }}
      >
        <Tip text={label}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={label}
              data-settings-search-action="Open the actions menu for this device"
              className={cn(
                'flex shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors',
                'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                'data-[state=open]:bg-[var(--surface-hover)] data-[state=open]:text-[var(--text-primary)]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                // 卡片顶行只有 18px 高：24px 点击区用负边距收回，不撑高卡片。
                size === 'card' ? '-my-[3px] h-6 w-6' : 'h-7 w-7',
              )}
            >
              <MoreHorizontal size={size === 'card' ? 14 : 15} aria-hidden />
            </button>
          </DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent
          align="end"
          className="min-w-[180px]"
          onCloseAutoFocus={(event) => {
            if (focusHandedOff.current) event.preventDefault();
            focusHandedOff.current = false;
          }}
        >
          {children(() => {
            focusHandedOff.current = true;
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

/** 菜单里的一行：图标 + 文案；不可用时在文案下方用一行小字说明原因。 */
export function DeviceMenuRow({
  icon: Icon,
  label,
  reason,
  danger,
  disabled,
  trailing,
  onSelect,
}: {
  icon: LucideIcon;
  label: string;
  reason?: string | null;
  danger?: boolean;
  disabled?: boolean;
  /** 行尾的小标记（如有新版本时的圆点）。 */
  trailing?: ReactNode;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem
      variant={danger ? 'danger' : 'default'}
      disabled={disabled}
      onSelect={onSelect}
    >
      <Icon size={14} className="mr-2.5 shrink-0" aria-hidden />
      {reason ? (
        <span className="flex min-w-0 flex-col">
          {label}
          <span className="text-11 leading-[1.5] text-[var(--text-tertiary)]">{reason}</span>
        </span>
      ) : (
        label
      )}
      {trailing}
    </DropdownMenuItem>
  );
}
