/**
 * MainListScopeHeader — 主列表范围标题行。
 * ---------------------------------------------------------------------------
 * 范围标题必须恒在(2026-08-13 定稿 + 第 4 轮 review P1):空账户、只剩置顶、
 * 远程目录 / 任务全屏 loading/error、所选设备连接中,都不能把「全部任务 ▾」
 * 和两项设置入口摘掉。ProjectsSection 有内容时画完整段头(含折叠按钮);
 * 无内容或父级占位分支只画这一行。
 *
 * 连着多台设备时(2026-12-06 用户定稿),段头右侧常驻一个展示方式开关
 * (DeviceViewToggle):默认仍是一个垂直列表;切到「按设备查看」后,段头下多一排
 * 设备标签(DeviceChipStrip)。只有本机一台设备时两者都不出现,段头与以前完全一样。
 */
import { useState, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

import { useTaskListMode } from '@/hooks/useTaskListMode';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { useMachineSwitcher } from '@/features/device-link/useMachineSwitcher';
import { DeviceChipStrip } from './DeviceChipStrip';
import { DeviceViewToggle } from './DeviceViewToggle';
import { useSidebarDeviceView } from './deviceViewPrefs';
import { MachineSwitcherMenu } from './MachineSwitcherMenu';
import { sidebarContentFilterCount } from '../hooks/helpers/sidebarFilterCore';
import { SidebarFilterPopover, type SidebarPluginHarness } from './SidebarFilterPopover';
import type { ProjectNode as ProjectNodeData } from '../lib/projectGrouping';
import type { UseSidebarFilterReturn } from '../hooks/useSidebarFilter';

const HEADER_HOVER_ACTION_CLASS = cn(
  'pointer-events-none opacity-0 transition-opacity duration-150',
  'group-hover/sidebar-header:pointer-events-auto group-hover/sidebar-header:opacity-100',
  // Pointer click focus must not pin these hover-only actions after the mouse leaves.
  // Keyboard focus-visible still reveals them for tab navigation.
  'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
  // 段头内任一菜单(范围下拉 / 侧边栏显示设置)展开时(其 trigger 带 data-state=open),
  // 整排 action 保持可见——鼠标移进展开的菜单、段头不再 hover 时,其它按钮不该消失。
  'group-has-[[data-state=open]]/sidebar-header:pointer-events-auto group-has-[[data-state=open]]/sidebar-header:opacity-100',
);

export function MainListScopeHeader({
  filter,
  allKnownProjects,
  dialogueCount = 0,
  pluginHarnesses,
  hasRemoteDevices,
  fold = null,
}: {
  filter: UseSidebarFilterReturn;
  allKnownProjects: ProjectNodeData[];
  dialogueCount?: number;
  pluginHarnesses?: readonly SidebarPluginHarness[];
  hasRemoteDevices: boolean;
  fold?: {
    label: string;
    Icon: LucideIcon;
    onClick: () => void;
    disabled: boolean;
  } | null;
}): ReactNode {
  const { mode } = useTaskListMode();
  // 收件箱里有筛选或隐藏生效时按钮常驻，方便恢复列表；显示设置不再带提醒点。
  const showReminder = mode === 'inbox' && sidebarContentFilterCount(filter) > 0;
  const [displaySettingsOpen, setDisplaySettingsOpen] = useState(false);
  // 与范围下拉同一口径:当前真有可展示的远程设备才算「多台设备」。已存的展示方式
  // 在只剩本机时不生效也不改写,再连上别的设备时沿用。
  const multipleDevices = useMachineSwitcher().devices.length > 0;
  const showDeviceChips = useSidebarDeviceView() === 'devices' && multipleDevices;
  return (
    <div className="flex flex-col">
      <div className="group/sidebar-header flex h-6 items-center justify-between pr-0 pl-6">
        <div className="flex min-w-0 items-center gap-1">
          <MachineSwitcherMenu />
        </div>
        <div className="flex shrink-0 items-center gap-0.5 -mt-px">
          <div className="flex items-center gap-0.5 -mt-px">
            {/* 展示方式开关不跟随 hover:它是多设备用户切换视图的入口,藏起来就找不到了。 */}
            {multipleDevices ? <DeviceViewToggle /> : null}
            {fold ? (
              <div className={HEADER_HOVER_ACTION_CLASS}>
                <Tip text={fold.label} side="bottom">
                  <button
                    type="button"
                    onClick={fold.onClick}
                    disabled={fold.disabled}
                    aria-label={fold.label}
                    className={cn(
                      'flex h-7 w-7 items-center justify-center rounded-lg',
                      'text-[var(--sidebar-list-muted)]',
                      'transition-colors hover:text-[var(--sidebar-nav-text)]',
                      'disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent',
                    )}
                  >
                    <fold.Icon size={14} strokeWidth={2} />
                  </button>
                </Tip>
              </div>
            ) : null}
            {/* 收件箱有筛选生效时设置按钮常驻，否则跟随段头 hover 出现。 */}
            <div className={showReminder ? undefined : HEADER_HOVER_ACTION_CLASS}>
              <SidebarFilterPopover
                filter={filter}
                allKnownProjects={allKnownProjects}
                dialogueCount={dialogueCount}
                pluginHarnesses={pluginHarnesses}
                hasRemoteDevices={hasRemoteDevices}
                open={displaySettingsOpen}
                onOpenChange={setDisplaySettingsOpen}
              />
            </div>
          </div>
        </div>
      </div>
      {showDeviceChips ? <DeviceChipStrip /> : null}
    </div>
  );
}
