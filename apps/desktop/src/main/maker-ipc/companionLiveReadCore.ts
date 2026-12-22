import { COMPANION_LIVE_VERSION } from '@cindy/device-link';
import type { PluginCompanionReply, PluginCompanionHistory } from '../../shared/pluginCompanions.js';

export const PLUGIN_COMPANION_HISTORY_MAX = 50;

export function createCompanionLiveReadCore<View extends object>(ports: {
  localView(guard: () => void): Promise<View>;
  localReply(id: string, guard: () => void): Promise<PluginCompanionReply | null>;
  localHistory(id: string, limit: number, guard: () => void): Promise<PluginCompanionHistory>;
  invalid(): never;
}) {
  return async (raw: unknown, guard = () => {}) => {
    const request = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    if (request.version !== COMPANION_LIVE_VERSION) return ports.invalid();
    if (request.kind === 'list') {
      const view = await ports.localView(guard);
      return { version: COMPANION_LIVE_VERSION, ...view };
    }
    if (request.kind === 'reply' && typeof request.companionId === 'string' && request.companionId) {
      return { version: COMPANION_LIVE_VERSION, reply: await ports.localReply(request.companionId, guard) };
    }
    if (request.kind === 'history' && typeof request.companionId === 'string' && request.companionId) {
      const limit = Number.isInteger(request.limit) && (request.limit as number) >= 1 ? Math.min(request.limit as number, PLUGIN_COMPANION_HISTORY_MAX) : PLUGIN_COMPANION_HISTORY_MAX;
      return { version: COMPANION_LIVE_VERSION, history: await ports.localHistory(request.companionId, limit, guard) };
    }
    return ports.invalid();
  };
}
