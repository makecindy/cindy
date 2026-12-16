import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, type LucideIcon } from 'lucide-react';

import { useTaskListMode } from '@/hooks/useTaskListMode';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { useMachineSwitcher } from '@/features/device-link/useMachineSwitcher';
import { DeviceChipStrip } from './DeviceChipStrip';
import { useSidebarDeviceView } from './deviceViewPrefs';
import { MachineSwitcherMenu } from './MachineSwitcherMenu';
import { sidebarContentFilterCount } from '../hooks/helpers/sidebarFilterCore';
import { SidebarFilterPopover, type SidebarPluginHarness } from './SidebarFilterPopover';
import type { ProjectNode as ProjectNodeData } from '../lib/projectGrouping';
import type { UseSidebarFilterReturn } from '../hooks/useSidebarFilter';

const HEADER_HOVER_ACTION_CLASS = cn(
  'pointer-events-none opacity-0 transition-opacity duration-150',
  'group-hover/sidebar-header:pointer-events-auto group-hover/sidebar-header:opacity-100',
  'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
  'group-has-[[data-state=open]]/sidebar-header:pointer-events-auto group-has-[[data-state=open]]/sidebar-header:opacity-100',
);

export function MainListScopeHeader({
  filter,
  allKnownProjects,
  dialogueCount = 0,
  pluginHarnesses,
  hasRemoteDevices,
  fold = null,
  sectionToggle = null,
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
  sectionToggle?: {
    collapsed: boolean;
    label: string;
    onClick: () => void;
  } | null;
}): ReactNode {
  const { mode } = useTaskListMode();
  const showReminder = mode === 'inbox' && sidebarContentFilterCount(filter, mode) > 0;
  const [displaySettingsOpen, setDisplaySettingsOpen] = useState(false);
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
            {sectionToggle ? (
              <Tip text={sectionToggle.label} side="bottom">
                <button
                  type="button"
                  onClick={sectionToggle.onClick}
                  aria-label={sectionToggle.label}
                  aria-expanded={!sectionToggle.collapsed}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-lg text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)]"
                >
                  {sectionToggle.collapsed ? <ChevronRight size={13} strokeWidth={2} /> : <ChevronDown size={13} strokeWidth={2} />}
                </button>
              </Tip>
            ) : null}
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
