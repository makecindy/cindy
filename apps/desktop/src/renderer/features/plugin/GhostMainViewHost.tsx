import { useEffect } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';

import { useGhostMainViews } from '@/cindy-brain/ghostMainViews';
import { acceptPluginViewIntent, takePluginViewNavigation } from '@/cindy-brain/pluginViewUsage';
import { GhostPanelError, GhostWebviewBody } from '@/cindy-brain/ghostPanelBody';
import { useGhostRuntimeState } from '@/cindy-brain/runtimeStates';
import { useSingleInstanceViewGuard } from '@/features/right-sidebar/pluginPlacement';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';

export function GhostMainViewHost() {
  const { ghostId = '' } = useParams<{ ghostId: string }>();
  const navigate = useNavigate();
  const { state } = useLocation();
  const { routeCapable } = useGhostMainViews();
  const item = routeCapable.find((candidate) => candidate.instanceId === ghostId);
  const runtimeState = useGhostRuntimeState(
    item ? item.instanceId : ghostId,
  );
  useSingleInstanceViewGuard(item?.installedGhost ?? null);

  useEffect(() => {
    if (!item) navigate('/plugins', { replace: true });
  }, [item, navigate]);
  const broken = runtimeState === 'crashed' || runtimeState === 'fused';
  useEffect(() => {
    if (!item) return;
    acceptPluginViewIntent(takePluginViewNavigation(state, item.instanceId, 'main-view'),
      broken ? null : item.installedGhost);
  }, [broken, item, state]);

  if (!item) return <div className="h-full w-full bg-content-area" />;

  const { manifest, installedGhost } = item;
  return (
    <section
      className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-content-area"
      aria-label={item.title}
    >
      {broken ? (
        <GhostPanelError ghost={installedGhost} state={runtimeState} />
      ) : (
        <GhostWebviewBody
          key={installedGhostStoragePart(installedGhost)}
          ghost={installedGhost}
          html={manifest.mainView?.html}
          wallpaperCanvas
          allowMultiple={manifest.mainView?.multiple === true}
        />
      )}
    </section>
  );
}
