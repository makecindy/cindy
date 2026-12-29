import { PluginUiView } from '@/cindy-brain/PluginUiView';
import {
  GhostChipPanelBody,
  GhostPanelError,
  GhostWebviewBody,
} from '@/cindy-brain/ghostPanelBody';
import { useGhostRuntimeState } from '@/cindy-brain/runtimeStates';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import type { InstalledGhost } from '../../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';
import { effectivePluginView, type PluginViewTabState } from '../../globalTabs';
import type { TabKindBodyProps } from '../../types';

function useInstalledGhostByInstance(instanceId: string): InstalledGhost | undefined {
  return useInstalledGhosts().find((ghost) => installedGhostStoragePart(ghost) === instanceId);
}

export function PluginViewTabBody({ state, active = true, shellVisible = true }: TabKindBodyProps<PluginViewTabState>) {
  const ghost = useInstalledGhostByInstance(state.instanceId);
  const runtimeState = useGhostRuntimeState(state.instanceId);
  if (!ghost || ghost.enabled === false) return null;
  if (state.resourceViewId) {
    return (
      <PluginUiView
        chrome="panel"
        sizing="fill"
        ghost={ghost}
        viewId={state.resourceViewId}
        sessionId={null}
        input={state.resourceInput}
      />
    );
  }
  if (runtimeState === 'crashed' || runtimeState === 'fused') {
    return <GhostPanelError ghost={ghost} state={runtimeState} />;
  }
  const view = effectivePluginView(state, ghost);
  const panelHtml =
    view === 'panel' && ghost.manifest.panel?.position !== 'tab'
      ? ghost.manifest.panel?.html
      : undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {panelHtml ? (
        <GhostChipPanelBody ghost={ghost} active={active && shellVisible} />
      ) : (
        <GhostWebviewBody
          active={active && shellVisible}
          ghost={ghost}
          html={ghost.manifest.mainView?.html}
          wallpaperCanvas
          allowMultiple={ghost.manifest.mainView?.multiple === true}
        />
      )}
    </div>
  );
}
