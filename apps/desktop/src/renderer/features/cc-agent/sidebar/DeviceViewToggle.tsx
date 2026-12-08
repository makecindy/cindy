import { useMemo, type ReactNode } from 'react';
import { List, PanelTop } from 'lucide-react';
import { useMatch } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { SegmentedControl, type SegmentedOption } from '@/components/ui/segmented-control';
import { useAuth } from '@/contexts/AuthContext';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { selectableDeviceIds } from '@/features/device-link/switcherDevices';
import { useMachineSwitcher } from '@/features/device-link/useMachineSwitcher';

import { DEVICE_VIEW_EXIT_SELECTION, deviceViewEntrySelection } from './deviceChips';
import {
  setSidebarDeviceView,
  useSidebarDeviceView,
  type SidebarDeviceView,
} from './deviceViewPrefs';
import { useEnsureConversationListVisible } from './useEnsureConversationListVisible';

export function DeviceViewToggle(): ReactNode {
  const { t } = useTranslation();
  const { dataOwnerId } = useAuth();
  const view = useSidebarDeviceView();
  const { devices, select } = useMachineSwitcher();
  const taskMatch = useMatch('/cc-agent/:sessionId');
  const orcaMatch = useMatch('/cc-agent/orca/:sessionId');
  const ensureConversationListVisible = useEnsureConversationListVisible();

  const options = useMemo<SegmentedOption<SidebarDeviceView>[]>(() => {
    const list = t('ccAgent.sidebar.deviceView.list');
    const byDevice = t('ccAgent.sidebar.deviceView.devices');
    return [
      {
        value: 'list',
        label: <List size={14} strokeWidth={2} aria-hidden />,
        title: list,
        'aria-label': list,
      },
      {
        value: 'devices',
        label: <PanelTop size={14} strokeWidth={2} aria-hidden />,
        title: byDevice,
        'aria-label': byDevice,
      },
    ];
  }, [t]);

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

  return (
    <SegmentedControl
      density="xs"
      value={view}
      options={options}
      onValueChange={change}
      aria-label={t('ccAgent.sidebar.deviceView.label')}
      optionClassName="px-1.5"
    />
  );
}
