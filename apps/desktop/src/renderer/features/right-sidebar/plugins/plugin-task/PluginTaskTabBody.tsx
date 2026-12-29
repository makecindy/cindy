import { useEffect } from 'react';
import { PluginUiView } from '@/cindy-brain/PluginUiView';
import { GhostPanelError, GhostWebviewBody } from '@/cindy-brain/ghostPanelBody';
import { useGhostRuntimeState } from '@/cindy-brain/runtimeStates';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import type { InstalledGhost } from '../../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';
import { registerEmbeddedSidebarHost } from '../../lib/embeddedSidebarHost';
import type { TabKindBodyProps } from '../../types';
import type { PluginTaskTabState } from './index';

function useInstalledGhostByInstance(instanceId: string): InstalledGhost | undefined {
  return useInstalledGhosts().find((ghost) => installedGhostStoragePart(ghost) === instanceId);
}

function RemotePluginTaskWebview({
  ghost,
  html,
  sessionId,
  deviceId,
  active,
}: {
  ghost: InstalledGhost;
  html: string;
  sessionId: string;
  deviceId: string;
  active: boolean;
}) {
  const name = useDeviceLinkDeviceList()?.find((device) => device.deviceId === deviceId)?.name;
  return (
    <GhostWebviewBody
      active={active}
      ghost={ghost}
      html={html}
      query={
        `session=${encodeURIComponent(sessionId)}&device=${encodeURIComponent(deviceId)}` +
        (name ? `&deviceName=${encodeURIComponent(name.slice(0, 80))}` : '')
      }
    />
  );
}

export function PluginTaskTabBody({
  state,
  ctx,
  active = true,
  shellVisible = true,
}: TabKindBodyProps<PluginTaskTabState>) {
  const ghost = useInstalledGhostByInstance(state.instanceId);
  const runtimeState = useGhostRuntimeState(state.instanceId);
  const remoteDevice = state.targetSessionId ? state.targetDeviceId : ctx.deviceLinkDeviceId;
  const effectiveSessionId = state.targetSessionId ?? ctx.sessionId;
  useEffect(() => {
    if (
      !active ||
      !shellVisible ||
      !state.targetSessionId ||
      remoteDevice === undefined ||
      ctx.remoteHostId ||
      !ghost ||
      ghost.enabled === false ||
      (remoteDevice && ghost.manifest.taskView?.remote !== true)
    ) {
      return;
    }
    return registerEmbeddedSidebarHost(state.targetSessionId, ctx.sessionId, remoteDevice);
  }, [active, ctx.remoteHostId, ctx.sessionId, ghost, remoteDevice, shellVisible, state.targetSessionId]);
  if (ctx.remoteHostId || remoteDevice === undefined) return null;
  if (!ghost || ghost.enabled === false) return null;
  if (state.resourceViewId) {
    return remoteDevice === null ? (
      <PluginUiView
        chrome="panel"
        sizing="fill"
        ghost={ghost}
        viewId={state.resourceViewId}
        sessionId={effectiveSessionId}
        composerPlacement={ctx.tabId}
        input={state.resourceInput}
        context={state.resourceWorkingDir ? { workingDir: state.resourceWorkingDir } : undefined}
      />
    ) : null;
  }
  if (!ghost.manifest.taskView) return null;
  if (remoteDevice !== null && ghost.manifest.taskView.remote !== true) return null;
  if (runtimeState === 'crashed' || runtimeState === 'fused') {
    return <GhostPanelError ghost={ghost} state={runtimeState} />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {remoteDevice ? (
        <RemotePluginTaskWebview
          active={active && shellVisible}
          ghost={ghost}
          html={ghost.manifest.taskView.html}
          sessionId={effectiveSessionId}
          deviceId={remoteDevice}
        />
      ) : (
        <GhostWebviewBody
          active={active && shellVisible}
          ghost={ghost}
          html={ghost.manifest.taskView.html}
          query={`session=${encodeURIComponent(effectiveSessionId)}`}
        />
      )}
    </div>
  );
}
