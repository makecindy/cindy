import type { GhostControlPointResult, GhostScheduleRunPointData } from '../../../desktop/src/shared/ghost.js';
import type { PreRunPluginConfig } from '@cindy/maker-scheduler';

type Screen = (point: 'will-schedule-run', data: GhostScheduleRunPointData, target: PreRunPluginConfig) => Promise<GhostControlPointResult>;

export class SchedulePluginNotReadyError extends Error {}

export interface SchedulePluginCheckPorts {
  screen: Screen;
  readiness(pluginId: string): { isCurrent(): boolean; release?(): void } | null;
  waitMs?: number;
  pollMs?: number;
}

export function createSchedulePluginCheck(ports: SchedulePluginCheckPorts, currentSignal: () => AbortSignal | undefined): Screen {
  return async (point, data, target) => {
    const deadline = Date.now() + (ports.waitMs ?? 60_000);
    const signal = currentSignal();
    for (;;) {
      signal?.throwIfAborted();
      const ready = ports.readiness(target.pluginId);
      if (ready) {
        try {
          const result = await ports.screen(point, data, target);
          const answered = result.action !== 'allow' && !('failure' in result && result.failure);
          if (answered || ready.isCurrent()) return result;
        } finally {
          ready.release?.();
        }
      }
      if (Date.now() >= deadline) throw new SchedulePluginNotReadyError(target.pluginId);
      await new Promise<void>(resolve => { setTimeout(resolve, ports.pollMs ?? 500).unref?.(); });
    }
  };
}
