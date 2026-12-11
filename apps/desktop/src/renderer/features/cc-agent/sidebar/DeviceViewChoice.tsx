import type { ReactNode } from 'react';
import { useMatch } from 'react-router-dom';

import { useAuth } from '@/contexts/AuthContext';
import type { MachineSelection } from '@/features/device-link/selectedMachineStore';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { selectableDeviceIds, type SwitcherDevice } from '@/features/device-link/switcherDevices';
import { useMachineSwitcher } from '@/features/device-link/useMachineSwitcher';

import { DEVICE_VIEW_EXIT_SELECTION, deviceViewEntrySelection } from './deviceChips';
import { setSidebarDeviceView, useSidebarDeviceView, type SidebarDeviceView } from './deviceViewPrefs';
import { useEnsureConversationListVisible } from './useEnsureConversationListVisible';

type RenderChoice = (state: {
  view: SidebarDeviceView;
  change: (next: SidebarDeviceView) => void;
}) => ReactNode;

function DeviceViewChoiceRow({
  devices,
  select,
  children,
}: {
  devices: readonly SwitcherDevice[];
  select: (next: MachineSelection) => void;
  children: RenderChoice;
}): ReactNode {
  const { dataOwnerId } = useAuth();
  const view = useSidebarDeviceView();
  const taskMatch = useMatch('/cc-agent/:sessionId');
  const orcaMatch = useMatch('/cc-agent/orca/:sessionId');
  const ensureConversationListVisible = useEnsureConversationListVisible();

  const change = (next: SidebarDeviceView) => {
    if (next === view) return;
    setSidebarDeviceView(dataOwnerId, next);
    if (next === 'devices') {
      const taskId = orcaMatch?.params.sessionId ?? taskMatch?.params.sessionId;
      select(
        deviceViewEntrySelection(
          taskId ? getSessionDeviceId(taskId) : null,
          selectableDeviceIds(devices),
        ),
      );
    } else {
      select(DEVICE_VIEW_EXIT_SELECTION);
    }
    ensureConversationListVisible();
  };

  return children({ view, change });
}

export function DeviceViewChoice({ children }: { children: RenderChoice }): ReactNode {
  const { devices, select } = useMachineSwitcher();
  if (devices.length === 0) return null;
  return (
    <DeviceViewChoiceRow devices={devices} select={select}>
      {children}
    </DeviceViewChoiceRow>
  );
}
