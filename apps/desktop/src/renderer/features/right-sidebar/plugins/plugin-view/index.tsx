import { lazy } from 'react';
import { pluginSourceTooltip } from '@cindy/maker-shared/mcp-apps';

import { Puzzle } from 'lucide-react';
import { getApprovedGhostHostUi } from '../../../../../shared/ghost';
import type { TFunction } from 'i18next';

import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { MAIN_VIEW_ICONS, mainViewIconName } from '@/cindy-brain/mainViewIcons';
import type { InstalledGhost } from '../../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';
import {
  effectivePluginView,
  globalTabTitleForGhost,
  type PluginViewTabState,
} from '../../globalTabs';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const PluginViewTabBody = lazy(() =>
  import('./PluginViewTabBody').then((module) => ({ default: module.PluginViewTabBody })),
);

function useInstalledGhostByInstance(instanceId: string): InstalledGhost | undefined {
  return useInstalledGhosts().find((ghost) => installedGhostStoragePart(ghost) === instanceId);
}

function PluginViewTabPillTitle({ state, t }: { state: PluginViewTabState; t: TFunction }) {
  const ghost = useInstalledGhostByInstance(state.instanceId);
  return (
    <span title={ghost ? pluginSourceTooltip(ghost.manifest.name, ghost.installationSource, t, state.resourceViewId ? getApprovedGhostHostUi(ghost)?.views?.find(view => view.id === state.resourceViewId)?.title : undefined) : undefined}>
      {ghost
        ? (state.resourceViewId ? getApprovedGhostHostUi(ghost)?.views?.find(view => view.id === state.resourceViewId)?.title ?? ghost.manifest.name : globalTabTitleForGhost(ghost, effectivePluginView(state, ghost)))
        : t('rightSidebar.tabs.kinds.pluginView')}
    </span>
  );
}

function PluginViewTabPillIcon({ state }: { state: PluginViewTabState }) {
  const ghost = useInstalledGhostByInstance(state.instanceId);
  if (ghost?.iconDataUrl) {
    // design: intrinsic-geometry — 插件品牌图沿用 plugin-task 页签同款 13px 内容裁剪（图标自身的圆角，不是控件边框）
    return <img src={ghost.iconDataUrl} alt="" width={13} height={13} className="rounded-[3px]" />;
  }
  const Icon = MAIN_VIEW_ICONS[mainViewIconName(ghost?.manifest.mainView)];
  return <Icon size={13} />;
}

const plugin: TabKindPlugin<PluginViewTabState> = {
  kind: 'plugin-view',
  menu: {
    kind: 'plugin-view',
    labelKey: 'rightSidebar.tabs.kinds.pluginView',
    icon: Puzzle,
    order: 90,
    enabled: true,
    hiddenFromMenu: true,
  },
  TabPillTitle: PluginViewTabPillTitle,
  TabPillIcon: PluginViewTabPillIcon,
  TabBody: PluginViewTabBody,
  defaultState: () => ({ instanceId: '' }),
  hydrateState: (raw) => {
    const instanceId =
      raw &&
      typeof raw === 'object' &&
      typeof (raw as { instanceId?: unknown }).instanceId === 'string'
        ? (raw as { instanceId: string }).instanceId
        : '';
    const view = (raw as { view?: unknown } | null)?.view;
    const resourceViewId = (raw as { resourceViewId?: unknown } | null)?.resourceViewId;
    const resourceInput = (raw as PluginViewTabState | null)?.resourceInput;
    if (typeof resourceViewId === 'string') return { instanceId, resourceViewId,
      ...(resourceInput && typeof resourceInput === 'object' && !Array.isArray(resourceInput) ? { resourceInput } : {}) };
    return view === 'panel' || view === 'main' ? { instanceId, view } : { instanceId };
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
