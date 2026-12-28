import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { listGhostEventSourceCandidates } from '../../../desktop/src/main/cindy-brain/ghostRuntimeQueriesCore.js';
import { pluginEventSourceStatus } from '../../../desktop/src/main/scheduler-host/webhook/pluginEvents.js';

export function hostPluginEventSources(
  plugins: { availableGhostsReadOnly(): readonly InstalledGhost[] } | null,
) {
  if (!plugins) return [];
  return listGhostEventSourceCandidates(
    plugins.availableGhostsReadOnly(),
    plugin => pluginEventSourceStatus(plugin).state,
  );
}
