import { useEffect, useRef, type ReactNode } from 'react';
import { MonitorSmartphone } from 'lucide-react';

import { SidebarIconButton } from '@/components/sidebar/SidebarIconButton';
import { useHoverOpenMenu } from '@/components/sidebar/useHoverOpenMenu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useMachineSwitcher } from '@/features/device-link/useMachineSwitcher';

import { MachineMenuItems, useMachineScopeTitle } from './MachineSwitcherMenu';
import { railPanelStore } from './railPanelStore';

const COLLISION_PADDING = { top: 58, right: 8, bottom: 8, left: 8 };

export function RailDeviceMenu({ isCollapsed }: { isCollapsed: boolean }): ReactNode {
  const hasOtherDevices = useMachineSwitcher().devices.length > 0;
  return hasOtherDevices ? <RailDeviceMenuButton isCollapsed={isCollapsed} /> : null;
}

function RailDeviceMenuButton({ isCollapsed }: { isCollapsed: boolean }): ReactNode {
  const { ariaLabel, remoteSessionBootstrapLoading } = useMachineScopeTitle();
  const focusBeforeOpenRef = useRef<Element | null>(null);
  const { open, onOpenChange, triggerProps, contentProps } = useHoverOpenMenu({
    onOpenChange: (next) => {
      if (!next) return;
      focusBeforeOpenRef.current = document.activeElement;
      railPanelStore.closeAll();
    },
    onCloseAutoFocus: (event) => {
      const previous = focusBeforeOpenRef.current;
      focusBeforeOpenRef.current = null;
      if (document.activeElement !== document.body) return;
      if (!(previous instanceof HTMLElement) || previous === document.body || !previous.isConnected) return;
      event.preventDefault();
      previous.focus({ preventScroll: true });
    },
  });

  useEffect(() => {
    if (!isCollapsed) onOpenChange(false);
  }, [isCollapsed, onOpenChange]);
  useEffect(
    () =>
      railPanelStore.subscribe(() => {
        if (railPanelStore.getSnapshot().openSection !== null) onOpenChange(false);
      }),
    [onOpenChange],
  );

  return (
    <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild {...triggerProps}>
        <SidebarIconButton
          icon={MonitorSmartphone}
          label={ariaLabel}
          aria-busy={remoteSessionBootstrapLoading}
          panelOpen={open}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="right"
        align="start"
        sideOffset={12}
        collisionPadding={COLLISION_PADDING}
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-48 max-w-[340px] overflow-y-auto"
        {...contentProps}
      >
        <MachineMenuItems onClose={() => onOpenChange(false)} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
