/**
 * DeviceViewToggle — 主任务列表段头右侧的展示方式开关。
 * ---------------------------------------------------------------------------
 * 只在连着多台设备时由段头画出（2026-12-06 用户定稿）：
 *   - 「一个列表」（默认）：与加入开关前一致，所有设备的任务在一个垂直列表里；
 *   - 「按设备查看」：段头下出现设备标签（DeviceChipStrip），点哪台看哪台。
 *
 * 切到「按设备查看」时停在当前打开的任务所在的设备，没有就停在本机；切回
 * 「一个列表」时回到全部设备。两种方式共用同一份设备范围（selectedMachineStore），
 * 范围标题和它的下拉菜单照常工作。
 */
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
  // 侧栏渲染在 :sessionId 路由之外，取当前任务要用 useMatch（同 CCAgentSidebarUpper）。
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
