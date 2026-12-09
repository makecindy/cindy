import { useEffect } from 'react';
import { registerEmbeddedSidebarHost } from '../../lib/embeddedSidebarHost';
import { pluginSourceTooltip } from '@cindy/maker-shared/mcp-apps';

import { Puzzle } from 'lucide-react';
import { PluginUiView } from '@/cindy-brain/PluginUiView';
import { getApprovedGhostHostUi } from '../../../../../shared/ghost';
import type { TFunction } from 'i18next';

import { GhostPanelError, GhostWebviewBody } from '@/cindy-brain/ghostPanelBody';
import { useGhostRuntimeState } from '@/cindy-brain/runtimeStates';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import type { InstalledGhost } from '../../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';
import { registerTabKind } from '../../registry';
import type { TabKindBodyProps, TabKindPlugin } from '../../types';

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

function RemotePluginTaskWebview({
  ghost,
  html,
  sessionId,
  deviceId,
}: {
  ghost: InstalledGhost;
  html: string;
  sessionId: string;
  deviceId: string;
}) {
  const name = useDeviceLinkDeviceList()?.find((device) => device.deviceId === deviceId)?.name;
  return (
    <GhostWebviewBody
      ghost={ghost}
      html={html}
      query={
        `session=${encodeURIComponent(sessionId)}&device=${encodeURIComponent(deviceId)}` +
        (name ? `&deviceName=${encodeURIComponent(name.slice(0, 80))}` : '')
      }
    />
  );
}

function PluginTaskBody({ state, ctx, active = true, shellVisible = true }: TabKindBodyProps<PluginTaskTabState>) {
  const ghost = useInstalledGhostByInstance(state.instanceId);
  const runtimeState = useGhostRuntimeState(state.instanceId);
  const remoteDevice = state.targetSessionId ? state.targetDeviceId : ctx.deviceLinkDeviceId;
  const effectiveSessionId = state.targetSessionId ?? ctx.sessionId;
  useEffect(() => {
    if (!active || !shellVisible || !state.targetSessionId || remoteDevice === undefined || ctx.remoteHostId
      || !ghost || ghost.enabled === false || (remoteDevice && ghost.manifest.taskView?.remote !== true)) return;
    return registerEmbeddedSidebarHost(state.targetSessionId, ctx.sessionId, remoteDevice);
  }, [active, ctx.remoteHostId, ctx.sessionId, ghost, remoteDevice, shellVisible, state.targetSessionId]);
  if (ctx.remoteHostId || remoteDevice === undefined) return null;
  if (!ghost || ghost.enabled === false) return null;
  if (state.resourceViewId) return remoteDevice === null
    ? <PluginUiView chrome="panel" sizing="fill" ghost={ghost} viewId={state.resourceViewId} sessionId={effectiveSessionId} composerPlacement={ctx.tabId} input={state.resourceInput}
        context={state.resourceWorkingDir ? { workingDir: state.resourceWorkingDir } : undefined} />
    : null;
  if (!ghost.manifest.taskView) return null;
  if (remoteDevice !== null && ghost.manifest.taskView.remote !== true) return null;
  if (runtimeState === 'crashed' || runtimeState === 'fused') {
    return <GhostPanelError ghost={ghost} state={runtimeState} />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {remoteDevice ? (
        <RemotePluginTaskWebview
          ghost={ghost}
          html={ghost.manifest.taskView.html}
          sessionId={effectiveSessionId}
          deviceId={remoteDevice}
        />
      ) : (
        <GhostWebviewBody
          ghost={ghost}
          html={ghost.manifest.taskView.html}
          query={`session=${encodeURIComponent(effectiveSessionId)}`}
        />
      )}
    </div>
  );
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
  TabBody: PluginTaskBody,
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
