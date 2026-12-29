import { readGhostCindyInflightLimit } from '../../../desktop/src/main/cindy-brain/cindyPrefsStore.js';
import {
  isModelAccessReadyWith,
  isModelAccessTransientState,
} from '../../../desktop/src/main/cindy-brain/cindyMediaCatalogConfigCore.js';
import type { ModelAccessStatus } from '../../../desktop/src/shared/modelAccess.js';

export interface HostPluginModelAccessSource {
  gateway: { credential: string; endpoint: string };
  sync: { getStatus(): ModelAccessStatus };
}

export function hostPluginModelAccess(read: () => HostPluginModelAccessSource | null) {
  return {
    ready() {
      const access = read();
      return isModelAccessReadyWith({
        canUseCindyGateway: Boolean(access?.gateway.endpoint),
        credential: () => access?.gateway.credential,
      });
    },
    transient: () => isModelAccessTransientState(read()?.sync.getStatus().state),
  };
}

export function hostPluginInflightLimit(ghostId: string): number | null {
  return readGhostCindyInflightLimit(ghostId);
}
