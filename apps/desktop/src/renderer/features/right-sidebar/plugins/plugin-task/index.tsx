import { lazy } from 'react';
import { pluginSourceTooltip } from '@cindy/maker-shared/mcp-apps';

import { Puzzle } from 'lucide-react';
import { getApprovedGhostHostUi } from '../../../../../shared/ghost';
import type { TFunction } from 'i18next';

import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import type { InstalledGhost } from '../../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const PluginTaskTabBody = lazy(() =>
  import('./PluginTaskTabBody').then((module) => ({ default: module.PluginTaskTabBody })),
);

export interface PluginTaskTabState {
  instanceId: string;
  resourceViewId?: string;
  resourceWorkingDir?: string;
  resourceInput?: Record<string, unknown>;
  targetSessionId?: string;
  targetDeviceId?: string | null;
}

function useInstalledGhostByInstance(instanceId: string): InstalledGhost | undefined {
  return useInstalledGhosts().find((ghost) => installedGhostStoragePart(ghost) === instanceId);
}

function PluginTaskTabPillTitle({ state, t }: { state: PluginTaskTabState; t: TFunction }) {
  const ghost = useInstalledGhostByInstance(state.instanceId);
  return (
    <span title={ghost ? pluginSourceTooltip(ghost.manifest.name, ghost.installationSource, t, state.resourceViewId ? getApprovedGhostHostUi(ghost)?.views?.find(view => view.id === state.resourceViewId)?.title : undefined) : undefined}>
      {ghost
        ? (state.resourceViewId ? getApprovedGhostHostUi(ghost)?.views?.find(view => view.id === state.resourceViewId)?.title ?? ghost.manifest.name : ghost.manifest.taskView?.title ?? ghost.manifest.name)
        : t('rightSidebar.tabs.kinds.pluginTask')}
    </span>
  );
}

function PluginTaskTabPillIcon({ state }: { state: PluginTaskTabState }) {
  const ghost = useInstalledGhostByInstance(state.instanceId);
  if (ghost?.iconDataUrl) {
    // design: intrinsic-geometry — 13px 插件品牌图的内容裁剪（图标自身的圆角，不是控件边框），与 plugin-view 页签一致
    return <img src={ghost.iconDataUrl} alt="" width={13} height={13} className="rounded-[3px]" />;
  }
  return <Puzzle size={13} />;
}

const plugin: TabKindPlugin<PluginTaskTabState> = {
  kind: 'plugin-task',
  menu: {
    kind: 'plugin-task',
    labelKey: 'rightSidebar.tabs.kinds.pluginTask',
    icon: Puzzle,
    order: 91,
    enabled: true,
    hiddenFromMenu: true,
  },
  TabPillTitle: PluginTaskTabPillTitle,
  TabPillIcon: PluginTaskTabPillIcon,
  TabBody: PluginTaskTabBody,
  defaultState: () => ({ instanceId: '' }),
  hydrateState: (raw) => ({
    ...(typeof (raw as PluginTaskTabState | null)?.resourceWorkingDir === 'string' ? { resourceWorkingDir: (raw as PluginTaskTabState).resourceWorkingDir } : {}),
    ...((raw as PluginTaskTabState | null)?.resourceInput && typeof (raw as PluginTaskTabState).resourceInput === 'object' && !Array.isArray((raw as PluginTaskTabState).resourceInput) ? { resourceInput: (raw as PluginTaskTabState).resourceInput } : {}),
    ...(typeof (raw as PluginTaskTabState | null)?.resourceViewId === 'string' ? { resourceViewId: (raw as PluginTaskTabState).resourceViewId } : {}),
    ...(typeof (raw as PluginTaskTabState | null)?.targetSessionId === 'string' ? { targetSessionId: (raw as PluginTaskTabState).targetSessionId } : {}),
    ...((raw as PluginTaskTabState | null)?.targetDeviceId === null ||
      typeof (raw as PluginTaskTabState | null)?.targetDeviceId === 'string'
      ? { targetDeviceId: (raw as PluginTaskTabState).targetDeviceId } : {}),
    instanceId:
      raw &&
      typeof raw === 'object' &&
      typeof (raw as { instanceId?: unknown }).instanceId === 'string'
        ? (raw as { instanceId: string }).instanceId
        : '',
  }),
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
