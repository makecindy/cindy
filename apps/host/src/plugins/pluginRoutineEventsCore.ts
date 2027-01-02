import type { GhostPipeRoutineSubscriptions, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { handleRoutineRequest } from '../../../desktop/src/main/cindy-brain/routineSlot.js';
import {
  forgetPluginEventStatus,
  onPluginEventSubscriptionsChanged,
  onSubscribedEventPluginsChanged,
  pluginEventSinkReady,
  subscribedEventPluginIds,
} from '../../../desktop/src/main/scheduler-host/webhook/pluginEvents.js';

export const HOST_ROUTINE_EVENTS_NOT_READY = 'Routine events are not ready on this Host yet; retry later';

export interface HostPluginRoutineEventPorts {
  onAccepted?(id: string): void;
  getGhost(id: string): InstalledGhost | null;
  isCurrent(ghost: InstalledGhost): boolean;
  isRunning(id: string): boolean;
  deliver(id: string, message: GhostPipeRoutineSubscriptions): void;
  startResident(ghost: InstalledGhost): void;
}

export type HostPluginRoutineEvents = ReturnType<typeof createHostPluginRoutineEvents>;

export function createHostPluginRoutineEvents(ports: HostPluginRoutineEventPorts) {
  const reported = new Set<string>();
  const releases: Array<() => void> = [];
  let closed = false;

  const liveRoutineGhost = (id: string) => {
    const ghost = ports.getGhost(id);
    return ghost?.enabled && ghost.manifest.routineEvents && ports.isCurrent(ghost) ? ghost : null;
  };

  function spawnSubscribed(plugins: ReadonlySet<string>) {
    if (closed) return;
    for (const plugin of plugins) {
      const ghost = liveRoutineGhost(plugin);
      if (ghost) ports.startResident(ghost);
    }
  }

  return {
    handle(ghost: InstalledGhost, payload: unknown, isCurrent: () => boolean) {
      const action = (payload as { action?: unknown } | null)?.action;
      if (closed || !isCurrent()) return Promise.resolve({ ok: false, message: 'Plugin owner or installation changed' });
      if (action === 'publish' && !pluginEventSinkReady()) {
        return Promise.resolve({ ok: false, message: HOST_ROUTINE_EVENTS_NOT_READY });
      }
      if (action === 'status') reported.add(installedGhostStoragePart(ghost));
      return handleRoutineRequest(ghost, payload, () => !closed && isCurrent(), ports.onAccepted);
    },
    start() {
      if (closed || releases.length) return;
      releases.push(onSubscribedEventPluginsChanged(spawnSubscribed));
      releases.push(onPluginEventSubscriptionsChanged((plugin, subscriptions) => {
        if (closed || !liveRoutineGhost(plugin) || !ports.isRunning(plugin)) return;
        try {
          ports.deliver(plugin, { type: 'routine-subscriptions', subscriptions });
        } catch { }
      }));
      spawnSubscribed(subscribedEventPluginIds());
    },
    isSubscribed: (id: string) => !closed && subscribedEventPluginIds().has(id),
    stateChanged(id: string, state: string) {
      if (state === 'off' || state === 'fused' || state === 'crashed') {
        reported.delete(id);
        forgetPluginEventStatus(id);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      for (const release of releases.splice(0)) release();
      for (const id of reported) forgetPluginEventStatus(id);
      reported.clear();
    },
  };
}
